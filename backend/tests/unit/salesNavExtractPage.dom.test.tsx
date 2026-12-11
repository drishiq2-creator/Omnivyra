/**
 * @jest-environment jsdom
 *
 * The Sales Navigator Extract page (web): the acknowledgement is accepted HERE, with the exact text shown and its
 * version + hash echoed; an unreadable state is "couldn't check", never "not accepted"; a closed gate explains
 * itself; Extract starts the run and the page then follows it, with Cancel; the route refusals read as plain words.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { closedEligibility, OPEN_ELIGIBILITY } from '../helpers/salesNavEligibilityFixture';

const mockApiFetch = jest.fn();
// integration 2026-12-04: the page now mounts the onboarding checklist, which reads the TPIG governance routes; they
// answer 404 here (TPIG off), OUTSIDE this file's ordered mock queue, so the page's own calls are unchanged
// gap (b): the page also reads this user's recent runs on load (GET /api/salesnav/runs) - answered empty here,
// outside the ordered queue, so the page's own calls are unchanged (the recent-runs behaviour: snRecentRunsPage)
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => (String(u).startsWith('/api/integration-governance/')
  ? Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) })
  : String(u).startsWith('/api/salesnav/runs?') && !((init as { method?: string } | undefined)?.method)
    ? Promise.resolve({ ok: true, status: 200, json: async () => ({ runs: [] }) }) : mockApiFetch(u, init)) }));
// integration 2026-12-04: these tests exercise what happens AFTER submit with every gate open, so the onboarding
// checklist (A's component, tested in snOnboarding* and snCompleteWorkflowPage) reports complete here
jest.mock('../../../components/prospects/salesnav/request/SalesNavReadinessSummary', () => ({
  __esModule: true,
  default: ({ onSubmissionChange }: { onSubmissionChange?: (b: boolean) => void }) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const R = require('react');
    R.useEffect(() => { onSubmissionChange?.(true); }, [onSubmissionChange]);
    return R.createElement('div', { 'data-testid': 'sn-readiness-summary' });
  },
}));


// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract, gateMessage, runMessage } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'placeholder-v0', textSha256: 'a'.repeat(64), text: 'PLACEHOLDER - pending legal review. LinkedIn may restrict…', status: 'placeholder' };
const setup = (over: Record<string, unknown> = {}) => ({ transport: 'extension', ack: ACK, acked: true, gate: { allowed: true, reason: 'cleared' }, bound: true, eligibility: OPEN_ELIGIBILITY, ...over });
const RUN = { runId: 'run-1', transport: 'extension', urlKind: 'lead_list', status: 'running', code: null, pagesRead: 1, leadsRead: 25,
  listTotal: 60, added: 20, updated: 1, heldForReview: 2, skippedAlreadyHave: 2, dropped: 0, notReadOverCap: 0, retryAfterAt: null,
  startedAt: '2026-11-21T10:00:00Z', closedAt: null };

beforeEach(() => mockApiFetch.mockReset());

describe('SalesNavExtract', () => {
  // SN switch-on P2 commit 2 (CT D1 2026-12-11) - NAMED CONTRACT CHANGE: the LinkedIn notice block is retired; the SN
  // agreement (gate step 4) is named in the gate-closed section with a link to #sn-customer-agreement. Nothing posted.
  it('agreement not accepted: named in the gate section with a link to #sn-customer-agreement; no notice, checkbox or Accept; nothing posted', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ acked: false, gate: { allowed: false, reason: 'tpig_agreement:required' } })));
    render(<SalesNavExtract companyId={COMPANY} />);
    const closed = await screen.findByTestId('gate-closed');
    expect(closed).toHaveTextContent('has not accepted the Sales Navigator agreement');
    expect(screen.getByTestId('agreement-settings-link')).toHaveAttribute('href', '/settings/integrations/sales-navigator#sn-customer-agreement');
    expect(screen.queryByTestId('ack-needed')).toBeNull();
    expect(screen.queryByTestId('ack-text')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(mockApiFetch.mock.calls.some(([u]) => String(u).startsWith('/api/salesnav/ack'))).toBe(false);
  });

  it('an UNREADABLE agreement says "couldn\'t check" and offers NO accept button - never "not accepted"', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ gate: { allowed: false, reason: 'tpig_agreement:unreadable' } })));
    render(<SalesNavExtract companyId={COMPANY} />);
    // the gate section names it (the same sentence is also listed among the unmet prerequisites by the submit form)
    expect(within(await screen.findByTestId('gate-closed')).getByText(/couldn't check your company's Sales Navigator agreement/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(screen.getByTestId('agreement-settings-link')).toHaveAttribute('href', '/settings/integrations/sales-navigator#sn-customer-agreement');
  });

  it('a closed gate (acked) explains itself; Extract is shown DISABLED with the gate as an unmet prerequisite; nothing is posted', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ gate: { allowed: false, reason: 'tenant_flag_off:salesnav_extraction' } })));
    render(<SalesNavExtract companyId={COMPANY} />);
    expect(await screen.findByTestId('gate-closed')).toHaveTextContent('not switched on for your company');
    fireEvent.change(screen.getByLabelText('Sales Navigator list or search link'), { target: { value: 'https://www.linkedin.com/sales/lists/people/123' } });
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
    expect(screen.getByTestId('submit-unmet')).toHaveTextContent('not switched on for your company');
    fireEvent.click(screen.getByRole('button', { name: 'Extract' }));
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
  });

  it('Extract starts the run with the pasted URL, then shows its live status with Cancel', async () => {
    mockApiFetch
      .mockResolvedValueOnce(json(200, setup()))
      .mockResolvedValueOnce(json(201, { runId: 'run-1', kind: 'lead_list', canonicalUrl: 'x' }))
      .mockResolvedValue(json(200, RUN));
    render(<SalesNavExtract companyId={COMPANY} />);
    fireEvent.change(await screen.findByLabelText('Sales Navigator list or search link'), { target: { value: ' https://www.linkedin.com/sales/lists/people/123 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Extract' })); fireEvent.click(screen.getByRole('button', { name: 'Confirm extraction' }));
    expect(await screen.findByTestId('run-message')).toHaveTextContent('Reading your list');
    const [url, init] = mockApiFetch.mock.calls[1];
    // Runtime Control Tower (owner 2026-11-28): the URL goes to the Control Tower; the customer sends NO transport
    expect(url).toBe(`/api/salesnav/extractions?companyId=${COMPANY}`);
    expect(JSON.parse(init.body)).toEqual({ url: 'https://www.linkedin.com/sales/lists/people/123' });
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });

  it('round 32: an UNVERIFIED subscription keeps Extract disabled with the reason; nothing is posted (control: open gates post)', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ eligibility: closedEligibility(['subscription_unverified']) })));
    render(<SalesNavExtract companyId={COMPANY} />);
    fireEvent.change(await screen.findByLabelText('Sales Navigator list or search link'), { target: { value: 'https://www.linkedin.com/sales/lists/people/123' } });
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
    expect(screen.getByTestId('submit-unmet')).toHaveTextContent('Omnivyra has no Sales Navigator seat on record for the connected account');
    fireEvent.click(screen.getByRole('button', { name: 'Extract' }));
    expect(screen.queryByRole('button', { name: 'Confirm extraction' })).toBeNull();
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
  });

  it('round 32: a setup WITHOUT eligibility (older server) keeps Extract disabled - never open by default', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ eligibility: undefined })));
    render(<SalesNavExtract companyId={COMPANY} />);
    fireEvent.change(await screen.findByLabelText('Sales Navigator list or search link'), { target: { value: 'https://www.linkedin.com/sales/lists/people/123' } });
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
  });

  it('a link that is not a Sales Navigator list is refused BEFORE submit, in plain words; nothing is posted', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup()));
    render(<SalesNavExtract companyId={COMPANY} />);
    fireEvent.change(await screen.findByLabelText('Sales Navigator list or search link'), { target: { value: 'https://x' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('not on linkedin.com');
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['URL_REFUSED', 422, 'not a Sales Navigator'],
    ['MEMBER_UNRESOLVED', 409, 'Connect your LinkedIn account first'],
    ['RUN_ALREADY_OPEN', 409, 'already open'],
  ])('a %s refusal from the SERVER reads as plain words', async (code, status, text) => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup())).mockResolvedValueOnce(json(status, { error: code }));
    render(<SalesNavExtract companyId={COMPANY} />);
    fireEvent.change(await screen.findByLabelText('Sales Navigator list or search link'), { target: { value: 'https://www.linkedin.com/sales/lists/people/123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Extract' })); fireEvent.click(screen.getByRole('button', { name: 'Confirm extraction' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
  });
});

describe('the messages the page shows', () => {
  it('a paused-for-cap run says it continues after midnight UTC; auth_expired asks to sign in', () => {
    expect(runMessage({ status: 'paused_daily_cap', code: 'daily_cap' })).toMatch(/after midnight \(UTC\)/);
    expect(runMessage({ status: 'auth_expired', code: 'checkpoint' })).toMatch(/Sign in to LinkedIn/);
  });
  it('an outdated reader asks to UPDATE the extension (a9: not "it stalled"); a stale run says it stalled', () => {
    expect(runMessage({ status: 'refused', code: 'reader_version_unsupported' })).toMatch(/update the Omnivyra extension/);
    expect(runMessage({ status: 'unknown', code: 'run_stale' })).toMatch(/Stalled/);
  });
  const startThenShow = async (run: Record<string, unknown>) => {
    mockApiFetch
      .mockResolvedValueOnce(json(200, setup()))
      .mockResolvedValueOnce(json(201, { runId: 'run-1', kind: 'lead_list', canonicalUrl: 'x' }))
      .mockResolvedValue(json(200, run));
    render(<SalesNavExtract companyId={COMPANY} />);
    fireEvent.change(await screen.findByLabelText('Sales Navigator list or search link'), { target: { value: 'https://www.linkedin.com/sales/lists/people/123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Extract' })); fireEvent.click(screen.getByRole('button', { name: 'Confirm extraction' }));
    return screen.findByTestId('run-message');
  };

  it('a paused run waiting for reconciliation says so and offers NO Resume', async () => {
    const msg = await startThenShow({ ...RUN, status: 'auth_expired', code: 'checkpoint', reconciliationRequired: true });
    expect(msg).toHaveTextContent('needs a review in Omnivyra');
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });

  it('CONTROL: the same paused run without a pending reconciliation offers Resume', async () => {
    const msg = await startThenShow({ ...RUN, status: 'auth_expired', code: 'checkpoint', reconciliationRequired: false });
    expect(msg).toHaveTextContent('LinkedIn signed you out');
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
  });

  it('the legal switch and an unreadable flag are told apart', () => {
    expect(gateMessage('legal_not_cleared')).toMatch(/legal review/);
    expect(gateMessage('flag_unreadable:salesnav_extraction')).toMatch(/couldn't check/);
  });
});
