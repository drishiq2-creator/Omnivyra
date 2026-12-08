import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { ownedDbTable } from '../../db/writeOwner';
import { normalizePermissionRole, Role } from '../../services/rbacService';
import { recordAuditEvent } from '../../services/auditEventService';
import { answerKind, releaseMemberOwner } from '../../services/salesNav/store';
import { canonicalMemberId } from '../../services/salesNav/contract';
import { resolveAuditCompany } from '../../services/salesNav/memberCooldown';
import { checkRateLimit, type RateLimitConfig } from '../../../lib/auth/rateLimit';

/**
 * POST /api/salesnav/members/release?companyId=...  body: { memberId: <canonical LinkedIn member id> }
 *
 * G N-3 (SN C 3702dbc4e, decided by CT 2026-12-08): a Company Admin releases THIS company's ownership of a LinkedIn
 * member that no longer has any binding in the company - the case a user-scoped disconnect cannot name (an abandoned or
 * undone sign-in left the owner row behind, so no other company can ever connect that account).
 *
 *   1. caller: a member of the company (requireTenantAccess, NO platform-admin bypass) AND its Company Admin; rate-limited
 *      per (company, caller);
 *   2. the member id is canonical (else 400) - it names an account, never a user;
 *   3. the release is ONLY the 090 RPC salesnav_release_member_owner: it locks the owner row, refuses another company's
 *      row, and releases only when no binding of the member remains in this company. Nothing here deletes anything.
 *   4. answers: released -> 200 + audit salesnav_member.owner_released (reason admin_release); in_use -> 409 (unlink the
 *      bindings first); absent / other_company -> 404 MEMBER_NOT_OWNED (another company's ownership is never revealed);
 *      refused -> 503 (logged); no answer -> 200 owner:'unknown' + audit salesnav_member.owner_release_unknown (G N-1
 *      lost-response rule: it may have committed - say so, never "kept").
 */
export const MEMBER_RELEASE_RATE_LIMIT: RateLimitConfig = { keyPrefix: 'salesnav_member_release', limit: 10, windowSecs: 60, sensitive: true };

export interface MemberOwnerReleaseDeps {
  readonly requireTenant?: typeof requireTenantAccess;
  readonly table?: (name: string) => any;
  readonly rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<any>;
  readonly audit?: typeof recordAuditEvent;
  readonly rateLimit?: (identifier: string) => Promise<boolean>;
  /** The delay before re-checking a "function not found" (G NB-3; default a real timer). Tests only. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultRateLimit = async (identifier: string) => {
  try { return (await checkRateLimit(identifier, MEMBER_RELEASE_RATE_LIMIT)).allowed === true; } catch { return false; }
};

export async function memberOwnerReleaseHandler(req: NextApiRequest, res: NextApiResponse, deps: MemberOwnerReleaseDeps = {}) {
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
    res.setHeader('Retry-After', String(MEMBER_RELEASE_RATE_LIMIT.windowSecs));
    return res.status(429).json({ error: 'RATE_LIMITED' });
  }
  if (!tenant.role || normalizePermissionRole(tenant.role) !== Role.COMPANY_ADMIN) return res.status(403).json({ error: 'COMPANY_ADMIN_REQUIRED' });
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
  const member = canonicalMemberId(body.memberId);
  if (!member) return res.status(400).json({ error: 'MEMBER_ID_INVALID' });

  const table = deps.table ?? ownedDbTable;
  const companyForAudit = await resolveAuditCompany(org, table);
  if (companyForAudit === 'unreadable') return res.status(503).json({ error: 'COMPANY_UNREADABLE' });
  const audit = deps.audit ?? recordAuditEvent;
  const auditRelease = (action: string) => audit({
    companyId: companyForAudit, actorUserId: caller, actorType: 'user', action,
    resourceType: 'salesnav_member', resourceId: member, severity: 'warning',
    metadata: { member_id: member, organization_id: org, reason: 'admin_release', source: 'salesnav_member_release' },
  });

  const owner = await releaseMemberOwner(org, member, { table, ...(deps.rpc ? { rpc: deps.rpc } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) });
  if (owner === 'released') { await auditRelease('salesnav_member.owner_released'); return res.status(200).json({ owner }); }
  if (owner === 'in_use') return res.status(409).json({ error: 'MEMBER_STILL_BOUND', owner });
  if (owner === 'absent' || owner === 'other_company') return res.status(404).json({ error: 'MEMBER_NOT_OWNED' });
  if (owner === 'unknown') { await auditRelease('salesnav_member.owner_release_unknown'); return res.status(200).json({ owner }); }
  console.warn('[salesnav] member release refused', { organization_id: org, member_id: member });
  return res.status(503).json({ error: 'RELEASE_UNAVAILABLE', owner });
}

/**
 * GET /api/salesnav/members/unbound?companyId=...  (owner brief §3: the settings page's member-release control)
 *
 * The LinkedIn members THIS company owns (salesnav_member_owner) that have NO salesnav_member_bindings row in this company
 * - the ones the Company Admin may release with the POST above. Company Admin only (requireTenantAccess, NO platform-admin
 * bypass, invoked directly; then the role); both reads are scoped to organization_id = this company. Answers member ids
 * ONLY ({ members: string[] }, sorted; truncated:true past UNBOUND_OWNER_LIMIT owner rows). Any read that is not an answer
 * (refused, lost, thrown, non-array) -> 503 STORE_UNREADABLE, never an empty list. A binding read that fills its limit
 * cannot prove "no binding" -> 503 too. The POST re-checks everything in the database (090), so a stale list is harmless.
 */
export const UNBOUND_OWNER_LIMIT = 200;
const UNBOUND_BINDING_LIMIT = 1000;

export interface MemberOwnerUnboundDeps {
  readonly requireTenant?: typeof requireTenantAccess;
  readonly table?: (name: string) => any;
}

async function readRows(q: () => PromiseLike<unknown>): Promise<Array<Record<string, unknown>> | null> {
  let r: unknown;
  try { r = await q(); } catch { return null; }
  if (answerKind(r) !== 'answered') return null;
  const data = (r as { data?: unknown }).data;
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : null;
}

export async function memberOwnerUnboundHandler(req: NextApiRequest, res: NextApiResponse, deps: MemberOwnerUnboundDeps = {}) {
  if ((req.method ?? 'GET').toUpperCase() !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' }); }
  const raw = req.query?.companyId ?? req.query?.company_id;
  const companyId = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  // ROUTE-AUTH-001: the primitive is INVOKED directly; deps only for tests
  const tenant = deps.requireTenant
    ? await deps.requireTenant(req, res, companyId, { noPlatformBypass: true })
    : await requireTenantAccess(req, res, companyId, { noPlatformBypass: true });
  if (!tenant) return;
  if (!tenant.role || normalizePermissionRole(tenant.role) !== Role.COMPANY_ADMIN) return res.status(403).json({ error: 'COMPANY_ADMIN_REQUIRED' });
  const org = String(companyId);
  const table = deps.table ?? ownedDbTable;
  res.setHeader('Cache-Control', 'no-store');

  const owners = await readRows(() => table('salesnav_member_owner').select('member_id')
    .eq('organization_id', org).limit(UNBOUND_OWNER_LIMIT + 1));
  if (!owners) return res.status(503).json({ error: 'STORE_UNREADABLE' });
  const truncated = owners.length > UNBOUND_OWNER_LIMIT;
  const owned = [...new Set(owners.slice(0, UNBOUND_OWNER_LIMIT).map((r) => canonicalMemberId(r.member_id)).filter((m): m is string => !!m))];
  if (owned.length === 0) return res.status(200).json({ members: [], ...(truncated ? { truncated: true } : {}) });

  const bound = await readRows(() => table('salesnav_member_bindings').select('member_id')
    .eq('organization_id', org).in('member_id', owned).limit(UNBOUND_BINDING_LIMIT));
  if (!bound || bound.length >= UNBOUND_BINDING_LIMIT) return res.status(503).json({ error: 'STORE_UNREADABLE' });
  const boundSet = new Set(bound.map((r) => r.member_id));
  const members = owned.filter((m) => !boundSet.has(m)).sort();
  return res.status(200).json({ members, ...(truncated ? { truncated: true } : {}) });
}
