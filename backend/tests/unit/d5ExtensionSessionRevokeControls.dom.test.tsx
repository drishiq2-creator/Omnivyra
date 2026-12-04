/**
 * @jest-environment jsdom
 *
 * D5 (owner 2026-12-03): the Sales Navigator readiness panel lets a person end extension sessions on Omnivyra's
 * servers through the EXISTING POST /api/extension-sessions/revoke (81f04007b) - no second mechanism:
 *   - everyone: "Sign out my extension sessions" (scope self), for Sales Navigator / LinkedIn Engagement / both;
 *   - Company Admins only: revoke one member (scope user, member picked from GET /api/company/users) or the whole
 *     company (scope company). The server stays the authority: a 403 still renders clearly;
 *   - every revoke needs a confirmation naming the scope and the product; no request is sent without it;
 *   - success shows what was revoked and the server's revoked_before; every failure class shows NO success text;
 *     a network failure or 503 says the state is UNKNOWN; a 404 (route not released) says "not available yet";
 *   - a failed member-list read is never "nothing to revoke"; a double click sends one request.
 * Each "hidden"/"refused" assertion has a positive control in the same file.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: Controls } = require('../../../components/prospects/salesnav/ExtensionSessionRevokeControls');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavReadinessPanel } = require('../../../components/prospects/salesnav/SalesNavReadinessPanel');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const ALICE = 'aaaaaaaa-2222-4333-8444-555555555555';
const BOB = 'bbbbbbbb-2222-4333-8444-555555555555';
const TS = '2026-12-03T10:15:00.000Z';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const MEMBERS = { users: [
  { user_id: ALICE, email: 'alice@example.com', name: 'Alice', role: 'COMPANY_ADMIN', status: 'active' },
  { user_id: BOB, email: 'bob@example.com', name: 'Bob', role: 'CONTENT_CREATOR', status: 'active' },
] };
const CONFIRM_TEXT = 'The extension signs out at its next server call (about a minute). Pairing again is blocked for 60 seconds.';

type Route = (url: string, init?: { method?: string; body?: string }) => unknown;
function serve(revoke: Route | unknown, members: unknown = json(200, MEMBERS)) {
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (url.startsWith('/api/company/users')) {
      if (typeof members === 'function') return (members as Route)(url, init);
      return members;
    }
    if (url === '/api/extension-sessions/revoke') {
      if (typeof revoke === 'function') return (revoke as Route)(url, init);
      return revoke;
    }
    throw new Error(`unexpected ${url}`);
  });
}
const revokeCalls = () => mockApiFetch.mock.calls.filter(([u]) => u === '/api/extension-sessions/revoke');
const sentBody = (i = 0) => JSON.parse(revokeCalls()[i][1].body);
const ok200 = (scope: string) => json(200, { success: true, scope, revoked_before: TS });

async function confirmDialog() {
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByTestId('revoke-confirm'));
}
const SUCCESS_RE = /were revoked|Done\./;

beforeEach(() => { mockApiFetch.mockReset(); });

describe('visibility: admin controls only for Company Admins', () => {
  it('non-admin: self sign-out is offered; no admin control is rendered and the member list is never read', async () => {
    serve(ok200('self'));
    render(<Controls companyId={COMPANY} isCompanyAdmin={false} />);
    expect(screen.getByTestId('revoke-self')).toHaveTextContent('Sign out my extension sessions');
    expect(screen.queryByTestId('revoke-admin')).toBeNull();
    expect(screen.queryByTestId('revoke-user')).toBeNull();
    expect(screen.queryByTestId('revoke-company')).toBeNull();
    await act(async () => { await Promise.resolve(); });
    expect(mockApiFetch.mock.calls.some(([u]) => String(u).startsWith('/api/company/users'))).toBe(false);
  });

  it('CONTROL admin: user and company revocation are offered, with the company members listed', async () => {
    serve(ok200('user'));
    render(<Controls companyId={COMPANY} isCompanyAdmin />);
    expect(screen.getByTestId('revoke-self')).toBeInTheDocument();
    expect(screen.getByTestId('revoke-admin')).toBeInTheDocument();
    expect(screen.getByTestId('revoke-company')).toHaveTextContent('Revoke all extension sessions in this company');
    const select = await screen.findByTestId('revoke-user-select');
    expect(within(select).getByText(/Bob/)).toBeInTheDocument();
    expect(mockApiFetch).toHaveBeenCalledWith(`/api/company/users?companyId=${COMPANY}`, undefined);
  });

  it('a failed member-list read is an alert with Retry - never "nothing to revoke" - and the user revoke stays disabled', async () => {
    let fail = true;
    serve(ok200('user'), () => (fail ? json(500, { error: 'FAILED_TO_LIST_USERS' }) : json(200, MEMBERS)));
    render(<Controls companyId={COMPANY} isCompanyAdmin />);
    const alert = await screen.findByTestId('revoke-members-error');
    expect(alert).toHaveTextContent("We couldn't load this company's people");
    expect(screen.queryByText(/No other members|nothing to revoke/i)).toBeNull();
    expect(screen.getByTestId('revoke-user')).toBeDisabled();
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('revoke-user-select')).toBeInTheDocument();   // control: a good read lists them
  });

  it('hook-in: the readiness panel shows the admin controls only when isCompanyAdmin is set', async () => {
    serve(ok200('self'));
    const probe = async () => ({ detected: false });
    const { unmount } = render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} />);
    const row = await screen.findByTestId('readiness-revocation');
    expect(within(row).getByTestId('revoke-self')).toBeInTheDocument();
    expect(within(row).queryByTestId('revoke-admin')).toBeNull();
    unmount();
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} isCompanyAdmin />);
    expect(within(await screen.findByTestId('readiness-revocation')).getByTestId('revoke-admin')).toBeInTheDocument();
  });
});

describe('confirmation is required', () => {
  it('clicking revoke opens a dialog naming scope and product; Cancel sends nothing', async () => {
    serve(ok200('self'));
    render(<Controls companyId={COMPANY} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId('revoke-self'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Sign out your own Sales Navigator and LinkedIn Engagement extension sessions in this company?');
    expect(dialog).toHaveTextContent(CONFIRM_TEXT);
    expect(revokeCalls()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(revokeCalls()).toHaveLength(0);
  });

  it('CONTROL: confirming sends exactly one request', async () => {
    serve(ok200('self'));
    render(<Controls companyId={COMPANY} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId('revoke-self'));
    await confirmDialog();
    await waitFor(() => expect(revokeCalls()).toHaveLength(1));
  });

  it('the dialog names the scope and product for user and company revocation', async () => {
    serve(ok200('user'));
    render(<Controls companyId={COMPANY} isCompanyAdmin />);
    fireEvent.click(screen.getByTestId('revoke-product-salesnav'));
    fireEvent.change(await screen.findByTestId('revoke-user-select'), { target: { value: BOB } });
    fireEvent.click(screen.getByTestId('revoke-user'));
    expect(await screen.findByRole('dialog')).toHaveTextContent("Revoke Bob (bob@example.com)'s Sales Navigator extension sessions in this company?");
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByTestId('revoke-product-linkedin_engagement'));
    fireEvent.click(screen.getByTestId('revoke-company'));
    const d = await screen.findByRole('dialog');
    expect(d).toHaveTextContent('Revoke every LinkedIn Engagement extension session for everyone in this company?');
    expect(d).toHaveTextContent(CONFIRM_TEXT);
    expect(revokeCalls()).toHaveLength(0);
  });
});

describe('exact request body per scope and product', () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ['self', 'both', { organization_id: COMPANY, scope: 'self' }],
    ['self', 'salesnav', { organization_id: COMPANY, scope: 'self', product: 'salesnav' }],
    ['self', 'linkedin_engagement', { organization_id: COMPANY, scope: 'self', product: 'linkedin_engagement' }],
    ['user', 'both', { organization_id: COMPANY, scope: 'user', user_id: BOB }],
    ['user', 'salesnav', { organization_id: COMPANY, scope: 'user', user_id: BOB, product: 'salesnav' }],
    ['company', 'both', { organization_id: COMPANY, scope: 'company' }],
    ['company', 'linkedin_engagement', { organization_id: COMPANY, scope: 'company', product: 'linkedin_engagement' }],
  ];
  it.each(cases)('scope %s, product %s', async (scope, product, expected) => {
    serve(ok200(scope));
    render(<Controls companyId={COMPANY} isCompanyAdmin={scope !== 'self'} />);
    fireEvent.click(screen.getByTestId(`revoke-product-${product}`));
    if (scope === 'user') fireEvent.change(await screen.findByTestId('revoke-user-select'), { target: { value: BOB } });
    fireEvent.click(screen.getByTestId(`revoke-${scope}`));
    await confirmDialog();
    await waitFor(() => expect(revokeCalls()).toHaveLength(1));
    const [, init] = revokeCalls()[0];
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(sentBody()).toEqual(expected);
  });

  it('the user revoke is disabled until a person is chosen', async () => {
    serve(ok200('user'));
    render(<Controls companyId={COMPANY} isCompanyAdmin />);
    await screen.findByTestId('revoke-user-select');
    expect(screen.getByTestId('revoke-user')).toBeDisabled();
    fireEvent.change(screen.getByTestId('revoke-user-select'), { target: { value: ALICE } });
    expect(screen.getByTestId('revoke-user')).not.toBeDisabled();
  });
});

describe('success', () => {
  it('self: says what was revoked and shows the server timestamp', async () => {
    serve(ok200('self'));
    render(<Controls companyId={COMPANY} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId('revoke-product-salesnav'));
    fireEvent.click(screen.getByTestId('revoke-self'));
    await confirmDialog();
    const s = await screen.findByTestId('revoke-result');
    expect(s).toHaveAttribute('role', 'status');
    expect(s).toHaveTextContent('Done. Your Sales Navigator extension sessions in this company were revoked.');
    // G F-7: local time with the zone; the ISO value stays in the title
    const { formatRevokedBefore } = require('../../../components/prospects/salesnav/extensionSessionRevokeClient');
    expect(s).toHaveTextContent(`Sessions issued before ${formatRevokedBefore(TS)} are refused at their next server call.`);
    expect(s).not.toHaveTextContent(TS);
    expect(screen.getByTestId('revoke-result-time')).toHaveAttribute('title', TS);
  });

  it('company: names the whole company', async () => {
    serve(ok200('company'));
    render(<Controls companyId={COMPANY} isCompanyAdmin />);
    fireEvent.click(screen.getByTestId('revoke-company'));
    await confirmDialog();
    expect(await screen.findByTestId('revoke-result')).toHaveTextContent(
      'Done. All Sales Navigator and LinkedIn Engagement extension sessions in this company were revoked.');
  });

  it('a 200 without a revoked_before is NOT success: the state is unknown', async () => {
    serve(json(200, { success: true }));
    render(<Controls companyId={COMPANY} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId('revoke-self'));
    await confirmDialog();
    const r = await screen.findByTestId('revoke-result');
    expect(r).toHaveAttribute('role', 'alert');
    expect(r).toHaveTextContent('unknown');
    expect(r).not.toHaveTextContent(SUCCESS_RE);
  });
});

describe('failures: plain sentences, never success', () => {
  const failures: Array<[string, unknown, RegExp, string]> = [
    ['403 role', json(403, { error: 'Tenant access denied', code: 'INSUFFICIENT_ROLE' }), /Only a Company Admin can revoke/, 'company'],
    ['403 not a member', json(403, { error: 'Tenant access denied', code: 'NOT_A_MEMBER' }), /not an active member of this company/, 'self'],
    ['403 other', json(403, {}), /don't have permission to do this/, 'self'],
    ['401', json(401, { error: 'Not authenticated' }), /signed out of Omnivyra/, 'self'],
    ['409', json(409, { error: 'CONFLICT' }), /conflicting change.*Nothing was confirmed revoked/, 'self'],
    ['400', json(400, { error: 'INVALID_PRODUCT' }), /rejected this request.*Nothing was revoked/, 'self'],
    ['503 store', json(503, { error: 'REVOCATION_UNAVAILABLE', retryable: true }), /Revocation is not available yet, or .*state is unknown/, 'self'],
    ['503 tenant lookup', json(503, { error: 'Tenant access denied', code: 'TENANT_LOOKUP_ERROR' }), /state is unknown/, 'self'],
    ['network (apiFetch synthetic 503)', json(503, { error: 'Network unreachable', detail: 'Failed to fetch' }), /couldn't reach Omnivyra.*state is unknown/, 'self'],
    ['500', json(500, {}), /state is unknown/, 'self'],
    ['404 route missing', { ok: false, status: 404, json: async () => { throw new Error('html'); } }, /^Revocation is not available yet\. Nothing was revoked\.$/, 'self'],
    ['404 company', json(404, { error: 'Organization not found', code: 'ORG_NOT_FOUND' }), /company was not found/, 'self'],
  ];
  it.each(failures)('%s', async (_n, response, text, scope) => {
    serve(response);
    render(<Controls companyId={COMPANY} isCompanyAdmin={scope !== 'self'} />);
    fireEvent.click(screen.getByTestId(`revoke-${scope}`));
    await confirmDialog();
    const r = await screen.findByTestId('revoke-result');
    expect(r).toHaveAttribute('role', 'alert');
    expect(r.textContent).toMatch(text);
    expect(r).not.toHaveTextContent(SUCCESS_RE);
    expect(r).not.toHaveTextContent(TS);
  });

  it('a thrown request (aborted) is unknown, never success', async () => {
    serve(() => { throw new Error('aborted'); });
    render(<Controls companyId={COMPANY} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId('revoke-self'));
    await confirmDialog();
    const r = await screen.findByTestId('revoke-result');
    expect(r).toHaveTextContent('state is unknown');
    expect(r).not.toHaveTextContent(SUCCESS_RE);
  });

  it('an unknown result keeps a Try again that re-sends the same request through the dialog', async () => {
    let first = true;
    serve(() => { if (first) { first = false; return json(503, { error: 'Network unreachable' }); } return ok200('self'); });
    render(<Controls companyId={COMPANY} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId('revoke-product-salesnav'));
    fireEvent.click(screen.getByTestId('revoke-self'));
    await confirmDialog();
    fireEvent.click(await screen.findByTestId('revoke-retry'));
    await confirmDialog();
    expect(await screen.findByTestId('revoke-result')).toHaveTextContent(/Done\./);
    expect(sentBody(1)).toEqual(sentBody(0));
  });
});

describe('double-submit guard', () => {
  it('two clicks on Confirm send one request; the buttons are disabled while it runs', async () => {
    let release: (v: unknown) => void = () => {};
    serve(() => new Promise((r) => { release = r; }));
    render(<Controls companyId={COMPANY} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId('revoke-self'));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByTestId('revoke-confirm');
    // both clicks inside ONE act: React has not re-rendered between them, so the dialog (and its stale handler) is
    // still mounted for the second click - only the in-flight guard stops a second request
    act(() => { confirm.click(); confirm.click(); });
    await waitFor(() => expect(revokeCalls()).toHaveLength(1));
    expect(screen.getByTestId('revoke-self')).toBeDisabled();
    await act(async () => { release(ok200('self')); });
    expect(await screen.findByTestId('revoke-result')).toHaveTextContent(/Done\./);
    expect(revokeCalls()).toHaveLength(1);
    expect(screen.getByTestId('revoke-self')).not.toBeDisabled();       // control: enabled again afterwards
  });
});
