import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { ownedDbTable } from '../../db/writeOwner';
import { normalizePermissionRole, Role } from '../../services/rbacService';
import { recordAuditEvent } from '../../services/auditEventService';
import { boundMember } from '../../services/salesNav/store';
import { RPA_LINKEDIN_PLATFORM } from '../../services/rpaWorker/rpaProviderAccountResolver';
import {
  revokeRpaSession, rpaAuditCompanyId, storedEnvelopePurpose, type RpaSessionKey,
} from '../../services/rpaWorker/rpaSessionStore';

/**
 * POST /api/salesnav/remote-login/disconnect?companyId=...  body: { userId?: string }
 *
 * The notice promises "You can disconnect it at any time, and it is then deleted". This route keeps that promise for
 * the Sales Navigator SERVER-BROWSER sign-in. It is NOT behind the sign-in switches: a disconnect must work whatever is
 * switched on or off.
 *
 *   1. caller: a member of the company (requireTenantAccess, NO platform-admin bypass);
 *   2. target user: the caller, or - for a Company Admin only - body.userId (another user, not an admin: 403);
 *   3. LIVE sign-in: always records audit `salesnav_login.revoke_requested` (organization + target user). The worker's
 *      15 s re-check of an open sign-in reads it (remoteLoginWiring.revokeRequestedSince) and closes the WebSocket and
 *      the browser; the session's save step checks it too, so a requested revoke is never followed by a save;
 *   4. STORED session: the target user's server-login member (salesnav_member_bindings transport 'rpa'); the
 *      rpa_sessions row of exactly (this company, linkedin, that member). Only when the row's owner (bound_by_user_id)
 *      is the caller, or the caller is a Company Admin. Only an envelope SEALED for 'salesnav_read' is touched - an
 *      engagement ('rpa_linkedin_action') or unscoped session is never revoked here (409, nothing written);
 *   5. revokeRpaSession: the ciphertext is replaced by a content-free marker, session_state 'revoked', revoked_at set,
 *      encryption_key_id cleared, PROVEN by read-back (credentials_deleted), audited rpa_session.revoked; then
 *      audit salesnav_login.revoked. A run of that member stops at its next page (salesNavReaderSessionPort re-checks the
 *      row before every page) or at its next dispatch (session eligibility: revoked -> auth_expired).
 * The binding (which member this user signs in as) is kept: it holds no secret, and a re-sign-in must be the same member.
 */

export interface RemoteLoginDisconnectDeps {
  readonly requireTenant?: typeof requireTenantAccess;
  readonly table?: (name: string) => any;
  readonly revoke?: typeof revokeRpaSession;
  readonly audit?: typeof recordAuditEvent;
}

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
  const isAdmin = !!tenant.role && normalizePermissionRole(tenant.role) === Role.COMPANY_ADMIN;
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
  const requested = typeof body.userId === 'string' && body.userId.trim() ? body.userId.trim() : caller;
  if (requested !== caller && !isAdmin) return res.status(403).json({ error: 'NOT_ALLOWED' });
  const table = deps.table ?? ownedDbTable;
  const audit = deps.audit ?? recordAuditEvent;
  const companyForAudit = await rpaAuditCompanyId(org).catch(() => null);

  // 3. the live sign-in signal (recorded first: it costs nothing and must not depend on a stored session existing)
  await audit({
    companyId: companyForAudit, actorUserId: caller, actorType: 'user', action: 'salesnav_login.revoke_requested',
    resourceType: 'salesnav_login', resourceId: requested, severity: 'warning',
    metadata: { organization_id: org, target_user_id: requested, source: 'salesnav_disconnect' },
  });

  // 4. the stored session
  const member = await boundMember(org, requested, 'rpa', { table });
  if (member === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE', live_revoke_requested: true });
  if (!member) return res.status(200).json({ live_revoke_requested: true, stored: 'none' });
  let row: Record<string, unknown> | null;
  try {
    const { data, error } = await table('rpa_sessions')
      .select('organization_id, platform, provider_account_id, session_state, storage_state, updated_at, bound_by_user_id')
      .eq('organization_id', org).eq('platform', RPA_LINKEDIN_PLATFORM).eq('provider_account_id', member)
      .maybeSingle();
    if (error) return res.status(503).json({ error: 'STORE_UNREADABLE', live_revoke_requested: true });
    row = (data as Record<string, unknown> | null) ?? null;
  } catch {
    return res.status(503).json({ error: 'STORE_UNREADABLE', live_revoke_requested: true });
  }
  if (!row) return res.status(200).json({ live_revoke_requested: true, stored: 'none' });
  if (row.bound_by_user_id !== caller && !isAdmin) return res.status(403).json({ error: 'NOT_ALLOWED' });
  if (row.session_state === 'revoked') return res.status(200).json({ live_revoke_requested: true, stored: 'already_revoked' });
  const key: RpaSessionKey = { organizationId: org, platform: RPA_LINKEDIN_PLATFORM, providerAccountId: member };
  const purpose = storedEnvelopePurpose(row.storage_state, key);
  if (purpose === 'not_envelope') return res.status(200).json({ live_revoke_requested: true, stored: 'none' });
  if (purpose !== 'salesnav_read') return res.status(409).json({ error: 'NOT_A_SALESNAV_SESSION', live_revoke_requested: true });

  // 5. revoke: wipe -> prove -> audit (fenced on the row version read above)
  const out = await (deps.revoke ?? revokeRpaSession)(
    { ...key, purpose: 'salesnav_read' }, { actorUserId: caller, source: 'salesnav_disconnect', actorIsAdmin: isAdmin },
    { updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null },
  );
  if (out.credentials_deleted !== true) {
    return res.status(503).json({ error: 'NOT_PROVEN_DELETED', reason: out.credentials_reason ?? 'unknown', live_revoke_requested: true });
  }
  await audit({
    companyId: companyForAudit, actorUserId: caller, actorType: 'user', action: 'salesnav_login.revoked',
    resourceType: 'salesnav_login', resourceId: requested, severity: 'warning',
    metadata: { code: 'disconnected', member_id: member, organization_id: org, target_user_id: requested, source: 'salesnav_disconnect' },
  });
  return res.status(200).json({ live_revoke_requested: true, stored: 'revoked', credentials_deleted: true });
}
