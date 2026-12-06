/**
 * @jest-environment jsdom
 *
 * Gap (b), CT 2026-12-04: a reload no longer loses the run monitor. On load the page reads GET /api/salesnav/runs
 * (this user's recent runs in the company) and: monitors the OPEN run if there is one (the same monitor and polling as
 * after a submit), and lists the recent runs (newest first, the server's order) with "Monitor" for each. An empty list
 * says so; a failed read says it could not load (never "no runs").
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { OPEN_ELIGIBILITY } from '../helpers/salesNavEligibilityFixture';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
jest.mock('@/hooks/useExtensionBridge', () => ({
  pairExtensionWithClaimCode: jest.fn(async () => ({ success: true })),
  requestProductExtensionStatus: jest.fn(async () => ({ detected: false })),
  probeProductWithRetry: jest.fn(async () => ({ detected: false })),
}));
jest.mock('../../../components/prospects/salesnav/request/SalesNavReadinessSummary', () => ({
  __esModule: true, default: () => null,
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const SETUP = { transport: 'extension', ack: { version: 'v1', textSha256: 'a'.repeat(64), text: 'N.', status: 'final' }, acked: true,
  gate: { allowed: true, reason: 'cleared' }, bound: true, eligibility: OPEN_ELIGIBILITY };
const view = (runId: string, status: string, extra: Record<string, unknown> = {}) => ({
  runId, transport: 'extension', urlKind: 'lead_list', status, code: status === 'completed' ? 'no_next_page' : null, pagesRead: 2, leadsRead: 50,
  listTotal: 50, added: 40, updated: 2, heldForReview: 0, skippedAlreadyHave: 8, dropped: 0, notReadOverCap: 0, retryAfterAt: null,
  startedAt: '2026-12-04T10:00:00.000Z', closedAt: status === 'completed' ? '2026-12-04T10:05:00.000Z' : null, ...extra,
});
function serve(runs: unknown, status = 200) {
  mockApiFetch.mockImplementation(async (u: string, init?: { method?: string }) => {
    const url = String(u);
    if (url.startsWith('/api/salesnav/setup')) return json(200, SETUP);
    if (url.startsWith('/api/salesnav/runs?') && (init?.method ?? 'GET') === 'GET') return json(status, runs);
    const m = /^\/api\/salesnav\/extractions\/([^?]+)/.exec(url);
    if (m) return json(200, { ...view(decodeURIComponent(m[1]), m[1] === 'run-open' ? 'running' : 'completed'), execution: { state: 'running', message: 'Reading.', actions: [] } });
    return json(404, { error: 'NOT_FOUND' });
  });
}
const polled = () => mockApiFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/salesnav/extractions/'));
beforeEach(() => mockApiFetch.mockReset());

it('after a reload the OPEN run is monitored without submitting anything (the run panel polls it)', async () => {
  serve({ runs: [view('run-open', 'running'), view('run-done', 'completed')] });
  render(<SalesNavExtract companyId={COMPANY} />);
  expect(await screen.findByTestId('run-panel')).toBeInTheDocument();
  await waitFor(() => expect(polled().some((u) => u.startsWith('/api/salesnav/extractions/run-open'))).toBe(true));
  expect(mockApiFetch.mock.calls.some((c) => (c[1] as { method?: string } | undefined)?.method === 'POST')).toBe(false);
});

it('the recent runs are listed newest first (the server\'s order) and any one can be monitored', async () => {
  serve({ runs: [view('run-b', 'completed'), view('run-a', 'cancelled')] });   // both closed (a pause is open and would be monitored)
  render(<SalesNavExtract companyId={COMPANY} />);
  const list = await screen.findByTestId('recent-runs');
  const rows = within(list).getAllByTestId(/^recent-run-/);
  expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual(['recent-run-run-b', 'recent-run-run-a']);
  expect(rows[0]).toHaveTextContent('42 accepted');               // UAT-24: accepted / duplicates / rejected per run (snOperationalPage)
  expect(screen.queryByTestId('run-panel')).toBeNull();                  // CONTROL: nothing open -> nothing auto-monitored
  fireEvent.click(within(rows[1]).getByRole('button', { name: 'Monitor' }));
  expect(await screen.findByTestId('run-panel')).toBeInTheDocument();
  await waitFor(() => expect(polled().some((u) => u.startsWith('/api/salesnav/extractions/run-a'))).toBe(true));
});

it('EMPTY: no runs yet says so', async () => {
  serve({ runs: [] });
  render(<SalesNavExtract companyId={COMPANY} />);
  expect(await screen.findByTestId('recent-runs')).toHaveTextContent('You have no Sales Navigator runs in this company yet.');
});

it('a failed read says it could not load - never "no runs"', async () => {
  serve({ error: 'STORE_UNREADABLE' }, 503);
  render(<SalesNavExtract companyId={COMPANY} />);
  const list = await screen.findByTestId('recent-runs');
  await waitFor(() => expect(list).toHaveTextContent("We couldn't load your recent runs"));
  expect(list).not.toHaveTextContent('no Sales Navigator runs');
});
