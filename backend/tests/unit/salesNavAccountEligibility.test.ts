/**
 * Round 32, package B (owner brief section 5): Sales Navigator ACCOUNT ELIGIBILITY - nine separate signals and the
 * rules, each with a control. Synthetic identities only (no LinkedIn data; the member ids are made-up canonical
 * shapes). Nothing reads .env; no network.
 */
import { fixturePort } from '../helpers/tpigCurrencyFixturePort';
import {
  accountRefusal, AUTHORISED_SUBSCRIPTION_MECHANISMS, evaluateRequestReadiness, normaliseSubscription, toAccountReadinessSignal,
  type SalesNavEligibilitySignals, type SubscriptionSignal,
} from '../../services/salesNav/accountEligibility';
import {
  checkAccountEligibility, NO_SUBSCRIPTION_VERIFIER, withAccountEligibility, type AccountGateDeps,
} from '../../services/salesNav/accountEligibilityGate';
import { agreementFromReason, readSalesNavEligibility, type EligibilityReadDeps } from '../../services/salesNav/accountEligibilityRead';
import { isUnreadableGovernanceReason } from '../../services/automationControlPlane/executionGovernance';
import { gateCategory } from '../../services/automationControlPlane/customerExecutionStatus';
import { rowsTable } from '../helpers/controlTowerDoubles';
import { fakeDb } from '../helpers/salesNavFakeDb';

/**
 * Integration (CT/G ruling): the allowance is C's (20270316000050 salesnav_allowance_status via store.allowanceStatusToday),
 * never resolveDailyCap. A double of that RPC: this account's allowance + the company's aggregate + the refusal word.
 */
function statusRpc(row: { member_allowance?: number; member_consumed?: number; company_allowance?: number; company_consumed?: number; refusal?: string | null } | 'error' = {}) {
  return jest.fn(async (fn: string) => {
    if (fn !== 'salesnav_allowance_status' || row === 'error') return { data: null, error: { message: 'down' }, status: 500 };
    return { data: [{ member_allowance: 150, member_consumed: 40, company_allowance: 300, company_consumed: 40, refusal: null, ...row }], error: null, status: 200 };
  });
}

/** The quota rows (salesnav_daily_quota) in the shared 073/074 fake, which answers PostgREST statuses like the real one. */
function quotaDb(consumed: number) {
  const db = fakeDb();
  db.t.salesnav_daily_quota.push({ organization_id: 'org-elig', member_id: 'ACoAAAeligMember00001', usage_day: '2026-12-03', consumed });
  return db;
}

const ORG = 'org-elig';
const USER = 'user-elig';
const M1 = 'ACoAAAeligMember00001';
const M2 = 'ACoAAAeligMember00002';
const NOW = new Date('2026-12-03T12:00:00Z');
const MECH = 'synthetic_authorised_mechanism';
const VERIFIED: SubscriptionSignal = { state: 'verified', mechanism: MECH, verifiedAt: '2026-12-03T11:00:00.000Z', expiresAt: null };
const ALLOWANCE = { dailyLimit: 150, usedToday: 10, remaining: 140 };

/** Every gate open: the CONTROL every rule below flips exactly one signal of. */
const OPEN: SalesNavEligibilitySignals = {
  omnivyraUser: 'present', companyMembership: 'active', linkedinOAuth: 'not_checked', providerIdentity: 'bound',
  subscription: VERIFIED, chromeSession: 'ready', managedBrowserSession: 'login_disabled', agreement: 'accepted',
  providerAuthorisation: { extension: true, playwright: false }, integration: 'enabled',
};
const ready = (over: Partial<SalesNavEligibilitySignals> = {}, allowance: typeof ALLOWANCE | null = ALLOWANCE) =>
  evaluateRequestReadiness({ ...OPEN, ...over }, allowance);

describe('the control: every gate open', () => {
  it('can submit, the account is eligible, Chrome is ready, no blocker', () => {
    const r = ready();
    expect(r).toMatchObject({ canSubmit: true, blockers: [], account: { eligible: true, refusal: null } });
    expect(r.states).toContain('chrome_ready');
    expect(r.states).toContain('managed_browser_unavailable');
  });
});

describe('the rules (section 5), each against the control', () => {
  it.each([
    ['free LinkedIn account', { subscription: { ...VERIFIED, state: 'free_account' } }, 'free_linkedin_account'],
    ['unverified subscription', { subscription: { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null } }, 'subscription_unverified'],
    ['expired subscription', { subscription: { ...VERIFIED, state: 'expired' } }, 'subscription_expired'],
    ['unreadable subscription', { subscription: { ...VERIFIED, state: 'unreadable' } }, 'subscription_unreadable'],
    ['disconnected (no bound member)', { providerIdentity: 'unbound' }, 'account_not_connected'],
    ['identity mismatch', { providerIdentity: 'mismatch' }, 'identity_mismatch'],
    ['departed member', { companyMembership: 'departed' }, 'member_departed'],
    ['company inactive', { companyMembership: 'company_inactive' }, 'company_inactive'],
    ['membership unreadable (never "member")', { companyMembership: 'unreadable' }, 'membership_unreadable'],
    ['no Omnivyra user', { omnivyraUser: 'missing' }, 'user_unknown'],
  ] as Array<[string, Partial<SalesNavEligibilitySignals>, string]>)('%s -> refused %s', (_l, over, refusal) => {
    const r = ready(over);
    expect(r.canSubmit).toBe(false);
    expect(r.account).toEqual({ eligible: false, refusal });
    expect(r.blockers[0]).toBe(refusal);
    expect(ready().canSubmit).toBe(true);                       // control
  });

  it('OAuth NEVER proves a subscription: OAuth connected + unverified is refused; OAuth absent + verified passes', () => {
    const unverified = { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null } as const;
    expect(ready({ linkedinOAuth: 'connected', subscription: unverified }).account.refusal).toBe('subscription_unverified');
    expect(ready({ linkedinOAuth: 'not_connected' }).canSubmit).toBe(true);
    expect(ready({ linkedinOAuth: 'unreadable' }).canSubmit).toBe(true);   // reported only, never a gate
  });

  it('withdrawn consent invalidates eligibility (consent_withdrawn); superseded / pending / unreadable each refuse', () => {
    expect(ready({ agreement: 'withdrawn' }).blockers).toEqual(['consent_withdrawn']);
    expect(ready({ agreement: 'superseded' }).blockers).toEqual(['agreement_superseded']);
    expect(ready({ agreement: 'not_evaluated' }).blockers).toEqual(['agreement_pending']);
    expect(ready({ agreement: 'pending' }).blockers).toEqual(['agreement_pending']);
    expect(ready({ agreement: 'unreadable' }).blockers).toEqual(['agreement_unreadable']);
    expect(toAccountReadinessSignal({ ...OPEN, agreement: 'withdrawn' }, false).subscription).toEqual({ state: 'not_eligible', reason: 'consent_withdrawn' });
    expect(ready({ agreement: 'accepted' }).canSubmit).toBe(true);
  });

  it('a REVOKED Chrome session is refused (chrome_session_revoked); a stale / wrong-product one leaves no engine', () => {
    expect(ready({ chromeSession: 'revoked' }).blockers).toEqual(['chrome_session_revoked']);
    expect(ready({ chromeSession: 'revoked' }).states).toContain('account_auth_unavailable');
    expect(ready({ chromeSession: 'stale' }).blockers).toEqual(['no_execution_engine']);
    expect(ready({ chromeSession: 'wrong_product' }).blockers).toEqual(['no_execution_engine']);
    expect(ready({ chromeSession: 'not_connected', managedBrowserSession: 'ready', providerAuthorisation: { extension: true, playwright: true } }).canSubmit).toBe(true);
  });

  it('provider authorisation is SEPARATE: a ready session + an accepted agreement is not enough without the legal switch', () => {
    const r = ready({ providerAuthorisation: { extension: false, playwright: false } });
    expect(r.blockers).toEqual(['provider_authorisation_pending', 'no_execution_engine']);
    expect(r.engines.chrome).toEqual({ ready: false, why: 'provider_authorisation_pending' });
    // the managed browser's session alone does not borrow the extension's switch
    const m = ready({ chromeSession: 'not_connected', managedBrowserSession: 'ready', providerAuthorisation: { extension: true, playwright: false } });
    expect(m.engines.managedBrowser).toEqual({ ready: false, why: 'provider_authorisation_pending' });
    expect(m.canSubmit).toBe(false);
  });

  it('allowance: exhausted and unreadable both close submit (unreadable is never "plenty")', () => {
    expect(ready({}, { dailyLimit: 150, usedToday: 150, remaining: 0 }).blockers).toEqual(['allowance_exhausted']);
    expect(ready({}, null).blockers).toEqual(['allowance_unreadable']);
    expect(ready({}, { dailyLimit: 150, usedToday: 149, remaining: 1 }).canSubmit).toBe(true);
  });

  it('integration: not enabled / suspended / notice not accepted / unreadable each refuse', () => {
    expect(ready({ integration: 'not_enabled' }).blockers).toEqual(['integration_not_enabled']);
    expect(ready({ integration: 'suspended' }).blockers).toEqual(['integration_suspended']);
    expect(ready({ integration: 'suspended' }).states).toContain('integration_suspended');
    expect(ready({ integration: 'notice_not_accepted' }).blockers).toEqual(['notice_not_accepted']);
    expect(ready({ integration: 'unreadable' }).blockers).toEqual(['integration_unreadable']);
  });
});

describe('subscription verification: only an AUTHORISED mechanism verifies; unverified fails closed', () => {
  it('CT/G ruling + 060 (owner D-3 changed): the production list is exactly Super Admin seat evidence and the Company Admin attestation; any OTHER mechanism is still unverified', () => {
    expect(AUTHORISED_SUBSCRIPTION_MECHANISMS).toEqual(['super_admin_seat_evidence', 'company_admin_seat_attestation']);
    expect(normaliseSubscription({ state: 'verified', mechanism: MECH, verifiedAt: NOW.toISOString() }, NOW).state).toBe('unverified');
  });
  it('control: the same answer from an authorised mechanism verifies', () => {
    expect(normaliseSubscription({ state: 'verified', mechanism: MECH, verifiedAt: '2026-12-03T10:00:00Z' }, NOW, [MECH]).state).toBe('verified');
  });
  it('an expiry in the past is expired; a future verifiedAt, an unparseable expiry or a missing verifiedAt is unverified', () => {
    const base = { state: 'verified' as const, mechanism: MECH, verifiedAt: '2026-12-01T00:00:00Z' };
    expect(normaliseSubscription({ ...base, expiresAt: '2026-12-02T00:00:00Z' }, NOW, [MECH]).state).toBe('expired');
    expect(normaliseSubscription({ ...base, expiresAt: '2027-01-01T00:00:00Z' }, NOW, [MECH]).state).toBe('verified');
    expect(normaliseSubscription({ ...base, verifiedAt: '2026-12-04T00:00:00Z' }, NOW, [MECH]).state).toBe('unverified');
    expect(normaliseSubscription({ ...base, expiresAt: 'soon' }, NOW, [MECH]).state).toBe('unverified');
    expect(normaliseSubscription({ state: 'verified', mechanism: MECH }, NOW, [MECH]).state).toBe('unverified');
    expect(normaliseSubscription(null, NOW, [MECH]).state).toBe('unverified');
    expect(normaliseSubscription({ state: 'free_account' }, NOW, [MECH]).state).toBe('free_account');
  });
});

describe('the account gate (composed after TPIG in THE execution governance)', () => {
  const OPEN_TPIG = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g;
  const good: AccountGateDeps = {
    membership: async () => 'active', binding: { path: 'salesnav_member_bindings', memberFor: async () => M1, boundInCompany: async () => true, bind: async () => ({ outcome: 'bound' }) as never },
    subscription: { readMemberSubscriptionEligibility: async () => ({ state: 'verified', mechanism: MECH, verifiedAt: '2026-12-03T11:00:00Z' }) },
    authorisedMechanisms: [MECH], now: () => NOW,
  };
  const ctx = { organizationId: ORG, initiatedBy: USER };
  const gateOpen = { allowed: true, reason: 'cleared' };

  it('THE production default (C\'s seat-evidence read through the adapter): no record -> closed account_eligibility:subscription_unverified', async () => {
    const gov = withAccountEligibility(OPEN_TPIG, { ...good, subscription: undefined, authorisedMechanisms: undefined, store: { table: fakeDb().table } });
    expect(await gov(ctx, 'extension', gateOpen)).toEqual({ allowed: false, reason: 'account_eligibility:subscription_unverified' });
    expect(NO_SUBSCRIPTION_VERIFIER).toBeDefined();
    expect(gateCategory('account_eligibility:subscription_unverified')).toBe('subscription_unverified');
  });
  it('control: an eligible account passes the provider gate decision through unchanged', async () => {
    expect(await withAccountEligibility(OPEN_TPIG, good)(ctx, 'extension', gateOpen)).toEqual(gateOpen);
  });
  it('a closed provider gate / TPIG is returned UNCHANGED and the account is not even read', async () => {
    const membership = jest.fn(async () => 'active' as const);
    const gov = withAccountEligibility(OPEN_TPIG, { ...good, membership });
    expect(await gov(ctx, 'extension', { allowed: false, reason: 'legal_not_cleared' })).toEqual({ allowed: false, reason: 'legal_not_cleared' });
    const tpigClosed = withAccountEligibility(async () => ({ allowed: false, reason: 'tpig_agreement:withdrawn' }), { ...good, membership });
    expect(await tpigClosed(ctx, 'extension', gateOpen)).toEqual({ allowed: false, reason: 'tpig_agreement:withdrawn' });
    expect(membership).not.toHaveBeenCalled();
  });
  it.each([
    ['departed member', { membership: async () => 'departed' as const }, 'account_eligibility:member_departed'],
    ['company inactive', { membership: async () => 'company_inactive' as const }, 'account_eligibility:company_inactive'],
    ['no bound member', { binding: { ...good.binding!, memberFor: async () => null } }, 'account_eligibility:account_not_connected'],
    ['free account', { subscription: { readMemberSubscriptionEligibility: async () => ({ state: 'free_account' as const }) } }, 'account_eligibility:free_linkedin_account'],
    ['expired', { subscription: { readMemberSubscriptionEligibility: async () => ({ state: 'verified' as const, mechanism: MECH, verifiedAt: '2026-11-01T00:00:00Z', expiresAt: '2026-12-01T00:00:00Z' }) } }, 'account_eligibility:subscription_expired'],
    ['unauthorised mechanism', { authorisedMechanisms: ['another'] }, 'account_eligibility:subscription_unverified'],
  ] as Array<[string, Partial<AccountGateDeps>, string]>)('%s -> %s (decided, not a read failure)', async (_l, over, reason) => {
    const d = await withAccountEligibility(OPEN_TPIG, { ...good, ...over })(ctx, 'extension', gateOpen);
    expect(d).toEqual({ allowed: false, reason });
    expect(isUnreadableGovernanceReason(reason)).toBe(false);
  });
  it.each([
    ['membership read throws', { membership: async () => { throw new Error('down'); } }],
    ['membership unreadable', { membership: async () => 'unreadable' as const }],
    ['binding unreadable', { binding: { ...good.binding!, memberFor: async () => 'unreadable' as const } }],
    ['verifier throws', { subscription: { readMemberSubscriptionEligibility: async () => { throw new Error('down'); } } }],
  ] as Array<[string, Partial<AccountGateDeps>]>)('%s -> account_eligibility:unreadable (refused, classified a read failure)', async (_l, over) => {
    const d = await withAccountEligibility(OPEN_TPIG, { ...good, ...over })(ctx, 'extension', gateOpen);
    expect(d).toEqual({ allowed: false, reason: 'account_eligibility:unreadable' });
    expect(isUnreadableGovernanceReason(d.reason)).toBe(true);
  });
  it('no run user (a system continuation) is refused user_unknown; the binding of ANOTHER user is never consulted', async () => {
    const memberFor = jest.fn(async () => M1);
    expect(await checkAccountEligibility(ORG, null, { ...good, binding: { ...good.binding!, memberFor } })).toMatchObject({ eligible: false, reason: 'user_unknown' });
    await checkAccountEligibility(ORG, USER, { ...good, binding: { ...good.binding!, memberFor } });
    expect(memberFor).toHaveBeenCalledWith(ORG, USER, expect.anything());
    expect(memberFor).toHaveBeenCalledTimes(1);
  });
});

describe('the signal read (GET /setup eligibility)', () => {
  const base = (over: Partial<EligibilityReadDeps> = {}): EligibilityReadDeps => ({
    env: { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true' }, now: () => NOW,
    table: quotaDb(40).table,
    membership: async () => 'active', oauth: async () => 'connected', agreement: async () => 'accepted',
    gate: async () => ({ allowed: true, reason: 'cleared' }),
    binding: { path: 'salesnav_member_bindings', memberFor: async () => M1, boundInCompany: async () => true, bind: async () => ({}) as never },
    chrome: async () => 'ready', managed: async () => 'login_disabled',
    subscription: { readMemberSubscriptionEligibility: async () => ({ state: 'verified', mechanism: MECH, verifiedAt: '2026-12-03T11:00:00Z' }) },
    authorisedMechanisms: [MECH],
    store: { rpc: statusRpc() },
    ...over,
  });
  it('control: everything open -> canSubmit, C\'s allowance (110 left of 150; company 260 of 300), and NO member id anywhere in the view', async () => {
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base());
    expect(v.readiness.canSubmit).toBe(true);
    expect(v.allowance).toEqual({ dailyLimit: 150, usedToday: 40, remaining: 110, companyCap: 300, companyRemaining: 260, refusal: null });
    expect(v.signals.linkedinOAuth).toBe('connected');
    expect(JSON.stringify(v)).not.toContain(M1);
    expect(v.quantityLimit).toBe('not_supported');
  });
  it('THE production verifier (C\'s seat evidence) with NO record: unverified, submit closed, shown as not_yet_verifiable / seat_not_recorded', async () => {
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base({ subscription: undefined, authorisedMechanisms: undefined }));
    expect(v.signals.subscription.state).toBe('unverified');
    expect(v.readiness.blockers).toEqual(['subscription_unverified']);
    expect(v.accountReadiness.subscription).toEqual({ state: 'not_yet_verifiable', reason: 'seat_not_recorded' });
    expect(v.subscriptionVerification).toEqual({ mechanism: 'authorised' });
  });
  it('the allowance is C\'s, never resolveDailyCap: the STRICTEST remaining, and C\'s refusal closes submit as allowance_refused', async () => {
    const tight = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base({ store: { rpc: statusRpc({ member_allowance: 120, member_consumed: 20, company_allowance: 50, company_consumed: 45 }) } }));
    expect(tight.allowance).toEqual({ dailyLimit: 120, usedToday: 20, remaining: 5, companyCap: 50, companyRemaining: 5, refusal: null });
    expect(tight.readiness.canSubmit).toBe(true);                                                  // control: 5 left
    const refused = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base({ store: { rpc: statusRpc({ member_allowance: 0, member_consumed: 0, refusal: 'company_not_entitled' }) } }));
    expect(refused.allowance).toMatchObject({ dailyLimit: 0, remaining: 0, refusal: 'company_not_entitled' });
    expect(refused.readiness.blockers).toEqual(['allowance_refused']);
    const down = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base({ store: { rpc: statusRpc('error') } }));
    expect(down.allowance).toBeNull();
    expect(down.readiness.blockers).toEqual(['allowance_unreadable']);                             // never a default 150
  });
  it('the legal stop (real strict env read): provider authorisation pending; an UNBOUND user is unavailable_legal_stop', async () => {
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base({ env: {}, binding: { ...base().binding!, memberFor: async () => null } }));
    expect(v.signals.providerAuthorisation).toEqual({ extension: false, playwright: false });
    expect(v.readiness.blockers).toContain('provider_authorisation_pending');
    expect(v.accountReadiness.association).toEqual({ state: 'unavailable_legal_stop' });
    expect(v.allowance).toBeNull();
    expect(v.signals.chromeSession).toBe('account_not_associated');
  });
  it('every read failing -> unreadable signals, never "not a member" / "no account" / "plenty"', async () => {
    const boom = async () => { throw new Error('down'); };
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base({
      membership: boom as never, oauth: boom as never, agreement: boom as never, gate: boom as never,
      binding: { ...base().binding!, memberFor: boom as never },
    }));
    expect(v.signals).toMatchObject({ companyMembership: 'unreadable', linkedinOAuth: 'unreadable', agreement: 'unreadable', integration: 'unreadable', providerIdentity: 'unreadable', chromeSession: 'unreadable' });
    expect(v.readiness.canSubmit).toBe(false);
    expect(v.accountReadiness.association).toEqual({ state: 'unknown' });
  });
  it('the REAL Chrome read: a heartbeat at/before the server revocation watermark is revoked; control: a later one is ready', async () => {
    const seen = '2026-12-03T11:59:00.000Z';
    const ext = rowsTable([{ org_id: ORG, user_id: USER, last_seen: seen, product: 'salesnav', expires_at: '2026-12-04T00:00:00Z' }]);
    const q = quotaDb(40);
    const table = (n: string) => (n === 'extension_sessions' ? ext.table(n) : q.table(n));
    const deps = (watermark: number | null) => base({
      chrome: undefined, table, store: { rpc: statusRpc() },
      availability: { membership: async () => ({ ok: true as const }) },
      revocation: { strongestWatermark: async () => watermark, userRevokedAfter: async () => null },
    });
    const revoked = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, deps(Date.parse(seen) + 1000));
    expect(revoked.signals.chromeSession).toBe('revoked');
    expect(revoked.readiness.blockers).toEqual(['chrome_session_revoked']);
    // C-3 (G): the heartbeat EXACTLY at the watermark is revoked (revocation wins ties, as in the middleware)
    const tie = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, deps(Date.parse(seen)));
    expect(tie.signals.chromeSession).toBe('revoked');
    const ok = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, deps(Date.parse(seen) - 1000));
    expect(ok.signals.chromeSession).toBe('ready');
    // another user's heartbeat is never this user's Chrome session
    const other = rowsTable([{ org_id: ORG, user_id: 'someone-else', last_seen: seen, product: 'salesnav', expires_at: '2026-12-04T00:00:00Z' }]);
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base({
      chrome: undefined, table: (n: string) => (n === 'extension_sessions' ? other.table(n) : rowsTable([]).table(n)),
      availability: { membership: async () => ({ ok: true as const }) }, revocation: { strongestWatermark: async () => null, userRevokedAfter: async () => null },
    }));
    expect(v.signals.chromeSession).toBe('not_connected');
  });
  it('TPIG reasons map to separate agreement signals', () => {
    expect(agreementFromReason({ allowed: true, reason: 'cleared' })).toBe('accepted');
    expect(agreementFromReason({ allowed: false, reason: 'tpig_agreement:withdrawn' })).toBe('withdrawn');
    expect(agreementFromReason({ allowed: false, reason: 'tpig_agreement:not_evaluated' })).toBe('not_evaluated');
    expect(agreementFromReason({ allowed: false, reason: 'tpig_agreement:required' })).toBe('pending');
    expect(agreementFromReason({ allowed: false, reason: 'tpig_agreement:unreadable' })).toBe('unreadable');
  });
});

describe("C-1 (G): the gate evaluates the RUN's member, never only the user's CURRENT binding", () => {
  const OPEN_TPIG = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g;
  const gateOpen = { allowed: true, reason: 'cleared' };
  const ctx = { organizationId: ORG, initiatedBy: USER };
  const boundTo = (m: string | null) => ({ path: 'salesnav_member_bindings' as const, memberFor: async () => m, boundInCompany: async () => true, bind: async () => ({}) as never });
  const perMember = jest.fn(async (_org: string, m: string) => (m === M1
    ? { state: 'expired' as const, mechanism: MECH }
    : { state: 'verified' as const, mechanism: MECH, verifiedAt: '2026-12-03T11:00:00Z' }));
  const deps = (bound: string | null): AccountGateDeps => ({
    membership: async () => 'active', binding: boundTo(bound), subscription: { readMemberSubscriptionEligibility: perMember },
    authorisedMechanisms: [MECH], now: () => NOW,
  });
  beforeEach(() => perMember.mockClear());

  it('an M1 run (M1 expired) after the user REBINDS to a verified M2 is refused member_not_owned (M2 never stands in)', async () => {
    const d = await withAccountEligibility(OPEN_TPIG, deps(M2))({ ...ctx, runMemberId: M1 } as never, 'extension', gateOpen);
    expect(d).toEqual({ allowed: false, reason: 'account_eligibility:member_not_owned' });
  });
  it("the same M1 run while still bound to M1 is refused on M1's OWN subscription (expired), read for M1", async () => {
    const d = await withAccountEligibility(OPEN_TPIG, deps(M1))({ ...ctx, runMemberId: M1 } as never, 'rpa', gateOpen);
    expect(d).toEqual({ allowed: false, reason: 'account_eligibility:subscription_expired' });
    expect(perMember).toHaveBeenCalledWith(ORG, M1);
  });
  it('a run whose user is no longer bound at all is refused member_not_owned', async () => {
    const d = await withAccountEligibility(OPEN_TPIG, deps(null))({ ...ctx, runMemberId: M2 } as never, 'extension', gateOpen);
    expect(d).toEqual({ allowed: false, reason: 'account_eligibility:member_not_owned' });
  });
  it('CONTROL: an M2 run under the M2 binding is allowed (subscription read for M2)', async () => {
    const d = await withAccountEligibility(OPEN_TPIG, deps(M2))({ ...ctx, runMemberId: M2 } as never, 'extension', gateOpen);
    expect(d).toEqual(gateOpen);
    expect(perMember).toHaveBeenCalledWith(ORG, M2);
  });
  it('no run member (a submission resolving its member) falls back to the bound member', async () => {
    expect(await withAccountEligibility(OPEN_TPIG, deps(M2))(ctx, 'extension', gateOpen)).toEqual(gateOpen);
    expect(await withAccountEligibility(OPEN_TPIG, deps(M1))(ctx, 'extension', gateOpen)).toEqual({ allowed: false, reason: 'account_eligibility:subscription_expired' });
  });
  it('checkAccountEligibility answers the RUN member id it evaluated (never dropped)', async () => {
    expect(await checkAccountEligibility(ORG, USER, deps(M2), M2)).toMatchObject({ eligible: true, memberId: M2 });
  });
});

// Owner brief §7 (2026-12-08): the readiness read shows an allowance only after the SAME seat / agreement currency
// check the run gate applies - it reuses the adapter answer it already reads (allowanceDisplay.allowanceAfterCurrency).
describe('owner §7: the readiness read applies the seat / agreement currency check to the allowance', () => {
  const FF = 'forward_flow_A_stamped_then_B_accepted_A_live';
  const base = (subscription: unknown): EligibilityReadDeps => ({
    env: { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true' }, now: () => NOW, table: quotaDb(40).table,
    membership: async () => 'active', oauth: async () => 'connected', agreement: async () => 'accepted',
    gate: async () => ({ allowed: true, reason: 'cleared' }),
    binding: { path: 'salesnav_member_bindings', memberFor: async () => M1, boundInCompany: async () => true, bind: async () => ({}) as never },
    chrome: async () => 'ready', managed: async () => 'login_disabled',
    subscription: subscription as never, store: { rpc: statusRpc() },
  });
  it('forward flow (A stamped, B accepted): allowance 0 with refusal attestation_agreement_lapsed (red before: 150)', async () => {
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base(fixturePort(FF)));
    expect(v.allowance).toMatchObject({ dailyLimit: 0, remaining: 0, refusal: 'attestation_agreement_lapsed' });
    expect(v.readiness.canSubmit).toBe(false);
  });
  it('CONTROL: current -> the database allowance (150, 110 left)', async () => {
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base(fixturePort(FF, { catalogue: 'A' })));
    expect(v.allowance).toMatchObject({ dailyLimit: 150, remaining: 110, refusal: null });
  });
});

describe('owner §7: the readiness read names the SQL-side lapse the app does not see (revert loop)', () => {
  const RL = 'revert_loop_live_A_live_B_catalogue_A';
  const base = (subscription: unknown): EligibilityReadDeps => ({
    env: { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true' }, now: () => NOW, table: quotaDb(0).table,
    membership: async () => 'active', oauth: async () => 'connected', agreement: async () => 'accepted',
    gate: async () => ({ allowed: true, reason: 'cleared' }),
    binding: { path: 'salesnav_member_bindings', memberFor: async () => M1, boundInCompany: async () => true, bind: async () => ({}) as never },
    chrome: async () => 'ready', managed: async () => 'login_disabled',
    subscription: subscription as never, store: { rpc: statusRpc({ member_allowance: 0, member_consumed: 0, refusal: 'attestation_agreement_lapsed' }) },
  });
  it('Node current, SQL lapsed: allowance 0 with refusal attestation_newer_acceptance_live; submit closed', async () => {
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base(fixturePort(RL)));
    expect(v.allowance).toMatchObject({ dailyLimit: 0, remaining: 0, refusal: 'attestation_newer_acceptance_live' });
    expect(v.readiness.canSubmit).toBe(false);
  });
  it('CONTROL: Node lapsed too -> attestation_agreement_lapsed', async () => {
    const v = await readSalesNavEligibility({ organizationId: ORG, userId: USER }, base(fixturePort('forward_flow_A_stamped_then_B_accepted_A_live')));
    expect(v.allowance).toMatchObject({ dailyLimit: 0, refusal: 'attestation_agreement_lapsed' });
  });
});
