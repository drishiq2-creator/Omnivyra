/**
 * @jest-environment jsdom
 *
 * Agent E task 6 - paused_engine_unavailable on the customer's screen and in the customer execution status:
 *   - the page's open / resumable sets are THE contract's (no hand-kept copy that misses a status);
 *   - such a run says "The extension stopped before reading; press Resume.", keeps polling, and offers Resume and
 *     Cancel - unless a page is waiting for reconciliation (then no Resume, as for every pause);
 *   - customerExecutionStatus answers needs_action with a resume action (engine-aware wording), never "something went
 *     wrong".
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { OPEN_ELIGIBILITY } from '../helpers/salesNavEligibilityFixture';
import { SALESNAV_OPEN_STATUSES, SALESNAV_RESUMABLE_STATUSES } from '../../services/salesNav/contract';
import { describeRunExecution } from '../../services/automationControlPlane/customerExecutionStatus';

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
const { default: SalesNavExtract, runMessage, OPEN, RESUMABLE } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'placeholder-v0', textSha256: 'a'.repeat(64), text: 'PLACEHOLDER', status: 'placeholder' };
const setup = () => ({ transport: 'extension', ack: ACK, acked: true, gate: { allowed: true, reason: 'cleared' }, bound: true, eligibility: OPEN_ELIGIBILITY });
const RUN = { runId: 'run-1', urlKind: 'lead_list', status: 'running', code: null, pagesRead: 1, leadsRead: 25,
  listTotal: 60, added: 20, updated: 1, heldForReview: 2, skippedAlreadyHave: 2, dropped: 0, notReadOverCap: 0, retryAfterAt: null,
  startedAt: '2026-11-21T10:00:00Z', closedAt: null };

beforeEach(() => mockApiFetch.mockReset());

async function startThenShow(run: Record<string, unknown>) {
  mockApiFetch
    .mockResolvedValueOnce(json(200, setup()))
    .mockResolvedValueOnce(json(201, { runId: 'run-1', execution: { state: 'running', engine: 'extension', engineMessage: null, message: 'Started.', actions: [] } }))
    .mockResolvedValue(json(200, run));
  render(<SalesNavExtract companyId={COMPANY} />);
  fireEvent.change(await screen.findByLabelText('Sales Navigator list or search link'), { target: { value: 'https://www.linkedin.com/sales/lists/people/123' } });
  fireEvent.click(screen.getByRole('button', { name: 'Extract' })); fireEvent.click(screen.getByRole('button', { name: 'Confirm extraction' }));
  return screen.findByTestId('run-message');
}

describe('the page\'s status sets are the contract\'s', () => {
  it('OPEN and RESUMABLE equal SALESNAV_OPEN_STATUSES / SALESNAV_RESUMABLE_STATUSES (incl. paused_engine_unavailable)', () => {
    expect([...OPEN].sort()).toEqual([...SALESNAV_OPEN_STATUSES].sort());
    expect([...RESUMABLE].sort()).toEqual([...SALESNAV_RESUMABLE_STATUSES].sort());
    expect(RESUMABLE.has('paused_engine_unavailable')).toBe(true);
  });
  it('runMessage names the engine stop and asks for Resume (not "something went wrong")', () => {
    expect(runMessage({ status: 'paused_engine_unavailable', code: 'lease_unconfirmed' })).toBe('The extension stopped before reading; press Resume.');
    expect(runMessage({ status: 'paused_engine_unavailable', code: 'engine_offline', reconciliationRequired: true })).toMatch(/needs a review in Omnivyra/);
  });
});

describe('a paused_engine_unavailable run on the page', () => {
  it('shows the message and offers Resume + Cancel', async () => {
    const msg = await startThenShow({ ...RUN, status: 'paused_engine_unavailable', code: 'lease_unconfirmed', reconciliationRequired: false });
    expect(msg).toHaveTextContent('The extension stopped before reading; press Resume.');
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
  it('Resume posts to the resume route', async () => {
    await startThenShow({ ...RUN, status: 'paused_engine_unavailable', code: 'engine_offline', reconciliationRequired: false });
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(mockApiFetch.mock.calls.some(([u]: [string]) => u.includes('/api/salesnav/runs/run-1/resume'))).toBe(true));
  });
  it('waiting for reconciliation: no Resume (control above offers it)', async () => {
    const msg = await startThenShow({ ...RUN, status: 'paused_engine_unavailable', code: 'lease_unconfirmed', reconciliationRequired: true });
    expect(msg).toHaveTextContent('needs a review in Omnivyra');
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });
  it('control: a completed run offers neither Resume nor Cancel', async () => {
    await startThenShow({ ...RUN, status: 'completed', code: null, reconciliationRequired: false });
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });
});

describe('customerExecutionStatus: paused_engine_unavailable', () => {
  const base = { code: 'lease_unconfirmed', selectionReason: 'extension_eligible', selectionDetail: 'extension:live_bound_member', reconciliationRequired: false, neverStarted: false };
  it('extension: needs_action, the extension stopped before reading, action resume_run', () => {
    const v = describeRunExecution({ ...base, status: 'paused_engine_unavailable', activeRoute: 'extension' });
    expect(v).toMatchObject({ state: 'needs_action', engine: 'extension', message: 'Paused: the extension stopped before reading. Nothing was read on that page.' });
    expect(v.actions.map((a) => a.code)).toEqual(['resume_run']);
  });
  it('the managed browser says so', () => {
    const v = describeRunExecution({ ...base, status: 'paused_engine_unavailable', activeRoute: 'rpa', selectionReason: 'playwright_eligible' });
    expect(v.message).toMatch(/managed browser stopped before reading/);
  });
  it('control: a status it does not know still falls to the neutral stop (unchanged)', () => {
    expect(describeRunExecution({ ...base, status: 'mystery', activeRoute: 'extension' }).message).toBe('Stopped: something went wrong while reading.');
  });
});
