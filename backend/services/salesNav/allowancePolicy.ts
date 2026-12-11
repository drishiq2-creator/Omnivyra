/**
 * Sales Navigator ALLOWANCE CONFIGURATION (round32 OWNER-BRIEF section 10, Package G) - the configurable foundation
 * over 20270316000050. Storage + service only; the admin UI is deferred (it must not delay workflow testing).
 *
 * WHO may change WHAT (checked here; the database additionally bounds every value by CHECK and audits every change
 * through a SECURITY DEFINER trigger - who, role, when, old -> new):
 *   central policy (default / max per provider, product, eligibility category; effective-dated)   Super Admin
 *   company entitlement (daily; REQUIRED - none or revoked = 0) set / revoke, and company suspension   Super Admin
 *   seat evidence (eligibility: record / renew / revoke, a REFERENCE + expiry; G-3)              Super Admin
 *   seat ATTESTATION (060, owner D-3 changed: attest / renew / revoke; 365 days default, 400 cap) Company Admin of the OWNING company
 *   revoke of a seat record                                                                     Super Admin (STICKY) / Company Admin of the OWNING company
 *   account allocation (0 .. the policy max, never above the absolute 200)                        Company Admin of the OWNING company / Super Admin
 *   account suspension                                                                            Company Admin of the OWNING company / Super Admin
 * An allocation is capacity, not permission. A Company Admin makes an account eligible ONLY by a seat ATTESTATION
 * (attestSeat), which counts only while the company's Sales Navigator TPIG acceptance is active and current (060:
 * salesnav_allowance_limits re-checks the acceptance on every reservation; the gate's adapter re-checks it on every
 * read). None of these overrides a legal stop, TPIG, provider authorisation or a provider restriction (decided
 * elsewhere, first).
 *
 * G-2: the ACTOR must be SERVER-RESOLVED (allowanceActor.resolveAllowanceActor: the session through the platform's
 * existing role lookup). A caller-supplied or hand-built actor is refused (FORBIDDEN) by every writer here.
 * Every failure is a closed error word; a read failure is never "allowed".
 */
import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
import {
  canonicalMemberId, DEFAULT_SALESNAV_ACCOUNT_DAILY_ALLOWANCE, SALESNAV_ACCOUNT_DAILY_CEILING, SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM,
  SALESNAV_ELIGIBILITY_MECHANISM,
} from './contract';
import { seatAttestationText } from './seatAttestationText';
import type { AgreementCatalogue } from '../tpig/agreementCatalogue';
import type { TpigDecision } from '../tpig/governanceService';
import type { SalesNavStoreDeps } from './store';
import { isResolvedAllowanceActor, type ResolvedAllowanceActor } from './allowanceActor';

type AllowanceActor = ResolvedAllowanceActor;
export type AllowanceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: 'FORBIDDEN' | 'OUT_OF_BOUNDS' | 'NOT_OWNED' | 'INVALID' | 'UNREADABLE' | 'WRITE_FAILED' };

const PROVIDER = 'linkedin';
const PRODUCT = 'sales_navigator';
const POLICY = 'salesnav_allowance_policy';
const COMPANY = 'salesnav_company_allowance';
const ACCOUNT = 'salesnav_account_allowance';
const ELIGIBILITY = 'salesnav_account_eligibility';
/** salesnav_account_eligibility_evidence_ref: a REFERENCE (ticket / document id) - no spaces, no '@', <= 200. */
const EVIDENCE_REF = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$/;
/** salesnav_account_eligibility_expiry_bound. */
export const MAX_SEAT_EVIDENCE_DAYS = 400;
/** 060, owner (c): a Company Admin attestation lasts 365 days unless the admin chooses fewer / more (max 400). */
export const DEFAULT_SEAT_ATTESTATION_DAYS = 365;
/** TPIG's catalogue key for the Sales Navigator agreement (salesNavTpigCondition.SALESNAV_TPIG_PROVIDER_KEY). */
export const SALESNAV_TPIG_PROVIDER = 'salesnav:linkedin_sales_navigator';
const OWNER = 'salesnav_member_owner';
/** The database bound on a company entitlement (salesnav_company_allowance_entitlement_bounds). */
export const MAX_SALESNAV_COMPANY_ENTITLEMENT = 100_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DbResult = { data?: unknown; error?: unknown };
const fail = (error: Extract<AllowanceResult, { ok: false }>['error']): Extract<AllowanceResult, { ok: false }> => ({ ok: false, error });   // §3: the failure case only (AttestResult reuses it)
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
/** G-2: only an actor minted by resolveAllowanceActor (server-resolved, frozen) - never a caller-supplied object. */
const okActor = (a: unknown): a is AllowanceActor =>
  isResolvedAllowanceActor(a) && typeof a.userId === 'string' && UUID.test(a.userId) && (a.role === 'super_admin' || a.role === 'company_admin');
const rows = (r: DbResult): Array<Record<string, unknown>> | null => (r.error || !Array.isArray(r.data) ? null : r.data as Array<Record<string, unknown>>);
const stamp = (actor: AllowanceActor) => ({ updated_by: actor.userId, actor_role: actor.role });

/** May this actor administer accounts of `org`? A Company Admin only for its own company; a Super Admin anywhere. */
const mayAdministerAccounts = (actor: AllowanceActor, org: string): boolean =>
  actor.role === 'super_admin' || (actor.role === 'company_admin' && actor.organizationId === org);

/**
 * The central policy IN FORCE for eligible Sales Navigator accounts (integration 2026-12-04, for the Super Admin
 * panel): 'set' = an explicit row (its own default / max / effective_from); 'default' = no row in force, so the
 * database applies 200 / 200 (20270316000050). 'unreadable' on a failed read or a malformed row - never a default.
 */
export async function readCentralPolicy(deps: SalesNavStoreDeps = {}): Promise<
  { state: 'set' | 'default'; defaultDaily: number; maxDaily: number; effectiveFrom: string | null } | 'unreadable'
> {
  const r = await policyInForce(deps);
  if (r === 'unreadable') return r;
  if (!r) return { state: 'default', defaultDaily: DEFAULT_SALESNAV_ACCOUNT_DAILY_ALLOWANCE, maxDaily: SALESNAV_ACCOUNT_DAILY_CEILING, effectiveFrom: null };
  return { state: 'set', ...r };
}

/** The Super Admin's max for eligible accounts now (none in force -> the absolute ceiling). 'unreadable' on failure. */
export async function currentPolicyMax(deps: SalesNavStoreDeps = {}): Promise<{ defaultDaily: number; maxDaily: number } | 'unreadable'> {
  const r = await policyInForce(deps);
  if (r === 'unreadable') return r;
  // owner 2026-12-04: no row in force -> 200 contacts per account per day (default = max = the ceiling 200)
  if (!r) return { defaultDaily: DEFAULT_SALESNAV_ACCOUNT_DAILY_ALLOWANCE, maxDaily: SALESNAV_ACCOUNT_DAILY_CEILING };
  return { defaultDaily: r.defaultDaily, maxDaily: r.maxDaily };
}

/** The newest sales_navigator policy row with effective_from <= now; null = none in force. */
async function policyInForce(deps: SalesNavStoreDeps): Promise<{ defaultDaily: number; maxDaily: number; effectiveFrom: string } | null | 'unreadable'> {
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
  if (!best) return null;
  if (!isInt(best.default_daily, 0, 200) || !isInt(best.max_daily, 0, 200)) return 'unreadable';
  return { defaultDaily: best.default_daily, maxDaily: Math.min(best.max_daily, SALESNAV_ACCOUNT_DAILY_CEILING), effectiveFrom: new Date(String(best.effective_from)).toISOString() };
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
        ...patch, ...stamp(actor) }) as DbResult;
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

/**
 * Super Admin: SET / update the company's daily entitlement (owner 2026-12-04: required - no row means NOT entitled,
 * 0, fail closed) and/or its suspension. The first write must set an entitlement; setting one clears a revoke.
 */
export async function setCompanyAllowance(
  actor: AllowanceActor,
  input: { organizationId: string; entitlementDaily?: number; suspended?: boolean },
  deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult> {
  if (!okActor(actor) || actor.role !== 'super_admin') return fail('FORBIDDEN');
  if (typeof input.organizationId !== 'string' || !input.organizationId) return fail('INVALID');
  const patch: Record<string, unknown> = {};
  if (input.entitlementDaily !== undefined) {
    if (!isInt(input.entitlementDaily, 0, MAX_SALESNAV_COMPANY_ENTITLEMENT)) return fail('OUT_OF_BOUNDS');
    patch.entitlement_daily = input.entitlementDaily;
    patch.revoked_at = null; patch.revoked_by = null;            // a (re)set entitlement is in force again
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
    if (!existing.length && patch.entitlement_daily === undefined) return fail('INVALID');   // no row: an entitlement is required
    const r = existing.length
      ? await table(COMPANY).update({ ...patch, ...stamp(actor) }).eq('organization_id', input.organizationId)
        .eq('provider', PROVIDER).eq('product', PRODUCT) as DbResult
      : await table(COMPANY).insert({ organization_id: input.organizationId, provider: PROVIDER, product: PRODUCT, suspended: false,
        revoked_at: null, revoked_by: null, ...patch, ...stamp(actor) }) as DbResult;
    return r.error ? fail('WRITE_FAILED') : { ok: true };
  } catch { return fail('WRITE_FAILED'); }
}

/** Super Admin: REVOKE the company's entitlement (the row stays, audited; the company reads nothing - fail closed). */
export async function revokeCompanyEntitlement(
  actor: AllowanceActor, input: { organizationId: string }, deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult | { ok: false; error: 'NO_RECORD' }> {
  if (!okActor(actor) || actor.role !== 'super_admin') return fail('FORBIDDEN');
  if (typeof input.organizationId !== 'string' || !input.organizationId) return fail('INVALID');
  const table = deps.table ?? ownedDbTable;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  try {
    const existing = rows(await table(COMPANY).select('organization_id').eq('organization_id', input.organizationId)
      .eq('provider', PROVIDER).eq('product', PRODUCT).limit(1));
    if (!existing) return fail('UNREADABLE');
    if (!existing.length) return { ok: false, error: 'NO_RECORD' };
    const r = await table(COMPANY).update({ revoked_at: now, revoked_by: actor.userId, ...stamp(actor) })
      .eq('organization_id', input.organizationId).eq('provider', PROVIDER).eq('product', PRODUCT) as DbResult;
    return r.error ? fail('WRITE_FAILED') : { ok: true };
  } catch { return fail('WRITE_FAILED'); }
}

export interface CompanyEntitlement {
  readonly state: 'entitled' | 'not_entitled' | 'unreadable';
  readonly entitlementDaily: number | null;
  readonly suspended: boolean;
}
/**
 * The company's entitlement as salesnav_allowance_limits decides it: no row or a revoked row -> 'not_entitled' (the
 * company reads nothing); a failed read or a malformed value -> 'unreadable' (never entitled).
 */
export async function readCompanyEntitlement(org: string, deps: SalesNavStoreDeps = {}): Promise<CompanyEntitlement> {
  const table = deps.table ?? ownedDbTable;
  let r: Array<Record<string, unknown>> | null;
  try {
    r = rows(await table(COMPANY).select('entitlement_daily, suspended, revoked_at').eq('organization_id', org)
      .eq('provider', PROVIDER).eq('product', PRODUCT).limit(1));
  } catch { r = null; }
  if (!r) return { state: 'unreadable', entitlementDaily: null, suspended: false };
  const row = r[0];
  if (!row || (row.revoked_at !== null && row.revoked_at !== undefined)) return { state: 'not_entitled', entitlementDaily: null, suspended: false };
  if (!isInt(row.entitlement_daily, 0, MAX_SALESNAV_COMPANY_ENTITLEMENT)) return { state: 'unreadable', entitlementDaily: null, suspended: false };
  return { state: 'entitled', entitlementDaily: row.entitlement_daily, suspended: row.suspended === true };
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

// -- G-3: Super Admin SEAT EVIDENCE (the only eligibility mechanism) ----------------------------------------------------

export type SubscriptionEligibilityState = 'verified' | 'unverified' | 'expired' | 'unreadable';
export type SeatEligibilityMechanism = typeof SALESNAV_ELIGIBILITY_MECHANISM | typeof SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM;
export interface MemberSubscriptionEligibility {
  readonly state: SubscriptionEligibilityState;
  readonly mechanism: SeatEligibilityMechanism | null;
  readonly verifiedAt: string | null;
  readonly expiresAt: string | null;
  /** G-SNDA-D1 D-1: the record's evidence REFERENCE whenever a record exists (verified, expired, revoked); else null. */
  readonly evidenceRef: string | null;
  /** 060: ONLY on a Company Admin attestation - the TPIG acceptance it was made under (the adapter re-checks it). */
  readonly tpigConsentRecordId?: string;
  readonly agreementVersion?: string;
  /** §3: ONLY on a Company Admin attestation - the attestation WORDING version it was made under (the adapter re-checks it). */
  readonly consentTextVersion?: string;
}

/**
 * THE eligibility read (Agent B's gate calls it for the RUN's member - keep the name and shape). 'verified' ONLY for an
 * unrevoked seat-evidence record whose expiry is after now; no record or a revoked one -> 'unverified'; expired ->
 * 'expired'; a failed read or a malformed record (NULL / unknown mechanism, unparseable dates) -> 'unreadable', never
 * verified. Mirrors salesnav_allowance_limits, which decides the same in the database for every reservation.
 */
export async function readMemberSubscriptionEligibility(org: string, memberId: string, deps: SalesNavStoreDeps = {}): Promise<MemberSubscriptionEligibility> {
  const unreadable: MemberSubscriptionEligibility = { state: 'unreadable', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null };
  const unverified: MemberSubscriptionEligibility = { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null };
  const member = canonicalMemberId(memberId);
  if (typeof org !== 'string' || !org || !member) return unverified;
  const table = deps.table ?? ownedDbTable;
  let r: Array<Record<string, unknown>> | null;
  try {
    r = rows(await table(ELIGIBILITY).select('mechanism, evidence_ref, verified_at, expires_at, revoked_at, tpig_consent_record_id, agreement_version, consent_text_version')
      .eq('organization_id', org).eq('member_id', member).eq('provider', PROVIDER).eq('product', PRODUCT).limit(1));
  } catch { r = null; }
  if (!r) return unreadable;
  const row = r[0];
  if (!row) return unverified;
  // D-1: a record's reference travels with every state that has one; a reference that is not a reference is malformed
  const evidenceRef = typeof row.evidence_ref === 'string' && EVIDENCE_REF.test(row.evidence_ref) ? row.evidence_ref : null;
  if (row.revoked_at !== null && row.revoked_at !== undefined) return { ...unverified, evidenceRef };
  const company = row.mechanism === SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM;
  if ((row.mechanism !== SALESNAV_ELIGIBILITY_MECHANISM && !company) || !evidenceRef) return unreadable;
  // 060: an attestation without the acceptance it was made under is malformed (the attestation_fields CHECK forbids it)
  if (company && (typeof row.tpig_consent_record_id !== 'string' || !UUID.test(row.tpig_consent_record_id)
    || typeof row.agreement_version !== 'string' || !row.agreement_version)) return unreadable;
  const verifiedAt = typeof row.verified_at === 'string' ? Date.parse(row.verified_at) : Number.NaN;
  const expiresAt = typeof row.expires_at === 'string' ? Date.parse(row.expires_at) : Number.NaN;
  if (!Number.isFinite(verifiedAt) || !Number.isFinite(expiresAt) || expiresAt <= verifiedAt) return unreadable;
  const now = (deps.now ?? (() => new Date()))().getTime();
  const base = {
    state: expiresAt > now ? 'verified' as const : 'expired' as const,
    verifiedAt: new Date(verifiedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(), evidenceRef,
  };
  // a Super Admin row keeps its exact 050 shape; an attestation adds the acceptance it relies on
  return company
    ? { ...base, mechanism: SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM, tpigConsentRecordId: String(row.tpig_consent_record_id), agreementVersion: String(row.agreement_version),
      ...(typeof row.consent_text_version === 'string' ? { consentTextVersion: row.consent_text_version } : {}) }
    : { ...base, mechanism: SALESNAV_ELIGIBILITY_MECHANISM };
}

/** G-SNDA-D3 Q2: the database's own refusals, told apart by SQLSTATE + constraint name / the trigger's HINT. */
const PRIOR_REFS_BOUND = 'salesnav_account_eligibility_prior_refs_bound';
const NEW_EVIDENCE_HINT = 'snda_new_evidence_required';
/** 060: the trigger's pairing refusal (a mechanism changes only with a new reference; renew only by its own role). */
const PAIRING_HINT = 'snca_actor_mechanism_pairing';
/** 060, owner (b): the trigger's sticky refusal (a record a Super Admin revoked; only a Super Admin restores it). */
const SUPER_ADMIN_REVOKED_HINT = 'snda_super_admin_revoked';
function eligibilityWriteError(err: unknown): { ok: false; error: 'EVIDENCE_HISTORY_FULL' | 'NEW_EVIDENCE_REQUIRED' | 'SUPER_ADMIN_REVOKED' | 'WRITE_FAILED' } {
  const e = (err && typeof err === 'object' ? err : {}) as { code?: unknown; hint?: unknown; message?: unknown; details?: unknown };
  if (e.code === '23514') {
    // the 100-reference CAP: the named CHECK (PostgREST carries the constraint name only inside the message / details)
    const where = `${typeof e.message === 'string' ? e.message : ''} ${typeof e.details === 'string' ? e.details : ''}`;
    if (where.includes(`"${PRIOR_REFS_BOUND}"`)) return { ok: false, error: 'EVIDENCE_HISTORY_FULL' };
    // the trigger's own refusal (a race the pre-check missed): every RAISE carries this HINT
    if (e.hint === NEW_EVIDENCE_HINT || e.hint === PAIRING_HINT) return { ok: false, error: 'NEW_EVIDENCE_REQUIRED' };
    if (e.hint === SUPER_ADMIN_REVOKED_HINT) return { ok: false, error: 'SUPER_ADMIN_REVOKED' };
  }
  return { ok: false, error: 'WRITE_FAILED' };
}

/**
 * Super Admin: record (or renew) seat evidence for (company, member) - a REFERENCE to the evidence (never the evidence
 * or personal data) and an expiry after now, within 400 days. verified_by / updated_by are the RESOLVED actor; the
 * database stamps verified_at from its own clock and audits the change.
 * D-3 (owner), made airtight by G-SNDA-D2: a REVOKED record is restored only with NEW evidence - a reference NEVER
 * used before for this account (the trigger keeps prior_refs) - else NEW_EVIDENCE_REQUIRED; the trigger refuses the
 * same, independently. A new reference may keep the same expiry. An unrevoked record may be renewed with its own
 * reference.
 */
export async function recordSeatEvidence(
  actor: AllowanceActor,
  input: { organizationId: string; memberId: string; evidenceRef: string; expiresAt: string; mustExist?: boolean },
  deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult | { ok: false; error: 'NO_RECORD' | 'NEW_EVIDENCE_REQUIRED' | 'EVIDENCE_HISTORY_FULL' | 'SUPER_ADMIN_REVOKED' }> {
  if (!okActor(actor) || actor.role !== 'super_admin') return fail('FORBIDDEN');
  const member = canonicalMemberId(input.memberId);
  if (!member || typeof input.organizationId !== 'string' || !input.organizationId) return fail('INVALID');
  if (typeof input.evidenceRef !== 'string' || !EVIDENCE_REF.test(input.evidenceRef)) return fail('INVALID');
  const now = (deps.now ?? (() => new Date()))();
  const exp = typeof input.expiresAt === 'string' ? Date.parse(input.expiresAt) : Number.NaN;
  if (!Number.isFinite(exp) || exp <= now.getTime() || exp > now.getTime() + MAX_SEAT_EVIDENCE_DAYS * 86400_000) return fail('INVALID');
  const owned = await owns(input.organizationId, member, deps);
  if (owned === 'unreadable') return fail('UNREADABLE');
  if (!owned) return fail('NOT_OWNED');
  const table = deps.table ?? ownedDbTable;
  const patch = {
    mechanism: SALESNAV_ELIGIBILITY_MECHANISM, verified_by: actor.userId, evidence_ref: input.evidenceRef,
    verified_at: now.toISOString(), expires_at: new Date(exp).toISOString(), revoked_at: null, revoked_by: null, ...stamp(actor),
  };
  try {
    const existing = rows(await table(ELIGIBILITY).select('member_id, mechanism, evidence_ref, revoked_by, prior_refs').eq('organization_id', input.organizationId)
      .eq('member_id', member).eq('provider', PROVIDER).eq('product', PRODUCT).limit(1));
    if (!existing) return fail('UNREADABLE');
    if (input.mustExist && !existing.length) return { ok: false, error: 'NO_RECORD' };
    // 060 (the trigger's pairing, mirrored): a Company Admin attestation becomes Super Admin evidence only with a NEW reference
    if (existing[0] && existing[0].evidence_ref === input.evidenceRef && existing[0].mechanism !== SALESNAV_ELIGIBILITY_MECHANISM) {
      return { ok: false, error: 'NEW_EVIDENCE_REQUIRED' };
    }
    // G-SNDA-D2: the trigger's rule, mirrored (the trigger is the authority and refuses the same, independently):
    // the SAME ref on a revoked record is an un-revoke / renewal -> refused; a NEW ref that was used EVER before for
    // this account (prior_refs) -> refused; anything else (incl. a new ref with the same expiry) is allowed.
    const prior = existing[0];
    if (prior) {
      const revoked = prior.revoked_by !== null && prior.revoked_by !== undefined;
      const usedBefore = Array.isArray(prior.prior_refs) && (prior.prior_refs as unknown[]).includes(input.evidenceRef);
      if ((prior.evidence_ref === input.evidenceRef && revoked) || (prior.evidence_ref !== input.evidenceRef && usedBefore)) {
        return { ok: false, error: 'NEW_EVIDENCE_REQUIRED' };
      }
    }
    const r = existing.length
      ? await table(ELIGIBILITY).update(patch).eq('organization_id', input.organizationId).eq('member_id', member)
        .eq('provider', PROVIDER).eq('product', PRODUCT) as DbResult
      : await table(ELIGIBILITY).insert({ organization_id: input.organizationId, member_id: member, provider: PROVIDER, product: PRODUCT, ...patch }) as DbResult;
    if (r.error) return eligibilityWriteError(r.error);
    return { ok: true };
  } catch { return fail('WRITE_FAILED'); }
}

/**
 * Revoke a seat record (the record stays, revoked; the member is ineligible at once). Super Admin: any record, and
 * the revoke is STICKY (060, owner (b): only a Super Admin restores it; the trigger stamps revoked_role). Company
 * Admin of the OWNING company (060): its own company's record (either mechanism); not sticky - it may re-attest with a
 * NEW reference. A record that is already revoked is left as it is for a Company Admin (a Super Admin's revoke is
 * never re-stamped as a Company Admin's).
 */
export async function revokeSeatEvidence(
  actor: AllowanceActor, input: { organizationId: string; memberId: string }, deps: SalesNavStoreDeps = {},
): Promise<AllowanceResult | { ok: false; error: 'NO_RECORD' }> {
  if (!okActor(actor) || !mayAdministerAccounts(actor, input.organizationId)) return fail('FORBIDDEN');
  const member = canonicalMemberId(input.memberId);
  if (!member || typeof input.organizationId !== 'string' || !input.organizationId) return fail('INVALID');
  const table = deps.table ?? ownedDbTable;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  try {
    const existing = rows(await table(ELIGIBILITY).select('member_id, revoked_by').eq('organization_id', input.organizationId).eq('member_id', member)
      .eq('provider', PROVIDER).eq('product', PRODUCT).limit(1));
    if (!existing) return fail('UNREADABLE');
    if (!existing.length) return { ok: false, error: 'NO_RECORD' };
    if (actor.role === 'company_admin' && existing[0].revoked_by !== null && existing[0].revoked_by !== undefined) return { ok: true };
    let q = table(ELIGIBILITY).update({ revoked_at: now, revoked_by: actor.userId, ...stamp(actor) })
      .eq('organization_id', input.organizationId).eq('member_id', member).eq('provider', PROVIDER).eq('product', PRODUCT);
    // G-SEATS060-D1 G60-3: a Company Admin revokes only a record that is STILL unrevoked (a revoke that committed since
    // the read stands as written; the record is revoked either way). A Super Admin re-revoke is written (sticky, 060).
    if (actor.role === 'company_admin') q = q.is('revoked_by', null);
    const r = await q as DbResult;
    return r.error ? fail('WRITE_FAILED') : { ok: true };
  } catch { return fail('WRITE_FAILED'); }
}

/**
 * For the Super Admin panel and the Company Admin "Team seats" panel: every member the company OWNS with its
 * eligibility state, the MECHANISM of its record (060), expiry, reference, allocation.
 */
export async function listSeatEligibility(org: string, deps: SalesNavStoreDeps = {}): Promise<Array<{
  memberId: string; state: SubscriptionEligibilityState; mechanism: string | null; verifiedAt: string | null; expiresAt: string | null;
  evidenceRef: string | null; dailyAllocation: number | null; suspended: boolean;
}> | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  let owners: Array<Record<string, unknown>> | null; let accounts: Array<Record<string, unknown>> | null;
  try {
    owners = rows(await table(OWNER).select('member_id').eq('organization_id', org));
    accounts = rows(await table(ACCOUNT).select('member_id, daily_allocation, suspended').eq('organization_id', org));
  } catch { return 'unreadable'; }
  if (!owners || !accounts) return 'unreadable';
  const out = [];
  for (const o of owners) {
    const memberId = String(o.member_id);
    const e = await readMemberSubscriptionEligibility(org, memberId, deps);
    if (e.state === 'unreadable') return 'unreadable';
    const acct = accounts.find((a) => a.member_id === memberId);
    out.push({
      // D-1: the read's own evidenceRef (a revoked record shows the reference that can NOT be reused, D-3)
      memberId, state: e.state, mechanism: e.mechanism, verifiedAt: e.verifiedAt, expiresAt: e.expiresAt, evidenceRef: e.evidenceRef,
      dailyAllocation: typeof acct?.daily_allocation === 'number' ? acct.daily_allocation : null,
      suspended: acct?.suspended === true,
    });
  }
  return out;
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

// -- 060: Company Admin SEAT ATTESTATION (owner D-3 changed 2026-12-04; design round32 accepted) -----------------------

/** The TPIG decision attestSeat needs (governanceService.decideIntegrationAgreement). Tests inject a double. */
export type DecideAgreement = (req: { organizationId: string; providerKey: string }) => Promise<TpigDecision>;
const defaultDecideAgreement: DecideAgreement = async (req) => (await import('../tpig/governanceService')).decideIntegrationAgreement(req);

/** §3 / CT D-B: which limit decided expires_at - the chosen term, or the seat's paid-through date (never outlasted). */
export type AttestationBindingLimit = 'term' | 'paid_through';
export type AttestResult =
  | { readonly ok: true; readonly expiresAt: string; readonly bindingLimit: AttestationBindingLimit; readonly paidThrough: string }
  | Exclude<AllowanceResult, { readonly ok: true }>
  | {
    readonly ok: false;
    readonly error: 'NO_RECORD' | 'NEW_EVIDENCE_REQUIRED' | 'EVIDENCE_HISTORY_FULL' | 'SUPER_ADMIN_REVOKED' | 'AGREEMENT_NOT_ACCEPTED' | 'CONSENT_TEXT_MISMATCH'
      /** §3: no approved, non-placeholder SN agreement section to attest to (draft / missing / unreadable) - nothing attested. */
      | 'ATTESTATION_TEXT_UNAVAILABLE'
      /** CT D-B: the paid-through evidence row could not be written - the attestation is refused (never a seat without it). */
      | 'EVIDENCE_NOT_RECORDED';
  };

/** CT D-B: a calendar date YYYY-MM-DD that really exists (no 02-30), as the UTC end of that day. null = not one. */
function paidThroughEnd(v: unknown): Date | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const [y, m, d] = v.split('-').map(Number);
  const end = new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999));
  if (end.getUTCFullYear() !== y || end.getUTCMonth() !== m - 1 || end.getUTCDate() !== d) return null;
  return end;
}

/**
 * Company Admin of the OWNING company: attest (or renew, mustExist) that a linked account holds a Sales Navigator
 * seat. Owner (a): ONLY that company's Company Admin, server-resolved (a member, a Super Admin, another company's admin
 * or a hand-built actor -> FORBIDDEN). Owner (c): the term is 365 days unless chosen, an integer 1..400 (else
 * INVALID). It needs the company's ACTIVE, CURRENT Sales Navigator TPIG acceptance (else AGREEMENT_NOT_ACCEPTED; an
 * unreadable decision -> UNREADABLE) and records WHICH acceptance (consent record id + accepted version) and WHICH
 * wording (version + sha256, checked against the server's - else CONSENT_TEXT_MISMATCH). Owner (b): a record a Super
 * Admin revoked -> SUPER_ADMIN_REVOKED. A reference is never reused under either mechanism (050's prior_refs is
 * shared) -> NEW_EVIDENCE_REQUIRED. The trigger refuses the same, independently, and its refusals map by HINT.
 */
export async function attestSeat(
  actor: AllowanceActor,
  input: {
    organizationId: string; memberId: string; evidenceRef: string; consentTextVersion: string; consentTextHash: string; termDays?: number;
    /** CT D-B (legal gap G1): REQUIRED - the seat's paid-through date, YYYY-MM-DD, today or later (UTC). */
    paidThrough?: string; mustExist?: boolean;
  },
  deps: SalesNavStoreDeps & { decideAgreement?: DecideAgreement; /** Tests only: the agreement catalogue (default: the repository's). */ catalogue?: AgreementCatalogue } = {},
): Promise<AttestResult> {
  if (!okActor(actor) || actor.role !== 'company_admin' || actor.organizationId !== input?.organizationId) return fail('FORBIDDEN');
  // §3 (SN B1 kept): the wording is the APPROVED, non-placeholder SN agreement's seat_attestation section - a draft /
  // placeholder / missing section / unreadable catalogue is never attested to. Before any read or write. The Super Admin
  // seat-evidence path (recordSeatEvidence) does not use this text and is unaffected.
  const wording = seatAttestationText(deps.catalogue);
  if (wording.status !== 'ok') return { ok: false, error: 'ATTESTATION_TEXT_UNAVAILABLE' };
  const member = canonicalMemberId(input.memberId);
  if (!member || typeof input.organizationId !== 'string' || !UUID.test(input.organizationId)) return fail('INVALID');
  if (typeof input.evidenceRef !== 'string' || !EVIDENCE_REF.test(input.evidenceRef)) return fail('INVALID');
  const termDays = input.termDays === undefined ? DEFAULT_SEAT_ATTESTATION_DAYS : input.termDays;
  if (!isInt(termDays, 1, MAX_SEAT_EVIDENCE_DAYS)) return fail('INVALID');
  const now0 = (deps.now ?? (() => new Date()))();
  // CT D-B: the paid-through date is REQUIRED, a real date, and not in the past (UTC calendar day)
  const paidEnd = paidThroughEnd(input.paidThrough);
  if (!paidEnd || paidEnd.getTime() < now0.getTime()) return fail('INVALID');
  if (input.consentTextVersion !== wording.version || input.consentTextHash !== wording.sha256) {
    return { ok: false, error: 'CONSENT_TEXT_MISMATCH' };
  }
  const owned = await owns(input.organizationId, member, deps);
  if (owned === 'unreadable') return fail('UNREADABLE');
  if (!owned) return fail('NOT_OWNED');
  let d: TpigDecision;
  try {
    d = await (deps.decideAgreement ?? defaultDecideAgreement)({ organizationId: input.organizationId, providerKey: SALESNAV_TPIG_PROVIDER });
  } catch { return fail('UNREADABLE'); }
  if (!d || typeof d !== 'object' || d.state === 'unreadable') return fail('UNREADABLE');
  if (d.allowed !== true || typeof d.consentRecordId !== 'string' || !UUID.test(d.consentRecordId)
    || typeof d.acceptedVersion !== 'string' || !d.acceptedVersion) return { ok: false, error: 'AGREEMENT_NOT_ACCEPTED' };
  const now = now0;
  const table = deps.table ?? ownedDbTable;
  // CT D-B: the attestation never outlasts the seat's paid-through date - the EARLIER limit binds
  const termEnd = new Date(now.getTime() + termDays * 86400_000);
  const bindingLimit: AttestationBindingLimit = paidEnd.getTime() < termEnd.getTime() ? 'paid_through' : 'term';
  const expiresAt = (bindingLimit === 'paid_through' ? paidEnd : termEnd).toISOString();
  try {
    const existing = rows(await table(ELIGIBILITY).select('member_id, mechanism, evidence_ref, revoked_by, revoked_role, prior_refs')
      .eq('organization_id', input.organizationId).eq('member_id', member).eq('provider', PROVIDER).eq('product', PRODUCT).limit(1));
    if (!existing) return fail('UNREADABLE');
    if (input.mustExist && !existing.length) return { ok: false, error: 'NO_RECORD' };
    const prior = existing[0];
    if (prior) {
      const revoked = prior.revoked_by !== null && prior.revoked_by !== undefined;
      // owner (b), the trigger's rule mirrored: a pre-060 revoked row has no revoked_role - only a Super Admin could revoke then
      if (revoked && (prior.revoked_role ?? 'super_admin') === 'super_admin') return { ok: false, error: 'SUPER_ADMIN_REVOKED' };
      const usedBefore = Array.isArray(prior.prior_refs) && (prior.prior_refs as unknown[]).includes(input.evidenceRef);
      const sameRef = prior.evidence_ref === input.evidenceRef;
      // 050's rule (same ref on a revoked record; a ref used EVER before) + 060's pairing (a Super Admin record
      // becomes an attestation only with a NEW reference)
      if ((sameRef && (revoked || prior.mechanism !== SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM)) || (!sameRef && usedBefore)) {
        return { ok: false, error: 'NEW_EVIDENCE_REQUIRED' };
      }
    }
    // CT D-B: the EVIDENCE first - which limit bound and the paid-through date, in audit_events, in this request. A failed
    // write refuses the attestation (no attested seat without its evidence; nothing below runs). PL-267 moves the
    // paid-through date into its own column + CHECK before GA.
    // G F3 on §3: the row records an ATTEMPT ('...attempted'), written before the eligibility write; if that write then
    // fails, a best-effort '...write_failed' row with the same metadata marks the attempt as not recorded.
    const evidence = {
      company_id: input.organizationId, actor_user_id: actor.userId, actor_type: 'user',
      resource_type: 'salesnav_account_eligibility', resource_id: null, severity: 'info',
      metadata: {
        member_id: member, evidence_ref: input.evidenceRef, paid_through: input.paidThrough, term_days: termDays, binding_limit: bindingLimit,
        expires_at: expiresAt, consent_text_version: wording.version, agreement_version: d.acceptedVersion, tpig_consent_record_id: d.consentRecordId,
      },
    };
    try {
      const a = await table('audit_events').insert({ ...evidence, action: 'salesnav.seat_attestation.attempted' }) as DbResult;
      if (!a || a.error) return { ok: false, error: 'EVIDENCE_NOT_RECORDED' };
    } catch { return { ok: false, error: 'EVIDENCE_NOT_RECORDED' }; }
    const markFailed = async () => {
      try { await table('audit_events').insert({ ...evidence, severity: 'warning', action: 'salesnav.seat_attestation.write_failed' }); } catch { /* best effort */ }
    };
    const patch = {
      mechanism: SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM, verified_by: actor.userId, evidence_ref: input.evidenceRef,
      verified_at: now.toISOString(), expires_at: expiresAt,
      revoked_at: null, revoked_by: null, tpig_consent_record_id: d.consentRecordId, agreement_version: d.acceptedVersion,
      consent_text_version: wording.version, consent_text_hash: wording.sha256, ...stamp(actor),
    };
    let r: DbResult;
    try {
      r = existing.length
        ? await table(ELIGIBILITY).update(patch).eq('organization_id', input.organizationId).eq('member_id', member)
          .eq('provider', PROVIDER).eq('product', PRODUCT) as DbResult
        : await table(ELIGIBILITY).insert({ organization_id: input.organizationId, member_id: member, provider: PROVIDER, product: PRODUCT, ...patch }) as DbResult;
    } catch { await markFailed(); return fail('WRITE_FAILED'); }
    if (!r || r.error) { await markFailed(); return r ? eligibilityWriteError(r.error) : fail('WRITE_FAILED'); }
    return { ok: true, expiresAt, bindingLimit, paidThrough: input.paidThrough as string };
  } catch { return fail('WRITE_FAILED'); }
}
