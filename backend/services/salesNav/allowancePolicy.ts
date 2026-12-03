/**
 * Sales Navigator ALLOWANCE CONFIGURATION (round32 OWNER-BRIEF section 10, Package G) - the configurable foundation
 * over 20270316000050. Storage + service only; the admin UI is deferred (it must not delay workflow testing).
 *
 * WHO may change WHAT (checked here; the database additionally bounds every value by CHECK and audits every change
 * through a SECURITY DEFINER trigger - who, role, when, old -> new):
 *   central policy (default / max per provider, product, eligibility category; effective-dated)   Super Admin
 *   company entitlement (daily, NULL = none) and company suspension                              Super Admin
 *   account eligibility (the VERIFIED category: unverified | linkedin_free | sales_navigator)      system verifier / Super Admin
 *   account allocation (0 .. the policy max, never above the absolute 200)                        Company Admin of the OWNING company / Super Admin
 *   account suspension                                                                            Company Admin of the OWNING company / Super Admin
 * A Company Admin can never mark an account eligible: an allocation is capacity, not permission. None of these
 * overrides a legal stop, TPIG, provider authorisation or a provider restriction (decided elsewhere, first).
 *
 * The ACTOR is the caller's resolved identity (route wiring decides who is a Super Admin / Company Admin with the
 * platform's existing role checks); this module trusts the role it is given and checks the tenant itself.
 * Every failure is a closed error word; a read failure is never "allowed".
 */
import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
import {
  canonicalMemberId, DEFAULT_SALESNAV_ACCOUNT_DAILY_ALLOWANCE, SALESNAV_ACCOUNT_DAILY_CEILING, type SalesNavEligibilityCategory,
} from './contract';
import type { SalesNavStoreDeps } from './store';

export type AllowanceRole = 'super_admin' | 'company_admin' | 'system';
export interface AllowanceActor {
  readonly userId: string;
  readonly role: AllowanceRole;
  /** A Company Admin's own company (required for role company_admin). */
  readonly organizationId?: string;
}
export type AllowanceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'FORBIDDEN' | 'OUT_OF_BOUNDS' | 'NOT_OWNED' | 'INVALID' | 'UNREADABLE' | 'WRITE_FAILED' };

const PROVIDER = 'linkedin';
const PRODUCT = 'sales_navigator';
const POLICY = 'salesnav_allowance_policy';
const COMPANY = 'salesnav_company_allowance';
const ACCOUNT = 'salesnav_account_allowance';
const OWNER = 'salesnav_member_owner';
/** The database bound on a company entitlement (salesnav_company_allowance_entitlement_bounds). */
export const MAX_SALESNAV_COMPANY_ENTITLEMENT = 100_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DbResult = { data?: unknown; error?: unknown };
const fail = (error: Extract<AllowanceResult, { ok: false }>['error']): AllowanceResult => ({ ok: false, error });
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const okActor = (a: AllowanceActor | null | undefined): a is AllowanceActor =>
  !!a && typeof a.userId === 'string' && UUID.test(a.userId) && ['super_admin', 'company_admin', 'system'].includes(a.role);
const rows = (r: DbResult): Array<Record<string, unknown>> | null => (r.error || !Array.isArray(r.data) ? null : r.data as Array<Record<string, unknown>>);
const stamp = (actor: AllowanceActor) => ({ updated_by: actor.userId, actor_role: actor.role });

/** May this actor administer accounts of `org`? A Company Admin only for its own company; a Super Admin anywhere. */
const mayAdministerAccounts = (actor: AllowanceActor, org: string): boolean =>
  actor.role === 'super_admin' || (actor.role === 'company_admin' && actor.organizationId === org);

/** The Super Admin's max for eligible accounts now (none in force -> the absolute ceiling). 'unreadable' on failure. */
export async function currentPolicyMax(deps: SalesNavStoreDeps = {}): Promise<{ defaultDaily: number; maxDaily: number } | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const now = (deps.now ?? (() => new Date()))().getTime();
  let r: Array<Record<string, unknown>> | null;
  try {
    r = rows(await table(POLICY).select('default_daily, max_daily, effective_from')
      .eq('provider', PROVIDER).eq('product', PRODUCT).eq('eligibility_category', 'sales_navigator'));
  } catch { r = null; }
  if (!r) return 'unreadable';
  let best: Record<string, unknown> | null = null;
  for (const x of r) {
    const t = typeof x.effective_from === 'string' ? Date.parse(x.effective_from) : Number.NaN;
    if (!Number.isFinite(t) || t > now) continue;
    if (!best || t > Date.parse(String(best.effective_from))) best = x;
  }
  if (!best) return { defaultDaily: DEFAULT_SALESNAV_ACCOUNT_DAILY_ALLOWANCE, maxDaily: SALESNAV_ACCOUNT_DAILY_CEILING };
  if (!isInt(best.default_daily, 0, 200) || !isInt(best.max_daily, 0, 200)) return 'unreadable';
  return { defaultDaily: best.default_daily, maxDaily: Math.min(best.max_daily, SALESNAV_ACCOUNT_DAILY_CEILING) };
}

async function owns(org: string, member: string, deps: SalesNavStoreDeps): Promise<boolean | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  try {
    const r = rows(await table(OWNER).select('member_id').eq('member_id', member).eq('organization_id', org).limit(1));
    return r ? r.length > 0 : 'unreadable';
  } catch { return 'unreadable'; }
}

/** Insert the account row, or update ONLY `patch`'s columns of the existing one (never another column). */
async function writeAccount(org: string, member: string, patch: Record<string, unknown>, actor: AllowanceActor, deps: SalesNavStoreDeps): Promise<AllowanceResult> {
  const table = deps.table ?? ownedDbTable;
  try {
    const existing = rows(await table(ACCOUNT).select('member_id').eq('organization_id', org).eq('member_id', member)
      .eq('provider', PROVIDER).eq('product', PRODUCT).limit(1));
    if (!existing) return fail('UNREADABLE');
    const r = existing.length
      ? await table(ACCOUNT).update({ ...patch, ...stamp(actor) }).eq('organization_id', org).eq('member_id', member)
        .eq('provider', PROVIDER).eq('product', PRODUCT) as DbResult
      : await table(ACCOUNT).insert({ organization_id: org, member_id: member, provider: PROVIDER, product: PRODUCT,
        eligibility_category: 'unverified', ...patch, ...stamp(actor) }) as DbResult;
    return r.error ? fail('WRITE_FAILED') : { ok: true };
  } catch { return fail('WRITE_FAILED'); }
}

/** Super Admin: a new effective-dated central policy row (history is never edited). */
export async function setCentralPolicy(
  actor: AllowanceActor,
  input: { category: 'sales_navigator' | 'linkedin_free'; defaultDaily: number; maxDaily: number; effectiveFrom?: string },
  deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult> {
  if (!okActor(actor) || actor.role !== 'super_admin') return fail('FORBIDDEN');
  if (input.category !== 'sales_navigator' && input.category !== 'linkedin_free') return fail('INVALID');
  if (!isInt(input.maxDaily, 0, SALESNAV_ACCOUNT_DAILY_CEILING) || !isInt(input.defaultDaily, 0, input.maxDaily)) return fail('OUT_OF_BOUNDS');
  if (input.category === 'linkedin_free' && input.maxDaily !== 0) return fail('OUT_OF_BOUNDS');
  const now = (deps.now ?? (() => new Date()))();
  const effective = input.effectiveFrom === undefined ? now.toISOString() : input.effectiveFrom;
  if (typeof effective !== 'string' || !Number.isFinite(Date.parse(effective))) return fail('INVALID');
  const table = deps.table ?? ownedDbTable;
  try {
    const r = await table(POLICY).insert({
      provider: PROVIDER, product: PRODUCT, eligibility_category: input.category, default_daily: input.defaultDaily,
      max_daily: input.maxDaily, effective_from: new Date(effective).toISOString(), ...stamp(actor),
    }) as DbResult;
    return r.error ? fail('WRITE_FAILED') : { ok: true };
  } catch { return fail('WRITE_FAILED'); }
}

/** Super Admin: the company's daily entitlement (null = none) and/or suspension. Only the given fields change. */
export async function setCompanyAllowance(
  actor: AllowanceActor,
  input: { organizationId: string; entitlementDaily?: number | null; suspended?: boolean },
  deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult> {
  if (!okActor(actor) || actor.role !== 'super_admin') return fail('FORBIDDEN');
  if (typeof input.organizationId !== 'string' || !input.organizationId) return fail('INVALID');
  const patch: Record<string, unknown> = {};
  if (input.entitlementDaily !== undefined) {
    if (input.entitlementDaily !== null && !isInt(input.entitlementDaily, 0, MAX_SALESNAV_COMPANY_ENTITLEMENT)) return fail('OUT_OF_BOUNDS');
    patch.entitlement_daily = input.entitlementDaily;
  }
  if (input.suspended !== undefined) {
    if (typeof input.suspended !== 'boolean') return fail('INVALID');
    patch.suspended = input.suspended;
  }
  if (!Object.keys(patch).length) return fail('INVALID');
  const table = deps.table ?? ownedDbTable;
  try {
    const existing = rows(await table(COMPANY).select('organization_id').eq('organization_id', input.organizationId)
      .eq('provider', PROVIDER).eq('product', PRODUCT).limit(1));
    if (!existing) return fail('UNREADABLE');
    const r = existing.length
      ? await table(COMPANY).update({ ...patch, ...stamp(actor) }).eq('organization_id', input.organizationId)
        .eq('provider', PROVIDER).eq('product', PRODUCT) as DbResult
      : await table(COMPANY).insert({ organization_id: input.organizationId, provider: PROVIDER, product: PRODUCT, ...patch, ...stamp(actor) }) as DbResult;
    return r.error ? fail('WRITE_FAILED') : { ok: true };
  } catch { return fail('WRITE_FAILED'); }
}

/** Company Admin (own company) / Super Admin: an account's allocation, 0 .. the policy max (null = the policy default). */
export async function setAccountAllocation(
  actor: AllowanceActor,
  input: { organizationId: string; memberId: string; dailyAllocation: number | null },
  deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult> {
  if (!okActor(actor) || !mayAdministerAccounts(actor, input.organizationId)) return fail('FORBIDDEN');
  const member = canonicalMemberId(input.memberId);
  if (!member) return fail('INVALID');
  const owned = await owns(input.organizationId, member, deps);
  if (owned === 'unreadable') return fail('UNREADABLE');
  if (!owned) return fail('NOT_OWNED');
  if (input.dailyAllocation !== null) {
    if (!isInt(input.dailyAllocation, 0, SALESNAV_ACCOUNT_DAILY_CEILING)) return fail('OUT_OF_BOUNDS');
    const policy = await currentPolicyMax(deps);
    if (policy === 'unreadable') return fail('UNREADABLE');
    if (input.dailyAllocation > policy.maxDaily) return fail('OUT_OF_BOUNDS');
  }
  return writeAccount(input.organizationId, member, { daily_allocation: input.dailyAllocation }, actor, deps);
}

/** The verifier (system) / Super Admin: the account's VERIFIED eligibility category. Never a Company Admin. */
export async function recordAccountEligibility(
  actor: AllowanceActor,
  input: { organizationId: string; memberId: string; category: SalesNavEligibilityCategory },
  deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult> {
  if (!okActor(actor) || (actor.role !== 'system' && actor.role !== 'super_admin')) return fail('FORBIDDEN');
  if (!['unverified', 'linkedin_free', 'sales_navigator'].includes(input.category)) return fail('INVALID');
  const member = canonicalMemberId(input.memberId);
  if (!member) return fail('INVALID');
  const owned = await owns(input.organizationId, member, deps);
  if (owned === 'unreadable') return fail('UNREADABLE');
  if (!owned) return fail('NOT_OWNED');
  const now = (deps.now ?? (() => new Date()))().toISOString();
  return writeAccount(input.organizationId, member, {
    eligibility_category: input.category,
    eligibility_verified_at: input.category === 'unverified' ? null : now,
  }, actor, deps);
}

/** Company Admin (own company) / Super Admin: suspend or resume one account's activity (0 while suspended). */
export async function setAccountSuspended(
  actor: AllowanceActor,
  input: { organizationId: string; memberId: string; suspended: boolean },
  deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult> {
  if (!okActor(actor) || !mayAdministerAccounts(actor, input.organizationId)) return fail('FORBIDDEN');
  if (typeof input.suspended !== 'boolean') return fail('INVALID');
  const member = canonicalMemberId(input.memberId);
  if (!member) return fail('INVALID');
  const owned = await owns(input.organizationId, member, deps);
  if (owned === 'unreadable') return fail('UNREADABLE');
  if (!owned) return fail('NOT_OWNED');
  return writeAccount(input.organizationId, member, { suspended: input.suspended }, actor, deps);
}

/** Reconciliation (read only): the reservation ledger vs both counters for one company and UTC day. */
export async function reconcileAllowance(org: string, day: string, deps: SalesNavStoreDeps = {}): Promise<Array<{
  scope: 'member' | 'company'; memberId: string | null; ledgerGranted: number; counterConsumed: number; drift: number;
}> | 'unreadable'> {
  const rpc = deps.rpc ?? ownedDbRpc;
  let r: Array<Record<string, unknown>> | null;
  try { r = rows(await rpc('salesnav_allowance_reconcile', { p_organization_id: org, p_usage_day: day }) as DbResult); } catch { r = null; }
  if (!r) return 'unreadable';
  const out = [];
  for (const x of r) {
    const n = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : Number.NaN);
    const [g, c, d] = [n(x.ledger_granted), n(x.counter_consumed), n(x.drift)];
    if (!Number.isFinite(g) || !Number.isFinite(c) || !Number.isFinite(d) || (x.scope !== 'member' && x.scope !== 'company')) return 'unreadable';
    out.push({ scope: x.scope as 'member' | 'company', memberId: typeof x.member_id === 'string' ? x.member_id : null, ledgerGranted: g, counterConsumed: c, drift: d });
  }
  return out;
}
