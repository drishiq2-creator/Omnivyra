/**
 * @jest-environment jsdom
 *
 * UAT-20 / UAT-23 / UAT-24 (2026-12-06, Agent C): /prospects/salesnav is the OPERATIONAL lead-acquisition page only.
 *  - setup/admin is NOT on it (onboarding checklist, allocation, readiness panel with pairing + revoke, stopped-state
 *    detail, extension-session revoke) - those live on /settings/integrations/sales-navigator;
 *  - a compact readiness summary comes from THE state machine (onboardingSteps.ts) and links to the settings page;
 *  - UAT-20: no step NUMBER anywhere on the page; every open prerequisite is named, with its reason, who is
 *    responsible, the next action, internal vs external, and a direct link to the settings section;
 *  - the operational parts stay: link field, allowance, quantity, submit, run monitor, recent runs with
 *    accepted / duplicate / rejected counts and a Prospect Intelligence link.
 * The real state machine and the real request form run here; only the network and the extension probe are faked.
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { closedEligibility, OPEN_ELIGIBILITY } from '../helpers/salesNavEligibilityFixture';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
let mockExt: unknown = { detected: false };
jest.mock('@/hooks/useExtensionBridge', () => ({
  pairExtensionWithClaimCode: jest.fn(async () => ({ success: true })),
  requestProductExtensionStatus: jest.fn(async () => mockExt),
  probeProductWithRetry: jest.fn(async () => mockExt),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const USER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const SHA = 'c'.repeat(64);
const SN = 'salesnav:linkedin_sales_navigator';
const SETTINGS = '/settings/integrations/sales-navigator';
const ANCHORS = ['sn-company', 'sn-customer-agreement', 'sn-browser-extension', 'sn-accounts', 'sn-provider'];   // Agent A's settings ids
const STEP_NUMBER = /\bsteps?\s*\d/i;
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// -- today's production posture: the legal stop, no account, TPIG off ------------------------------------------------
const STOP_READINESS = {
  providerAuthorisation: { extension: false, playwright: false },
  customerAgreement: { acceptance: 'not_evaluated', providerAgreement: 'draft' },
  engines: {
    chrome: { status: 'unavailable', reasons: ['legal_not_cleared', 'governance_off', 'provider_agreement_draft'] },
    playwright: { status: 'unavailable', reasons: ['legal_not_cleared', 'browser_login_disabled', 'governance_off', 'provider_agreement_draft'] },
  },
};
const STOP_SETUP = {
  transport: 'extension', ack: { version: 'p0', textSha256: 'a'.repeat(64), text: 'PLACEHOLDER', status: 'placeholder' }, acked: false,
  gate: { allowed: false, reason: 'legal_not_cleared' }, bound: false, readiness: STOP_READINESS,
  eligibility: {
    ...closedEligibility(['account_not_connected', 'agreement_pending', 'provider_authorisation_pending', 'no_execution_engine'], {
      account: { eligible: false, refusal: 'account_not_connected' },
    }),
    allowance: null,
    accountReadiness: { association: { state: 'unavailable_legal_stop' }, subscription: { state: 'not_yet_verifiable', reason: 'no_account_associated' } },
  },
};

// -- every prerequisite met (fixture only) ---------------------------------------------------------------------------
const OPEN_SETUP = {
  transport: 'extension', ack: { version: 'n1', textSha256: SHA, text: 'Notice', status: 'final' }, acked: true,
  gate: { allowed: true, reason: 'cleared' }, bound: true,
  readiness: {
    providerAuthorisation: { extension: true, playwright: false },
    customerAgreement: { acceptance: 'accepted', providerAgreement: 'approved' },
    engines: { chrome: { status: 'decided_at_submission', reasons: [] }, playwright: { status: 'unavailable', reasons: ['browser_login_disabled'] } },
  },
  eligibility: OPEN_ELIGIBILITY,
};
const AGREEMENTS = {
  readable: true, viewer: { isCompanyAdmin: true },
  providers: [{ key: SN, agreement: { agreementId: 'provider-salesnav-linkedin_sales_navigator', version: 'sn-1', status: 'approved', title: 'SN agreement',
    text: 'Synthetic\n', textSha256: SHA, scopes: ['page_transfer'], placeholder: false },
  decision: { allowed: true, state: 'current', agreementVersion: 'sn-1', acceptedVersion: 'sn-1', consentRecordId: null, acceptedAt: '2027-03-02T10:00:00.000Z', graceEndsAt: null, missingScopes: [] } }],
};
const EXT_SIGNED_IN = { detected: true, readable: true, version: '1.0.7', runtimeId: 'r', auth: { isAuthenticated: true, orgId: COMPANY, userId: USER }, signedOut: null };

const RUN = (runId: string, status: string, extra: Record<string, unknown> = {}) => ({
  runId, transport: 'extension', urlKind: 'lead_list', status, code: status === 'completed' ? 'no_next_page' : null, pagesRead: 2, leadsRead: 50,
  listTotal: 50, added: 40, updated: 2, heldForReview: 1, skippedAlreadyHave: 6, dropped: 1, notReadOverCap: 0, retryAfterAt: null,
  startedAt: '2026-12-04T10:00:00.000Z', closedAt: '2026-12-04T10:05:00.000Z', ...extra,
});

function serve(setup: unknown, opts: { agreements?: unknown; runs?: unknown[] } = {}) {
  mockApiFetch.mockImplementation(async (u: string, init?: { method?: string }) => {
    const url = String(u);
    if (url.startsWith('/api/salesnav/setup')) return json(200, setup);
    if (url.startsWith('/api/integration-governance/agreements')) return opts.agreements ? json(200, opts.agreements) : json(404, { error: 'Not found' });
    if (url.startsWith('/api/salesnav/runs?') && (init?.method ?? 'GET') === 'GET') return json(200, { runs: opts.runs ?? [] });
    return json(404, { error: 'NOT_FOUND' });
  });
}

beforeEach(() => { mockApiFetch.mockReset(); mockExt = { detected: false }; });

async function renderStop() {
  serve(STOP_SETUP);
  const view = render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin currentUserId={USER} />);
  const summary = await screen.findByTestId('sn-readiness-summary');
  await waitFor(() => expect(summary).toHaveAttribute('data-state', 'not_ready'));
  return { ...view, summary };
}

describe('setup/admin is not on the operational page (it lives on the settings page)', () => {
  it('no checklist, allocation, readiness panel, pairing or revoke - under the legal stop; the stopped state IS shown (operational info)', async () => {
    await renderStop();
    for (const id of ['sn-onboarding', 'allocation-panel', 'readiness-pairing', 'readiness-revocation', 'extension-sessions', 'revoke-controls', 'revoke-self']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    // G review F3 (2026-12-06): under the legal stop the OPERATIONAL page says what is unavailable and offers the supported import route (SalesNavStoppedState, R30 P0-1)
    expect(screen.getByTestId('salesnav-stopped')).toHaveTextContent('Direct Sales Navigator extraction is not available');
  });
  it('...and with the gate open (the revoke section was shown there before)', async () => {
    serve(OPEN_SETUP, { agreements: AGREEMENTS });
    mockExt = EXT_SIGNED_IN;
    render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin currentUserId={USER} />);
    await screen.findByTestId('request-form');
    for (const id of ['sn-onboarding', 'allocation-panel', 'extension-sessions', 'revoke-controls', 'revoke-self', 'readiness-pairing', 'salesnav-stopped']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });
  it('the summary links to the Sales Navigator settings page', async () => {
    await renderStop();
    const link = screen.getByTestId('sn-settings-link');
    expect(link).toHaveTextContent('Sales Navigator settings');
    expect(link).toHaveAttribute('href', SETTINGS);
  });
});

describe('UAT-20: open prerequisites are named, never numbered', () => {
  it('no step number anywhere on the page (the state machine\'s numbered sentence never leaks)', async () => {
    const { container } = await renderStop();
    expect(container.textContent).not.toMatch(STEP_NUMBER);
    expect(container.textContent).not.toMatch(/Still open:/);
  });
  it('every open prerequisite has name, reason, responsible party, next action, dependency and a settings-section link', async () => {
    await renderStop();
    const items = within(screen.getByTestId('sn-open-prerequisites')).getAllByRole('listitem');
    expect(items.length).toBeGreaterThanOrEqual(3);
    for (const li of items) {
      const id = li.getAttribute('data-testid')!.replace('sn-prereq-', '');
      expect(within(li).getByTestId(`sn-prereq-${id}-name`).textContent).toBeTruthy();
      expect(within(li).getByTestId(`sn-prereq-${id}-reason`).textContent).toBeTruthy();
      expect(within(li).getByTestId(`sn-prereq-${id}-next`).textContent).toMatch(/^Next: \S/);
      expect(within(li).getByTestId(`sn-prereq-${id}-responsible`).textContent).toMatch(/^(You|Your Company Admin|Omnivyra|LinkedIn \/ legal review)$/);
      expect(within(li).getByTestId(`sn-prereq-${id}-dependency`).textContent).toMatch(/^(Internal|External)/);
      const href = within(li).getByTestId(`sn-prereq-${id}-link`).getAttribute('href')!;
      expect(href.startsWith(`${SETTINGS}#`)).toBe(true);
      expect(ANCHORS).toContain(href.split('#')[1]);
    }
  });
  it('provider authorisation is named, external, and links to #sn-provider; the extension links to #sn-browser-extension', async () => {
    await renderStop();
    const p = screen.getByTestId('sn-prereq-provider_authorisation');
    expect(within(p).getByTestId('sn-prereq-provider_authorisation-name')).toHaveTextContent('Provider authorisation');
    expect(p).toHaveAttribute('data-dependency', 'external');
    expect(within(p).getByTestId('sn-prereq-provider_authorisation-link')).toHaveAttribute('href', `${SETTINGS}#sn-provider`);
    expect(within(screen.getByTestId('sn-prereq-extension')).getByTestId('sn-prereq-extension-link')).toHaveAttribute('href', `${SETTINGS}#sn-browser-extension`);
    expect(screen.getByTestId('sn-prereq-extension')).toHaveAttribute('data-dependency', 'internal');
  });
  it('the request form keeps submit disabled under the stop, and its unmet list carries no step number either', async () => {
    await renderStop();
    expect(screen.getByTestId('request-submit')).toBeDisabled();
    expect(screen.getByTestId('submit-unmet').textContent).not.toMatch(STEP_NUMBER);
    expect(screen.getByTestId('submit-unmet').textContent).not.toMatch(/checklist above/);
  });
  it('owner 2026-12-06: the open prerequisites are listed ONCE (in Readiness) - the form does not repeat them', async () => {
    await renderStop();
    expect(screen.queryByTestId('submit-blockers')).toBeNull();
    expect(screen.getByTestId('submit-unmet').querySelectorAll('li').length).toBeLessThanOrEqual(3);
    expect(screen.getByTestId('request-allowance').textContent).not.toMatch(/unknown/i);
  });
});

describe('CONTROL: every prerequisite met (fixture only) -> Ready, nothing listed', () => {
  it('ready verdict, no open prerequisites; the summary is not vacuous', async () => {
    serve(OPEN_SETUP, { agreements: AGREEMENTS });
    mockExt = EXT_SIGNED_IN;
    render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin currentUserId={USER} />);
    const summary = await screen.findByTestId('sn-readiness-summary');
    await waitFor(() => expect(summary).toHaveAttribute('data-state', 'ready'));
    expect(screen.getByTestId('sn-readiness-verdict')).toHaveTextContent('Ready');
    expect(screen.queryByTestId('sn-open-prerequisites')).toBeNull();
  });
  it('#503: another Omnivyra user\'s extension session is NOT ready - "Connect the extension" is named open', async () => {
    serve(OPEN_SETUP, { agreements: AGREEMENTS });
    mockExt = { ...EXT_SIGNED_IN, auth: { ...EXT_SIGNED_IN.auth, userId: 'aaaaaaaa-0000-4000-8000-00000000000a' } };
    render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin currentUserId={USER} />);
    const summary = await screen.findByTestId('sn-readiness-summary');
    await waitFor(() => expect(summary).toHaveAttribute('data-state', 'not_ready'));
    expect(screen.getByTestId('sn-prereq-extension-reason')).toHaveTextContent('different Omnivyra user');
    expect(screen.getByTestId('sn-prereq-extension-responsible')).toHaveTextContent('You');
  });
});

describe('the operational parts stay', () => {
  it('link field, allowance, quantity and the recent runs with accepted / duplicate / rejected counts and a PI link', async () => {
    serve(OPEN_SETUP, { agreements: AGREEMENTS, runs: [RUN('run-done', 'completed')] });
    mockExt = EXT_SIGNED_IN;
    render(<SalesNavExtract companyId={COMPANY} currentUserId={USER} />);
    expect(await screen.findByLabelText('Sales Navigator list or search link')).toBeInTheDocument();
    expect(screen.getByTestId('request-allowance')).toHaveTextContent('140 of 150');
    expect(screen.getByTestId('request-quantity')).toBeInTheDocument();
    const row = await screen.findByTestId('recent-run-run-done');
    expect(within(row).getByTestId('recent-accepted-run-done')).toHaveTextContent('42 accepted');
    expect(within(row).getByTestId('recent-duplicates-run-done')).toHaveTextContent('6 duplicates');
    expect(within(row).getByTestId('recent-rejected-run-done')).toHaveTextContent('1 rejected');
    expect(within(row).getByTestId('recent-pi-link-run-done')).toHaveAttribute('href', '/prospects?source=linkedin_sales_navigator&run=run-done');
  });
});

// -- follow-up 2026-12-06 (UAT-17 + the notice) ------------------------------------------------------------------------
const EXT_LINK = `${SETTINGS}#sn-browser-extension`;
const AGREEMENT_LINK = `${SETTINGS}#sn-customer-agreement`;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const bridge = require('@/hooks/useExtensionBridge');
const PAIR_ACTION = { code: 'pair_extension', text: 'Sign in the Omnivyra Sales Navigator extension in Chrome and keep Chrome open.' };
const NEEDS = { state: 'needs_action', engine: null, engineMessage: null, actions: [PAIR_ACTION], message: 'Needs your action.' };
const noPairingControl = () => {
  expect(screen.queryByTestId('pair-extension')).toBeNull();
  expect(screen.queryByTestId('needs-action-pair')).toBeNull();
  expect(screen.queryByTestId('readiness-pair')).toBeNull();
  expect(screen.queryAllByRole('button').filter((b) => /sign in|pair/i.test(b.textContent ?? ''))).toHaveLength(0);
};

describe('UAT-17: ONE sign-in action - the operational page holds NO pairing control, only a link to it', () => {
  it('open gate, no account connected: the connection line links to the settings sign-in; nothing pairs from here', async () => {
    serve({ ...OPEN_SETUP, bound: false }, { agreements: AGREEMENTS });
    render(<SalesNavExtract companyId={COMPANY} currentUserId={USER} />);
    const connection = await screen.findByTestId('connection');
    const link = screen.getByTestId('connect-extension-link');
    expect(link).toHaveTextContent('Connect the extension in Sales Navigator settings');
    expect(link).toHaveAttribute('href', EXT_LINK);
    expect(connection.parentElement).toContainElement(link);
    noPairingControl();
    expect(bridge.pairExtensionWithClaimCode).not.toHaveBeenCalled();
  });
  it('a run waiting for the extension ("needs your action") links to the settings sign-in instead of a pair button', async () => {
    mockApiFetch.mockImplementation(async (u: string, init?: { method?: string }) => {
      const url = String(u);
      if (url.startsWith('/api/salesnav/setup')) return json(200, OPEN_SETUP);
      if (url.startsWith('/api/integration-governance/agreements')) return json(200, AGREEMENTS);
      if (url.startsWith('/api/salesnav/runs?') && (init?.method ?? 'GET') === 'GET') return json(200, { runs: [RUN('run-q', 'queued', { closedAt: null, pagesRead: 0, leadsRead: 0 })] });
      if (url.startsWith('/api/salesnav/extractions/run-q')) return json(200, { ...RUN('run-q', 'queued', { closedAt: null, pagesRead: 0, leadsRead: 0 }), neverStarted: true, execution: NEEDS });
      return json(404, { error: 'NOT_FOUND' });
    });
    render(<SalesNavExtract companyId={COMPANY} currentUserId={USER} />);
    const needs = await screen.findByTestId('needs-action');
    const link = within(needs).getByTestId('needs-action-connect-link');
    expect(link).toHaveTextContent('Connect the extension in Sales Navigator settings');
    expect(link).toHaveAttribute('href', EXT_LINK);
    noPairingControl();
  });
  it('CONTROL: a connected account shows no link and no pairing control', async () => {
    serve(OPEN_SETUP, { agreements: AGREEMENTS });
    render(<SalesNavExtract companyId={COMPANY} currentUserId={USER} />);
    expect(await screen.findByTestId('connection')).toHaveTextContent('connected');
    expect(screen.queryByTestId('connect-extension-link')).toBeNull();
    noPairingControl();
  });
});

// SN switch-on P2 commit 2 (CT D1 2026-12-11) - NAMED CONTRACT CHANGE: the LinkedIn notice acknowledgement is retired
// (POST /ack -> 410). The SN AGREEMENT is accepted in settings (#sn-customer-agreement); the operational page names a
// closed agreement gate in the gate-closed section, with a link - never a notice block, text, checkbox or Accept.
describe('the SN agreement is accepted in settings (#sn-customer-agreement), never on the operational page', () => {
  const noAckControl = () => {
    expect(screen.queryByTestId('ack-needed')).toBeNull();
    expect(screen.queryByTestId('ack-panel')).toBeNull();
    expect(screen.queryByTestId('ack-text')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  };
  it('not accepted: the gate names the Sales Navigator agreement with a link to the Customer agreement section; no notice; nothing posted', async () => {
    serve({ ...OPEN_SETUP, acked: false, gate: { allowed: false, reason: 'tpig_agreement:required' } }, { agreements: AGREEMENTS });
    render(<SalesNavExtract companyId={COMPANY} currentUserId={USER} />);
    const closed = await screen.findByTestId('gate-closed');
    expect(closed).toHaveTextContent('Sales Navigator agreement');
    expect(closed).not.toHaveTextContent('LinkedIn notice');
    expect(within(closed).getByTestId('agreement-settings-link')).toHaveAttribute('href', AGREEMENT_LINK);
    noAckControl();
    expect(mockApiFetch.mock.calls.some(([u]) => String(u).startsWith('/api/salesnav/ack'))).toBe(false);
  });
  it('agreement unreadable: "couldn\'t check ... try again" (never "not accepted"), with the link; no Accept', async () => {
    serve({ ...OPEN_SETUP, gate: { allowed: false, reason: 'tpig_agreement:unreadable' } }, { agreements: AGREEMENTS });
    render(<SalesNavExtract companyId={COMPANY} currentUserId={USER} />);
    const closed = await screen.findByTestId('gate-closed');
    expect(closed).toHaveTextContent("couldn't check");
    expect(closed).not.toHaveTextContent('has not accepted');
    expect(within(closed).getByTestId('agreement-settings-link')).toHaveAttribute('href', AGREEMENT_LINK);
    noAckControl();
  });
  it('the retired acknowledgement never gates: acked false/null with the gate CLEARED shows no notice and no gate-closed', async () => {
    for (const acked of [false, null]) {
      serve({ ...OPEN_SETUP, acked }, { agreements: AGREEMENTS });
      const { unmount } = render(<SalesNavExtract companyId={COMPANY} currentUserId={USER} />);
      await screen.findByTestId('request-form');
      expect(screen.queryByTestId('gate-closed')).toBeNull();
      noAckControl();
      unmount();
    }
  });
  it('under the legal stop the notice is not offered at all (the server refuses /ack)', async () => {
    serve(STOP_SETUP);
    render(<SalesNavExtract companyId={COMPANY} currentUserId={USER} />);
    await screen.findByTestId('request-form');
    expect(screen.queryByTestId('ack-needed')).toBeNull();
    noAckControl();
  });
});
