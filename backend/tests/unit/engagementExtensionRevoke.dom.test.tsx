/**
 * @jest-environment jsdom
 *
 * Owner 2026-12-05 (LinkedIn Engagement, virality-82): the Engagement extension panel offers "Revoke extension access".
 * It opens the SAME server-side revoke controls as the Sales Navigator panel (D5 ExtensionSessionRevokeControls over
 * POST /api/extension-sessions/revoke), with LinkedIn Engagement preselected:
 *   - the company is ONLY the one selected on this page (CompanyContext.selectedCompanyId), never the extension's orgId;
 *   - nothing is sent until the confirmation is confirmed;
 *   - success is said only for a 200 with success + revoked_before (the shared client's rule); anything else is not;
 *   - Company Admin scopes appear only for the revoke route's role set (display only; the server re-checks);
 *   - no selected company (or no provider) = no revoke action;
 *   - the Sales Navigator panel's default product stays 'both' (the new defaultProduct option is opt-in).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (...a: unknown[]) => mockApiFetch(...a) }));
const mockCompanyCtx: { value: Record<string, unknown> | null } = { value: null };
jest.mock('@/components/CompanyContext', () => ({
  useCompanyContext: () => { if (!mockCompanyCtx.value) throw new Error('no provider'); return mockCompanyCtx.value; },
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ExtensionStatusPanel } = require('../../../components/engagement/ExtensionStatusPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: ExtensionSessionRevokeControls } = require('../../../components/prospects/salesnav/ExtensionSessionRevokeControls');

const COMPANY = '4bdbec26-4f7e-4e77-a965-d499e1472f5c';
const EXT_ORG = '11111111-2222-4333-8444-555555555555';
const base = {
  loading: false, error: null, authenticated: true, orgId: EXT_ORG, platforms: [], onRefresh: jest.fn(),
  onTogglePlatform: jest.fn(), showPlatformGrid: false,
};
const res = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ctx = (over: Record<string, unknown> = {}) => ({
  companies: [{ company_id: COMPANY, name: 'Omnivyra' }], selectedCompanyId: COMPANY, user: { userId: 'u1', userIdSource: 'server' },
  userName: 'K', userRole: 'CONTENT_CREATOR', ...over,
});

beforeEach(() => {
  mockApiFetch.mockReset();
  mockApiFetch.mockImplementation(async () => res({ users: [] }));
  mockCompanyCtx.value = ctx();
});

const openRevoke = () => fireEvent.click(screen.getByRole('button', { name: /revoke extension access/i }));

describe('Engagement extension panel: Revoke extension access', () => {
  it('is closed until pressed, then shows the shared controls with LinkedIn Engagement preselected', () => {
    render(<ExtensionStatusPanel {...base} />);
    expect(screen.queryByTestId('revoke-controls')).toBeNull();
    openRevoke();
    expect(screen.getByTestId('revoke-controls')).toBeInTheDocument();
    expect(screen.getByTestId('revoke-product-linkedin_engagement')).toBeChecked();
    expect(screen.getByTestId('revoke-product-both')).not.toBeChecked();
  });

  it('a self revoke sends nothing before Confirm, then POSTs for the SELECTED company (not the extension org)', async () => {
    mockApiFetch.mockImplementation(async (url: string) => (url === '/api/extension-sessions/revoke'
      ? res({ success: true, scope: 'self', revoked_before: '2026-12-06T04:00:00.000Z' }) : res({ users: [] })));
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-self'));
    expect(screen.getByTestId('revoke-dialog')).toHaveTextContent(/LinkedIn Engagement/);
    expect(mockApiFetch.mock.calls.filter(([u]) => u === '/api/extension-sessions/revoke')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('revoke-confirm'));
    await waitFor(() => expect(screen.getByTestId('revoke-result')).toHaveAttribute('role', 'status'));
    const posts = mockApiFetch.mock.calls.filter(([u]) => u === '/api/extension-sessions/revoke');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0][1].body)).toEqual({ organization_id: COMPANY, scope: 'self', product: 'linkedin_engagement' });
    expect(screen.getByTestId('revoke-result')).toHaveTextContent(/were revoked/);
  });

  it.each([
    ['a 503 REVOCATION_UNAVAILABLE', async () => res({ error: 'REVOCATION_UNAVAILABLE', retryable: true }, 503)],
    ['a 200 without revoked_before', async () => res({ success: true })],
    ['a network failure', async () => { throw new TypeError('Failed to fetch'); }],
  ])('%s is NEVER reported as revoked', async (_n, answer) => {
    mockApiFetch.mockImplementation(async (url: string) => (url === '/api/extension-sessions/revoke' ? answer() : res({ users: [] })));
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-self'));
    fireEvent.click(screen.getByTestId('revoke-confirm'));
    const msg = await screen.findByTestId('revoke-result');
    expect(msg).toHaveAttribute('role', 'alert');
    expect(msg).not.toHaveTextContent(/were revoked/);
  });

  it('Company Admin scopes only for an admin role (display only)', () => {
    const { unmount } = render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    expect(screen.queryByTestId('revoke-admin')).toBeNull();
    unmount();
    mockCompanyCtx.value = ctx({ userRole: 'COMPANY_ADMIN' });
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    expect(screen.getByTestId('revoke-admin')).toBeInTheDocument();
  });

  it('no selected company (or no provider) = no revoke action', () => {
    mockCompanyCtx.value = ctx({ selectedCompanyId: '' });
    const { unmount } = render(<ExtensionStatusPanel {...base} />);
    expect(screen.queryByRole('button', { name: /revoke extension access/i })).toBeNull();
    unmount();
    mockCompanyCtx.value = null;
    render(<ExtensionStatusPanel {...base} />);
    expect(screen.queryByRole('button', { name: /revoke extension access/i })).toBeNull();
  });

  it('control: the shared controls still open on Both when no defaultProduct is given (Sales Navigator panel)', () => {
    render(<ExtensionSessionRevokeControls companyId={COMPANY} isCompanyAdmin={false} />);
    expect(screen.getByTestId('revoke-product-both')).toBeChecked();
  });
});

// ---------------------------------------------------------------- G review delta (F-W1 M4-M7, F-W2, F-W3)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const suppression = require('../../../lib/extensionAutoPairSuppression');
const COMPANY_B = '99999999-8888-4777-8666-555555555555';
const twoCompanies = (selected: string, over: Record<string, unknown> = {}) => ctx({
  companies: [{ company_id: COMPANY, name: 'Omnivyra' }, { company_id: COMPANY_B, name: 'Beta Co' }], selectedCompanyId: selected, ...over,
});
const revokePosts = () => mockApiFetch.mock.calls.filter(([u]) => u === '/api/extension-sessions/revoke');

describe('G delta: company switch, admin roles, carry-over, company name, no auto-reconnect', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('M7: a confirmation opened for company A is discarded when the page switches to B (never POSTs B under A\'s question)', () => {
    mockCompanyCtx.value = twoCompanies(COMPANY);
    const { rerender } = render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-self'));
    expect(screen.getByTestId('revoke-dialog')).toHaveTextContent('in Omnivyra');
    mockCompanyCtx.value = twoCompanies(COMPANY_B);
    rerender(<ExtensionStatusPanel {...base} />);
    expect(screen.queryByTestId('revoke-dialog')).toBeNull();
    expect(revokePosts()).toHaveLength(0);
  });

  it('M4: the legacy platform super-admin session (synthetic SUPER_ADMIN) gets NO admin scopes', () => {
    mockCompanyCtx.value = ctx({ userRole: 'SUPER_ADMIN', user: { userId: 'legacy_super_admin' } });
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    expect(screen.queryByTestId('revoke-admin')).toBeNull();
    expect(screen.getByTestId('revoke-self')).toBeInTheDocument();
  });

  it.each(['ADMIN', 'SUPER_ADMIN', 'COMPANY_ADMIN'])('M5: role %s (a real member) gets the admin scopes', (role) => {
    mockCompanyCtx.value = ctx({ userRole: role });
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    expect(screen.getByTestId('revoke-admin')).toBeInTheDocument();
  });

  it('M6: a revoke still in flight when the company switches is reported once, labelled with ITS company', async () => {
    let finish: (v: unknown) => void = () => undefined;
    mockApiFetch.mockImplementation((url: string) => (url === '/api/extension-sessions/revoke'
      ? new Promise((r) => { finish = r; }) : Promise.resolve(res({ users: [] }))));
    mockCompanyCtx.value = twoCompanies(COMPANY);
    const { rerender } = render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-self'));
    fireEvent.click(screen.getByTestId('revoke-confirm'));
    await waitFor(() => expect(revokePosts()).toHaveLength(1));
    mockCompanyCtx.value = twoCompanies(COMPANY_B);
    rerender(<ExtensionStatusPanel {...base} />);
    finish(res({ success: true, scope: 'self', revoked_before: '2026-12-06T04:00:00.000Z' }));
    const carried = await screen.findByTestId('revoke-carried');
    expect(carried).toHaveTextContent('Revocation for Omnivyra');
    expect(screen.queryByTestId('revoke-result')).toBeNull();
  });

  it('F-W2/D-2: a confirmed self revoke stops auto-reconnect for ME and THIS company only (browser-wide); Connect clears it', async () => {
    mockApiFetch.mockImplementation(async (url: string) => (url === '/api/extension-sessions/revoke'
      ? res({ success: true, scope: 'self', revoked_before: '2026-12-06T04:00:00.000Z' }) : res({ users: [] })));
    const onConnect = jest.fn(async () => undefined);
    render(<ExtensionStatusPanel {...base} authenticated={false} onConnect={onConnect} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-self'));
    fireEvent.click(screen.getByTestId('revoke-confirm'));
    await waitFor(() => expect(suppression.isExtensionAutoPairSuppressed('u1', COMPANY)).toBe(true));
    expect(suppression.isExtensionAutoPairSuppressed('u1', COMPANY_B)).toBe(false);
    expect(suppression.isExtensionAutoPairSuppressed('u2', COMPANY)).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /connect extension/i }));
    await waitFor(() => expect(onConnect).toHaveBeenCalledTimes(1));
    expect(suppression.isExtensionAutoPairSuppressed('u1', COMPANY)).toBe(false);
  });

  it('F-W2 control: a Sales Navigator-only revoke does NOT stop the LinkedIn auto-reconnect', async () => {
    mockApiFetch.mockImplementation(async (url: string) => (url === '/api/extension-sessions/revoke'
      ? res({ success: true, scope: 'self', revoked_before: '2026-12-06T04:00:00.000Z' }) : res({ users: [] })));
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-product-salesnav'));
    fireEvent.click(screen.getByTestId('revoke-self'));
    fireEvent.click(screen.getByTestId('revoke-confirm'));
    await waitFor(() => expect(revokePosts()).toHaveLength(1));
    expect(suppression.isExtensionAutoPairSuppressed('u1', COMPANY)).toBe(false);
  });

  it('F-W2 wording: the panel says this page will not reconnect automatically, and names the company', () => {
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    expect(screen.getByTestId('engagement-revoke')).toHaveTextContent(/in this browser no longer reconnect the extension automatically/);
    expect(screen.getByTestId('engagement-revoke')).toHaveTextContent(/for Omnivyra/);
  });
});

describe('G delta 2: which confirmed revokes stop auto-reconnect (W1-W4), and only confirmed ones (D-3)', () => {
  const MEMBERS = { users: [{ user_id: 'u1', name: 'Me', email: 'me@x.test' }, { user_id: 'u2', name: 'Other', email: 'o@x.test' }] };
  const REVOKED_OK = res({ success: true, scope: 'x', revoked_before: '2026-12-06T04:00:00.000Z' });
  beforeEach(() => {
    window.localStorage.clear();
    mockCompanyCtx.value = ctx({ userRole: 'COMPANY_ADMIN' });
  });
  const answer = (revoke: () => Promise<unknown>) => mockApiFetch.mockImplementation(async (url: string) =>
    (url === '/api/extension-sessions/revoke' ? revoke() : res(MEMBERS)));
  async function confirmAndWait() {
    fireEvent.click(screen.getByTestId('revoke-confirm'));
    await screen.findByTestId('revoke-result');
  }
  const suppressed = () => suppression.isExtensionAutoPairSuppressed('u1', COMPANY);

  it('W3: a company-wide revoke (covers me) stops auto-reconnect', async () => {
    answer(async () => REVOKED_OK);
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-company'));
    await confirmAndWait();
    expect(suppressed()).toBe(true);
  });

  it('W4: product Both (covers LinkedIn Engagement) stops auto-reconnect', async () => {
    answer(async () => REVOKED_OK);
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-product-both'));
    fireEvent.click(screen.getByTestId('revoke-self'));
    await confirmAndWait();
    expect(suppressed()).toBe(true);
  });

  it.each([['u2', false], ['u1', true]])('W1/W2: an admin revoking user %s -> my auto-reconnect stopped = %s', async (who, expected) => {
    answer(async () => REVOKED_OK);
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    const select = await screen.findByTestId('revoke-user-select');
    fireEvent.change(select, { target: { value: who } });
    fireEvent.click(screen.getByTestId('revoke-user'));
    await confirmAndWait();
    expect(suppressed()).toBe(expected);
  });

  it.each([
    ['refused (403)', async () => res({ error: 'Forbidden', code: 'INSUFFICIENT_ROLE' }, 403)],
    ['unknown (503)', async () => res({ error: 'REVOCATION_UNAVAILABLE' }, 503)],
    ['unknown (network)', async () => { throw new TypeError('Failed to fetch'); }],
  ])('D-3: a %s self revoke does NOT stop auto-reconnect', async (_n, revoke) => {
    answer(revoke);
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-self'));
    await confirmAndWait();
    expect(screen.getByTestId('revoke-result')).toHaveAttribute('role', 'alert');
    expect(suppressed()).toBe(false);
  });
});

describe('CT delta: L-2 the flag lands on the REVOKED company; L-1 only a server-supplied user id', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('L-2: confirm for A, switch to B, the server answers 200 -> ONLY A is flagged', async () => {
    let finish: (v: unknown) => void = () => undefined;
    mockApiFetch.mockImplementation((url: string) => (url === '/api/extension-sessions/revoke'
      ? new Promise((r) => { finish = r; }) : Promise.resolve(res({ users: [] }))));
    mockCompanyCtx.value = twoCompanies(COMPANY);
    const { rerender } = render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-self'));
    fireEvent.click(screen.getByTestId('revoke-confirm'));
    await waitFor(() => expect(revokePosts()).toHaveLength(1));
    mockCompanyCtx.value = twoCompanies(COMPANY_B);
    rerender(<ExtensionStatusPanel {...base} />);
    finish(res({ success: true, scope: 'self', revoked_before: '2026-12-06T04:00:00.000Z' }));
    await screen.findByTestId('revoke-carried');
    expect(suppression.isExtensionAutoPairSuppressed('u1', COMPANY)).toBe(true);
    expect(suppression.isExtensionAutoPairSuppressed('u1', COMPANY_B)).toBe(false);
  });

  it.each(['auth_fallback', 'legacy', undefined])('L-1: user id source %s -> a confirmed self revoke sets NO flag', async (source) => {
    mockApiFetch.mockImplementation(async (url: string) => (url === '/api/extension-sessions/revoke'
      ? res({ success: true, scope: 'self', revoked_before: '2026-12-06T04:00:00.000Z' }) : res({ users: [] })));
    mockCompanyCtx.value = ctx({ user: { userId: 'u1', userIdSource: source } });
    render(<ExtensionStatusPanel {...base} />);
    openRevoke();
    fireEvent.click(screen.getByTestId('revoke-self'));
    fireEvent.click(screen.getByTestId('revoke-confirm'));
    await waitFor(() => expect(screen.getByTestId('revoke-result')).toHaveAttribute('role', 'status'));
    expect(window.localStorage.length).toBe(0);
  });
});
