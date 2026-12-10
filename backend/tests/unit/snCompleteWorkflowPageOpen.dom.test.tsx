/**
 * @jest-environment jsdom
 *
 * CONTROL for snCompleteWorkflowPage.dom.test.tsx: the gate OPEN in a TEST FIXTURE only (no env, no switch), and the
 * onboarding checklist reporting every step complete (a double here - what it reads is tested in A's suites and in
 * the legal-stop suite with the REAL checklist). The same owner URL then enables Extract, Confirm makes exactly ONE
 * extraction POST, and the run panel links to the Prospect Intelligence records.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { OPEN_ELIGIBILITY } from '../helpers/salesNavEligibilityFixture';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
jest.mock('@/hooks/useExtensionBridge', () => ({
  pairExtensionWithClaimCode: jest.fn(async () => ({ success: true })),
  requestProductExtensionStatus: jest.fn(async () => ({ detected: false })),
  probeProductWithRetry: jest.fn(async () => ({ detected: false })),
}));
let mockOnboardingComplete = true;
jest.mock('../../../components/prospects/salesnav/request/SalesNavReadinessSummary', () => ({
  __esModule: true,
  default: ({ onSubmissionChange }: { onSubmissionChange?: (b: boolean) => void }) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const R = require('react');
    R.useEffect(() => { onSubmissionChange?.(mockOnboardingComplete); }, [onSubmissionChange]);
    return R.createElement('div', { 'data-testid': 'sn-readiness-summary' });
  },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract, ONBOARDING_PREREQUISITE } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OWNER_REFERENCE = 'https://www.linkedin.com/sales/lists/people/7534247697860702208?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'v1', textSha256: 'a'.repeat(64), text: 'Notice.', status: 'final' };
const OPEN_SETUP = { transport: 'extension', ack: ACK, acked: true, gate: { allowed: true, reason: 'cleared' }, bound: true, eligibility: OPEN_ELIGIBILITY };
const RUN = { runId: 'r-1', status: 'queued', code: null, kind: 'lead_list', pagesRead: 0, leadsRead: 0, added: 0, updated: 0,
  skippedAlreadyHave: 0, heldForReview: 0, dropped: 0, notReadOverCap: 0, listTotal: null, execution: { state: 'accepted', message: 'Accepted.', actions: [] } };

function serve() {
  mockApiFetch.mockImplementation(async (u: string, init?: { method?: string }) => {
    const url = String(u);
    if (url.startsWith('/api/salesnav/setup')) return json(200, OPEN_SETUP);
    if ((init?.method ?? 'GET') === 'POST' && url.startsWith('/api/salesnav/extractions')) return json(201, { runId: 'r-1', idempotent: false, execution: RUN.execution });
    if (url.startsWith('/api/salesnav/extractions/')) return json(200, RUN);
    return json(404, { error: 'NOT_FOUND' });
  });
}
const posts = () => mockApiFetch.mock.calls.filter(([u, init]) => String(u).startsWith('/api/salesnav/extractions') && (init as { method?: string } | undefined)?.method === 'POST');
const typeUrl = (v: string) => fireEvent.change(screen.getByLabelText('Sales Navigator list or search link'), { target: { value: v } });

beforeEach(() => { mockApiFetch.mockReset(); mockOnboardingComplete = true; });

it('CONTROL: every prerequisite met -> Extract enabled, Confirm makes exactly ONE extraction POST, run panel + PI link', async () => {
  serve();
  render(<SalesNavExtract companyId={COMPANY} />);
  await screen.findByTestId('request-form');
  typeUrl(OWNER_REFERENCE);
  await waitFor(() => expect(screen.getByTestId('request-submit')).toBeEnabled());
  expect(screen.queryByTestId('submit-unmet')).toBeNull();
  fireEvent.click(screen.getByTestId('request-submit'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm extraction' }));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(await screen.findByTestId('run-panel')).toBeInTheDocument();
  // gap (c): the link carries the run's source + run filter
  expect(screen.getByTestId('run-pi-link')).toHaveAttribute('href', '/prospects?source=linkedin_sales_navigator&run=r-1');
});
it('an incomplete onboarding checklist alone keeps Extract disabled (A\'s step 9 is a hard stop) and names it', async () => {
  mockOnboardingComplete = false;
  serve();
  render(<SalesNavExtract companyId={COMPANY} />);
  await screen.findByTestId('request-form');
  typeUrl(OWNER_REFERENCE);
  expect(screen.getByTestId('request-submit')).toBeDisabled();
  expect(screen.getByTestId('submit-unmet')).toHaveTextContent(ONBOARDING_PREREQUISITE);
  fireEvent.click(screen.getByTestId('request-submit'));
  expect(posts()).toHaveLength(0);
});
