/**
 * UAT-20 (2026-12-06, Agent C): request/operationalReadiness.ts maps THE onboarding state machine's steps to named
 * prerequisite lines for the operational page - never a step number - with responsible party, internal/external
 * dependency and a settings-section anchor. The real buildOnboardingSteps runs here (no stand-in steps).
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { buildOnboardingSteps, submissionEnabled } = require('../../../components/prospects/salesnav/onboarding/onboardingSteps');
const {
  nameStepReferences, operationalPrerequisites, operationalReadiness, STEP_SECTION, settingsHref, SALESNAV_SETTINGS_PATH,
} = require('../../../components/prospects/salesnav/request/operationalReadiness');
/* eslint-enable @typescript-eslint/no-var-requires */

const COMPANY = '11111111-2222-4333-8444-555555555555';
const USER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const SHA = 'c'.repeat(64);
const STEP_NUMBER = /\bsteps?\s*\d/i;

const stopSetup = {
  state: 'ok',
  setup: {
    transport: 'extension', ack: { version: 'p0', textSha256: SHA, text: 'P', status: 'placeholder' }, acked: false,
    gate: { allowed: false, reason: 'legal_not_cleared' }, bound: false,
    readiness: {
      providerAuthorisation: { extension: false, playwright: false },
      customerAgreement: { notice: { wordingStatus: 'placeholder', accepted: false }, providerAgreement: 'draft' },
      engines: { chrome: { status: 'unavailable', reasons: ['legal_not_cleared'] }, playwright: { status: 'unavailable', reasons: ['legal_not_cleared'] } },
    },
  },
};
const okSetup = {
  state: 'ok',
  setup: {
    transport: 'extension', ack: { version: 'n1', textSha256: SHA, text: 'N', status: 'final' }, acked: true,
    gate: { allowed: true, reason: 'cleared' }, bound: true,
    readiness: {
      providerAuthorisation: { extension: true, playwright: false },
      customerAgreement: { notice: { wordingStatus: 'final', accepted: true }, providerAgreement: 'approved' },
      engines: { chrome: { status: 'decided_at_submission', reasons: [] }, playwright: { status: 'unavailable', reasons: ['browser_login_disabled'] } },
    },
  },
};
const governance = {
  surface: 'enabled', readable: true, isCompanyAdmin: true,
  agreement: { agreementId: 'a', version: 'sn-1', status: 'approved', title: 'SN', text: 'T\n', textSha256: SHA, scopes: ['page_transfer'], placeholder: false },
  decision: { allowed: true, state: 'current', agreementVersion: 'sn-1', acceptedVersion: 'sn-1', consentRecordId: null, acceptedAt: '2027-03-02T10:00:00.000Z', graceEndsAt: null, missingScopes: [] },
};
const ext = { detected: true, readable: true, version: '1.0.7', runtimeId: 'r', auth: { isAuthenticated: true, orgId: COMPANY, userId: USER }, signedOut: null };
const account = { association: { state: 'associated', accountLabel: null }, subscription: { state: 'verified', verifiedAt: '2027-03-02T10:00:00.000Z' } };

const stopSteps = () => buildOnboardingSteps({
  companyId: COMPANY, extension: { detected: false }, setup: stopSetup, governance: { surface: 'disabled' },
  account: { association: { state: 'unavailable_legal_stop' }, subscription: { state: 'not_yet_verifiable', reason: 'no_account_associated' } },
  isCompanyAdmin: false, currentUserId: USER,
});
const readySteps = () => buildOnboardingSteps({ companyId: COMPANY, extension: ext, setup: okSetup, governance, account, isCompanyAdmin: true, currentUserId: USER });

describe('no step number reaches a line (UAT-20)', () => {
  // Agent A owns onboardingSteps.ts and may reword its numbered texts; these tests hold whichever wording it has
  it('no line carries a step number; the submission step is never a line', () => {
    const lines = operationalPrerequisites(stopSteps());
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.map((l: any) => l.id)).not.toContain('submission');
    for (const l of lines) for (const t of [l.name, l.reason, l.nextAction]) expect(t).not.toMatch(STEP_NUMBER);
  });
  it('a cross-reference "(step N)" / "step N" is replaced by the NAME of that step, from the number -> title mapping of the steps', () => {
    const steps = stopSteps();
    expect(nameStepReferences('Associate your account first (step 5); then ask.', steps)).toBe('Associate your account first ("Sales Navigator account association"); then ask.');
    expect(nameStepReferences('Next: step 3 (x).', steps)).toBe('Next: "Customer agreement presented" (x).');
  });
  it('the aggregate submission step (number 9) is never used as a name; an unknown number never survives as a number', () => {
    expect(nameStepReferences('see (step 9)', stopSteps())).not.toMatch(/Saved-list submission|step 9/i);
    expect(nameStepReferences('see (step 42) and step 42', stopSteps())).not.toMatch(STEP_NUMBER);
    expect(nameStepReferences('plain text', stopSteps())).toBe('plain text');
  });
});

describe('each line: responsible party, dependency, settings anchor', () => {
  it('provider authorisation -> external, #sn-provider; extension -> internal, You, #sn-browser-extension', () => {
    const lines = operationalPrerequisites(stopSteps());
    const p = lines.find((l: any) => l.id === 'provider_authorisation');
    expect(p).toMatchObject({ name: 'Provider authorisation', dependency: 'external', section: 'sn-provider', href: `${SALESNAV_SETTINGS_PATH}#sn-provider` });
    const e = lines.find((l: any) => l.id === 'extension');
    expect(e).toMatchObject({ dependency: 'internal', responsible: 'you', href: `${SALESNAV_SETTINGS_PATH}#sn-browser-extension` });
  });
  it('every anchor is one of the five per-step section ids of the settings page (Agent A)', () => {
    expect(new Set(Object.values(STEP_SECTION))).toEqual(new Set(['sn-company', 'sn-customer-agreement', 'sn-browser-extension', 'sn-accounts', 'sn-provider']));
    expect(settingsHref('sn-accounts')).toBe('/settings/integrations/sales-navigator#sn-accounts');
  });
  it('a customer-side agreement step is the Company Admin\'s, not "you"', () => {
    const steps = buildOnboardingSteps({ companyId: COMPANY, extension: ext, setup: okSetup,
      governance: { ...governance, isCompanyAdmin: false, decision: { ...governance.decision, allowed: false, state: 'required', acceptedVersion: null } },
      account, isCompanyAdmin: false, currentUserId: USER });
    const a = operationalPrerequisites(steps).find((l: any) => l.id === 'agreement_accepted');
    expect(a).toBeDefined();
    expect(a.responsible).toBe('company_admin');
    expect(a.section).toBe('sn-customer-agreement');
  });
});

describe('the verdict follows submissionEnabled exactly', () => {
  it('ready only when the state machine opens submission', () => {
    expect(submissionEnabled(readySteps())).toBe(true);
    expect(operationalReadiness(readySteps())).toEqual({ state: 'ready', open: [] });
  });
  it('CONTROL: the legal stop -> not ready, with lines', () => {
    const r = operationalReadiness(stopSteps());
    expect(r.state).toBe('not_ready');
    expect(r.open.length).toBeGreaterThan(0);
  });
  it('still loading (extension null, governance loading) -> checking, never ready', () => {
    const steps = buildOnboardingSteps({ companyId: COMPANY, extension: null, setup: okSetup, governance: { surface: 'loading' }, account, isCompanyAdmin: true, currentUserId: USER });
    expect(operationalReadiness(steps).state).toBe('checking');
  });
  it('one KNOWN open prerequisite while another is still checking -> not ready (never "checking" over a known stop)', () => {
    const steps = buildOnboardingSteps({ companyId: COMPANY, extension: null, setup: stopSetup, governance: { surface: 'disabled' },
      account, isCompanyAdmin: false, currentUserId: USER });
    expect(steps.find((s: any) => s.id === 'extension').status).toBe('checking');
    const r = operationalReadiness(steps);
    expect(r.state).toBe('not_ready');
    expect(r.open.map((l: any) => l.id)).toEqual(expect.arrayContaining(['extension', 'provider_authorisation']));
  });
});

describe('follow-up 2026-12-06: the state machine itself carries no step number in any user-visible text', () => {
  const visible = (steps: any[]) => steps.flatMap((s) => [s.title, s.purpose, ...s.detail, s.whyUnavailable ?? '', s.nextAction ?? '', s.action?.label ?? '']);
  const fixtures: Array<[string, () => any[]]> = [
    ['legal stop, TPIG off, no account', stopSteps],
    ['every prerequisite met', readySteps],
    ['still loading', () => buildOnboardingSteps({ companyId: COMPANY, extension: null, setup: okSetup, governance: { surface: 'loading' }, account, isCompanyAdmin: true, currentUserId: USER })],
    ['agreement required, non-admin', () => buildOnboardingSteps({ companyId: COMPANY, extension: ext, setup: okSetup,
      governance: { ...governance, isCompanyAdmin: false, decision: { ...governance.decision, allowed: false, state: 'required', acceptedVersion: null } },
      account, isCompanyAdmin: false, currentUserId: USER })],
  ];
  it.each(fixtures)('%s: no "step N" anywhere', (_n, build) => {
    for (const t of visible(build())) expect(t).not.toMatch(STEP_NUMBER);
  });
  it('the submission step names the open prerequisites and the next one BY TITLE', () => {
    const steps = stopSteps();
    const open = steps.filter((s: any) => s.id !== 'submission' && !['complete', 'reported', 'no_blocker_known'].includes(s.status));
    const sub = steps.find((s: any) => s.id === 'submission');
    for (const s of open) expect(sub.whyUnavailable).toContain(s.title);
    expect(sub.whyUnavailable).toMatch(/^Submission stays off until every prerequisite above is complete\. Still open: /);
    const firstWithNext = open[0].nextAction ? open[0] : null;
    if (firstWithNext) expect(sub.nextAction).toBe(`Next: ${firstWithNext.title}.`);
  });
  it('the cross-references name the step: "(Customer agreement presented)" and "(Sales Navigator account association)"', () => {
    const steps = stopSteps();
    expect(steps.find((s: any) => s.id === 'agreement_accepted').whyUnavailable).toBe('The agreement cannot be accepted until Omnivyra can present it (Customer agreement presented).');
    expect(steps.find((s: any) => s.id === 'subscription_eligibility').nextAction).toContain('(Sales Navigator account association)');
  });
});
