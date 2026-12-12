import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
import { normalizePermissionRole, Role } from '../../services/rbacService';
import { recordAuditEvent } from '../../services/auditEventService';
import { answerKind } from '../../services/salesNav/store';
import { canonicalMemberId, type SalesNavGateDecision } from '../../services/salesNav/contract';
import { salesNavAgreementOutcome } from '../../services/salesNav/gate';
import { isAccountKey, memberForAccountKey, storedAccountRef } from '../../services/salesNav/accountKey';
import { resolveAuditCompany } from '../../services/salesNav/memberCooldown';
import { checkRateLimit, type RateLimitConfig } from '../../../lib/auth/rateLimit';

/**
 * SN B3: the Company Admin's account-access routes over the 080 functions (migration 20270316000080; the contract is its
 * header). Nothing here writes a table: every write is one of the 080 SECURITY DEFINER functions, which re-check the
 * membership and the roles in the database.
 *
 *   GET  /api/salesnav/admin/invitations?companyId=   this company's invitations (state derived; the creation time is NOT
 *                                                      read: the 080 NB-2 pin) - at most ACCESS_LIST_LIMIT, truncated flag
 *   POST /api/salesnav/admin/invitations?companyId=   { inviteeUserId, transport: extension|rpa, expiresInHours? 1..168 }
 *                                                      -> create_salesnav_account_invitation; the expiry is computed here
 *                                                      from the server clock; the inviter is the signed-in admin
 *   POST /api/salesnav/admin/invitations/revoke       { invitationId } -> revoke_salesnav_account_invitation, reason
 *                                                      admin_revoked (fixed)
 *   GET  /api/salesnav/admin/grants?companyId=        this company's usage grants; state from the row (revoked /
 *                                                      pending_consent / consented); USABLE only from
 *                                                      salesnav_usage_grant_usable (THE rule; never re-derived here),
 *                                                      called for consented unrevoked grants only (at most
 *                                                      USABLE_CHECK_LIMIT, USABLE_CONCURRENCY at a time; a
 *                                                      non-answer -> null = unknown); plus
 *                                                      `accounts`: the accounts this company holds (073 owner rows)
 *   POST /api/salesnav/admin/grants?companyId=        { accountKey, granteeUserId } -> (CT grant parity: the company's
 *                                                      accepted SN agreement first, as for an invitation) ->
 *                                                      create_salesnav_usage_grant; the granter is the signed-in admin
 *   POST /api/salesnav/admin/grants/revoke            { grantId } -> the grant row's own account (THIS company; none ->
 *                                                      404 GRANT_NOT_FOUND) -> revoke_salesnav_usage_grants with
 *                                                      p_grant_id given and p_owner_user_id NULL (exactly that grant),
 *                                                      reason admin_revoked (fixed); a grant id is REQUIRED
 *
 * Walk gap 4 (CT 2026-12-12): THE LINKEDIN MEMBER ID NEVER LEAVES THE SERVER on these Company Admin routes. Every account
 * in an answer is { accountKey, label } (services/salesNav/accountKey.ts); a grant names its account by key; a raw
 * memberId in a request is 400 ACCOUNT_KEY_REQUIRED. The 080 functions and the audit rows (server side) keep the id.
 *
 * Every route: requireTenantAccess with NO platform-admin bypass (invoked directly, ROUTE-AUTH-001), then the Company
 * Admin role; writes are rate-limited per (company, caller). Actor ids are ALWAYS the signed-in user, never request input.
 * Answers: refused (the database answered with an error) -> 503, nothing claimed; LOST (no answer) -> 200 'unknown' and an
 * audited *_unknown event (the lost-response rule: it may have committed - check again; never "not done", never "try
 * again" as if nothing happened); an answered but unrecognised shape -> 503 UNEXPECTED_ANSWER (never a success).
 */
export const ACCESS_ADMIN_RATE_LIMIT: RateLimitConfig = { keyPrefix: 'salesnav_access_admin', limit: 20, windowSecs: 60, sensitive: true };
export const INVITATION_DEFAULT_HOURS = 72;
export const INVITATION_MAX_HOURS = 168;
export const ACCESS_LIST_LIMIT = 200;
export const USABLE_CHECK_LIMIT = 50;
/** G Q7: at most this many usable() checks in flight at once (the list keeps the read's order). */
export const USABLE_CONCURRENCY = 5;
/** Walk gap 4: how many owned accounts a grant's key is mapped over (far above any real company). */
export const OWNED_LOOKUP_LIMIT = 5000;

/** Walk gap 4: an account for an answer - key + label, never the member id. */
const accountOf = (org: string, raw: unknown): { accountKey: string; label: string } | null =>
  (canonicalMemberId(raw) ? storedAccountRef(org, raw as string) : null);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSPORTS = new Set(['extension', 'rpa']);

export interface AccountAccessDeps {
  readonly requireTenant?: typeof requireTenantAccess;
  readonly table?: (name: string) => any;
  readonly rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<any>;
  readonly audit?: typeof recordAuditEvent;
  readonly rateLimit?: (identifier: string) => Promise<boolean>;
  /** The server clock (ms). Tests only. */
  readonly now?: () => number;
  /** SN P2-B3: the company's SN agreement decision (default: gate.salesNavAgreementDecision). Tests only. */
  readonly agreement?: (organizationId: string) => Promise<SalesNavGateDecision>;
}

const defaultRateLimit = async (identifier: string) => {
  try { return (await checkRateLimit(identifier, ACCESS_ADMIN_RATE_LIMIT)).allowed === true; } catch { return false; }
};

type Ctx = { org: string; caller: string; deps: AccountAccessDeps; body: Record<string, unknown> };

/** Method, tenant guard (no platform bypass), Company Admin role, and (writes) the rate limit. null = already answered. */
async function admit(req: NextApiRequest, res: NextApiResponse, deps: AccountAccessDeps, allowed: readonly string[]): Promise<Ctx | null> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (!allowed.includes(method)) { res.setHeader('Allow', allowed.join(', ')); res.status(405).json({ error: 'METHOD_NOT_ALLOWED' }); return null; }
  const raw = req.query?.companyId ?? req.query?.company_id;
  const companyId = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  // ROUTE-AUTH-001: the primitive is INVOKED directly; deps only for tests
  const tenant = deps.requireTenant
    ? await deps.requireTenant(req, res, companyId, { noPlatformBypass: true })
    : await requireTenantAccess(req, res, companyId, { noPlatformBypass: true });
  if (!tenant) return null;
  if (!tenant.role || normalizePermissionRole(tenant.role) !== Role.COMPANY_ADMIN) { res.status(403).json({ error: 'COMPANY_ADMIN_REQUIRED' }); return null; }
  const org = String(companyId);
  const caller = tenant.userId;
  if (method !== 'GET' && !(await (deps.rateLimit ?? defaultRateLimit)(`${org}:${caller}`))) {
    res.setHeader('Retry-After', String(ACCESS_ADMIN_RATE_LIMIT.windowSecs));
    res.status(429).json({ error: 'RATE_LIMITED' });
    return null;
  }
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
  return { org, caller, deps, body };
}

async function callRpc(ctx: Ctx, fn: string, args: Record<string, unknown>): Promise<unknown> {
  try { return await (ctx.deps.rpc ?? ownedDbRpc)(fn, args); } catch { return undefined; }
}

async function auditFor(ctx: Ctx, action: string, resourceType: string, resourceId: string, metadata: Record<string, unknown>) {
  const table = ctx.deps.table ?? ownedDbTable;
  const company = await resolveAuditCompany(ctx.org, table);
  await (ctx.deps.audit ?? recordAuditEvent)({
    companyId: company === 'unreadable' ? null : company, actorUserId: ctx.caller, actorType: 'user', action,
    resourceType, resourceId, severity: 'warning',
    metadata: { organization_id: ctx.org, source: 'salesnav_access_admin', ...metadata },
  } as never);
}

/** Rows of a list read, or null when it is not an answer (refused, lost, thrown, non-array). */
async function readRows(q: () => PromiseLike<unknown>): Promise<Array<Record<string, unknown>> | null> {
  let r: unknown;
  try { r = await q(); } catch { return null; }
  if (answerKind(r) !== 'answered') return null;
  const data = (r as { data?: unknown }).data;
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : null;
}

/** A non-negative integer count from an answered integer RPC; null otherwise. */
function countOf(r: unknown): number | null {
  if (answerKind(r) !== 'answered') return null;
  const d = (r as { data?: unknown }).data;
  return typeof d === 'number' && Number.isInteger(d) && d >= 0 ? d : null;
}

// ---- invitations ---------------------------------------------------------------------------------------------------

const INVITATION_CODES: Record<string, [number, string]> = {
  invalid_arguments: [400, 'INVITATION_INVALID'],
  expiry_out_of_range: [400, 'EXPIRY_INVALID'],
  company_not_found: [404, 'COMPANY_NOT_FOUND'],
  inviter_not_company_admin: [403, 'COMPANY_ADMIN_REQUIRED'],
  invitee_not_member: [404, 'INVITEE_NOT_MEMBER'],
  invitation_exists: [409, 'INVITATION_EXISTS'],
};

function invitationState(r: Record<string, unknown>, now: number): 'open' | 'expired' | 'redeemed' | 'revoked' {
  if (r.revoked_at) return 'revoked';
  if (r.redeemed_at) return 'redeemed';
  const exp = typeof r.expires_at === 'string' ? Date.parse(r.expires_at) : NaN;
  return Number.isFinite(exp) && exp > now ? 'open' : 'expired';
}

export async function accountAccessInvitationsHandler(req: NextApiRequest, res: NextApiResponse, deps: AccountAccessDeps = {}) {
  const ctx = await admit(req, res, deps, ['GET', 'POST']);
  if (!ctx) return;
  const now = (deps.now ?? Date.now)();
  if ((req.method ?? 'GET').toUpperCase() === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const table = deps.table ?? ownedDbTable;
    const rows = await readRows(() => table('salesnav_account_invitations')
      .select('id, invitee_user_id, transport, expires_at, redeemed_at, redeemed_member_id, revoked_at, revoke_reason')
      .eq('organization_id', ctx.org).order('expires_at', { ascending: false }).limit(ACCESS_LIST_LIMIT + 1));
    if (!rows) return res.status(503).json({ error: 'STORE_UNREADABLE' });
    const invitations = rows.slice(0, ACCESS_LIST_LIMIT).map((r) => ({
      id: r.id, invitee_user_id: r.invitee_user_id, transport: r.transport, expires_at: r.expires_at,
      state: invitationState(r, now), redeemed_account: accountOf(ctx.org, r.redeemed_member_id), revoke_reason: r.revoke_reason ?? null,
    }));
    // walk gap 8 (CT 2026-12-12): the lifetimes the panel shows are these, never its own
    return res.status(200).json({
      invitations, limits: { defaultHours: INVITATION_DEFAULT_HOURS, maxHours: INVITATION_MAX_HOURS },
      ...(rows.length > ACCESS_LIST_LIMIT ? { truncated: true } : {}),
    });
  }
  const { inviteeUserId, transport, expiresInHours } = ctx.body;
  if (typeof inviteeUserId !== 'string' || !UUID.test(inviteeUserId)) return res.status(400).json({ error: 'USER_ID_INVALID' });
  if (typeof transport !== 'string' || !TRANSPORTS.has(transport)) return res.status(400).json({ error: 'TRANSPORT_INVALID' });
  const hours = expiresInHours === undefined ? INVITATION_DEFAULT_HOURS : expiresInHours;
  if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > INVITATION_MAX_HOURS) return res.status(400).json({ error: 'EXPIRY_INVALID' });
  // SN P2-B3 (CT decision E): no invitation to add an account until the company accepted the SN agreement - the route
  // gate's own decision, before the RPC (nothing is written on a refusal)
  const agreement = await salesNavAgreementOutcome(ctx.org, deps.agreement);
  if (agreement === 'unreadable') return res.status(503).json({ error: 'AGREEMENT_UNREADABLE' });
  if (agreement === 'required') return res.status(409).json({ error: 'AGREEMENT_REQUIRED' });
  if (agreement === 'unavailable') return res.status(409).json({ error: 'AGREEMENT_UNAVAILABLE' });
  const r = await callRpc(ctx, 'create_salesnav_account_invitation', {
    p_organization_id: ctx.org, p_invitee_user_id: inviteeUserId, p_invited_by: ctx.caller, p_transport: transport,
    p_expires_at: new Date(now + hours * 3600e3).toISOString(),
  });
  const meta = { invitee_user_id: inviteeUserId, transport };
  const kind = answerKind(r);
  if (kind === 'lost') {
    await auditFor(ctx, 'salesnav_invitation.create_unknown', 'salesnav_invitation', inviteeUserId, meta);
    return res.status(200).json({ outcome: 'unknown' });
  }
  if (kind === 'refused') {
    console.warn('[salesnav] invitation create refused', { organization_id: ctx.org });
    return res.status(503).json({ error: 'INVITATION_UNAVAILABLE' });
  }
  const d = (r as { data?: unknown }).data;
  const row = (Array.isArray(d) && d.length === 1 ? d[0] : d) as { code?: unknown; invitation_id?: unknown } | null;
  const code = row && typeof row === 'object' ? row.code : undefined;
  if (code === 'created' && typeof row?.invitation_id === 'string' && UUID.test(row.invitation_id)) {
    await auditFor(ctx, 'salesnav_invitation.created', 'salesnav_invitation', row.invitation_id, meta);
    return res.status(200).json({ outcome: 'created', invitation_id: row.invitation_id });
  }
  const mapped = typeof code === 'string' ? INVITATION_CODES[code] : undefined;
  if (mapped) return res.status(mapped[0]).json({ error: mapped[1] });
  // G F3: an answered but blank / unrecognised answer may follow a commit: audited unknown, never "nothing changed"
  console.warn('[salesnav] invitation create: unexpected answer', { organization_id: ctx.org });
  await auditFor(ctx, 'salesnav_invitation.create_unknown', 'salesnav_invitation', inviteeUserId, { ...meta, answer: 'unexpected' });
  return res.status(503).json({ error: 'UNEXPECTED_ANSWER' });
}

export async function accountAccessInvitationRevokeHandler(req: NextApiRequest, res: NextApiResponse, deps: AccountAccessDeps = {}) {
  const ctx = await admit(req, res, deps, ['POST']);
  if (!ctx) return;
  const id = ctx.body.invitationId;
  if (typeof id !== 'string' || !UUID.test(id)) return res.status(400).json({ error: 'INVITATION_ID_INVALID' });
  const r = await callRpc(ctx, 'revoke_salesnav_account_invitation', { p_organization_id: ctx.org, p_invitation_id: id, p_actor: ctx.caller, p_reason: 'admin_revoked' });
  const kind = answerKind(r);
  if (kind === 'lost') {
    await auditFor(ctx, 'salesnav_invitation.revoke_unknown', 'salesnav_invitation', id, { reason: 'admin_revoked' });
    return res.status(200).json({ revoked: 'unknown' });
  }
  if (kind === 'refused') {
    console.warn('[salesnav] invitation revoke refused', { organization_id: ctx.org });
    return res.status(503).json({ error: 'REVOKE_UNAVAILABLE' });
  }
  const n = countOf(r);
  if (n === null) {
    // G F3: ANSWERED but not a count (blank / unrecognised) - it may have committed: unknown, never "nothing changed"
    await auditFor(ctx, 'salesnav_invitation.revoke_unknown', 'salesnav_invitation', id, { reason: 'admin_revoked', answer: 'unexpected' });
    return res.status(503).json({ error: 'UNEXPECTED_ANSWER' });
  }
  if (n > 0) await auditFor(ctx, 'salesnav_invitation.revoked', 'salesnav_invitation', id, { reason: 'admin_revoked' });
  return res.status(200).json({ revoked: n });
}

// ---- usage grants --------------------------------------------------------------------------------------------------

const GRANT_CODES: Record<string, [number, Record<string, string>]> = {
  invalid_arguments: [400, { error: 'GRANT_INVALID' }],
  granter_not_company_admin: [403, { error: 'COMPANY_ADMIN_REQUIRED' }],
  grantee_not_member: [404, { error: 'GRANTEE_NOT_MEMBER' }],
  member_not_owned: [404, { error: 'MEMBER_NOT_OWNED' }],
  grant_exists: [409, { error: 'GRANT_EXISTS', hint: 'revoke_existing_grant_first' }],
};

export async function accountAccessGrantsHandler(req: NextApiRequest, res: NextApiResponse, deps: AccountAccessDeps = {}) {
  const ctx = await admit(req, res, deps, ['GET', 'POST']);
  if (!ctx) return;
  if ((req.method ?? 'GET').toUpperCase() === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const table = deps.table ?? ownedDbTable;
    // A DISPLAY read for the admin (who holds which grant, consented or not). Usability is NOT derived from these
    // columns: it is asked of salesnav_usage_grant_usable below (080: THE rule).
    const rows = await readRows(() => table('salesnav_account_usage_grants')
      .select('id, member_id, grantee_user_id, granted_at, owner_user_id, owner_consented_at, revoked_at, revoke_reason')
      .eq('organization_id', ctx.org).order('granted_at', { ascending: false }).limit(ACCESS_LIST_LIMIT + 1));
    if (!rows) return res.status(503).json({ error: 'STORE_UNREADABLE' });
    const listed = rows.slice(0, ACCESS_LIST_LIMIT).map((r) => ({
      r, state: r.revoked_at ? 'revoked' : r.owner_consented_at ? 'consented' : 'pending_consent',
    }));
    // G Q7: at most USABLE_CHECK_LIMIT checks (the first consented grants in the read's order; beyond -> null =
    // "couldn't check", never guessed), run USABLE_CONCURRENCY at a time
    const toCheck = listed.filter((x) => x.state === 'consented').slice(0, USABLE_CHECK_LIMIT);
    const usableOf = new Map<Record<string, unknown>, boolean | null>();
    let next = 0;
    const worker = async () => {
      while (next < toCheck.length) {
        const { r } = toCheck[next];
        next += 1;
        const u = await callRpc(ctx, 'salesnav_usage_grant_usable', { p_organization_id: ctx.org, p_member_id: r.member_id, p_grantee_user_id: r.grantee_user_id });
        const d = answerKind(u) === 'answered' ? (u as { data?: unknown }).data : undefined;
        usableOf.set(r, typeof d === 'boolean' ? d : null);
      }
    };
    await Promise.all(Array.from({ length: Math.min(USABLE_CONCURRENCY, toCheck.length) }, worker));
    const grants = listed.map(({ r, state }) => ({
      id: r.id, ...(accountOf(ctx.org, r.member_id) ?? { accountKey: null, label: 'A LinkedIn account' }),
      grantee_user_id: r.grantee_user_id, granted_at: r.granted_at,
      owner_user_id: r.owner_user_id ?? null, state,
      usable: state === 'consented' ? (usableOf.has(r) ? usableOf.get(r)! : null) : false,
      revoke_reason: r.revoke_reason ?? null,
    }));
    // the accounts THIS company holds (the 073 owner rows, as key + label), for the grant form; a failed read is never
    // "no accounts"
    const owned = await readRows(() => table('salesnav_member_owner').select('member_id')
      .eq('organization_id', ctx.org).order('member_id', { ascending: true }).limit(ACCESS_LIST_LIMIT + 1));
    if (!owned) return res.status(503).json({ error: 'STORE_UNREADABLE' });
    const accounts = owned.slice(0, ACCESS_LIST_LIMIT).map((r) => accountOf(ctx.org, r.member_id)).filter((a): a is { accountKey: string; label: string } => !!a);
    return res.status(200).json({
      grants, accounts,
      ...(rows.length > ACCESS_LIST_LIMIT ? { truncated: true } : {}),
      ...(owned.length > ACCESS_LIST_LIMIT ? { accounts_truncated: true } : {}),
    });
  }
  // walk gap 4: the account by its opaque key; never a raw member id
  if (ctx.body.memberId !== undefined || !isAccountKey(ctx.body.accountKey)) return res.status(400).json({ error: 'ACCOUNT_KEY_REQUIRED' });
  const grantee = ctx.body.granteeUserId;
  if (typeof grantee !== 'string' || !UUID.test(grantee)) return res.status(400).json({ error: 'USER_ID_INVALID' });
  // CT grant parity (2026-12-12): a usage grant adds an account's use, so it needs the company's accepted SN agreement -
  // the invitation's own check and codes, before any write
  const agreement = await salesNavAgreementOutcome(ctx.org, deps.agreement);
  if (agreement === 'unreadable') return res.status(503).json({ error: 'AGREEMENT_UNREADABLE' });
  if (agreement === 'required') return res.status(409).json({ error: 'AGREEMENT_REQUIRED' });
  if (agreement === 'unavailable') return res.status(409).json({ error: 'AGREEMENT_UNAVAILABLE' });
  const table = deps.table ?? ownedDbTable;
  const ownedRows = await readRows(() => table('salesnav_member_owner').select('member_id')
    .eq('organization_id', ctx.org).order('member_id', { ascending: true }).limit(OWNED_LOOKUP_LIMIT + 1));
  // G F9: more rows than the limit = a partial list, which cannot say "not owned" -> unreadable
  if (!ownedRows || ownedRows.length > OWNED_LOOKUP_LIMIT) return res.status(503).json({ error: 'STORE_UNREADABLE' });
  const member = memberForAccountKey(ctx.org, ctx.body.accountKey, ownedRows.map((o) => o.member_id));
  if (!member) return res.status(404).json({ error: 'MEMBER_NOT_OWNED' });
  const r = await callRpc(ctx, 'create_salesnav_usage_grant', { p_organization_id: ctx.org, p_member_id: member, p_grantee_user_id: grantee, p_granted_by: ctx.caller });
  const meta = { member_id: member, grantee_user_id: grantee };
  const kind = answerKind(r);
  if (kind === 'lost') {
    await auditFor(ctx, 'salesnav_usage_grant.create_unknown', 'salesnav_usage_grant', member, meta);
    return res.status(200).json({ outcome: 'unknown' });
  }
  if (kind === 'refused') {
    console.warn('[salesnav] usage grant create refused', { organization_id: ctx.org });
    return res.status(503).json({ error: 'GRANT_UNAVAILABLE' });
  }
  const code = (r as { data?: unknown }).data;
  if (code === 'created') {
    await auditFor(ctx, 'salesnav_usage_grant.created', 'salesnav_usage_grant', member, meta);
    return res.status(200).json({ outcome: 'created' });
  }
  const mapped = typeof code === 'string' ? GRANT_CODES[code] : undefined;
  if (mapped) return res.status(mapped[0]).json(mapped[1]);
  // G F3: an answered but blank / unrecognised answer may follow a commit: audited unknown, never "nothing changed"
  console.warn('[salesnav] usage grant create: unexpected answer', { organization_id: ctx.org });
  await auditFor(ctx, 'salesnav_usage_grant.create_unknown', 'salesnav_usage_grant', member, { ...meta, answer: 'unexpected' });
  return res.status(503).json({ error: 'UNEXPECTED_ANSWER' });
}

export async function accountAccessGrantRevokeHandler(req: NextApiRequest, res: NextApiResponse, deps: AccountAccessDeps = {}) {
  const ctx = await admit(req, res, deps, ['POST']);
  if (!ctx) return;
  // walk gap 4: the grant id alone - its account is the grant row's own, in THIS company; never a raw member id
  if (ctx.body.memberId !== undefined) return res.status(400).json({ error: 'ACCOUNT_KEY_REQUIRED' });
  const grantId = ctx.body.grantId;
  if (typeof grantId !== 'string' || !UUID.test(grantId)) return res.status(400).json({ error: 'GRANT_ID_INVALID' });
  const table = deps.table ?? ownedDbTable;
  const grantRows = await readRows(() => table('salesnav_account_usage_grants').select('member_id')
    .eq('organization_id', ctx.org).eq('id', grantId).limit(1));
  if (!grantRows) return res.status(503).json({ error: 'STORE_UNREADABLE' });
  // G F8: the id AS STORED (the RPC matches its own row); only no row is "not found"
  const storedMember = grantRows[0]?.member_id;
  const member = typeof storedMember === 'string' && storedMember.trim() ? storedMember : null;
  if (!member) return res.status(404).json({ error: 'GRANT_NOT_FOUND' });
  const r = await callRpc(ctx, 'revoke_salesnav_usage_grants', {
    p_organization_id: ctx.org, p_member_id: member, p_owner_user_id: null, p_grant_id: grantId, p_actor: ctx.caller, p_reason: 'admin_revoked',
  });
  const kind = answerKind(r);
  if (kind === 'lost') {
    await auditFor(ctx, 'salesnav_usage_grant.revoke_unknown', 'salesnav_usage_grant', grantId, { member_id: member, reason: 'admin_revoked' });
    return res.status(200).json({ revoked: 'unknown' });
  }
  if (kind === 'refused') {
    console.warn('[salesnav] usage grant revoke refused', { organization_id: ctx.org });
    return res.status(503).json({ error: 'REVOKE_UNAVAILABLE' });
  }
  const n = countOf(r);
  if (n === null) {
    // G F3: ANSWERED but not a count (blank / unrecognised) - it may have committed: unknown, never "nothing changed"
    await auditFor(ctx, 'salesnav_usage_grant.revoke_unknown', 'salesnav_usage_grant', grantId, { member_id: member, reason: 'admin_revoked', answer: 'unexpected' });
    return res.status(503).json({ error: 'UNEXPECTED_ANSWER' });
  }
  if (n > 0) await auditFor(ctx, 'salesnav_usage_grant.revoked', 'salesnav_usage_grant', grantId, { member_id: member, reason: 'admin_revoked', count: n });
  return res.status(200).json({ revoked: n });
}
