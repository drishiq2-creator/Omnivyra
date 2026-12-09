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
 * ONLY ({ members: string[] }, in the DATABASE's member_id order; at most UNBOUND_OWNER_LIMIT; truncated:true when more may exist - keyset paging,
 * see the handler). Any read that is not an answer (refused, lost, thrown, non-array) -> 503 STORE_UNREADABLE, never an
 * empty list. A binding read that fills its limit cannot prove "no binding" -> 503 too. The POST re-checks everything in
 * the database (090), so a stale list is harmless.
 */
/** At most this many unbound members are answered. */
export const UNBOUND_OWNER_LIMIT = 200;
/** Owner rows read per keyset page, and the most pages one request reads (25 x 200 = 5,000 owner rows checked). */
export const UNBOUND_PAGE_SIZE = 200;
export const UNBOUND_PAGE_CAP = 25;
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

  const unreadable = () => res.status(503).json({ error: 'STORE_UNREADABLE' });
  // G round-2 N-1: KEYSET paging over this company's owner rows (member_id ASC, member_id > the previous page's last id),
  // so an unbound member can never hide behind a window of bound ones. Per page: ONE bindings read for that page's ids.
  // Stops when UNBOUND_OWNER_LIMIT unbound are collected (truncated if owner rows remain), when the rows are exhausted,
  // or at UNBOUND_PAGE_CAP pages (truncated). A non-string id, a page over its limit, or any non-answer -> 503.
  // G round-3 B-1: the ORDER is the DATABASE's (member_id under its collation - production en_US.UTF-8 / ICU, where
  // 'ACoAABaX...' sorts before 'ACoAABZz...', the opposite of JS byte order). The handler NEVER compares ids itself: the
  // keyset is only the database's own ORDER BY + gt(last), consistent within that collation, and the answer keeps the
  // database's order. A repeat (an id served on two pages) is caught by the Set of ids seen -> 503.
  const ownerPage = (after: string | null, n: number) => readRows(() => {
    let q = table('salesnav_member_owner').select('member_id').eq('organization_id', org);
    if (after !== null) q = q.gt('member_id', after);
    return q.order('member_id', { ascending: true }).limit(n);
  });
  const found: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  let after: string | null = null;
  for (let page = 0; ; page += 1) {
    if (page >= UNBOUND_PAGE_CAP) { truncated = true; break; }
    const rows = await ownerPage(after, UNBOUND_PAGE_SIZE);
    if (!rows || rows.length > UNBOUND_PAGE_SIZE) return unreadable();
    if (rows.length === 0) break;
    const raws: string[] = [];
    for (const r of rows) {
      const id = r.member_id;
      if (typeof id !== 'string' || seen.has(id)) return unreadable();
      seen.add(id);
      raws.push(id);
    }
    const bound = await readRows(() => table('salesnav_member_bindings').select('member_id')
      .eq('organization_id', org).in('member_id', raws).limit(UNBOUND_BINDING_LIMIT));
    if (!bound || bound.length >= UNBOUND_BINDING_LIMIT) return unreadable();     // a full read cannot prove "no binding"
    const boundSet = new Set(bound.map((r) => r.member_id));
    let full = false;
    for (const id of raws) {
      if (boundSet.has(id)) continue;
      const m = canonicalMemberId(id);
      if (!m) continue;
      if (found.length >= UNBOUND_OWNER_LIMIT) { truncated = true; full = true; break; }
      found.push(m);
    }
    if (full) break;
    after = raws[raws.length - 1];
    if (rows.length < UNBOUND_PAGE_SIZE) break;                                  // exhausted
    if (found.length >= UNBOUND_OWNER_LIMIT) {
      // collected enough at a page boundary: truncated only if an owner row remains
      const next = await ownerPage(after, 1);
      if (!next || next.length > 1) return unreadable();
      truncated = next.length > 0;
      break;
    }
  }
  return res.status(200).json({ members: [...new Set(found)], ...(truncated ? { truncated: true } : {}) });
}
