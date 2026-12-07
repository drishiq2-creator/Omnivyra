import type { NextApiRequest, NextApiResponse } from 'next';
import { assertTenantAccess, requireTenantAccess } from '../../security/TenantGuard';
import { ownedDbTable } from '../../db/writeOwner';
import { normalizePermissionRole, Role } from '../../services/rbacService';
import { recordAuditEvent } from '../../services/auditEventService';
import { boundMember } from '../../services/salesNav/store';
import { checkRateLimit, type RateLimitConfig } from '../../../lib/auth/rateLimit';
import { RPA_LINKEDIN_PLATFORM } from '../../services/rpaWorker/rpaProviderAccountResolver';
import {
  revokeRpaSession, storedEnvelopePurpose, type RpaSessionKey,
} from '../../services/rpaWorker/rpaSessionStore';

/**
 * POST /api/salesnav/remote-login/disconnect?companyId=...  body: { userId?: <uuid> }
 *
 * The notice promises "You can disconnect it at any time, and it is then deleted". This route keeps that promise for
 * the Sales Navigator SERVER-BROWSER sign-in. It is NOT behind the sign-in switches: a disconnect must work whatever is
 * switched on or off.
 *
 *   1. caller: a member of the company (requireTenantAccess, NO platform-admin bypass); rate-limited per (company,
 *      caller) (F8);
 *   2. target user: the caller, or - for a Company Admin only - body.userId (a UUID, F8) that is an active member of
 *      THIS company or holds a server-login binding here (F7); anyone else: 403 / 404, nothing written;
 *   G-SEC B1: the live-revoke signal (3) is inserted BEFORE any rpa_sessions row is read (4) - a sign-in saving in
 *   between is either seen by the scan or sees the signal in its own after-save re-check;
 *   3. LIVE sign-in: the signal `salesnav_login.revoke_requested` is INSERTED directly into audit_events and its error is
 *      checked (F6): when it cannot be recorded the answer is 503 live_revoke_requested:false (never a 200). The worker's
 *      15 s re-check reads it by company_id + created_at and closes the WebSocket and the browser; the save steps check
 *      it before AND after the save, so a requested revoke is never followed by a usable session;
 *   4. STORED sessions: the target's server-login member (binding transport 'rpa') AND every ACTIVE rpa_sessions row
 *      in this company the target bound since (F4: a sign-in that saved but has not bound yet) - only rows SEALED for
 *      'salesnav_read'. The binding member's row sealed for anything else (engagement / unscoped) is 409, untouched;
 *      such rows found by the scan are skipped. Only the row's owner (bound_by_user_id) or a Company Admin revokes;
 *   5. revokeRpaSession: ciphertext replaced by a content-free marker, session_state 'revoked', revoked_at set, key id
 *      cleared, PROVEN by read-back, audited rpa_session.revoked; then audit salesnav_login.revoked. A run of that
 *      member stops at its next page (salesNavReaderSessionPort) or its next dispatch (eligibility: revoked).
 * The binding (which member this user signs in as) is kept: it holds no secret (operator unbind: release notes).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DISCONNECT_RATE_LIMIT: RateLimitConfig = { keyPrefix: 'salesnav_disconnect', limit: 10, windowSecs: 60, sensitive: true };

export interface RemoteLoginDisconnectDeps {
  readonly requireTenant?: typeof requireTenantAccess;
  readonly table?: (name: string) => any;
  readonly revoke?: typeof revokeRpaSession;
  readonly audit?: typeof recordAuditEvent;
  /** Is the user an ACTIVE member of the company? (default: assertTenantAccess, no super-admin bypass) */
  readonly isMember?: (organizationId: string, userId: string) => Promise<boolean | 'unreadable'>;
  /** Per (company, caller) limit (default: lib/auth/rateLimit, sensitive). */
  readonly rateLimit?: (identifier: string) => Promise<boolean>;
}

const defaultIsMember = async (organizationId: string, userId: string): Promise<boolean | 'unreadable'> => {
  try {
    const r = await assertTenantAccess({ userId, organizationId, consultPlatformSuperAdmin: false });
    if (r.ok === true) return r.access.bypass !== true;
    return r.reason === 'TENANT_LOOKUP_ERROR' ? 'unreadable' : false;
  } catch { return 'unreadable'; }
};
const defaultRateLimit = async (identifier: string) => {
  try { return (await checkRateLimit(identifier, DISCONNECT_RATE_LIMIT)).allowed === true; } catch { return false; }
};

type SessionRow = { provider_account_id?: unknown; session_state?: unknown; storage_state?: unknown; updated_at?: unknown; bound_by_user_id?: unknown };

export async function remoteLoginDisconnectHandler(req: NextApiRequest, res: NextApiResponse, deps: RemoteLoginDisconnectDeps = {}) {
  if ((req.method ?? 'GET').toUpperCase() !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' }); }
  const raw = req.query?.companyId ?? req.query?.company_id;
  const companyId = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  // ROUTE-AUTH-001: the primitive is INVOKED directly; deps only for tests
  const tenant = deps.requireTenant
    ? await deps.requireTenant(req, res, companyId, { noPlatformBypass: true })
    : await requireTenantAccess(req, res, companyId, { noPlatformBypass: true });
  if (!tenant) return;
  const org = String(companyId);
  const caller = tenant.userId;
  if (!(await (deps.rateLimit ?? defaultRateLimit)(`${org}:${caller}`))) {
    res.setHeader('Retry-After', String(DISCONNECT_RATE_LIMIT.windowSecs));
    return res.status(429).json({ error: 'RATE_LIMITED' });
  }
  const isAdmin = !!tenant.role && normalizePermissionRole(tenant.role) === Role.COMPANY_ADMIN;
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
  let requested = caller;
  if (body.userId !== undefined && body.userId !== null && body.userId !== caller) {
    if (!isAdmin) return res.status(403).json({ error: 'NOT_ALLOWED' });
    if (typeof body.userId !== 'string' || !UUID.test(body.userId)) return res.status(400).json({ error: 'USER_ID_INVALID' });
    requested = body.userId;
  }
  const table = deps.table ?? ownedDbTable;
  const key = (member: string): RpaSessionKey => ({ organizationId: org, platform: RPA_LINKEDIN_PLATFORM, providerAccountId: member });

  // F7: an admin's target must belong here - an active member, or the holder of a server-login binding here. Judged
  // WITHOUT reading rpa_sessions (G-SEC B1: no session snapshot may precede the live-revoke signal).
  if (requested !== caller) {
    const m = await (deps.isMember ?? defaultIsMember)(org, requested);
    if (m === 'unreadable') return res.status(503).json({ error: 'MEMBERSHIP_UNREADABLE', live_revoke_requested: false });
    if (m !== true) {
      const b = await boundMember(org, requested, 'rpa', { table });
      if (b === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE', live_revoke_requested: false });
      if (!b) return res.status(404).json({ error: 'TARGET_NOT_MEMBER' });
    }
  }

  // 3. G-SEC B1: the live-revoke signal is INSERTED FIRST - a checked write (F6) - so a worker save that lands after this
  //    point sees it (beforeSave / afterSave) and a save that landed before it is found by the scan below
  const companyForAudit = await companyRow(org, table);
  let signalled = false;
  try {
    const { error } = await table('audit_events').insert({
      company_id: companyForAudit, actor_user_id: caller, actor_type: 'user', action: 'salesnav_login.revoke_requested',
      resource_type: 'salesnav_login', resource_id: requested, severity: 'warning',
      metadata: { organization_id: org, target_user_id: requested, source: 'salesnav_disconnect' },
    });
    signalled = !error;
  } catch { signalled = false; }

  // 4. the stored rows - read AFTER the signal: the target's server-login member, and every ACTIVE row the target bound
  //    here (F4: a sign-in that saved but has not bound yet)
  const member = await boundMember(org, requested, 'rpa', { table });
  if (member === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE', live_revoke_requested: signalled });
  let rows: SessionRow[];
  try {
    const { data, error } = await table('rpa_sessions')
      .select('provider_account_id, session_state, storage_state, updated_at, bound_by_user_id')
      .eq('organization_id', org).eq('platform', RPA_LINKEDIN_PLATFORM).eq('bound_by_user_id', requested).eq('session_state', 'active')
      .limit(50);
    if (error || !Array.isArray(data)) return res.status(503).json({ error: 'STORE_UNREADABLE', live_revoke_requested: signalled });
    rows = data as SessionRow[];
    if (member && !rows.some((r) => r.provider_account_id === member)) {
      const one = await table('rpa_sessions').select('provider_account_id, session_state, storage_state, updated_at, bound_by_user_id')
        .eq('organization_id', org).eq('platform', RPA_LINKEDIN_PLATFORM).eq('provider_account_id', member).limit(1);
      if (one.error || !Array.isArray(one.data)) return res.status(503).json({ error: 'STORE_UNREADABLE', live_revoke_requested: signalled });
      rows = [...(one.data as SessionRow[]), ...rows];
    }
  } catch {
    return res.status(503).json({ error: 'STORE_UNREADABLE', live_revoke_requested: signalled });
  }
  // owner or Company Admin, for every row this call would touch
  for (const r of rows) if (r.bound_by_user_id !== caller && !isAdmin) return res.status(403).json({ error: 'NOT_ALLOWED', live_revoke_requested: signalled });

  // 5. revoke every salesnav_read row in scope
  let revoked = 0;
  let notProven: string | null = null;
  for (const r of rows) {
    const m = typeof r.provider_account_id === 'string' ? r.provider_account_id : null;
    if (!m || r.session_state !== 'active') continue;
    const purpose = storedEnvelopePurpose(r.storage_state, key(m));
    if (purpose !== 'salesnav_read') {
      if (m === member) return res.status(409).json({ error: 'NOT_A_SALESNAV_SESSION', live_revoke_requested: signalled });
      continue;                                                       // the scan never touches another purpose
    }
    const out = await (deps.revoke ?? revokeRpaSession)(
      { ...key(m), purpose: 'salesnav_read' }, { actorUserId: caller, source: 'salesnav_disconnect', actorIsAdmin: isAdmin },
      { updatedAt: typeof r.updated_at === 'string' ? r.updated_at : null },
    );
    if (out.credentials_deleted !== true) { notProven = out.credentials_reason ?? 'unknown'; continue; }
    revoked += 1;
    await (deps.audit ?? recordAuditEvent)({
      companyId: companyForAudit, actorUserId: caller, actorType: 'user', action: 'salesnav_login.revoked',
      resourceType: 'salesnav_login', resourceId: requested, severity: 'warning',
      metadata: { code: 'disconnected', member_id: m, organization_id: org, target_user_id: requested, source: 'salesnav_disconnect' },
    });
  }
  const stored = revoked > 0 ? 'revoked' : member && rows.some((r) => r.provider_account_id === member && r.session_state === 'revoked') ? 'already_revoked' : 'none';
  if (notProven) return res.status(503).json({ error: 'NOT_PROVEN_DELETED', reason: notProven, live_revoke_requested: signalled, stored });
  if (!signalled) return res.status(503).json({ error: 'REVOKE_SIGNAL_NOT_RECORDED', live_revoke_requested: false, stored });
  return res.status(200).json({ live_revoke_requested: true, stored, ...(revoked > 0 ? { credentials_deleted: true } : {}) });
}

/** The audit company id (the FK target) read through the route's own table: the org when it is a companies row. */
async function companyRow(org: string, table: (name: string) => any): Promise<string | null> {
  try {
    const { data, error } = await table('companies').select('id').eq('id', org).limit(1);
    const row = Array.isArray(data) ? (data[0] as { id?: unknown } | undefined) : undefined;
    return !error && row && row.id === org ? org : null;
  } catch { return null; }
}
