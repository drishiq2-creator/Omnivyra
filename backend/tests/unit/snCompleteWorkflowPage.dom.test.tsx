/**
 * @jest-environment jsdom
 *
 * Integration 2026-12-04 (feat/sn-complete-20261204): /prospects/salesnav ALWAYS shows the whole workflow, in order,
 * with honest state and a next action:
 *   1. the onboarding checklist (Agent A) - the REAL component here;
 *   2. the saved-list request form (Agent B) - the URL field is always there; the owner's reference URL shows as an
 *      accepted saved lead list; submit stays DISABLED with the exact unmet list beside it;
 *   3. the run monitor (when a run was submitted) with a link to the Prospect Intelligence records.
 * Under the legal stop (gate reason legal_not_cleared) submit can NEVER enable and no extraction POST is ever made
 * (client refusal), and the server ALSO refuses POST /extractions with GATE_CLOSED legal_not_cleared (server
 * refusal) - each with a control where the gate is open in a test fixture only. Revoke stays reachable (G F-1).
 *
 * UAT-23/24 (2026-12-06, Agent C): item 1 is now the compact READINESS SUMMARY (the REAL one, from the same state
 * machine); the checklist itself, allocation, the readiness panel, the stopped state and revoke moved to
 * /settings/integrations/sales-navigator, so their "on this page" assertions became "not on this page".
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { closedEligibility, OPEN_ELIGIBILITY } from '../helpers/salesNavEligibilityFixture';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
jest.mock('@/hooks/useExtensionBridge', () => ({
  pairExtensionWithClaimCode: jest.fn(async () => ({ success: true })),
  requestProductExtensionStatus: jest.fn(async () => ({ detected: false })),
  probeProductWithRetry: jest.fn(async () => ({ detected: false })),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract, LEGAL_STOP_PREREQUISITE, ONBOARDING_PREREQUISITE } = require('../../../components/prospects/salesnav/SalesNavExtract');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { submitExtractionHandler } = require('../../apiHandlers/salesNav/controlTowerRoutes');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OWNER_REFERENCE = 'https://www.linkedin.com/sales/lists/people/7534247697860702208?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'placeholder-v0', textSha256: 'a'.repeat(64), text: 'PLACEHOLDER - pending legal review.', status: 'placeholder' };
const STOP_READINESS = {
  providerAuthorisation: { extension: false, playwright: false },
  customerAgreement: { notice: { wordingStatus: 'placeholder', accepted: false }, providerAgreement: 'draft' },
  engines: {
    chrome: { status: 'unavailable', reasons: ['legal_not_cleared', 'governance_off', 'provider_agreement_draft'] },
    playwright: { status: 'unavailable', reasons: ['legal_not_cleared', 'browser_login_disabled', 'governance_off', 'provider_agreement_draft'] },
  },
};
/** What GET /setup answers for the owner today: the legal stop, no account linked, the server's own blockers. */
const STOP_ELIGIBILITY = {
  ...closedEligibility(['account_not_connected', 'agreement_pending', 'provider_authorisation_pending', 'no_execution_engine'], {
    states: ['chrome_unavailable', 'managed_browser_unavailable', 'provider_authorisation_pending', 'agreement_pending', 'subscription_unverified', 'account_auth_unavailable'],
    account: { eligible: false, refusal: 'account_not_connected' },
  }),
  signals: { ...OPEN_ELIGIBILITY.signals, providerIdentity: 'unbound', subscription: { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null }, chromeSession: 'account_not_associated', providerAuthorisation: { extension: false, playwright: false }, agreement: 'not_evaluated' },
  allowance: null,
  accountReadiness: { association: { state: 'unavailable_legal_stop' }, subscription: { state: 'not_yet_verifiable', reason: 'no_account_associated' } },
};
const stopSetup = (over: Record<string, unknown> = {}) => ({
  transport: 'extension', ack: ACK, acked: false, gate: { allowed: false, reason: 'legal_not_cleared' }, bound: false,
  readiness: STOP_READINESS, eligibility: STOP_ELIGIBILITY, ...over,
});

/** Route by URL: GET /setup -> the given setup; governance -> 404 (TPIG off); revoke-controls reads -> 404; the rest recorded. */
function serve(setup: unknown) {
  mockApiFetch.mockImplementation(async (u: string, init?: { method?: string }) => {
    if (String(u).startsWith('/api/salesnav/setup')) return json(200, setup);
    if ((init?.method ?? 'GET') === 'POST' && String(u).startsWith('/api/salesnav/extractions')) return json(201, { runId: 'r-1', idempotent: false, execution: { state: 'accepted', message: 'ok', actions: [] } });
    return json(404, { error: 'NOT_FOUND' });
  });
}
const extractionPosts = () => mockApiFetch.mock.calls.filter(([u, init]) => String(u).startsWith('/api/salesnav/extractions') && (init as { method?: string } | undefined)?.method === 'POST');
const typeUrl = (v: string) => fireEvent.change(screen.getByLabelText('Sales Navigator list or search link'), { target: { value: v } });

beforeEach(() => mockApiFetch.mockReset());

describe('under the legal stop the page shows the whole workflow, in order', () => {
  it('readiness summary, then the request form with the URL field, then the recent runs - in that order; no setup sections', async () => {
    serve(stopSetup());
    render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin />);
    const form = await screen.findByTestId('request-form');
    const summary = screen.getByTestId('sn-readiness-summary');
    const recent = screen.getByTestId('recent-runs');
    // DOCUMENT_POSITION_FOLLOWING = 4
    expect(summary.compareDocumentPosition(form) & 4).toBeTruthy();
    expect(form.compareDocumentPosition(recent) & 4).toBeTruthy();
    expect(screen.queryByTestId('sn-onboarding')).toBeNull();
    // G review F3 (2026-12-06): under the legal stop the OPERATIONAL page says what is unavailable and offers the supported import route (SalesNavStoppedState, R30 P0-1)
    expect(form.compareDocumentPosition(screen.getByTestId('salesnav-stopped')) & 4).toBeTruthy();
    expect(screen.getByLabelText('Sales Navigator list or search link')).toBeInTheDocument();
    // no acknowledgement is offered under the stop (the server refuses /ack)
    expect(screen.queryByTestId('ack-panel')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  });
  it("the owner's reference URL shows as an accepted saved lead list; Extract stays disabled with the legal stop FIRST in the unmet list", async () => {
    serve(stopSetup());
    render(<SalesNavExtract companyId={COMPANY} />);
    await screen.findByTestId('request-form');
    typeUrl(OWNER_REFERENCE);
    expect(screen.getByTestId('url-check')).toHaveTextContent('Recognised: Sales Navigator saved lead list.');
    expect(screen.getByTestId('request-submit')).toBeDisabled();
    const unmet = within(screen.getByTestId('submit-unmet')).getAllByRole('listitem').map((li) => li.textContent);
    expect(unmet[0]).toBe(LEGAL_STOP_PREREQUISITE);
    expect(unmet).toContain(ONBOARDING_PREREQUISITE);
    // owner 2026-12-06: the per-blocker lines are listed ONCE, in Readiness above (named, with who acts); the form's
    // list keeps only the legal stop and the pointer to Readiness (the link is valid here)
    expect(unmet).toEqual([LEGAL_STOP_PREREQUISITE, ONBOARDING_PREREQUISITE]);
    expect(screen.getByTestId('sn-readiness-summary')).toBeInTheDocument();
  });
  it('CLIENT REFUSAL: under the legal stop Extract never enables - even if the server readiness wrongly says canSubmit - and no extraction POST is made', async () => {
    serve(stopSetup({ eligibility: OPEN_ELIGIBILITY }));                      // an inconsistent server answer
    render(<SalesNavExtract companyId={COMPANY} />);
    await screen.findByTestId('request-form');
    typeUrl(OWNER_REFERENCE);
    const extract = screen.getByTestId('request-submit');
    expect(extract).toBeDisabled();
    fireEvent.click(extract);
    expect(screen.queryByRole('button', { name: 'Confirm extraction' })).toBeNull();
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalled());
    expect(extractionPosts()).toHaveLength(0);
  });
  it('the readiness summary names provider authorisation as Omnivyra\'s pending legal and provider review, separately from the customer agreement', async () => {
    serve(stopSetup());
    render(<SalesNavExtract companyId={COMPANY} />);
    const provider = await screen.findByTestId('sn-prereq-provider_authorisation');
    await waitFor(() => expect(provider).toHaveTextContent("Omnivyra's legal and provider review is pending"));
    expect(screen.getByTestId('sn-prereq-provider_authorisation-responsible')).toHaveTextContent('Omnivyra');
    expect(screen.getByTestId('sn-prereq-agreement_accepted')).not.toHaveTextContent("legal and provider review is pending");
  });
  it('gap (a) / UAT-23: the allocation control is NOT on the operational page, for a company admin or anyone else (settings page)', async () => {
    serve(stopSetup());
    const { unmount } = render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin />);
    await screen.findByTestId('request-form');
    expect(screen.queryByTestId('allocation-panel')).toBeNull();
    unmount();
    render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin={false} />);
    await screen.findByTestId('request-form');
    expect(screen.queryByTestId('allocation-panel')).toBeNull();
  });
  it('UAT-23: the revoke controls are not on the operational page under the stop (G F-1 reachability: settings page); the settings link is', async () => {
    serve(stopSetup());
    render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin />);
    await screen.findByTestId('request-form');
    expect(screen.queryAllByTestId('revoke-controls')).toHaveLength(0);
    expect(screen.getByTestId('sn-settings-link')).toHaveAttribute('href', '/settings/integrations/sales-navigator');
  });
});

// CONTROL (gate open in a test fixture only, checklist complete): snCompleteWorkflowPageOpen.dom.test.tsx

describe('SERVER REFUSAL: POST /api/salesnav/extractions under the legal stop', () => {
  const call = (body: unknown) => {
    const req = { method: 'POST', query: { companyId: COMPANY }, body, headers: {} };
    const res: any = { _status: 0, _json: null, _headers: {} as Record<string, string>,
      status(s: number) { this._status = s; return this; }, json(j: unknown) { this._json = j; return this; },
      setHeader(k: string, v: string) { this._headers[k] = v; } };
    return { req, res };
  };
  const requireTenant = async () => ({ userId: 'user-1', organizationId: COMPANY });

  it('the REAL env switch (unset here) -> 403 GATE_CLOSED legal_not_cleared, and nothing is submitted', async () => {
    const submit = jest.fn();
    const { req, res } = call({ url: OWNER_REFERENCE });
    await submitExtractionHandler(req, res, { requireTenant, submit });
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'GATE_CLOSED', reason: 'legal_not_cleared' });
    expect(submit).not.toHaveBeenCalled();
  });
  it('CONTROL (fixture only): legally cleared in the test deps -> the request reaches the Control Tower submission', async () => {
    const submit = jest.fn(async () => ({ outcome: 'refused', reason: 'member_unresolved', retryable: false }));
    const { req, res } = call({ url: OWNER_REFERENCE });
    await submitExtractionHandler(req, res, { requireTenant, submit, legalCleared: () => true });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(res._json).not.toEqual({ error: 'GATE_CLOSED', reason: 'legal_not_cleared' });
  });
});
