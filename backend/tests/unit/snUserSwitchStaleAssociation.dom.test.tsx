/**
 * @jest-environment jsdom
 *
 * CT B/D/E gap E-2 (2026-12-05): switching the Omnivyra USER in the same browser must not keep a stale association.
 *
 * The Sales Navigator extension keeps the session it was paired with. When another Omnivyra user of the SAME company
 * signs in to the web app in that browser, the extension still reports orgId = this company, so before this fix the
 * checklist said "reports an Omnivyra session for this company" (step 1 passes) and the readiness panel said the
 * extension is signed in here - while every call the extension makes acts as the PREVIOUS user (the server binds and
 * selects the engine by the extension session's user: controlTowerEndToEnd P0-5 session_user_mismatch). The new user
 * was never asked to sign the extension in as themselves.
 *
 * Guarantees under test:
 *  - same company, ANOTHER user -> not signed in here: action needed, sign in again; submission stays closed;
 *  - CONTROL: same company, SAME user -> reported (the closed result is not vacuous);
 *  - a user id that cannot be compared (absent, or a legacy display sentinel such as 'legacy_super_admin') is never
 *    called "a different user" (no false lock-out) - the company check still applies;
 *  - the page threads the signed-in user's id to its readiness summary (UAT-23/24, 2026-12-06: the checklist and the
 *    readiness panel moved to the settings page; the operational page's summary runs THE same state machine).
 * The company switch (another company) is pinned elsewhere (snOnboardingSteps / r31SalesNavReadinessPanel).
 */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => (String(u).startsWith('/api/integration-governance/')
  ? Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) })
  : String(u).startsWith('/api/salesnav/runs?') && !((init as { method?: string } | undefined)?.method)
    ? Promise.resolve({ ok: true, status: 200, json: async () => ({ runs: [] }) }) : mockApiFetch(u, init)) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildOnboardingSteps, submissionEnabled, sameOmnivyraUser } = require('../../../components/prospects/salesnav/onboarding/onboardingSteps');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavReadinessPanel } = require('../../../components/prospects/salesnav/SalesNavReadinessPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const USER_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const USER_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const SHA = 'c'.repeat(64);

const CLEARED_READINESS = {
  providerAuthorisation: { extension: true, playwright: false },
  customerAgreement: { notice: { wordingStatus: 'final', accepted: true }, providerAgreement: 'approved' },
  engines: { chrome: { status: 'decided_at_submission', reasons: [] }, playwright: { status: 'unavailable', reasons: ['legal_not_cleared'] } },
};
const setupOk = {
  state: 'ok',
  setup: { transport: 'extension', ack: { version: 'n1', textSha256: SHA, text: 'Notice', status: 'final' }, acked: true,
    gate: { allowed: true, reason: 'cleared' }, bound: true, readiness: CLEARED_READINESS },
};
const approvedAgreement = {
  agreementId: 'provider-salesnav-linkedin_sales_navigator', version: 'sn-1', status: 'approved', title: 'Sales Navigator agreement',
  text: 'Synthetic approved text\n', textSha256: SHA, scopes: ['page_transfer'], placeholder: false,
};
const governance = {
  surface: 'enabled', readable: true, isCompanyAdmin: true, agreement: approvedAgreement,
  decision: { allowed: true, state: 'current', agreementVersion: 'sn-1', acceptedVersion: 'sn-1', consentRecordId: null,
    acceptedAt: '2027-03-02T10:00:00.000Z', graceEndsAt: null, missingScopes: [] },
};
const account = {
  association: { state: 'associated', accountLabel: 'Synthetic SN seat' },
  subscription: { state: 'verified', verifiedAt: '2027-03-02T10:00:00.000Z' },
};
const extAs = (userId: string | null, orgId: string = COMPANY) =>
  ({ detected: true, readable: true, version: '1.0.7', runtimeId: 'r', auth: { isAuthenticated: true, orgId, userId }, signedOut: null });
const input = (ext: unknown, currentUserId?: string | null) => ({
  companyId: COMPANY, extension: ext, setup: setupOk, governance, account, isCompanyAdmin: true,
  ...(currentUserId === undefined ? {} : { currentUserId }),
});
const step = (i: unknown) => (buildOnboardingSteps(i) as Array<{ id: string }>).find((s) => s.id === 'extension') as any;

describe('checklist step 1: the extension must be signed in as THIS user, not only for this company', () => {
  it('CONTROL: same company, SAME user -> reported, submission enabled', () => {
    expect(step(input(extAs(USER_B), USER_B)).status).toBe('reported');
    expect(submissionEnabled(buildOnboardingSteps(input(extAs(USER_B), USER_B)))).toBe(true);
  });
  it('user switch: same company, ANOTHER user -> action needed, sign in again; submission closed', () => {
    const s = step(input(extAs(USER_A), USER_B));
    expect(s.status).toBe('action_needed');
    expect(s.whyUnavailable).toMatch(/different Omnivyra user/);
    expect(s.action?.kind).toBe('pair_extension');
    expect(submissionEnabled(buildOnboardingSteps(input(extAs(USER_A), USER_B)))).toBe(false);
  });
  it('the comparison ignores case (ids are UUIDs)', () => {
    expect(step(input(extAs(USER_B.toUpperCase()), USER_B)).status).toBe('reported');
    // G F-2 (M12: lowercasing only the extension side): the mirror case
    expect(step(input(extAs(USER_B), USER_B.toUpperCase())).status).toBe('reported');
  });
  it('an id that cannot be compared is never "a different user": absent page user, absent extension user, legacy sentinel', () => {
    expect(step(input(extAs(USER_A))).status).toBe('reported');
    expect(step(input(extAs(USER_A), null)).status).toBe('reported');
    expect(step(input(extAs(null), USER_B)).status).toBe('reported');
    expect(step(input(extAs(USER_A), 'legacy_super_admin')).status).toBe('reported');
    expect(sameOmnivyraUser(USER_A, USER_B)).toBe('different');
    expect(sameOmnivyraUser(USER_A, USER_A)).toBe('same');
    expect(sameOmnivyraUser(USER_A, 'content_architect')).toBe('unknown');
    expect(sameOmnivyraUser(undefined, USER_A)).toBe('unknown');
  });
  it('CONTROL: another company is still "different company" (the company check comes first)', () => {
    const s = step(input(extAs(USER_A, '99999999-2222-4333-8444-555555555555'), USER_B));
    expect(s.status).toBe('action_needed');
    expect(s.whyUnavailable).toMatch(/different company/);
  });
});

const tone = (id: string) => screen.getByTestId(`readiness-${id}`).getAttribute('data-tone');

describe('readiness panel: a session of ANOTHER user of this company is not "signed in here"', () => {
  it('user switch -> pairing is an action naming the other user; membership and connectivity are not "reported"', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} currentUserId={USER_B} readiness={CLEARED_READINESS} bound probe={async () => extAs(USER_A)} />);
    await waitFor(() => expect(tone('pairing')).toBe('action'));
    expect(screen.getByTestId('readiness-pairing')).toHaveTextContent('different Omnivyra user');
    expect(screen.getByTestId('readiness-pair')).toBeInTheDocument();
    expect(tone('membership')).not.toBe('reported');
    expect(tone('connectivity')).not.toBe('reported');
  });
  // G F-3 (M9: pairedHere `!== 'different'` -> `=== 'same'`): a session whose user cannot be compared is THIS user's
  // for the panel - shown reported AND it clears an earlier failed sign-in note (the pairedHere effect)
  it.each([
    ['no page user id', undefined],
    ['a legacy display sentinel', 'legacy_super_admin'],
  ])('an uncomparable user (%s): pairing reported, and a failed sign-in note is cleared by the session that follows', async (_n, current) => {
    const probe = jest.fn()
      .mockResolvedValueOnce({ detected: true, readable: true, version: '1.0.7', runtimeId: 'r', auth: { isAuthenticated: false, orgId: null, userId: null }, signedOut: null })
      .mockResolvedValue(extAs(USER_A));
    const pair = jest.fn(async () => ({ success: false }));
    render(<SalesNavReadinessPanel companyId={COMPANY} {...(current === undefined ? {} : { currentUserId: current })} readiness={CLEARED_READINESS} bound probe={probe} pair={pair} retryDelaysMs={[]} />);
    await waitFor(() => expect(tone('pairing')).toBe('action'));
    await act(async () => { screen.getByTestId('readiness-pair').click(); });
    await waitFor(() => expect(tone('pairing')).toBe('reported'));
    await waitFor(() => expect(screen.queryByTestId('readiness-pair-note')).toBeNull());
  });
  it('CONTROL: the SAME user -> reported', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} currentUserId={USER_B} readiness={CLEARED_READINESS} bound probe={async () => extAs(USER_B)} />);
    await waitFor(() => expect(tone('pairing')).toBe('reported'));
    expect(tone('connectivity')).toBe('reported');
  });
});

describe('the page threads the signed-in user to its readiness summary (SalesNavExtract, the REAL summary + bridge)', () => {
  let posted: any[] = [];
  beforeEach(() => {
    mockApiFetch.mockReset(); posted = [];
    jest.spyOn(window, 'postMessage').mockImplementation(((msg: any) => { posted.push(msg); }) as never);
  });
  afterEach(() => { (window.postMessage as any).mockRestore?.(); });
  const reply = (data: unknown) => act(async () => { window.dispatchEvent(new MessageEvent('message', { data, source: window })); });

  // today's production posture (the legal stop); the summary is the operational page's only extension-state surface
  const stopSetup = { ...setupOk.setup, acked: false, gate: { allowed: false, reason: 'legal_not_cleared' }, bound: false,
    readiness: { ...CLEARED_READINESS, providerAuthorisation: { extension: false, playwright: false } } };
  async function signedInAs(userId: string) {
    mockApiFetch.mockResolvedValue({ ok: true, status: 200, json: async () => stopSetup });
    render(<SalesNavExtract companyId={COMPANY} currentUserId={USER_B} />);
    await waitFor(() => expect(posted.some((m) => m.type === 'OMNIVYRA_EXTENSION_STATUS_REQUEST')).toBe(true));
    await reply({ type: 'OMNIVYRA_EXTENSION_STATUS_RESPONSE', product: 'salesnav',
      data: { success: true, version: '1.0.7', auth: { isAuthenticated: true, orgId: COMPANY, userId } } });
  }
  it('user B on the page, the extension signed in as user A of the same company -> "Connect the extension" is open, naming the other user', async () => {
    await signedInAs(USER_A);
    await waitFor(() => expect(screen.getByTestId('sn-prereq-extension-reason')).toHaveTextContent('different Omnivyra user'));
  });
  it('CONTROL: the extension signed in as user B -> the extension prerequisite is not open', async () => {
    await signedInAs(USER_B);
    await waitFor(() => expect(screen.getByTestId('sn-readiness-summary')).toHaveAttribute('data-state', 'not_ready'));
    await waitFor(() => expect(screen.queryByTestId('sn-prereq-extension')).toBeNull());
  });
});
