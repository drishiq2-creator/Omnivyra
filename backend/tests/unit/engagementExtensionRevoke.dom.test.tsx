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
  companies: [{ company_id: COMPANY, name: 'Omnivyra' }], selectedCompanyId: COMPANY, user: { userId: 'u1' },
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
