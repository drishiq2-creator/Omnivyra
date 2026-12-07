import type http from 'http';
import { createRemoteLoginGateway, remoteLoginWsEnabled, type RemoteLoginGateway } from './remoteLoginGateway';
import { salesNavRouteGate } from '../services/salesNav/gate';
import type { RemoteLoginAuditEvent, RemoteLoginHooks } from '../services/browserSecurity/remoteLoginSession';
import { recordAuditEvent } from '../services/auditEventService';
import { ownedDbTable } from '../db/writeOwner';
import { rpaAuditCompanyId } from '../services/rpaWorker/rpaSessionStore';
import type { RemoteLoginTokenPayload } from '../services/rpaWorker/rpaAuthTokens';
import { activeExtensionBinding, bindServerLoginMember, checkServerLoginMember } from '../services/salesNav/memberBinding';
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
/**
 * C7: the member read from LinkedIn's server bytes must agree with the user's existing binding (extension or an
 * earlier server login) BEFORE anything is saved; after the session is sealed it is bound (transport 'rpa').
 */
export function hooksForToken(p: RemoteLoginTokenPayload, store: SalesNavStoreDeps = {}): RemoteLoginHooks {
  return {
    audit: loginAuditHook(p),
    beforeSave: async (member) => {
      // a disconnect requested since this sign-in was minted wins over the save (never save after a revoke request)
      const revoked = await revokeRequestedSince(p, store.table);
      if (revoked !== false) return { ok: false, code: revoked === true ? 'revoke_requested' : 'revoke_state_unreadable' };
      return checkServerLoginMember(p.organization_id, p.user_id, member, activeExtensionBinding, store);
    },
    afterSave: async (member) => {
      const r = await bindServerLoginMember({ organizationId: p.organization_id, initiatedBy: p.user_id }, member, store);
      if (r.bound !== true) console.warn('[remote-login] binding not recorded', { code: (r as { reason?: string }).reason ?? 'unknown' });
    },
  };
}

/**
 * Disconnect (cross-process): has the web route (remoteLoginDisconnect) recorded salesnav_login.revoke_requested for this
 * company + user since this sign-in's token was minted? Read from audit_events (no new table): true / false /
 * 'unreadable' (the caller fails closed: an open sign-in is closed, a save is refused).
 */
export async function revokeRequestedSince(
  p: Pick<RemoteLoginTokenPayload, 'organization_id' | 'user_id' | 'issued_at'>, table?: (name: string) => any,
): Promise<boolean | 'unreadable'> {
  try {
    const since = new Date(Number(p.issued_at) - 1_000).toISOString();
    const { data, error } = await (table ?? ownedDbTable)('audit_events')
      .select('metadata, created_at')
      .eq('action', 'salesnav_login.revoke_requested')
      .eq('resource_id', p.user_id)
      .gte('created_at', since)
      .limit(50);
    if (error || !Array.isArray(data)) return 'unreadable';
    return (data as Array<{ metadata?: { organization_id?: unknown } }>).some((r) => r?.metadata?.organization_id === p.organization_id);
  } catch {
    return 'unreadable';
  }
}

/** The 15 s re-check of an open sign-in: the RPA gate still open AND no disconnect requested since it started. */
export async function stillAllowedFor(
  p: RemoteLoginTokenPayload,
  deps: { gate?: typeof salesNavRouteGate; table?: (name: string) => any } = {},
): Promise<boolean> {
  if ((await revokeRequestedSince(p, deps.table)) !== false) return false;
  return (await (deps.gate ?? salesNavRouteGate)({ organizationId: p.organization_id, initiatedBy: p.user_id }, 'rpa')).allowed === true;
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

export function mountRemoteLoginGateway(
  server: http.Server, heavySlot?: <T>(fn: () => Promise<T>) => Promise<T>, env: Record<string, string | undefined> = process.env,
): RemoteLoginGateway | null {
  if (!remoteLoginWsEnabled(env)) return null;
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
