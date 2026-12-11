/**
 * CT ruling (SAFETY, integration 2026-12-04): the SERVER gate refuses any LinkedIn notice whose STATUS is not final or
 * counsel-approved - not only a version check. Before this, salesNavRouteGate compared the accepted VERSION only
 * (restrictionAck.ackCoversCurrentText), so an acknowledgement of the PLACEHOLDER notice (status 'placeholder', the
 * repo's text today) passed server-side while the client (onboarding step 4) said "draft, cannot be acknowledged".
 *
 * The legal switch is set to 'true' ONLY in a test-local env object here (never process.env); gate.ts keeps the legal
 * switch env-only. Flags are opened by DI. Control: the same everything with a FINAL notice passes the notice check.
 */
import { salesNavRouteGate } from '../../services/salesNav/gate';
import { SALESNAV_NOTICE_FINAL_STATUSES, SALESNAV_RESTRICTION_ACK, noticeIsFinal } from '../../services/salesNav/restrictionAck';
import { gateCategory } from '../../services/automationControlPlane/customerExecutionStatus';
import { SALESNAV_TPIG_PROVIDER_KEY } from '../../services/tpig/salesNavTpigCondition';
import { approvedCatalogue } from '../helpers/tpigGateHarness';

const ctx = { organizationId: '00000000-0000-4000-8000-0000000000c1', initiatedBy: '00000000-0000-4000-8000-0000000000c2' };
const LEGAL_TEST_ENV = Object.freeze({ SALESNAV_EXTENSION_LEGAL_CLEARED: 'true' });
const flagsOn = (async () => ({ enabled: true })) as never;

/**
 * SN switch-on P2 (CT D1, 2026-12-11) - NAMED CONTRACT CHANGE: the STATUS checked at step 3 is now the SN AGREEMENT's
 * catalogue status (the restriction notice's wording became the agreement's own section). Same CT 2026-12-04 rule: a
 * draft / placeholder text never passes, whatever was accepted - reason notice_not_final (same code). The restriction
 * notice constants below stay true of the retired notice (its ledger rows are untouched), but no longer gate.
 */
const SN_AGREEMENT_ID = 'provider-salesnav-linkedin_sales_navigator';
const withSnStatus = (status: string) => {
  const c = approvedCatalogue();
  const agreements = new Map(c.agreements);
  agreements.set(SN_AGREEMENT_ID, { ...c.agreements.get(SN_AGREEMENT_ID)!, status } as never);
  return { ...c, agreements } as never;
};
const decided = (state: string, allowed: boolean) => jest.fn(async () => ({
  allowed, state, providerKey: SALESNAV_TPIG_PROVIDER_KEY, agreementId: SN_AGREEMENT_ID, agreementVersion: 'v1', missingScopes: [],
  // G S2 (P2c2): an allowed decision rests on a consent record (decideFromRows sets it); the gate requires one
  consentRecordId: allowed ? 'cr-1' : null,
}) as never);

describe('the server gate checks the SN agreement STATUS, not only the acceptance', () => {
  it('the retired restriction notice is still a placeholder (its rows untouched; it no longer gates)', () => {
    expect(SALESNAV_RESTRICTION_ACK.status).toBe('placeholder');
    expect([...SALESNAV_NOTICE_FINAL_STATUSES].sort()).toEqual(['approved', 'final']);
  });
  it('REFUSED: legal switch true (test env only), flags on, the REPOSITORY SN agreement (a draft) ACCEPTED -> notice_not_final', async () => {
    const d = await salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, decide: decided('current', true) } as never);
    expect(d).toEqual({ allowed: false, reason: 'notice_not_final' });
  });
  it.each(['draft', 'placeholder', 'counsel_review', '', 'APPROVED', 'final'])('agreement status %p is not approved -> refused', async (status) => {
    const d = await salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, catalogue: withSnStatus(status), decide: decided('current', true) } as never);
    expect(d).toEqual({ allowed: false, reason: 'notice_not_final' });
  });
  it('CONTROL: an APPROVED agreement that was accepted passes (cleared)', async () => {
    const d = await salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, catalogue: withSnStatus('approved'), decide: decided('current', true) } as never);
    expect(d).toEqual({ allowed: true, reason: 'cleared' });
  });
  it('CONTROL: an approved agreement NOT accepted at its version is still refused by the acceptance (tpig_agreement:superseded)', async () => {
    const d = await salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, catalogue: withSnStatus('approved'), decide: decided('superseded', false) } as never);
    expect(d).toEqual({ allowed: false, reason: 'tpig_agreement:superseded' });
  });
  it('the legal switch still comes FIRST: no env -> legal_not_cleared, the agreement is never consulted', async () => {
    const decide = decided('current', true);
    expect(await salesNavRouteGate(ctx, 'extension', { env: {}, evaluate: flagsOn, catalogue: withSnStatus('approved'), decide } as never))
      .toEqual({ allowed: false, reason: 'legal_not_cleared' });
    expect(decide).not.toHaveBeenCalled();
  });
  it('noticeIsFinal is exact (no case folding, no trimming)', () => {
    expect(noticeIsFinal('final')).toBe(true);
    expect(noticeIsFinal('approved')).toBe(true);
    for (const s of ['Final', ' final', 'placeholder', undefined, null, 1]) expect(noticeIsFinal(s as never)).toBe(false);
  });
  it('the customer category of the refusal is not "accept the notice" (the customer cannot fix it)', () => {
    expect(gateCategory('notice_not_final')).toBe('unavailable');
  });
});

describe('the refusal reads as Omnivyra\'s to fix everywhere it is shown', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { buildSalesNavReadiness } = require('../../services/salesNav/readiness');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { evaluateRequestReadiness } = require('../../services/salesNav/accountEligibility');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { BLOCKER_TEXT } = require('../../../components/prospects/salesnav/request/requestReadinessText');
  it('readiness: the extension engine names notice_not_final (not "couldn\'t check", not "accept the notice")', () => {
    const r = buildSalesNavReadiness({ extensionGate: { allowed: false, reason: 'notice_not_final' }, noticeWordingStatus: 'placeholder', noticeAccepted: true },
      { env: LEGAL_TEST_ENV, providerAgreement: () => 'approved', rpaLoginDisabled: true });
    expect(r.engines.chrome.reasons).toContain('notice_not_final');
    expect(r.engines.chrome.reasons).not.toContain('gate_not_checked');
    expect(r.engines.chrome.reasons).not.toContain('notice_not_accepted');
  });
  it('request readiness: integration notice_not_final -> blocker notice_not_final, Omnivyra acts; CONTROL: enabled -> no such blocker', () => {
    const base = { omnivyraUser: 'present', companyMembership: 'active', linkedinOAuth: 'not_checked', providerIdentity: 'bound',
      subscription: { state: 'verified', mechanism: 'm', verifiedAt: null, expiresAt: null }, chromeSession: 'ready', managedBrowserSession: 'login_disabled',
      agreement: 'accepted', providerAuthorisation: { extension: true, playwright: false } };
    expect(evaluateRequestReadiness({ ...base, integration: 'notice_not_final' }, { dailyLimit: 150, usedToday: 0, remaining: 150 }).blockers).toContain('notice_not_final');
    expect(evaluateRequestReadiness({ ...base, integration: 'enabled' }, { dailyLimit: 150, usedToday: 0, remaining: 150 }).blockers).not.toContain('notice_not_final');
    expect(BLOCKER_TEXT.notice_not_final.owner).toBe('omnivyra');
  });
});

/**
 * F-2 (kept, NAMED CONTRACT CHANGE P2): the gate checks the AGREEMENT STATUS (notice_not_final) BEFORE the acceptance.
 * A draft agreement is refused notice_not_final WHATEVER the acceptance says - current, missing, for another version,
 * or unreadable - and the acceptance is not even decided. Swapping the two checks (mutant F2-M1) would answer
 * tpig_agreement:<state> for a draft agreement and would read the ledger first.
 */
describe('F-2: the ORDER - agreement status before the acceptance', () => {
  const gate = (status: string, decide: unknown) =>
    salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, catalogue: withSnStatus(status), decide } as never);

  it('a draft agreement with a CURRENT acceptance is still refused notice_not_final', async () => {
    expect(await gate('draft', decided('current', true))).toEqual({ allowed: false, reason: 'notice_not_final' });
  });
  it.each([
    ['missing', 'required'],
    ['for another version', 'superseded'],
    ['unreadable', 'unreadable'],
  ])('a draft agreement with an acceptance %s -> notice_not_final (the acceptance is never decided); CONTROL: under an APPROVED agreement it reaches the acceptance', async (_l, state) => {
    const decide = decided(state, false);
    expect(await gate('draft', decide)).toEqual({ allowed: false, reason: 'notice_not_final' });
    expect(decide).not.toHaveBeenCalled();
    // CONTROL: the scenario exists - the same acceptance under an APPROVED agreement reaches the acceptance check
    const decide2 = decided(state, false);
    expect(await gate('approved', decide2)).toEqual({ allowed: false, reason: `tpig_agreement:${state}` });
    expect(decide2).toHaveBeenCalledTimes(1);
  });
});
