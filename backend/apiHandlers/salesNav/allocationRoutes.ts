/**
 * Gap (a), CT 2026-12-04: the Company Admin's PER-ACCOUNT Sales Navigator allocation.
 *
 *   GET  /api/salesnav/allocation?companyId=<uuid>
 *        -> { company: { cap, usedToday, entitlementDaily, policyMax, policyDefault, eligibleAllocationTotal },
 *             accounts: [{ accountKey, label, state, dailyAllocation, suspended, allowance, usedToday, refusal,
 *                          ownerUserIds, seat: { mechanism, verifiedAt, expiresAt } }] }
 *   POST /api/salesnav/allocation?companyId=<uuid> { accountKey, dailyAllocation: integer | null } | { ..., suspended }
 *        -> { ok: true, account }
 *
 * G review (0a4fd8331):
 *   Q1 THE TENANT is the QUERY companyId for BOTH methods - exactly what the route policy declares (companyIdFrom
 *      query.companyId). A body companyId, if sent, must be the same company (else 403 COMPANY_MISMATCH, nothing read
 *      or written); a POST without the query is 400. The membership + actor checks below run on that one id.
 *   Q2 THE LINKEDIN MEMBER ID NEVER LEAVES THE SERVER on this Company Admin surface: an account is named by an opaque
 *      accountKey = 'acct_' + sha256('salesnav-account:' + companyId + ':' + memberId)[0..24) - stable, per company
 *      (the same LinkedIn account has unrelated keys in two companies), not reversible to the id - plus a display
 *      label with the id's last 4 characters (enough for an admin to tell accounts apart). POST takes the key and
 *      the server maps it back over THIS company's own accounts (an unknown key is 404 NOT_OWNED); a raw memberId is
 *      refused (400 ACCOUNT_KEY_REQUIRED). The Super Admin seat-evidence panel (a trusted Omnivyra surface) keeps ids.
 *
 * WHO: two independent server-side checks, both from the session - requireTenantAccess (live membership of THIS
 * company; a platform Super Admin acting on a named tenant) first, then allowanceActor.resolveAllowanceActor (G-2: the
 * Company Admin of THIS company, or a Super Admin; anything else 403). A role anywhere in the request is ignored. A
 * Company Admin can only ever reach accounts THIS company owns (C's writers refuse NOT_OWNED).
 * WHAT: Agent C's setAccountAllocation / setAccountSuspended (allowancePolicy.ts) - bounds 0..the policy max (and the
 * absolute 200), every write stamped with the resolved actor and audited by 050's DEFINER trigger. This route adds one
 * rule: an allocation is never above the company's entitlement (and a company without one cannot allocate).
 * An allocation is CAPACITY, never permission: it cannot make an account eligible (seat evidence does), and it never
 * overrides the legal stop, TPIG or provider authorisation (decided elsewhere, first).
 * The numbers shown come from the database's own computation (050 salesnav_allowance_status), never a default.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { resolveAllowanceActor, type AllowanceActorDeps } from '../../services/salesNav/allowanceActor';
import {
  listSeatEligibility, readCentralPolicy, readCompanyEntitlement, setAccountAllocation, setAccountSuspended,
} from '../../services/salesNav/allowancePolicy';
import { canonicalMemberId } from '../../services/salesNav/contract';
import { accountKeyFor, storedAccountRef } from '../../services/salesNav/accountKey';
import { type SalesNavStoreDeps } from '../../services/salesNav/store';
import { ALLOWANCE_CURRENCY_LAPSED, ALLOWANCE_NEWER_ACCEPTANCE_LIVE, ALLOWANCE_WORDING_CHANGED, allowanceForDisplay } from '../../services/salesNav/allowanceDisplay';
import type { MemberSubscriptionEligibilityPort } from '../../services/salesNav/accountEligibilityGate';
import { ownedDbTable } from '../../db/writeOwner';

export interface AllocationDeps extends AllowanceActorDeps {
  /** Tests only (the live-membership guard). */
  readonly requireTenant?: typeof requireTenantAccess;
  readonly store?: SalesNavStoreDeps;
  /** Owner brief §7: the seat / agreement currency check applied before an account's allowance is shown (default: the seat-evidence adapter). Tests only. */
  readonly subscription?: MemberSubscriptionEligibilityPort;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<string, number> = { FORBIDDEN: 403, INVALID: 400, OUT_OF_BOUNDS: 400, NOT_OWNED: 404, UNREADABLE: 503,
  WRITE_FAILED: 503, COMPANY_NOT_ENTITLED: 409 };

type Account = { accountKey: string; label: string; state: string; dailyAllocation: number | null; suspended: boolean;
  allowance: number | null; usedToday: number | null; refusal: string | null;
  /** SNUX-B (UAT-19/22): the company user(s) who bound this account; null = the binding read failed (never "nobody"). */
  ownerUserIds: string[] | null;
  /** SNUX-B: the seat record's mechanism and dates (the evidence REFERENCE stays with the seat-attestation route). */
  seat: { mechanism: string | null; verifiedAt: string | null; expiresAt: string | null } };

/** The absolute per-account ceiling (050 CHECK), as salesnav_allowance_limits applies it. */
const ACCOUNT_CEILING = 200;

/**
 * SNUX-B (UAT-19/22, a read field the accounts panel needs and no route returned): who owns each account = the
 * company users bound to it in salesnav_member_bindings (memberBinding.ts PATH 2, the active store; any transport).
 * A failed read is null, never an empty list.
 */
async function readOwners(org: string, store: SalesNavStoreDeps): Promise<Array<{ memberId: string; userId: string }> | null> {
  try {
    const r = await (store.table ?? ownedDbTable)('salesnav_member_bindings').select('member_id, user_id').eq('organization_id', org);
    if (!r || r.error || !Array.isArray(r.data)) return null;
    return (r.data as Array<Record<string, unknown>>)
      .filter((x) => typeof x.member_id === 'string' && typeof x.user_id === 'string' && x.user_id)
      .map((x) => ({ memberId: String(x.member_id), userId: String(x.user_id) }));
  } catch { return null; }
}

/** G review Q2: the opaque, per-company account key (never the LinkedIn member id) - services/salesNav/accountKey.ts. */
export { accountKeyFor };

async function readAll(org: string, store: SalesNavStoreDeps, subscription?: MemberSubscriptionEligibilityPort) {
  const members = await listSeatEligibility(org, store);
  if (members === 'unreadable') return 'unreadable' as const;
  const entitlement = await readCompanyEntitlement(org, store);
  if (entitlement.state === 'unreadable') return 'unreadable' as const;
  const policy = await readCentralPolicy(store);
  if (policy === 'unreadable') return 'unreadable' as const;
  let cap: number | null = null; let companyUsed: number | null = null;
  const owners = await readOwners(org, store);
  // SNUX-B (UAT-21): the SUM of the eligible (seat evidence verified), unsuspended accounts' effective allocations -
  // 050 salesnav_allowance_limits' own formula, least(coalesce(allocation, default), max, 200) - shown BESIDE the
  // company allowance (which is that sum capped by the entitlement), so an admin sees which of the two binds.
  // G F2: counted only for a verified, unsuspended seat whose status the database ALSO reads as usable (a 060 Company
  // Admin attestation whose TPIG acceptance lapsed arrives as C-state 'verified' but status refusal
  // 'attestation_agreement_lapsed' - not counted). One unreadable status makes the total unknown (null), never a
  // partial sum shown as fact.
  // KNOWN EDGE (G N1, documented on purpose): 060 checks refusals in the order not_owner, company_not_entitled,
  // company_suspended, account_suspended, expired, then lapsed. In a company that is NOT entitled or is SUSPENDED, a
  // lapsed Company Admin attestation reports the company-level refusal, not 'attestation_agreement_lapsed', so it is
  // still counted here while 060's own sum would exclude it. Display only: the company allowance (cap) is 0 then, and
  // the panel shows "Company entitlement not configured" / suspended. The seat's own category (060 v_cat) is not exposed
  // by allowanceStatusToday; pinned by salesNavAllocationRoute "G N1".
  let eligibleAllocationTotal: number | null = 0;
  const accounts: Account[] = [];
  for (const m of members) {
    // Owner brief §7: the SAME seat / agreement currency check the run gate applies, BEFORE the figure is shown
    const s = await allowanceForDisplay(org, m.memberId, store, { subscription });
    if (s !== 'unreadable') { cap = s.companyAllowance; companyUsed = s.companyConsumed; }
    accounts.push({
      // the evidence reference is the Super Admin's; a Company Admin sees the state only - and never the member id
      // G F8: the canonical key
      ...storedAccountRef(org, m.memberId), state: m.state, dailyAllocation: m.dailyAllocation, suspended: m.suspended,
      allowance: s === 'unreadable' ? null : s.memberAllowance, usedToday: s === 'unreadable' ? null : s.memberConsumed,
      refusal: s === 'unreadable' ? null : s.refusal,
      ownerUserIds: owners === null ? null : Array.from(new Set(owners.filter((o) => o.memberId === m.memberId).map((o) => o.userId))),
      seat: { mechanism: m.mechanism, verifiedAt: m.verifiedAt, expiresAt: m.expiresAt },
    });
    if (m.state === 'verified' && !m.suspended) {
      if (s === 'unreadable') eligibleAllocationTotal = null;
      // no lapse is counted: the app's (agreement not current; G F1: attestation wording changed) nor the database's (a
      // newer acceptance row exists)
      else if (s.refusal !== ALLOWANCE_CURRENCY_LAPSED && s.refusal !== ALLOWANCE_NEWER_ACCEPTANCE_LIVE && s.refusal !== ALLOWANCE_WORDING_CHANGED
        && eligibleAllocationTotal !== null) {
        eligibleAllocationTotal += Math.min(m.dailyAllocation ?? policy.defaultDaily, policy.maxDaily, ACCOUNT_CEILING);
      }
    }
  }
  return {
    company: { cap, usedToday: companyUsed, entitlementDaily: entitlement.state === 'entitled' ? entitlement.entitlementDaily : null,
      policyMax: policy.maxDaily, policyDefault: policy.defaultDaily, eligibleAllocationTotal },
    accounts,
  };
}

export async function allocationHandler(req: NextApiRequest, res: NextApiResponse, deps: AllocationDeps = {}) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  }
  const body = (req.method === 'POST' && req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
  // Q1: ONE tenant source for both methods - the query (the declared policy source)
  const raw = req.query?.companyId;
  const companyId = String((Array.isArray(raw) ? raw[0] : raw) ?? '').trim();
  if (!UUID.test(companyId)) return res.status(400).json({ error: 'COMPANY_REQUIRED' });
  if (body.companyId !== undefined && String(body.companyId).trim() !== companyId) return res.status(403).json({ error: 'COMPANY_MISMATCH' });
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  const actor = await resolveAllowanceActor(req, res, { organizationId: companyId }, deps);
  if (!actor) return;                                                    // 401 / 403 / 503 already answered
  if (actor.role === 'company_admin' && actor.organizationId !== companyId) return res.status(403).json({ error: 'FORBIDDEN' });
  const store = deps.store ?? {};

  if (req.method === 'GET') {
    let view;
    try { view = await readAll(companyId, store, deps.subscription); } catch { view = 'unreadable' as const; }
    if (view === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
    return res.status(200).json(view);
  }

  // Q2: the account by its opaque key, mapped back over THIS company's own accounts; never a raw member id
  if (body.memberId !== undefined) return res.status(400).json({ error: 'ACCOUNT_KEY_REQUIRED' });
  if (typeof body.accountKey !== 'string' || !/^acct_[0-9a-f]{24}$/.test(body.accountKey)) return res.status(400).json({ error: 'ACCOUNT_KEY_REQUIRED' });
  let owned;
  try { owned = await listSeatEligibility(companyId, store); } catch { owned = 'unreadable' as const; }
  if (owned === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
  const memberId = owned.map((m) => canonicalMemberId(m.memberId)).find((m) => !!m && accountKeyFor(companyId, m) === body.accountKey) ?? null;
  if (!memberId) return res.status(404).json({ error: 'NOT_OWNED' });
  const hasAllocation = Object.prototype.hasOwnProperty.call(body, 'dailyAllocation');
  const hasSuspended = Object.prototype.hasOwnProperty.call(body, 'suspended');
  if (!hasAllocation && !hasSuspended) return res.status(400).json({ error: 'INVALID' });
  // G F4 (de2a75cf5): BOTH fields are checked before ANY write - a valid allocation is never committed and then answered
  // 400 for a bad `suspended` ("nothing was changed" must be true)
  if (hasSuspended && typeof body.suspended !== 'boolean') return res.status(400).json({ error: 'INVALID' });

  if (hasAllocation) {
    const v = body.dailyAllocation;
    if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 0)) return res.status(400).json({ error: 'OUT_OF_BOUNDS' });
    if (v !== null) {
      // never above the company's entitlement (the aggregate is capped by it anyway; an allocation above it is a lie)
      const ent = await readCompanyEntitlement(companyId, store);
      if (ent.state === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
      if (ent.state !== 'entitled') return res.status(409).json({ error: 'COMPANY_NOT_ENTITLED' });
      if ((v as number) > (ent.entitlementDaily as number)) return res.status(400).json({ error: 'OUT_OF_BOUNDS' });
    }
    const r = await setAccountAllocation(actor, { organizationId: companyId, memberId, dailyAllocation: v as number | null }, store);
    if (r.ok !== true) return res.status(STATUS[r.error] ?? 500).json({ error: r.error });
  }
  if (hasSuspended) {
    if (typeof body.suspended !== 'boolean') return res.status(400).json({ error: 'INVALID' });
    const r = await setAccountSuspended(actor, { organizationId: companyId, memberId, suspended: body.suspended }, store);
    if (r.ok !== true) return res.status(STATUS[r.error] ?? 500).json({ error: r.error });
  }
  let view;
  try { view = await readAll(companyId, store, deps.subscription); } catch { view = 'unreadable' as const; }
  const key = accountKeyFor(companyId, memberId);
  return res.status(200).json({ ok: true, account: view === 'unreadable' ? null : view.accounts.find((a) => a.accountKey === key) ?? null });
}
