import type http from 'http';
import { createRemoteLoginGateway, remoteLoginWsEnabled, type RemoteLoginGateway } from './remoteLoginGateway';
import { salesNavRouteGate } from '../services/salesNav/gate';
import type { RemoteLoginAuditEvent, RemoteLoginHooks } from '../services/browserSecurity/remoteLoginSession';
import { recordAuditEvent } from '../services/auditEventService';
import { resolveAuditCompany } from '../services/salesNav/memberCooldown';
import { ownedDbTable } from '../db/writeOwner';
import { revokeRpaSession, rpaAuditCompanyId } from '../services/rpaWorker/rpaSessionStore';
import { assertTenantAccess } from '../security/TenantGuard';
import { normalizePermissionRole, Role } from '../services/rbacService';
import type { RemoteLoginTokenPayload } from '../services/rpaWorker/rpaAuthTokens';
import {
  activeExtensionBinding, bindServerLoginMember, checkServerLoginMember, serverLoginBindPreState, unbindServerLoginMemberWritten,
} from '../services/salesNav/memberBinding';
import type { SalesNavStoreDeps } from '../services/salesNav/store';

/**
 * C6: the PRODUCTION wiring of the sign-in WebSocket on the worker's HTTP server (healthServer). Called by main.ts only
 * when remoteLoginWsEnabled() (SALESNAV_REMOTE_LOGIN_WS_ENABLED exactly 'true' on the browser worker; default OFF).
 * Without it no 'upgrade' listener exists and Node closes every upgrade request.
 *
 * While a session is open, every 15 s it re-checks the gate (legal switch, flags, final notice, acknowledgement for
 * transport 'rpa') AND whether a disconnect was requested on the web (audit salesnav_login.revoke_requested): either
 * closes the WebSocket and the browser (revoke). The heavy slot is held for the session's lifetime.
 */
/** G-SEC F3: is the user STILL an active member of the company AND a Company Admin? (sign-in is admin-only) */
export type AdminCheck = (organizationId: string, userId: string) => Promise<boolean | 'unreadable'>;
export const isActiveCompanyAdmin: AdminCheck = async (organizationId, userId) => {
  try {
    const r = await assertTenantAccess({ userId, organizationId, consultPlatformSuperAdmin: false });
    if (r.ok === true) return r.access.bypass !== true && !!r.access.role && normalizePermissionRole(r.access.role) === Role.COMPANY_ADMIN;
    return r.reason === 'TENANT_LOOKUP_ERROR' ? 'unreadable' : false;
  } catch {
    return 'unreadable';
  }
};

export interface SignInHookDeps extends SalesNavStoreDeps {
  readonly admin?: AdminCheck;
  readonly revoke?: typeof revokeRpaSession;
  readonly adminTimeoutMs?: number;
}

/**
 * C7 + review fixes. BEFORE the save: no disconnect requested since the mint (F4), the user is STILL an active Company
 * Admin (F3), the member agrees with the user's bindings and is not owned by another company (C7, N-3). AFTER the save
 * (F4, N-3): a disconnect requested during the save window, or a binding that cannot be recorded, REVOKES the sealed row
 * at once (nothing usable remains) and the session finishes 'revoked' / 'binding_refused' - never "Connected".
 * Every read fails closed.
 */
export function hooksForToken(p: RemoteLoginTokenPayload, store: SignInHookDeps = {}): RemoteLoginHooks {
  const admin = withAdminTimeout(store.admin ?? isActiveCompanyAdmin, store.adminTimeoutMs);
  const key = (member: string) => ({ organizationId: p.organization_id, platform: 'linkedin', providerAccountId: member, purpose: 'salesnav_read' as const });
  /** B-2b: what THIS sign-in's bind wrote (per token = per session); null until a bind succeeded. */
  let written: { member: string; binding: boolean; certain: boolean } | null = null;
  return {
    audit: loginAuditHook(p),
    beforeSave: async (member) => {
      // a disconnect requested since this sign-in was minted wins over the save (never save after a revoke request)
      const revoked = await revokeRequestedSince(p, store.table);
      if (revoked !== false) return { ok: false, code: revoked === true ? 'revoke_requested' : 'revoke_state_unreadable' };
      const isAdmin = await admin(p.organization_id, p.user_id).catch(() => 'unreadable' as const);
      if (isAdmin !== true) return { ok: false, code: isAdmin === 'unreadable' ? 'membership_unreadable' : 'not_company_admin' };
      return checkServerLoginMember(p.organization_id, p.user_id, member, activeExtensionBinding, store);
    },
    afterSave: async (member) => {
      /** true only when the wipe is PROVEN (read back as a content-free marker) - G-SEC N2 */
      const undo = async (reason: string): Promise<boolean> => {
        try {
          const out = await (store.revoke ?? revokeRpaSession)(key(member), { actorUserId: p.user_id, source: `salesnav_server_login:${reason}` });
          return out?.credentials_deleted === true;
        } catch { return false; }                                       // the wipe audits its own failure (critical)
      };
      // F4: a disconnect that landed between beforeSave and the save
      const revoked = await revokeRequestedSince(p, store.table);
      if (revoked !== false) {
        return (await undo('revoked_during_save')) ? { ok: false, code: 'revoke_requested' } : { ok: false, code: 'revoke_not_proven' };
      }
      // B-2b: read what exists first, so an undo after a close during this bind removes only what the bind wrote
      const pre = await serverLoginBindPreState(p.organization_id, p.user_id, member, store);
      const r = await bindServerLoginMember({ organizationId: p.organization_id, initiatedBy: p.user_id }, member, store);
      if (r.bound === true) {
        written = {
          member, binding: pre.binding === null,
          certain: pre.binding !== 'unreadable',
        };
      }
      if (r.bound !== true) {
        // N-3: the session is never left usable without its binding
        if (!(await undo('binding_not_recorded'))) return { ok: false, code: 'revoke_not_proven' };
        return { ok: false, code: `binding_${(r as { reason?: string }).reason ?? 'unknown'}` };
      }
      return { ok: true };
    },
    // B-2b: the session ended while afterSave (the bind) was in flight - revoke the sealed row and remove ONLY what this
    // sign-in's bind wrote. ok only when the wipe is proven and every removal succeeded (and what was written is known).
    undoAfterSave: async (member) => {
      let sessionGone = false;
      try {
        const out = await (store.revoke ?? revokeRpaSession)(key(member), { actorUserId: p.user_id, source: 'salesnav_server_login:ended_during_bind' });
        sessionGone = out?.credentials_deleted === true;
      } catch { sessionGone = false; }
      let bindingGone = true;
      if (written && written.member === member) {
        bindingGone = written.certain && await unbindServerLoginMemberWritten(
          { organizationId: p.organization_id, initiatedBy: p.user_id }, member, written, store,
        );
        if (bindingGone) written = null;
      }
      return sessionGone && bindingGone ? { ok: true } : { ok: false, code: 'revoke_not_proven' };
    },
  };
}

/**
 * Disconnect (cross-process): has the web route (remoteLoginDisconnect) recorded salesnav_login.revoke_requested for this
 * company + user since this sign-in's token was minted? Read from audit_events by company_id + created_at (F7: the
 * existing (company_id, created_at) index), newest first; true / false / 'unreadable' (the caller fails closed: an
 * open sign-in is closed, a save is refused).
 */
export async function revokeRequestedSince(
  p: Pick<RemoteLoginTokenPayload, 'organization_id' | 'user_id' | 'issued_at'>, table?: (name: string) => any,
): Promise<boolean | 'unreadable'> {
  try {
    const t = table ?? ownedDbTable;
    const since = new Date(Number(p.issued_at) - 1_000).toISOString();
    const company = await resolveAuditCompany(p.organization_id, t);
    if (company === 'unreadable') return 'unreadable';                // G-SEC S2: fail closed, never "no revoke"
    let q = t('audit_events').select('metadata, created_at');
    // G-SEC N2: the null-company bucket is shared by every non-companies org - filter the org IN SQL (before the
    // limit), not only in JS after it
    q = company ? q.eq('company_id', company) : q.is('company_id', null).eq('metadata->>organization_id', p.organization_id);
    const { data, error } = await q.eq('action', 'salesnav_login.revoke_requested').eq('resource_id', p.user_id)
      .gte('created_at', since).order('created_at', { ascending: false }).limit(50);
    if (error || !Array.isArray(data)) return 'unreadable';
    return (data as Array<{ metadata?: { organization_id?: unknown } }>).some((r) => r?.metadata?.organization_id === p.organization_id);
  } catch {
    return 'unreadable';
  }
}

/**
 * The 15 s re-check of an open sign-in: no disconnect requested since it started, the user STILL an active Company
 * Admin of the company (F3), and the RPA gate still open. Any read error closes it.
 */
export async function stillAllowedFor(
  p: RemoteLoginTokenPayload,
  deps: { gate?: typeof salesNavRouteGate; table?: (name: string) => any; admin?: AdminCheck; adminTimeoutMs?: number } = {},
): Promise<boolean> {
  if ((await revokeRequestedSince(p, deps.table)) !== false) return false;
  let isAdmin: boolean | 'unreadable';
  try { isAdmin = await withAdminTimeout(deps.admin ?? isActiveCompanyAdmin, deps.adminTimeoutMs)(p.organization_id, p.user_id); } catch { isAdmin = 'unreadable'; }
  if (isAdmin !== true) return false;
  try {
    return (await (deps.gate ?? salesNavRouteGate)({ organizationId: p.organization_id, initiatedBy: p.user_id }, 'rpa')).allowed === true;
  } catch { return false; }
}

/**
 * C8: the sign-in (session-capture) audit through the EXISTING writer (recordAuditEvent -> audit_events; free-text
 * action, no migration). One row per step: salesnav_login.started | succeeded | failed | revoked. The metadata is
 * built from a FIXED key list - a caller cannot add a field - and never holds a password, cookie, frame or token.
 * company_id only when the organization is a companies row (the FK; rpaAuditCompanyId), else null.
 */
export function loginAuditHook(p: RemoteLoginTokenPayload): (e: RemoteLoginAuditEvent) => Promise<void> {
  return async (e) => {
    const action = e.action === 'started' || e.action === 'succeeded' || e.action === 'revoked' ? e.action : 'failed';
    await recordAuditEvent({
      companyId: await rpaAuditCompanyId(p.organization_id),
      actorUserId: p.user_id,
      actorType: 'user',
      action: `salesnav_login.${action}`,
      resourceType: 'salesnav_login',
      resourceId: p.login_session_id,
      severity: action === 'failed' || action === 'revoked' ? 'warning' : 'info',
      metadata: {
        code: typeof e.code === 'string' ? e.code.slice(0, 60) : null,
        member_id: typeof e.memberId === 'string' ? e.memberId : null,
        login_session_id: p.login_session_id,
        organization_id: p.organization_id,
        source: 'salesnav_server_login',
      },
    });
  };
}

/**
 * G-SEC S1 (review of fe68a5f8b): would DEBUG enable a Playwright namespace that logs CDP traffic (Input.insertText =
 * the password)? Reproduces Playwright 1.59.1's bundled debug EXACTLY: split on /[\s,]+/, only '*' -> '.*?', each
 * pattern compiled UNESCAPED and case-sensitive, '-' prefix = skip; a namespace ending in '*' is always enabled.
 * Refuses when that says any of PLAYWRIGHT_LOGGING_NAMESPACES is on, when a pattern does not compile, and - belt and
 * braces - whenever DEBUG contains any regex metacharacter. Over-refusal is fine.
 * Playwright 1.65.2 (PL-251 bump) bundles debug 4.4: whitespace -> ',' then split, '-' prefix = skip, and a glob
 * matcher where ONLY '*' is special (no regex). For every DEBUG this guard does not refuse (no metacharacter, so the
 * 1.59.1 regex and the 1.65.2 glob read it identically) the decision is the same; where 1.65.2 treats a metacharacter
 * literally, the guard still refuses (over-refusal). The CDP SEND/RECV line is still `pw:protocol`, the client channel
 * `pw:channel`, API calls `pw:api`. `pw:server:channel` (full channel messages) exists only in the remote-server
 * connection (remote/playwrightConnection), which the worker never uses. remoteLoginDebugGuard*.test.ts compare this
 * guard with the INSTALLED bundle: 83/83 against 1.59.1 and against 1.65.2 (SPARE-86 2026-12-11).
 */
// pw:server:channel (CT 12-11, defence in depth): full channel messages; remote-server connection only, unused today
export const PLAYWRIGHT_LOGGING_NAMESPACES: readonly string[] = ['pw:protocol', 'pw:channel', 'pw:api', 'pw:server:channel'];
/** G-SEC N1 (review of 9df71975a): bounds that keep the guard's own work small (it runs at worker boot). */
export const DEBUG_GUARD_MAX_LENGTH = 256;
export const DEBUG_GUARD_MAX_WILDCARDS_PER_PATTERN = 8;

export function debugEnablesPlaywrightLogging(debug: unknown, stats?: { compiled: number }): boolean {
  const raw = String(debug ?? '');
  if (!raw.trim()) return false;
  // G-SEC N1: an over-long DEBUG is refused outright (over-refusal is fine; no regex is built)
  if (raw.length > DEBUG_GUARD_MAX_LENGTH) return true;
  // belt and braces: ANY regex metacharacter refuses (the bundle compiles patterns UNESCAPED)
  if (/[.+?^$|()[\]{}\\]/.test(raw)) return true;
  // the bundle's algorithm: playwright-core 1.59.1 utilsBundleImpl debug.enable / debug.enabled (regex); 1.65.2
  // lib/utilsBundle.js (debug 4.4 glob) reads every input that reaches here identically (see the comment above)
  const names: RegExp[] = [];
  const skips: RegExp[] = [];
  try {
    for (const part of raw.split(/[\s,]+/)) {
      if (!part) continue;
      // G-SEC N1: a run of '*' means exactly one '*' (".*?.*?" == ".*?"); collapse it, and refuse - without
      // compiling - a pattern whose remaining wildcards could make the lazy matcher backtrack for a long time
      const collapsed = part.replace(/\*+/g, '*');
      if ((collapsed.match(/\*/g) ?? []).length > DEBUG_GUARD_MAX_WILDCARDS_PER_PATTERN) return true;
      const p = collapsed.replace(/\*/g, '.*?');
      if (stats) stats.compiled += 1;
      if (p[0] === '-') skips.push(new RegExp('^' + p.slice(1) + '$'));
      else names.push(new RegExp('^' + p + '$'));
    }
  } catch {
    return true;                                                       // a pattern that does not compile: refuse
  }
  const enabled = (ns: string) => {
    if (ns[ns.length - 1] === '*') return true;
    if (skips.some((re) => re.test(ns))) return false;
    return names.some((re) => re.test(ns));
  };
  return PLAYWRIGHT_LOGGING_NAMESPACES.some((ns) => enabled(ns));
}

/** G-SEC N4: the admin read is bounded; a timeout is 'unreadable' (closes / refuses). */
export const ADMIN_READ_TIMEOUT_MS = 5_000;
export function withAdminTimeout(check: AdminCheck, timeoutMs: number = ADMIN_READ_TIMEOUT_MS): AdminCheck {
  return (org, user) => new Promise<boolean | 'unreadable'>((resolve) => {
    const t = setTimeout(() => resolve('unreadable'), timeoutMs);
    if (typeof (t as any).unref === 'function') (t as any).unref();
    check(org, user).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve('unreadable'); });
  });
}

export function mountRemoteLoginGateway(
  server: http.Server, heavySlot?: <T>(fn: () => Promise<T>) => Promise<T>, env: Record<string, string | undefined> = process.env,
): RemoteLoginGateway | null {
  if (!remoteLoginWsEnabled(env)) return null;
  // F9 / G-SEC N3: Playwright protocol logging would write every CDP message - typed text, cookies - to the logs: never
  // mount then (judged with the debug module's own pattern rules; over-refusal is fine)
  if (debugEnablesPlaywrightLogging(env.DEBUG)) {
    console.error('[remote-login] NOT mounted: DEBUG enables Playwright protocol logging (would log typed text and cookies)');
    return null;
  }
  const gateway = createRemoteLoginGateway({
    env,
    stillAllowed: (p) => stillAllowedFor(p),
    hooksFor: (p) => hooksForToken(p),
    startOptions: heavySlot ? { heavySlot } : {},
  });
  server.on('upgrade', gateway.onUpgrade);
  console.info('[remote-login] sign-in endpoint mounted');
  return gateway;
}
