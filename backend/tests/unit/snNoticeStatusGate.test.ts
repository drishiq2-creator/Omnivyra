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

const ctx = { organizationId: '00000000-0000-4000-8000-0000000000c1', initiatedBy: '00000000-0000-4000-8000-0000000000c2' };
const LEGAL_TEST_ENV = Object.freeze({ SALESNAV_EXTENSION_LEGAL_CLEARED: 'true' });
const flagsOn = (async () => ({ enabled: true })) as never;
const ackOf = (version: string) => async () => ({ consent_version: version, granted_by: ctx.initiatedBy, granted_at: '2026-12-04T10:00:00Z' });

describe('the server gate checks the notice STATUS, not only its version', () => {
  it('the repo notice today is a placeholder', () => {
    expect(SALESNAV_RESTRICTION_ACK.status).toBe('placeholder');
    expect([...SALESNAV_NOTICE_FINAL_STATUSES].sort()).toEqual(['approved', 'final']);
  });
  it('REFUSED: legal switch true (test env only), flags on, the CURRENT placeholder version acknowledged -> notice_not_final', async () => {
    const d = await salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, readAck: ackOf(SALESNAV_RESTRICTION_ACK.version) as never });
    expect(d).toEqual({ allowed: false, reason: 'notice_not_final' });
  });
  it.each(['placeholder', 'draft', 'counsel_review', '', 'FINAL'])('status %p is not final -> refused', async (status) => {
    const notice = { ...SALESNAV_RESTRICTION_ACK, status } as never;
    const d = await salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, notice, readAck: ackOf(SALESNAV_RESTRICTION_ACK.version) as never });
    expect(d).toEqual({ allowed: false, reason: 'notice_not_final' });
  });
  it.each(['final', 'approved'])('CONTROL: a %s notice whose version was acknowledged passes the notice check (cleared)', async (status) => {
    const notice = { ...SALESNAV_RESTRICTION_ACK, version: 'final-v1', status } as never;
    const d = await salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, notice, readAck: ackOf('final-v1') as never });
    expect(d).toEqual({ allowed: true, reason: 'cleared' });
  });
  it('CONTROL: a final notice NOT acknowledged at its version is still refused by the version check (ack_text_changed)', async () => {
    const notice = { ...SALESNAV_RESTRICTION_ACK, version: 'final-v2', status: 'final' } as never;
    const d = await salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, notice, readAck: ackOf('final-v1') as never });
    expect(d).toEqual({ allowed: false, reason: 'ack_text_changed' });
  });
  it('the legal switch still comes FIRST: no env -> legal_not_cleared, the notice is never consulted', async () => {
    const readAck = jest.fn();
    expect(await salesNavRouteGate(ctx, 'extension', { env: {}, evaluate: flagsOn, readAck: readAck as never })).toEqual({ allowed: false, reason: 'legal_not_cleared' });
    expect(readAck).not.toHaveBeenCalled();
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
 * F-2: the gate checks the notice STATUS (notice_not_final) BEFORE the acknowledgement VERSION. A placeholder notice is
 * refused as notice_not_final WHATEVER the acknowledgement says - matching, missing, for another version, or
 * unreadable - and the acknowledgement ledger is not even read. Swapping the two checks (mutant F2-M1) would answer
 * ack_missing / ack_text_changed / ack_unreadable for a placeholder notice and would read the ledger first.
 */
describe('F-2: the NOTICE ORDER - status before the acknowledgement version', () => {
  const placeholder = { ...SALESNAV_RESTRICTION_ACK } as never;          // status 'placeholder' (asserted above)
  const final = { ...SALESNAV_RESTRICTION_ACK, version: 'final-v1', status: 'final' } as never;
  const gate = (notice: never, readAck: unknown) =>
    salesNavRouteGate(ctx, 'extension', { env: LEGAL_TEST_ENV, evaluate: flagsOn, notice, readAck: readAck as never });

  it('a placeholder notice with a MATCHING acknowledgement is still refused notice_not_final', async () => {
    expect(await gate(placeholder, ackOf(SALESNAV_RESTRICTION_ACK.version))).toEqual({ allowed: false, reason: 'notice_not_final' });
  });
  it.each([
    ['missing', async () => null, 'ack_missing'],
    ['for another version', ackOf('some-other-version'), 'ack_text_changed'],
    ['unreadable', async () => 'unreadable', 'ack_unreadable'],
  ])('a placeholder notice with an acknowledgement %s -> notice_not_final (the ledger is never read); CONTROL: under a FINAL notice it reaches the version check', async (_l, ack, finalReason) => {
    const readAck = jest.fn(ack as never);
    expect(await gate(placeholder, readAck)).toEqual({ allowed: false, reason: 'notice_not_final' });
    expect(readAck).not.toHaveBeenCalled();
    // CONTROL: the scenario exists - the same acknowledgement under a FINAL notice reaches the version check
    const readAck2 = jest.fn(ack as never);
    expect(await gate(final, readAck2)).toEqual({ allowed: false, reason: finalReason });
    expect(readAck2).toHaveBeenCalledTimes(1);
  });
});
