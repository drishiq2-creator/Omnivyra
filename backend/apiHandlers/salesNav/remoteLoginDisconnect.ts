import type { NextApiRequest, NextApiResponse } from 'next';
import { assertTenantAccess, requireTenantAccess } from '../../security/TenantGuard';
import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
import { normalizePermissionRole, Role } from '../../services/rbacService';
import { recordAuditEvent } from '../../services/auditEventService';
import {
  answerKind, boundMember, QUOTA_FUNCTION_RECHECK_MS, realSleep, releaseMemberOwner, rpcFunctionMissing,
} from '../../services/salesNav/store';
import { resolveAuditCompany } from '../../services/salesNav/memberCooldown';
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
 * The binding (which member this user signs in as) is kept: it holds no secret - unless the caller asks to UNLINK:
 *   6. CT 12-08 (a), opt-in body { unlink: true } (literally true), only after 3-5 succeeded: the target's server-login
 *      binding (transport 'rpa', the member read in 4) is removed with ONE conditional DELETE (company, user, 'rpa',
 *      member), audited salesnav_member.unlinked; then the company's ownership of the member is released through the 090
 *      RPC salesnav_release_member_owner - which locks the owner row, and releases it ONLY when no binding of the member
 *      remains in this company (another user's extension binding keeps it: 'in_use'), never another company's row.
 *      Released -> audited salesnav_member.owner_released. The RPC unavailable -> the owner row is kept ('unavailable').
 *      Who may unlink whom is exactly who may disconnect whom (2): the user themselves, or a Company Admin.
 *      The target's usage-grant consents are revoked BEFORE the DELETE (fail closed) and once more AFTER a successful
 *      DELETE (G NB-4: a grant consented in between), see the comments at each step.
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
  /** The database-function caller (default: ownedDbRpc) - the 090 owner release. Tests only. */
  readonly rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<any>;
  /** The delay before re-checking a "function not found" (G NB-3; default a real timer). Tests only. */
  readonly sleep?: (ms: number) => Promise<void>;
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

/**
 * G NB-3 (round 2): is the 080 grants TABLE missing? 'missing' ONLY on a refused answer coded PGRST205 (PostgREST: no
 * such table in its cache) or 42P01 (undefined_table); 'present' when a read answers with rows; anything else
 * (another refusal, a lost answer, a throw, a non-array) -> 'unreadable'. Only 'missing' lets an unlink proceed unrevoked.
 *
 * G round-2 N-2 (why reading through the SAME PostgREST schema cache is acceptable): this table check goes through the
 * same schema cache as the revoke RPC it confirms, so a stale cache could in principle hide both. That is safe here:
 * every writer of salesnav_account_usage_grants is an 080 RPC called through that same PostgREST cache - so if the cache
 * cannot see the table, it cannot see (and therefore no request could have called) the RPCs that write grants either; and
 * a schema cache does not go backwards (once it has loaded 080 it does not "forget" it). So "table missing" here implies
 * no grant could have been written through it - there is nothing an unrevoked unlink could leave usable.
 */
async function grantsTableState(table: (name: string) => any): Promise<'missing' | 'present' | 'unreadable'> {
  let r: unknown;
  try { r = await table('salesnav_account_usage_grants').select('id').limit(1); } catch { return 'unreadable'; }
  const kind = answerKind(r);
  if (kind === 'refused') {
    const code = (r as { error?: { code?: unknown } }).error?.code;
    return code === 'PGRST205' || code === '42P01' ? 'missing' : 'unreadable';
  }
  return kind === 'answered' && Array.isArray((r as { data?: unknown }).data) ? 'present' : 'unreadable';
}

type SessionRow ={ provider_account_id?: unknown; session_state?: unknown; storage_state?: unknown; updated_at?: unknown; bound_by_user_id?: unknown };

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
  // G-SEC S2: a FAILED companies read is never "not a company" - the signal would be keyed null and the worker (which
  // reads by company_id) would never see it. 503, nothing recorded, live_revoke_requested:false.
  const companyForAudit = await resolveAuditCompany(org, table);
  if (companyForAudit === 'unreadable') return res.status(503).json({ error: 'COMPANY_UNREADABLE', live_revoke_requested: false });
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
  const done = { live_revoke_requested: true, stored, ...(revoked > 0 ? { credentials_deleted: true } : {}) };
  if (body.unlink !== true) return res.status(200).json(done);

  // 6. UNLINK (opt-in): the target's server-login binding, then the ownership if nothing else rests on it
  if (!member) return res.status(200).json({ ...done, unlinked: false });
  const audit = deps.audit ?? recordAuditEvent;
  const auditUnlink = (action: string, metadata: Record<string, unknown>) => audit({
    companyId: companyForAudit, actorUserId: caller, actorType: 'user', action,
    resourceType: 'salesnav_member', resourceId: requested, severity: 'warning',
    metadata: { member_id: member, organization_id: org, target_user_id: requested, source: 'salesnav_disconnect', ...metadata },
  });
  // 080 G NB-3 (revoke FIRST, fail closed): the target's consents (usage grants it gave as the account owner) are revoked
  // BEFORE its binding is removed - a refused or lost revoke followed by a re-bind would otherwise revive them.
  //   * the target keeps ANOTHER binding of this member (e.g. the extension) -> its consents still rest on a live
  //     binding: nothing is revoked ('kept_other_binding');
  //   * the revoke RPC is missing -> re-checked once (a stale schema cache); still missing AND the grants table missing
  //     (080 not applied -> no grant can exist) -> proceed ('not_applied', logged); the table there or unreadable -> 503;
  //   * refused otherwise, or the answer is lost -> the binding is NOT removed: 503 UNLINK_NOT_DONE (lost: audited
  //     revoke_unknown - the lost-response rule: it may have revoked; retrying is safe, the revoke only touches
  //     unrevoked rows).
  const revokeGrants = async (): Promise<unknown> => {
    try {
      return await (deps.rpc ?? ownedDbRpc)('revoke_salesnav_usage_grants', {
        p_organization_id: org, p_member_id: member, p_owner_user_id: requested, p_grant_id: null, p_actor: caller, p_reason: 'owner_unlinked',
      });
    } catch { return undefined; }
  };
  let other: unknown;
  try {
    other = await table('salesnav_member_bindings').select('transport')
      .eq('organization_id', org).eq('user_id', requested).eq('member_id', member).neq('transport', 'rpa').limit(1);
  } catch { other = undefined; }
  const otherRows = answerKind(other) === 'answered' ? (other as { data?: unknown }).data : undefined;
  if (!Array.isArray(otherRows)) return res.status(503).json({ ...done, error: 'STORE_UNREADABLE' });
  let grantsRevoked: number | 'kept_other_binding' | 'not_applied';
  const sleep = deps.sleep ?? realSleep;
  if (otherRows.length > 0) {
    grantsRevoked = 'kept_other_binding';
  } else {
    let g = await revokeGrants();
    let gKind = answerKind(g);
    let notApplied = false;
    if (gKind === 'refused' && rpcFunctionMissing(g)) {
      // G NB-3 (round 2): "function not found" may be a STALE PostgREST schema cache while 080 IS applied - believing it
      // would delete the binding with the consents unrevoked. Re-check once after QUOTA_FUNCTION_RECHECK_MS (the quota
      // reserve's rule). "Not applied" only when the retry is STILL missing AND the grants TABLE is missing too
      // (PGRST205 / 42P01: no grant can exist). The table present, or its read failing in any other way -> 503, kept.
      await sleep(QUOTA_FUNCTION_RECHECK_MS);
      g = await revokeGrants();
      gKind = answerKind(g);
      if (gKind === 'refused' && rpcFunctionMissing(g)) {
        const t = await grantsTableState(table);
        if (t !== 'missing') {
          console.warn('[salesnav] unlink: usage-grant revoke function missing but its table is not - binding kept', { organization_id: org, member_id: member, table: t });
          return res.status(503).json({ ...done, error: 'UNLINK_NOT_DONE', grants_revoked: 'unavailable' });
        }
        notApplied = true;
      }
    }
    const gData = (g as { data?: unknown } | undefined)?.data;
    const counted = gKind === 'answered' && typeof gData === 'number' && Number.isInteger(gData) && gData >= 0 ? gData : null;
    if (notApplied) {
      grantsRevoked = 'not_applied';
      console.warn('[salesnav] unlink: usage-grant revoke function and table absent (080 not applied) - no grant can exist', { organization_id: org, member_id: member });
    } else if (gKind === 'refused') {
      console.warn('[salesnav] unlink: usage-grant revoke refused - binding kept', { organization_id: org, member_id: member, target_user_id: requested });
      return res.status(503).json({ ...done, error: 'UNLINK_NOT_DONE', grants_revoked: 'refused' });
    } else if (counted === null) {
      await auditUnlink('salesnav_usage_grant.revoke_unknown', { owner_user_id: requested, reason: 'owner_unlinked' });
      return res.status(503).json({ ...done, error: 'UNLINK_NOT_DONE', grants_revoked: 'unknown' });
    } else {
      grantsRevoked = counted;
      if (counted > 0) await auditUnlink('salesnav_usage_grant.revoked', { owner_user_id: requested, count: counted, reason: 'owner_unlinked' });
    }
  }
  // G N-2: ONE conditional DELETE that RETURNS what it removed. Refused (the database answered) -> 503, nothing removed;
  // no answer -> the outcome is UNKNOWN (audited; never "not done", never "try again"); 0 rows -> nothing was linked
  // (unlinked:false, no audit); >= 1 -> unlinked.
  let del: unknown;
  try {
    del = await table('salesnav_member_bindings').delete()
      .eq('organization_id', org).eq('user_id', requested).eq('transport', 'rpa').eq('member_id', member)
      .select('member_id');
  } catch { del = undefined; }
  const delKind = answerKind(del);
  if (delKind === 'refused') return res.status(503).json({ ...done, error: 'UNLINK_NOT_DONE', grants_revoked: grantsRevoked });
  const removedRows = delKind === 'answered' && Array.isArray((del as { data?: unknown }).data) ? ((del as { data: unknown[] }).data).length : null;
  if (removedRows === null) {
    await auditUnlink('salesnav_member.unlink_unknown', { transport: 'rpa' });
    return res.status(200).json({ ...done, unlinked: 'unknown', grants_revoked: grantsRevoked });
  }
  if (removedRows === 0) return res.status(200).json({ ...done, unlinked: false, grants_revoked: grantsRevoked });
  await auditUnlink('salesnav_member.unlinked', { transport: 'rpa' });
  // G NB-4: a grant the target consented in the window between the first revoke and the DELETE would survive it. Now that
  // the binding is GONE, revoke once more (idempotent: only unrevoked rows). Counted -> added to grants_revoked; refused ->
  // logged; lost -> audited revoke_unknown. Never undone either way: the binding is already deleted, so usable() cannot
  // pass on such a grant. Only when the first revoke ran and counted (not 'not_applied' / 'kept_other_binding').
  // ORPHAN CASE: a DELETE whose response is LOST (unlinked:'unknown' above) gets no second revoke - its outcome is unknown.
  // If it did delete, a window grant may remain unrevoked (still unusable without the binding). The recovery is the N-3
  // Company Admin member release (POST /api/salesnav/members/release) once nothing binds the member, plus a repeated unlink.
  let grantsRecheck: 'refused' | 'unknown' | undefined;
  if (typeof grantsRevoked === 'number') {
    const g2 = await revokeGrants();
    const k2 = answerKind(g2);
    const d2 = (g2 as { data?: unknown } | undefined)?.data;
    if (k2 === 'answered' && typeof d2 === 'number' && Number.isInteger(d2) && d2 >= 0) {
      grantsRevoked += d2;
      if (d2 > 0) await auditUnlink('salesnav_usage_grant.revoked', { owner_user_id: requested, count: d2, reason: 'owner_unlinked', phase: 'after_unlink' });
    } else if (k2 === 'refused') {
      grantsRecheck = 'refused';
      console.warn('[salesnav] unlink: post-delete usage-grant revoke refused', { organization_id: org, member_id: member, target_user_id: requested });
    } else {
      grantsRecheck = 'unknown';
      await auditUnlink('salesnav_usage_grant.revoke_unknown', { owner_user_id: requested, reason: 'owner_unlinked', phase: 'after_unlink' });
    }
  }
  const owner = await releaseMemberOwner(org, member, { table, sleep, ...(deps.rpc ? { rpc: deps.rpc } : {}) });
  if (owner === 'released') {
    await auditUnlink('salesnav_member.owner_released', { reason: 'unlink' });
  } else if (owner === 'unknown') {
    // G N-1 (lost-response rule): the release may have committed - say so and audit it, never claim the claim is kept
    await auditUnlink('salesnav_member.owner_release_unknown', { reason: 'unlink' });
  } else if (owner === 'unavailable') {
    console.warn('[salesnav] unlink: owner release refused', { organization_id: org, member_id: member });
  }
  return res.status(200).json({ ...done, unlinked: true, owner, grants_revoked: grantsRevoked, ...(grantsRecheck ? { grants_recheck: grantsRecheck } : {}) });
}
