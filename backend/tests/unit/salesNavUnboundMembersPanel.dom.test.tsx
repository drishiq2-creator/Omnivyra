/**
 * @jest-environment jsdom
 *
 * G N-3 / owner brief §3: the Company Admin's "release a LinkedIn account no one here is linked to" control on the Sales
 * Navigator settings page (components/prospects/salesnav/settings/UnboundMembersPanel.tsx, rendered in the page's
 * "Accounts, seats & allowance" section). Faked: apiFetch only (GET /api/salesnav/members/unbound and POST
 * /api/salesnav/members/release). Each refusal / outcome asserts its scenario first; every case has a control.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
jest.mock('@/components/prospects/salesnav/accounts/SalesNavAccountsPanel', () => ({
  __esModule: true, default: () => <section data-testid="salesnav-accounts-panel" />,
}));
/* eslint-disable @typescript-eslint/no-var-requires */
const { default: UnboundMembersPanel, RELEASE_OUTCOME_TEXT, TRUNCATED_TEXT } = require('../../../components/prospects/salesnav/settings/UnboundMembersPanel');
const { default: SalesNavIntegrationSettings } = require('../../../components/prospects/salesnav/settings/SalesNavIntegrationSettings');
/* eslint-enable @typescript-eslint/no-var-requires */

const COMPANY = '11111111-2222-4333-8444-555555555555';
const M = 'ACoAAAunboundMember01';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const LIST_URL = `/api/salesnav/members/unbound?companyId=${COMPANY}`;
const RELEASE_URL = `/api/salesnav/members/release?companyId=${COMPANY}`;

function serve(list: () => Promise<unknown>, release: () => Promise<unknown> = async () => json(200, { owner: 'released' })) {
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (url === LIST_URL && (init?.method ?? 'GET') === 'GET') return list();
    if (url === RELEASE_URL && init?.method === 'POST') return release();
    return json(404, { error: 'Not found' });
  });
}
const posts = () => mockApiFetch.mock.calls.filter(([u, i]) => u === RELEASE_URL && i?.method === 'POST');

beforeEach(() => { mockApiFetch.mockReset(); });

describe('the unbound-member release control', () => {
  it('a Company Admin with an unbound owned member sees it (by its id only) with a Release button', async () => {
    serve(async () => json(200, { members: [M] }));
    render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
    const row = await screen.findByTestId('sn-unbound-member');
    expect(row).toHaveAttribute('data-member-id', M);
    expect(screen.getByTestId('sn-unbound-member-id')).toHaveTextContent(M);
    expect(screen.getByTestId('sn-unbound-release')).toHaveTextContent('Release');
    expect(mockApiFetch).toHaveBeenCalledWith(LIST_URL, undefined);
  });

  it('HIDDEN for a non-admin: nothing rendered, nothing read; CONTROL: the admin (above)', async () => {
    serve(async () => json(200, { members: [M] }));
    const { container } = render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(container).toBeEmptyDOMElement();
    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  it('the list unreadable -> "couldn\'t load" (never "no such accounts"); CONTROL: an empty answer -> "none"', async () => {
    for (const bad of [async () => json(503, { error: 'STORE_UNREADABLE' }), async () => json(403, { error: 'COMPANY_ADMIN_REQUIRED' }),
      async () => json(200, { members: 'x' }), async () => { throw new Error('offline'); }]) {
      serve(bad);
      const { unmount } = render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
      expect(await screen.findByTestId('sn-unbound-error')).toBeInTheDocument();
      expect(screen.queryByTestId('sn-unbound-none')).toBeNull();
      expect(screen.queryByTestId('sn-unbound-release')).toBeNull();
      unmount();
    }
    serve(async () => json(200, { members: [] }));
    render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
    expect(await screen.findByTestId('sn-unbound-none')).toBeInTheDocument();
  });

  it('G N-1: truncated with members -> they are listed AND the "there may be more" note is shown; never "none"', async () => {
    serve(async () => json(200, { members: [M], truncated: true }));
    render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
    expect(await screen.findByTestId('sn-unbound-member')).toHaveAttribute('data-member-id', M);
    expect(screen.getByTestId('sn-unbound-truncated')).toHaveTextContent(TRUNCATED_TEXT.some(1));
    expect(screen.queryByTestId('sn-unbound-none')).toBeNull();
  });

  it('G N-1 RED-FIRST: truncated with ZERO members -> NEVER "There are no such accounts": it says more exist than the page could check; CONTROL: not truncated -> "none"', async () => {
    serve(async () => json(200, { members: [], truncated: true }));
    const { unmount } = render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
    expect(await screen.findByTestId('sn-unbound-truncated')).toHaveTextContent(TRUNCATED_TEXT.none);
    // CT copy decision 12-08: matches the code - a reload restarts the scan from the first account, so it cannot reach
    // past the 25-page (5,000-row) cap; never promise a support process that does not exist
    expect(screen.getByTestId('sn-unbound-truncated')).toHaveTextContent('Only the first 5,000 accounts were checked');
    expect(screen.getByTestId('sn-unbound-truncated')).toHaveTextContent('Accounts beyond the first 5,000 cannot be checked from this page yet.');
    expect(screen.getByTestId('sn-unbound-truncated')).not.toHaveTextContent(/support/i);
    expect(screen.queryByTestId('sn-unbound-none')).toBeNull();
    expect(screen.queryByText(/There are no such accounts/)).toBeNull();
    unmount();
    serve(async () => json(200, { members: [] }));
    render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
    expect(await screen.findByTestId('sn-unbound-none')).toHaveTextContent('There are no such accounts.');
    expect(screen.queryByTestId('sn-unbound-truncated')).toBeNull();
  });

  it('G N-3 (P5 pin): the in-flight guard holds even when the button is NOT disabled - a second click handler call while pending sends nothing', async () => {
    let answer!: (v: unknown) => void;
    serve(async () => json(200, { members: [M] }), () => new Promise((r) => { answer = r; }));
    render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
    const button = await screen.findByTestId('sn-unbound-release');
    // the button's React onClick, called directly: bypasses the disabled attribute (as a stale or forced event would)
    const propsKey = Object.keys(button).find((k) => k.startsWith('__reactProps'))!;
    const onClick = (button as any)[propsKey].onClick as () => void;
    await act(async () => { onClick(); onClick(); });
    await act(async () => { onClick(); });
    expect(posts()).toHaveLength(1);                                             // the scenario: one request is pending
    await act(async () => { answer(json(200, { owner: 'released' })); });
    expect(await screen.findByTestId('sn-unbound-outcome')).toHaveAttribute('data-outcome', 'released');
    expect(posts()).toHaveLength(1);
  });

  const outcomes: Array<[string, () => Promise<unknown>, string, string]> = [
    ['released', async () => json(200, { owner: 'released' }), 'released', RELEASE_OUTCOME_TEXT.released],
    ['still bound (409)', async () => json(409, { error: 'MEMBER_STILL_BOUND', owner: 'in_use' }), 'still_bound', RELEASE_OUTCOME_TEXT.still_bound],
    ['not owned (404)', async () => json(404, { error: 'MEMBER_NOT_OWNED' }), 'not_owned', RELEASE_OUTCOME_TEXT.not_owned],
    ['unavailable (503 RELEASE_UNAVAILABLE)', async () => json(503, { error: 'RELEASE_UNAVAILABLE', owner: 'unavailable' }), 'unavailable', RELEASE_OUTCOME_TEXT.unavailable],
    ['unknown (200 owner unknown)', async () => json(200, { owner: 'unknown' }), 'unknown', RELEASE_OUTCOME_TEXT.unknown],
    ['unknown (a bare 503: apiFetch\'s synthetic network failure)', async () => json(503, {}), 'unknown', RELEASE_OUTCOME_TEXT.unknown],
    ['unknown (thrown)', async () => { throw new Error('socket hang up'); }, 'unknown', RELEASE_OUTCOME_TEXT.unknown],
    ['refused (429)', async () => json(429, { error: 'RATE_LIMITED' }), 'refused', 'Not released (RATE_LIMITED). Nothing was changed.'],
  ];
  it.each(outcomes)('outcome %s -> says so honestly', async (_name, release, outcome, text) => {
    serve(async () => json(200, { members: [M] }), release);
    render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
    fireEvent.click(await screen.findByTestId('sn-unbound-release'));
    const shown = await screen.findByTestId('sn-unbound-outcome');
    expect(shown).toHaveAttribute('data-outcome', outcome);
    expect(shown).toHaveTextContent(text);
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0][1].body)).toEqual({ memberId: M });
    // released -> no Release button any more; every other outcome keeps it (it may be tried again)
    if (outcome === 'released') expect(screen.queryByTestId('sn-unbound-release')).toBeNull();
    else expect(screen.getByTestId('sn-unbound-release')).toBeEnabled();
  });

  it('the unknown text says the outcome could not be confirmed (never "released", never "not released")', () => {
    expect(RELEASE_OUTCOME_TEXT.unknown).toMatch(/couldn't be confirmed/);
    expect(RELEASE_OUTCOME_TEXT.unknown).not.toMatch(/^Released|Not released/);
  });

  it('the button is REFUSED while the release is in flight (disabled, a second click sends nothing); CONTROL: enabled again after the answer', async () => {
    let answer!: (v: unknown) => void;
    serve(async () => json(200, { members: [M] }), () => new Promise((r) => { answer = r; }));
    render(<UnboundMembersPanel companyId={COMPANY} isCompanyAdmin />);
    const button = await screen.findByTestId('sn-unbound-release');
    expect(button).toBeEnabled();                                             // the scenario: clickable before
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByTestId('sn-unbound-release')).toBeDisabled());
    expect(screen.getByTestId('sn-unbound-release')).toHaveTextContent('Releasing…');
    fireEvent.click(screen.getByTestId('sn-unbound-release'));
    expect(posts()).toHaveLength(1);
    await act(async () => { answer(json(503, { error: 'RELEASE_UNAVAILABLE', owner: 'unavailable' })); });
    await waitFor(() => expect(screen.getByTestId('sn-unbound-release')).toBeEnabled());
    expect(screen.getByTestId('sn-unbound-outcome')).toHaveAttribute('data-outcome', 'unavailable');
  });
});

describe('on the consolidated settings page (brief §3: one page for account management)', () => {
  const renderPage = (isCompanyAdmin: boolean) => render(
    <SalesNavIntegrationSettings companyId={COMPANY} isCompanyAdmin={isCompanyAdmin} currentUserId={null}
      probe={async () => ({ detected: false, readable: false })} pair={async () => ({ ok: false })} retryDelaysMs={[]} />,
  );
  it('a Company Admin sees the control inside "Accounts, seats & allowance"; CONTROL: a non-admin does not (and it never reads the list)', async () => {
    serve(async () => json(200, { members: [M] }));
    const { unmount } = renderPage(true);
    const section = screen.getByTestId('sn-settings-accounts');
    await waitFor(() => expect(section.querySelector('[data-testid="sn-unbound-member"]')).not.toBeNull());
    unmount();
    mockApiFetch.mockClear();
    serve(async () => json(200, { members: [M] }));
    renderPage(false);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByTestId('sn-settings-accounts')).toBeInTheDocument();
    expect(screen.queryByTestId('sn-unbound-members')).toBeNull();
    expect(mockApiFetch.mock.calls.filter(([u]) => String(u).startsWith('/api/salesnav/members/'))).toEqual([]);
  });
});
