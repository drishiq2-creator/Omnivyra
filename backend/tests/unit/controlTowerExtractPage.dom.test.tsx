/**
 * @jest-environment jsdom
 *
 * Runtime Control Tower on the Sales Navigator page (owner addendum 2026-11-28): the customer submits a URL and NO
 * engine/transport; the page shows which engine the Control Tower chose and why, or "needs your action" with what to
 * do and "Check again" (a resubmit of the same list); the legal stop from the submit shows the stopped state.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { OPEN_ELIGIBILITY } from '../helpers/salesNavEligibilityFixture';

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
jest.mock('../../../components/prospects/salesnav/onboarding/SalesNavOnboardingChecklist', () => ({
  __esModule: true,
  default: ({ onSubmissionChange }: { onSubmissionChange?: (b: boolean) => void }) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const R = require('react');
    R.useEffect(() => { onSubmissionChange?.(true); }, [onSubmissionChange]);
    return R.createElement('div', { 'data-testid': 'sn-onboarding' });
  },
}));

jest.mock('@/hooks/useExtensionBridge', () => ({ pairExtensionWithClaimCode: jest.fn(async () => ({ success: true })) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const LIST = 'https://www.linkedin.com/sales/lists/people/123';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'placeholder-v0', textSha256: 'a'.repeat(64), text: 'PLACEHOLDER', status: 'placeholder' };
const SETUP = { transport: 'extension', ack: ACK, acked: true, gate: { allowed: true, reason: 'cleared' }, bound: true, eligibility: OPEN_ELIGIBILITY };
const COUNTS = { urlKind: 'lead_list', code: null, pagesRead: 0, leadsRead: 0, listTotal: null, added: 0, updated: 0, heldForReview: 0,
  skippedAlreadyHave: 0, dropped: 0, notReadOverCap: 0, retryAfterAt: null, startedAt: '2026-11-28T10:00:00Z', closedAt: null };
const RUNNING = { state: 'running', engine: 'extension', actions: [],
  engineMessage: 'Omnivyra is using the Omnivyra extension in your Chrome, because it is signed in and connected to your LinkedIn account.', message: 'Started.' };
const PAIR = { code: 'pair_extension', text: 'Sign in the Omnivyra Sales Navigator extension in Chrome and keep Chrome open.' };
const NEEDS = { state: 'needs_action', engine: null, engineMessage: null, actions: [PAIR],
  message: 'Needs your action: the Omnivyra Sales Navigator extension is not signed in and open in Chrome. Nothing is being read yet. When that is done, press "Check again".' };

beforeEach(() => mockApiFetch.mockReset());

async function extract() {
  render(<SalesNavExtract companyId={COMPANY} />);
  fireEvent.change(await screen.findByLabelText('Sales Navigator list or search link'), { target: { value: LIST } });
  fireEvent.click(screen.getByRole('button', { name: 'Extract' })); fireEvent.click(screen.getByRole('button', { name: 'Confirm extraction' }));
}

describe('the Control Tower picks the engine - the customer only submits a URL', () => {
  it('the page offers NO engine / transport choice anywhere', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, SETUP));
    render(<SalesNavExtract companyId={COMPANY} />);
    await screen.findByRole('button', { name: 'Extract' });
    // D5 / G F-1: the "Extension sessions" section (server-side revoke) has its own product radios - which extension's
    // sessions to END, not an engine. Every other radio / combobox on the page is still forbidden.
    const sessions = screen.getByTestId('extension-sessions');
    const outside = (els: HTMLElement[]) => els.filter((el) => !sessions.contains(el));
    expect(outside(screen.queryAllByRole('combobox'))).toHaveLength(0);
    expect(outside(screen.queryAllByRole('radio'))).toHaveLength(0);
    expect(screen.queryAllByRole('radio').map((r) => (r as HTMLInputElement).value).sort()).toEqual(['both', 'linkedin_engagement', 'salesnav']);
    expect(screen.queryByText(/transport|playwright|rpa/i)).toBeNull();
    // G delta-1 D2: INSIDE the section too - a non-admin sees no combobox at all there
    expect(within(sessions).queryAllByRole('combobox')).toHaveLength(0);
    // every radio is a revoke product choice: this company's group, inside the "Which extension" fieldset
    for (const r of screen.queryAllByRole('radio') as HTMLInputElement[]) {
      expect(r.name).toBe(`revoke-product-${COMPANY}`);
      expect(r.closest('fieldset')?.querySelector('legend')?.textContent).toBe('Which extension');
    }
  });

  it('G delta-1 D2: an admin sees exactly ONE combobox in Extension sessions - the "Person" picker - and none elsewhere', async () => {
    mockApiFetch.mockImplementation(async (u: string) => (String(u).startsWith('/api/company/users')
      ? json(200, { users: [{ user_id: 'bbbbbbbb-2222-4333-8444-555555555555', name: 'Bob', email: 'bob@example.com', status: 'active' }] })
      : json(200, SETUP)));
    render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin />);
    await screen.findByRole('button', { name: 'Extract' });
    const sessions = screen.getByTestId('extension-sessions');
    const person = await within(sessions).findByRole('combobox', { name: 'Person' });
    expect(screen.queryAllByRole('combobox')).toEqual([person]);
    for (const r of screen.queryAllByRole('radio') as HTMLInputElement[]) {
      expect(r.name).toBe(`revoke-product-${COMPANY}`);
      expect(r.closest('fieldset')?.querySelector('legend')?.textContent).toBe('Which extension');
    }
  });

  /**
   * G delta-2 (E1 aria-pressed toggles, E2 a checkbox engine toggle): EVERY interactive element in Extension sessions is
   * on an allowlist - buttons by exact accessible name, radios by product value, the one admin combobox "Person" - and
   * nothing else (no checkbox, textbox, switch or focusable widget). Page-wide: no checkbox once the ack is accepted.
   */
  const SESSION_BUTTONS = new Set([
    'Sign out my extension sessions', "Revoke a user's extension sessions", 'Revoke all extension sessions in this company',
    'Confirm', 'Cancel', 'Try again', 'Retry',
  ]);
  const INTERACTIVE = 'button, input, select, textarea, a[href], [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="textbox"], [role="slider"], [role="tab"], [role="menuitem"], [tabindex], [contenteditable="true"]';
  function assertSessionsAllowlist(admin: boolean) {
    const sessions = screen.getByTestId('extension-sessions');
    for (const el of Array.from(sessions.querySelectorAll<HTMLElement>(INTERACTIVE))) {
      const tag = el.tagName.toLowerCase();
      const type = (el as HTMLInputElement).type;
      if (tag === 'button') {
        expect(el.getAttribute('role')).toBeNull();
        expect(el.hasAttribute('aria-pressed')).toBe(false);
        expect(SESSION_BUTTONS.has((el.textContent ?? '').trim())).toBe(true);
      } else if (tag === 'input' && type === 'radio') {
        expect(['both', 'salesnav', 'linkedin_engagement']).toContain((el as HTMLInputElement).value);
        expect((el as HTMLInputElement).name).toBe(`revoke-product-${COMPANY}`);
        expect(el.closest('fieldset')?.querySelector('legend')?.textContent).toBe('Which extension');
      } else if (tag === 'select') {
        expect(admin).toBe(true);
        expect(el.getAttribute('aria-label')).toBe('Person');
      } else {
        throw new Error(`unexpected interactive element in Extension sessions: <${tag}${type ? ` type=${type}` : ''}> ${el.outerHTML.slice(0, 120)}`);
      }
    }
    expect(within(sessions).queryAllByRole('checkbox')).toHaveLength(0);
    expect(within(sessions).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(sessions).queryAllByRole('switch')).toHaveLength(0);
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);              // page-wide, ack accepted
  }
  it.each([false, true])('G delta-2: Extension sessions holds only allowlisted controls (admin=%p), also with the dialog open', async (admin) => {
    mockApiFetch.mockImplementation(async (u: string) => (String(u).startsWith('/api/company/users')
      ? json(200, { users: [{ user_id: 'bbbbbbbb-2222-4333-8444-555555555555', name: 'Bob', email: 'bob@example.com', status: 'active' }] })
      : json(200, SETUP)));
    render(<SalesNavExtract companyId={COMPANY} isCompanyAdmin={admin} />);
    await screen.findByRole('button', { name: 'Extract' });
    const sessions = screen.getByTestId('extension-sessions');
    if (admin) await within(sessions).findByRole('combobox', { name: 'Person' });
    // control: the expected buttons ARE there (the allowlist is not vacuous)
    const names = within(sessions).getAllByRole('button').map((b) => b.textContent?.trim()).sort();
    expect(names).toEqual((admin
      ? ['Sign out my extension sessions', "Revoke a user's extension sessions", 'Revoke all extension sessions in this company']
      : ['Sign out my extension sessions']).sort());
    expect(within(sessions).getAllByRole('radio')).toHaveLength(3);
    assertSessionsAllowlist(admin);
    fireEvent.click(within(sessions).getByRole('button', { name: 'Sign out my extension sessions' }));
    await within(sessions).findByRole('dialog');
    expect(within(sessions).getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
    assertSessionsAllowlist(admin);
  });

  it('Extract posts { url } only to /api/salesnav/extractions and shows the engine chosen and why', async () => {
    mockApiFetch
      .mockResolvedValueOnce(json(200, SETUP))
      .mockResolvedValueOnce(json(201, { runId: 'run-1', idempotent: false, execution: RUNNING }))
      .mockResolvedValue(json(200, { runId: 'run-1', status: 'running', ...COUNTS, execution: RUNNING }));
    await extract();
    expect(await screen.findByTestId('engine-choice')).toHaveTextContent('Omnivyra extension in your Chrome');
    const [url, init] = mockApiFetch.mock.calls[1];
    expect(url).toBe(`/api/salesnav/extractions?companyId=${COMPANY}`);
    expect(JSON.parse(init.body)).toEqual({ url: LIST });
    // the status is read from the Control Tower view
    await waitFor(() => expect(mockApiFetch.mock.calls[2][0]).toBe(`/api/salesnav/extractions/run-1?companyId=${COMPANY}`));
    expect(screen.queryByTestId('needs-action')).toBeNull();
  });

  it('needs your action: a queued run says what to do (not "Starting…"), offers pairing and "Check again", which resubmits the SAME list', async () => {
    mockApiFetch
      .mockResolvedValueOnce(json(200, SETUP))
      .mockResolvedValueOnce(json(202, { runId: 'run-1', idempotent: false, execution: NEEDS }))
      .mockResolvedValueOnce(json(200, { runId: 'run-1', status: 'queued', ...COUNTS, neverStarted: true, execution: NEEDS }))
      .mockResolvedValueOnce(json(200, { runId: 'run-1', idempotent: true, execution: RUNNING }))     // Check again
      .mockResolvedValue(json(200, { runId: 'run-1', status: 'running', ...COUNTS, execution: RUNNING }));
    await extract();
    const msg = await screen.findByTestId('run-message');
    await waitFor(() => expect(msg).toHaveTextContent('Needs your action'));
    expect(msg).not.toHaveTextContent('Starting');
    expect(screen.getByTestId('needs-action-list')).toHaveTextContent('Sign in the Omnivyra Sales Navigator extension');
    expect(screen.getByTestId('needs-action-pair')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.getByTestId('engine-choice')).toHaveTextContent('Omnivyra extension'));
    const resubmit = mockApiFetch.mock.calls.find((c, i) => i > 2 && c[1]?.method === 'POST');
    expect(resubmit[0]).toBe(`/api/salesnav/extractions?companyId=${COMPANY}`);
    expect(JSON.parse(resubmit[1].body)).toEqual({ url: LIST });
  });

  it('CONTROL: a running run (an engine chosen) offers no "Check again" and no needs-action panel', async () => {
    mockApiFetch
      .mockResolvedValueOnce(json(200, SETUP))
      .mockResolvedValueOnce(json(201, { runId: 'run-1', idempotent: false, execution: RUNNING }))
      .mockResolvedValue(json(200, { runId: 'run-1', status: 'running', ...COUNTS, execution: RUNNING }));
    await extract();
    // round 32 (C3): a running run that has read no page yet is "started, nothing read" - acceptance is not success
    expect(await screen.findByTestId('run-message')).toHaveTextContent('No page has been read yet');
    expect(screen.getByTestId('run-phase')).toHaveTextContent('Request accepted - nothing has been read yet');
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
  });

  it('a refusal carries its "needs your action" list (e.g. not connected: pair + connect LinkedIn)', async () => {
    mockApiFetch
      .mockResolvedValueOnce(json(200, SETUP))
      .mockResolvedValueOnce(json(409, { error: 'MEMBER_UNRESOLVED', execution: { state: 'refused', engine: null, engineMessage: null,
        message: 'Needs your action: your LinkedIn account is not connected yet.',
        actions: [PAIR, { code: 'connect_linkedin', text: 'Open LinkedIn in Chrome, signed in as yourself.' }] } }));
    await extract();
    expect(await screen.findByTestId('start-actions')).toHaveTextContent('Open LinkedIn in Chrome, signed in as yourself');
  });

  it('the legal stop answered by the submit shows the stopped state; the list field stays but Extract is DISABLED', async () => {
    mockApiFetch
      .mockResolvedValueOnce(json(200, SETUP))
      .mockResolvedValueOnce(json(403, { error: 'GATE_CLOSED', reason: 'legal_not_cleared' }))
      .mockResolvedValueOnce(json(200, { ...SETUP, gate: { allowed: false, reason: 'legal_not_cleared' } }));
    await extract();
    expect(await screen.findByTestId('salesnav-stopped')).toBeInTheDocument();
    // integration 2026-12-04: the workflow stays visible; submit can never enable under the legal stop
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
    expect(screen.getByTestId('submit-unmet')).toHaveTextContent("Omnivyra's legal and provider review is pending");
  });
});
