/**
 * Round 32 A1 - the Sales Navigator onboarding checklist (pure step builder).
 *
 * Guarantees under test (owner brief section 4 A1, A4, section 5):
 *  - the nine steps, in order, each with status, purpose, an honest "why unavailable", a next action and an actor;
 *  - status comes from the inputs only (server state or the extension's own report) - nothing is assumed;
 *  - saved-list submission (step 9) is enabled ONLY when every mandatory step passes (mutation table below);
 *  - customer agreement, account association, subscription eligibility and provider authorisation are SEPARATE:
 *    an accepted agreement never satisfies provider authorisation, and a linked account never proves a subscription;
 *  - a read that did not answer is "Couldn't check", never "not done";
 *  - a missing subscription signal is "Not yet verifiable" and keeps submission closed (unverified fails closed).
 * Every closed assertion is paired with an all-green CONTROL that opens, so the closed results are not vacuous.
 */
import {
  buildOnboardingSteps, submissionEnabled, type OnboardingInput,
} from '../../../components/prospects/salesnav/onboarding/onboardingSteps';
import {
  ACCOUNT_SIGNAL_NOT_PROVIDED, type OnboardingStep, type OnboardingStepId,
} from '../../../components/prospects/salesnav/onboarding/readinessTypes';

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const SHA = 'c'.repeat(64);

const STOP_READINESS = {
  providerAuthorisation: { extension: false, playwright: false },
  customerAgreement: { acceptance: 'not_evaluated', providerAgreement: 'draft' as const },
  engines: {
    chrome: { status: 'unavailable' as const, reasons: ['legal_not_cleared', 'governance_off', 'provider_agreement_draft'] as never[] },
    playwright: { status: 'unavailable' as const, reasons: ['legal_not_cleared', 'browser_login_disabled', 'governance_off', 'provider_agreement_draft'] as never[] },
  },
};
const CLEARED_READINESS = {
  providerAuthorisation: { extension: true, playwright: false },
  customerAgreement: { acceptance: 'accepted', providerAgreement: 'approved' as const },
  engines: {
    chrome: { status: 'decided_at_submission' as const, reasons: [] as never[] },
    playwright: { status: 'unavailable' as const, reasons: ['legal_not_cleared', 'browser_login_disabled'] as never[] },
  },
};
const setupOf = (readiness: unknown, over: Record<string, unknown> = {}) => ({
  state: 'ok' as const,
  setup: {
    transport: 'extension', ack: { version: 'n1', textSha256: SHA, text: 'Notice', status: 'final' }, acked: true,
    gate: { allowed: true, reason: 'cleared' }, bound: true, readiness, ...over,
  } as never,
});
const paired = (orgId: string | null = COMPANY, signedOut: unknown = null) =>
  ({ detected: true, readable: true, version: '1.0.6', runtimeId: 'r', auth: { isAuthenticated: orgId !== null, orgId, userId: 'u' }, signedOut }) as never;
const approvedAgreement = {
  agreementId: 'provider-salesnav-linkedin_sales_navigator', version: 'sn-1', status: 'approved', title: 'Sales Navigator agreement',
  text: 'Synthetic approved text\n', textSha256: SHA, scopes: ['page_transfer'], placeholder: false,
};
const decisionOf = (state: string, over: Record<string, unknown> = {}) => ({
  allowed: ['current', 'current_immaterial_update', 'transition_grace'].includes(state), state,
  agreementVersion: 'sn-1', acceptedVersion: state === 'required' ? null : 'sn-1', consentRecordId: null,
  acceptedAt: state === 'required' ? null : '2027-03-02T10:00:00.000Z', graceEndsAt: null, missingScopes: [], ...over,
});
const governanceOf = (state: string, over: Record<string, unknown> = {}) => ({
  surface: 'enabled' as const, readable: true, isCompanyAdmin: true,
  agreement: approvedAgreement as never, decision: decisionOf(state) as never, ...over,
});
const GREEN_ACCOUNT = {
  association: { state: 'associated' as const, accountLabel: 'Synthetic SN seat' },
  subscription: { state: 'verified' as const, verifiedAt: '2027-03-02T10:00:00.000Z' },
};

/** Everything passes: the CONTROL every closed case is measured against. */
const green = (): OnboardingInput => ({
  companyId: COMPANY,
  extension: paired(),
  setup: setupOf(CLEARED_READINESS),
  governance: governanceOf('current'),
  account: GREEN_ACCOUNT,
  isCompanyAdmin: true,
});
/** Today's production posture: legal/provider stop, draft agreement, TPIG surface off, extension paired. */
const stop = (): OnboardingInput => ({
  companyId: COMPANY,
  extension: paired(),
  setup: setupOf(STOP_READINESS, { acked: false, ack: { version: 'p0', textSha256: SHA, text: 'PLACEHOLDER', status: 'placeholder' }, gate: { allowed: false, reason: 'legal_not_cleared' }, bound: false }),
  governance: { surface: 'disabled' },
  account: undefined,
  isCompanyAdmin: true,
});

const byId = (steps: readonly OnboardingStep[]) => Object.fromEntries(steps.map((s) => [s.id, s])) as Record<OnboardingStepId, OnboardingStep>;
const ORDER: OnboardingStepId[] = ['extension', 'membership', 'agreement_presented', 'agreement_accepted', 'account_association',
  'subscription_eligibility', 'provider_authorisation', 'execution_engine', 'submission'];

describe('shape: nine steps, in the owner order, every field present', () => {
  it.each([['stop', stop], ['green', green]])('%s', (_n, make) => {
    const steps = buildOnboardingSteps(make());
    expect(steps.map((s) => s.id)).toEqual(ORDER);
    steps.forEach((s, i) => {
      expect(s.number).toBe(i + 1);
      expect(s.title.length).toBeGreaterThan(3);
      expect(s.purpose.length).toBeGreaterThan(10);
      expect(['customer', 'omnivyra_admin', 'external_provider']).toContain(s.actor);
      expect(s.mandatory).toBe(true);
      const passing = ['complete', 'reported', 'no_blocker_known'].includes(s.status);
      // a step that does not pass always says why; a step that passes never claims a blocker
      if (passing) expect(s.whyUnavailable).toBeNull(); else expect((s.whyUnavailable ?? '').length).toBeGreaterThan(10);
    });
  });
});

describe('submission (step 9) opens ONLY when every mandatory step passes', () => {
  it('CONTROL: all green -> submission complete', () => {
    const steps = buildOnboardingSteps(green());
    expect(byId(steps).submission.status).toBe('complete');
    expect(submissionEnabled(steps)).toBe(true);
  });

  // Each row closes exactly ONE prerequisite of the green input; the submission must close with it.
  const MUTATIONS: Array<[string, OnboardingStepId, (i: OnboardingInput) => OnboardingInput]> = [
    ['extension not detected', 'extension', (i) => ({ ...i, extension: { detected: false } as never })],
    ['extension signed in for another company', 'extension', (i) => ({ ...i, extension: paired(OTHER) })],
    ['not a member', 'membership', (i) => ({ ...i, setup: { state: 'not_member' } })],
    ['agreement is a draft', 'agreement_presented', (i) => ({ ...i, governance: governanceOf('draft_agreement', { agreement: { ...approvedAgreement, status: 'draft', text: null, textSha256: null } }) })],
    ['agreement is a placeholder', 'agreement_presented', (i) => ({ ...i, governance: governanceOf('draft_agreement', { agreement: { ...approvedAgreement, status: 'draft', placeholder: true, text: null, textSha256: null } }) })],
    ['TPIG surface off', 'agreement_presented', (i) => ({ ...i, governance: { surface: 'disabled' } })],
    ['agreement not accepted', 'agreement_accepted', (i) => ({ ...i, governance: governanceOf('required') })],
    ['acceptance withdrawn', 'agreement_accepted', (i) => ({ ...i, governance: governanceOf('withdrawn') })],
    ['acceptance superseded', 'agreement_accepted', (i) => ({ ...i, governance: governanceOf('superseded') })],
    ['account not associated', 'account_association', (i) => ({ ...i, account: { ...GREEN_ACCOUNT, association: { state: 'not_associated' } } })],
    ['account association revoked', 'account_association', (i) => ({ ...i, account: { ...GREEN_ACCOUNT, association: { state: 'refused', reason: 'revoked' } } })],
    ['subscription not verifiable (no signal)', 'subscription_eligibility', (i) => ({ ...i, account: { ...GREEN_ACCOUNT, subscription: ACCOUNT_SIGNAL_NOT_PROVIDED.subscription } })],
    ['free LinkedIn account', 'subscription_eligibility', (i) => ({ ...i, account: { ...GREEN_ACCOUNT, subscription: { state: 'not_eligible', reason: 'free_account' } } })],
    ['provider authorisation absent', 'provider_authorisation', (i) => ({ ...i, setup: setupOf({ ...CLEARED_READINESS, providerAuthorisation: { extension: false, playwright: false } }) })],
    ['no engine without a blocker', 'execution_engine', (i) => ({ ...i, setup: setupOf({ ...CLEARED_READINESS, engines: { ...CLEARED_READINESS.engines, chrome: { status: 'unavailable', reasons: ['tenant_flag_off'] } } }) })],
  ];
  it.each(MUTATIONS)('%s -> that step fails AND submission stays closed', (_n, stepId, mutate) => {
    const steps = buildOnboardingSteps(mutate(green()));
    const s = byId(steps);
    expect(['complete', 'reported', 'no_blocker_known']).not.toContain(s[stepId].status);
    expect(s.submission.status).not.toBe('complete');
    expect(submissionEnabled(steps)).toBe(false);
    // follow-up 2026-12-06 (UAT-20): the submission NAMES the failing step (was its number)
    expect(s.submission.whyUnavailable).toContain(s[stepId].title);
    expect(s.submission.whyUnavailable).not.toMatch(/steps? \d/);
  });
});

describe("today's posture (legal/provider stop): honest, actionable, nothing misleading", () => {
  const s = byId(buildOnboardingSteps(stop()));
  it('the extension and membership pass; nothing else claims to', () => {
    expect(s.extension.status).toBe('reported');
    expect(s.membership.status).toBe('complete');
    for (const id of ORDER.slice(2)) expect(['complete', 'reported', 'no_blocker_known']).not.toContain(s[id].status);
    expect(submissionEnabled(buildOnboardingSteps(stop()))).toBe(false);
  });
  it('the agreement is awaiting legal review (Omnivyra acts), never offered for acceptance', () => {
    expect(s.agreement_presented.status).toBe('unavailable');
    expect(s.agreement_presented.actor).toBe('omnivyra_admin');
    expect(s.agreement_presented.action).toBeNull();
    expect(s.agreement_accepted.action).toBeNull();
  });
  it("provider authorisation is Omnivyra's pending legal and provider review (owner + counsel act), and says acceptance does not change it", () => {
    // integration 2026-12-04 (owner brief): was actor 'external_provider'
    expect(s.provider_authorisation.actor).toBe('omnivyra_admin');
    expect(s.provider_authorisation.whyUnavailable).toMatch(/^Omnivyra's legal and provider review is pending\./);
    expect(s.provider_authorisation.nextAction).toMatch(/owner and counsel/);
    expect(s.provider_authorisation.whyUnavailable).toMatch(/does not (change|replace)/i);
  });
  it('the execution-engine step reports EACH engine on its own line (Chrome extension; managed browser)', () => {
    expect(s.execution_engine.detail.some((d) => d.startsWith('Chrome extension: not available'))).toBe(true);
    expect(s.execution_engine.detail.some((d) => d.startsWith("Omnivyra's managed browser (Playwright): not available"))).toBe(true);
  });
  it('subscription eligibility is "Not yet verifiable" with its reason', () => {
    expect(s.subscription_eligibility.status).toBe('not_yet_verifiable');
    expect(s.subscription_eligibility.whyUnavailable).toMatch(/cannot yet verify/i);
  });
  it('the account association is off under the stop (LinkedIn page read), not "action needed"', () => {
    expect(s.account_association.status).toBe('unavailable');
    expect(s.account_association.actor).toBe('external_provider');
  });
  it('the submission names the open steps (by title, never by number - follow-up 2026-12-06)', () => {
    expect(s.submission.status).toBe('unavailable');
    expect(s.submission.whyUnavailable).toContain(s.agreement_presented.title);
    expect(s.submission.whyUnavailable).toContain(s.provider_authorisation.title);
    expect(s.submission.whyUnavailable).not.toMatch(/steps? \d/);
  });
});

// SN switch-on P2 commit 2 (CT D1 2026-12-11) - NAMED CONTRACT CHANGE: the LinkedIn-restriction acknowledgement is
// RETIRED (POST /ack -> 410); the SN agreement is the one acceptance. It was the MUTATION row "LinkedIn notice not
// acknowledged -> agreement_accepted fails"; it is now the opposite: the agreement step does not read the notice at all.
// G N-c (P2c3): an acceptance in transition_grace is NOT complete - a newer version awaits acceptance (the classifier's
// 'changed'; the gate never opens on grace, G S2). Control: current completes.
describe('G N-c: transition_grace is never "complete"', () => {
  it('grace -> agreement_accepted action_needed (accept the newer version), submission closed', () => {
    const steps = buildOnboardingSteps({ ...green(), governance: governanceOf('transition_grace', { decision: decisionOf('transition_grace', { graceEndsAt: '2027-04-01T00:00:00.000Z' }) }) });
    const s = byId(steps).agreement_accepted;
    expect(s.status).toBe('action_needed');
    expect(s.whyUnavailable).toMatch(/newer version/i);
    expect(s.whyUnavailable).toMatch(/2027-04-01/);
    expect(submissionEnabled(steps)).toBe(false);
  });
  it('CONTROL: current -> complete', () => {
    expect(byId(buildOnboardingSteps(green())).agreement_accepted.status).toBe('complete');
  });
});

describe('the retired LinkedIn notice acknowledgement no longer gates the agreement step', () => {
  it.each([
    ['not acknowledged', { acked: false }],
    ['acknowledgement unreadable', { acked: null }],
    ['a PLACEHOLDER notice', { acked: false, ack: { version: 'p0', textSha256: SHA, text: 'PLACEHOLDER', status: 'placeholder' } }],
  ])('notice %s + agreement accepted -> agreement_accepted complete, submission open, no notice line', (_l, over) => {
    const steps = buildOnboardingSteps({ ...green(), setup: setupOf(CLEARED_READINESS, over) });
    const s = byId(steps);
    expect(s.agreement_accepted.status).toBe('complete');
    expect(JSON.stringify(s.agreement_accepted)).not.toMatch(/LinkedIn notice/i);
    expect(submissionEnabled(steps)).toBe(true);
  });
  it('CONTROL: the agreement itself still gates (not accepted -> action_needed, submission closed)', () => {
    const steps = buildOnboardingSteps({ ...green(), governance: governanceOf('required'), setup: setupOf(CLEARED_READINESS, { acked: true }) });
    expect(byId(steps).agreement_accepted.status).toBe('action_needed');
    expect(submissionEnabled(steps)).toBe(false);
  });
});

describe('SEPARATE controls: one never satisfies another', () => {
  it('an accepted agreement does NOT satisfy provider authorisation', () => {
    const i = green();
    const s = byId(buildOnboardingSteps({ ...i, setup: setupOf({ ...CLEARED_READINESS, providerAuthorisation: { extension: false, playwright: false } }) }));
    expect(s.agreement_accepted.status).toBe('complete');
    expect(s.provider_authorisation.status).not.toBe('complete');
  });
  it('provider authorisation does NOT satisfy the agreement', () => {
    const s = byId(buildOnboardingSteps({ ...green(), governance: governanceOf('required') }));
    expect(s.provider_authorisation.status).toBe('complete');
    expect(s.agreement_accepted.status).toBe('action_needed');
  });
  it('a linked account does NOT prove a subscription (default signal)', () => {
    const s = byId(buildOnboardingSteps({ ...green(), account: undefined }));
    // association falls back to setup.bound === true
    expect(s.account_association.status).toBe('complete');
    expect(s.subscription_eligibility.status).toBe('not_yet_verifiable');
  });
  it('CONTROL: the verified signal from Agent B opens the subscription step', () => {
    expect(byId(buildOnboardingSteps(green())).subscription_eligibility.status).toBe('complete');
  });
});

describe('walk gap 6 (CT 2026-12-12, NAMED copy + actor change): the seat is attested by YOUR COMPANY ADMIN (060 Team seats), not "your Omnivyra Super Admin"', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { stepResponsibility } = require('../../../components/prospects/salesnav/onboarding/stepResponsibility');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { operationalPrerequisites } = require('../../../components/prospects/salesnav/request/operationalReadiness');
  const sub = (subscription: unknown) => byId(buildOnboardingSteps({ ...green(), account: { association: { state: 'associated', accountLabel: null }, subscription } as never })).subscription_eligibility;
  const line = (s: OnboardingStep) => (operationalPrerequisites([s]) as Array<{ responsible: string }>)[0];
  it('no seat recorded -> "Ask your Company Admin to attest your Sales Navigator seat (Team seats)." (the Company Admin acts)', () => {
    const s = sub({ state: 'not_yet_verifiable', reason: 'seat_not_recorded' });
    expect(s.status).toBe('not_yet_verifiable');
    expect(s.nextAction).toBe('Ask your Company Admin to attest your Sales Navigator seat (Team seats).');
    expect(s.whyUnavailable).toMatch(/Until your Company Admin attests the seat \(Team seats\), submission stays closed\./);
    expect(s.actor).toBe('company_admin');
    expect(stepResponsibility(s).party).toBe('company_admin');
    expect(line(s).responsible).toBe('company_admin');
  });
  it('an expired seat record -> the Company Admin renews the attestation', () => {
    const s = sub({ state: 'not_eligible', reason: 'subscription_expired' });
    expect(s.nextAction).toBe('Ask your Company Admin to renew the Sales Navigator seat attestation for your account (Team seats).');
    expect(s.actor).toBe('company_admin');
    expect(stepResponsibility(s).party).toBe('company_admin');
    expect(line(s).responsible).toBe('company_admin');
  });
  it('no account yet -> associate first (the customer acts first), then the Company Admin attests', () => {
    const s = sub({ state: 'not_yet_verifiable', reason: 'no_account_associated' });
    expect(s.nextAction).toBe('Associate your Sales Navigator account first (Sales Navigator account association); then ask your Company Admin to attest its seat (Team seats).');
    expect(s.actor).toBe('customer');
  });
  it('no seat step names an Omnivyra Super Admin as the one who records the seat', () => {
    for (const subscription of [{ state: 'not_yet_verifiable', reason: 'seat_not_recorded' }, { state: 'not_eligible', reason: 'subscription_expired' },
      { state: 'not_yet_verifiable', reason: 'no_account_associated' }]) {
      const s = sub(subscription);
      expect(`${s.whyUnavailable} ${s.nextAction}`).not.toMatch(/Super Admin/);
    }
  });
  it('CONTROL: a verified seat passes; a free account stays the customer\'s own action', () => {
    expect(sub({ state: 'verified', verifiedAt: '2026-12-03T11:00:00.000Z' }).status).toBe('complete');
    const free = sub({ state: 'not_eligible', reason: 'free_account' });
    expect(free.actor).toBe('customer');
    expect(stepResponsibility(free).party).toBe('customer');
    expect(line(free).responsible).toBe('you');
  });
});

describe('a read that did not answer is "unknown", never "not done"', () => {
  it.each([
    ['setup unreadable', 'membership', (i: OnboardingInput) => ({ ...i, setup: { state: 'unreadable' as const } })],
    ['governance unreadable', 'agreement_accepted', (i: OnboardingInput) => ({ ...i, governance: { surface: 'unreadable' as const } })],
    ['ledger unreadable', 'agreement_accepted', (i: OnboardingInput) => ({ ...i, governance: governanceOf('unreadable') })],
    ['binding unreadable', 'account_association', (i: OnboardingInput) => ({ ...i, account: undefined, setup: setupOf(CLEARED_READINESS, { bound: null }) })],
    ['association signal unknown', 'account_association', (i: OnboardingInput) => ({ ...i, account: { ...GREEN_ACCOUNT, association: { state: 'unknown' as const } } })],
    ['subscription signal unknown', 'subscription_eligibility', (i: OnboardingInput) => ({ ...i, account: { ...GREEN_ACCOUNT, subscription: { state: 'unknown' as const } } })],
    ['extension unreadable', 'extension', (i: OnboardingInput) => ({ ...i, extension: { detected: true, readable: false } as never })],
  ])('%s -> %s is unknown', (_n, id, mutate) => {
    const s = byId(buildOnboardingSteps(mutate(green())));
    expect(s[id as OnboardingStepId].status).toBe('unknown');
    expect(s.submission.status).not.toBe('complete');
  });
  it('still loading -> checking (not "not done")', () => {
    const s = byId(buildOnboardingSteps({ ...green(), extension: null, setup: { state: 'loading' }, governance: { surface: 'loading' } }));
    expect(s.extension.status).toBe('checking');
    expect(s.membership.status).toBe('checking');
    expect(s.agreement_accepted.status).toBe('checking');
  });
});

describe('actions and who acts', () => {
  it('a Company Admin is offered "Review and accept"; a member is offered "Ask a Company Admin"', () => {
    const admin = byId(buildOnboardingSteps({ ...green(), governance: governanceOf('required') }));
    expect(admin.agreement_accepted.action?.kind).toBe('review_agreement');
    expect(admin.agreement_accepted.actor).toBe('customer');
    const member = byId(buildOnboardingSteps({ ...green(), isCompanyAdmin: false, governance: governanceOf('required', { isCompanyAdmin: false }) }));
    expect(member.agreement_accepted.action?.kind).toBe('request_admin_acceptance');
    expect(member.agreement_accepted.nextAction).toMatch(/Company Admin/);
  });
  it('the server role wins over the page role (server says not admin -> no accept offer)', () => {
    const s = byId(buildOnboardingSteps({ ...green(), isCompanyAdmin: true, governance: governanceOf('required', { isCompanyAdmin: false }) }));
    expect(s.agreement_accepted.action?.kind).toBe('request_admin_acceptance');
  });
  it('withdrawn and superseded say what happened and require a new acceptance', () => {
    const w = byId(buildOnboardingSteps({ ...green(), governance: governanceOf('withdrawn') }));
    expect(w.agreement_accepted.status).toBe('action_needed');
    expect(w.agreement_accepted.whyUnavailable).toMatch(/withdrew/i);
    const sup = byId(buildOnboardingSteps({ ...green(), governance: governanceOf('superseded', { decision: decisionOf('superseded', { agreementVersion: 'sn-2', acceptedVersion: 'sn-1' }) }) }));
    expect(sup.agreement_accepted.whyUnavailable).toMatch(/sn-2/);
    expect(sup.agreement_accepted.whyUnavailable).toMatch(/sn-1/);
  });
  it('a placeholder agreement is said to be a placeholder and offers nothing to read or accept', () => {
    const s = byId(buildOnboardingSteps({ ...green(), governance: governanceOf('draft_agreement', { agreement: { ...approvedAgreement, status: 'draft', placeholder: true, text: null, textSha256: null } }) }));
    expect(s.agreement_presented.whyUnavailable).toMatch(/placeholder/i);
    expect(s.agreement_presented.action).toBeNull();
    expect(s.agreement_accepted.action).toBeNull();
  });
  it('CONTROL: an approved agreement is presented with its id, version and fingerprint, and offers Read', () => {
    const s = byId(buildOnboardingSteps({ ...green(), governance: governanceOf('required') }));
    expect(s.agreement_presented.status).toBe('complete');
    expect(s.agreement_presented.detail.join(' ')).toContain('provider-salesnav-linkedin_sales_navigator');
    expect(s.agreement_presented.detail.join(' ')).toContain('sn-1');
    expect(s.agreement_presented.detail.join(' ')).toContain(SHA.slice(0, 12));
    expect(s.agreement_presented.action?.kind).toBe('review_agreement');
  });
  it('extension: not detected -> Check again; signed out -> sign in; other company -> sign in for this company', () => {
    expect(byId(buildOnboardingSteps({ ...green(), extension: { detected: false } as never })).extension.action?.kind).toBe('check_again');
    expect(byId(buildOnboardingSteps({ ...green(), extension: paired(null) })).extension.action?.kind).toBe('pair_extension');
    const other = byId(buildOnboardingSteps({ ...green(), extension: paired(OTHER) })).extension;
    expect(other.action?.kind).toBe('pair_extension');
    expect(other.whyUnavailable).toMatch(/different company/);
  });
  it('membership removed (extension sign-out code) -> membership action needed', () => {
    const s = byId(buildOnboardingSteps({ ...green(), extension: paired(null, { code: 'MEMBERSHIP_REMOVED', at: 1 }) }));
    expect(s.membership.status).toBe('action_needed');
  });
  it('not a member: membership says so; Company Admin acts', () => {
    const s = byId(buildOnboardingSteps({ ...green(), setup: { state: 'not_member' } }));
    expect(s.membership.status).toBe('action_needed');
    expect(s.membership.whyUnavailable).toMatch(/not an active member/);
  });
  it('engine reasons name who acts (tenant flag off -> Omnivyra)', () => {
    const s = byId(buildOnboardingSteps({ ...green(), setup: setupOf({ ...CLEARED_READINESS, engines: { chrome: { status: 'unavailable', reasons: ['tenant_flag_off'] }, playwright: { status: 'unavailable', reasons: ['browser_login_disabled'] } } }) }));
    expect(s.execution_engine.status).toBe('unavailable');
    expect(s.execution_engine.actor).toBe('omnivyra_admin');
    expect(s.execution_engine.whyUnavailable).toMatch(/not switched on/);
  });
  it('CONTROL: an engine with no known blocker says it is checked at submission, never "Ready"', () => {
    const s = byId(buildOnboardingSteps(green()));
    expect(s.execution_engine.status).toBe('no_blocker_known');
    expect(s.execution_engine.detail.join(' ')).toMatch(/when you submit/);
  });
});
