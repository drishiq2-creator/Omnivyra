/**
 * @jest-environment jsdom
 *
 * SN B3: the Company Admin's account-access controls (components/prospects/salesnav/settings/AccountAccessPanel.tsx) on
 * the Sales Navigator settings page. Faked: apiFetch only (the three reads + the four writes). Each outcome asserts its
 * scenario first; a lost answer is "couldn't be confirmed", never done or not done; a failed read is never "none".
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
/* eslint-disable @typescript-eslint/no-var-requires */
const { default: AccountAccessPanel, UNKNOWN_TEXT, writeOutcomeOf, grantStateText } = require('../../../components/prospects/salesnav/settings/AccountAccessPanel');
/* eslint-enable @typescript-eslint/no-var-requires */

const COMPANY = '11111111-2222-4333-8444-555555555555';
const EMP = '00000000-0000-4000-8000-0000000000a2';
const M = 'ACoAAAaccessMember0001';
// walk gap 4 (NAMED): the routes name an account by an opaque key + a last-4 label - never M
const KM = `acct_${'a'.repeat(24)}`;
const LABEL = 'LinkedIn account ending 0001';
const q = `?companyId=${COMPANY}`;
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const INV_URL = `/api/salesnav/admin/invitations${q}`;
const INV_REVOKE_URL = `/api/salesnav/admin/invitations/revoke${q}`;
const GRANTS_URL = `/api/salesnav/admin/grants${q}`;
const GRANT_REVOKE_URL = `/api/salesnav/admin/grants/revoke${q}`;
const USERS_URL = `/api/company/users${q}`;

type Handler = () => Promise<unknown>;
function serve(over: Partial<Record<'inv' | 'grants' | 'users' | 'invPost' | 'invRevoke' | 'grantPost' | 'grantRevoke', Handler>> = {}) {
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    const m = init?.method ?? 'GET';
    if (url === INV_URL && m === 'GET') return (over.inv ?? (async () => json(200, { invitations: [{ id: 'i1', invitee_user_id: EMP, transport: 'extension', expires_at: 'x', state: 'open', redeemed_account: null }] })))();
    if (url === GRANTS_URL && m === 'GET') return (over.grants ?? (async () => json(200, { grants: [{ id: 'g1', accountKey: KM, label: LABEL, grantee_user_id: EMP, state: 'consented', usable: true }], accounts: [{ accountKey: KM, label: LABEL }] })))();
    if (url === USERS_URL && m === 'GET') return (over.users ?? (async () => json(200, { users: [{ user_id: EMP, name: 'Emp One', status: 'active' }] })))();
    if (url === INV_URL && m === 'POST') return (over.invPost ?? (async () => json(200, { outcome: 'created', invitation_id: 'i2' })))();
    if (url === INV_REVOKE_URL && m === 'POST') return (over.invRevoke ?? (async () => json(200, { revoked: 1 })))();
    if (url === GRANTS_URL && m === 'POST') return (over.grantPost ?? (async () => json(200, { outcome: 'created' })))();
    if (url === GRANT_REVOKE_URL && m === 'POST') return (over.grantRevoke ?? (async () => json(200, { revoked: 1 })))();
    return json(404, { error: 'Not found' });
  });
}
const posts = (url: string) => mockApiFetch.mock.calls.filter(([u, i]) => u === url && i?.method === 'POST');

beforeEach(() => { mockApiFetch.mockReset(); });

describe('AccountAccessPanel', () => {
  it('HIDDEN for a non-admin: nothing rendered, nothing read; CONTROL: the admin sees both sections', async () => {
    serve();
    const { container, unmount } = render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(container).toBeEmptyDOMElement();
    expect(mockApiFetch).not.toHaveBeenCalled();
    unmount();
    render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    expect(await screen.findByTestId('sn-access-invitation')).toHaveAttribute('data-state', 'open');
    expect(screen.getByTestId('sn-access-grant-row')).toHaveAttribute('data-state', 'consented');
    expect(screen.getByTestId('sn-access-grant-state')).toHaveTextContent('Can use this account');
  });

  it('invite: the chosen member is posted with transport extension ONLY (no managed-browser invite offered), then the list reloads', async () => {
    serve();
    render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    const sel = await screen.findByTestId('sn-access-invite-user');
    fireEvent.change(sel, { target: { value: EMP } });
    fireEvent.click(screen.getByTestId('sn-access-invite'));
    await waitFor(() => expect(screen.getByTestId('sn-access-outcome')).toHaveAttribute('data-kind', 'done'));
    expect(posts(INV_URL)).toHaveLength(1);
    expect(JSON.parse(posts(INV_URL)[0][1].body)).toEqual({ inviteeUserId: EMP, transport: 'extension' });
    expect(screen.queryByText(/secure browser/i)).toBeNull();
  });

  it('a LOST write (network failure, or 200 outcome unknown) -> "couldn\'t be confirmed", never done; CONTROL: created -> done', async () => {
    for (const invPost of [async () => { throw new Error('network'); }, async () => json(200, { outcome: 'unknown' }), async () => json(502, {})]) {
      mockApiFetch.mockReset();
      serve({ invPost });
      const { unmount } = render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
      fireEvent.change(await screen.findByTestId('sn-access-invite-user'), { target: { value: EMP } });
      fireEvent.click(screen.getByTestId('sn-access-invite'));
      await waitFor(() => expect(screen.getByTestId('sn-access-outcome')).toHaveAttribute('data-kind', 'unknown'));
      expect(screen.getByTestId('sn-access-outcome')).toHaveTextContent(UNKNOWN_TEXT);
      unmount();
    }
  });

  it('a refusal is said with its reason and "nothing was changed" (INVITATION_EXISTS, GRANT_EXISTS)', () => {
    expect(writeOutcomeOf(409, { error: 'INVITATION_EXISTS' }, 'x')).toEqual({ kind: 'refused', text: expect.stringMatching(/open invitation.*Nothing was changed/) });
    expect(writeOutcomeOf(409, { error: 'GRANT_EXISTS', hint: 'revoke_existing_grant_first' }, 'x')).toEqual({ kind: 'refused', text: expect.stringMatching(/Revoke that access first.*Nothing was changed/) });
    expect(writeOutcomeOf(200, { revoked: 0 }, 'x').kind).toBe('refused');
    expect(writeOutcomeOf(200, { revoked: 'unknown' }, 'x').kind).toBe('unknown');
    expect(writeOutcomeOf(503, { error: 'UNEXPECTED_ANSWER' }, 'x').kind).toBe('unknown');
    expect(writeOutcomeOf(503, { error: 'GRANT_UNAVAILABLE' }, 'x').kind).toBe('refused');
    expect(writeOutcomeOf(200, { outcome: 'created' }, 'Done.')).toEqual({ kind: 'done', text: 'Done.' });
  });

  // SN P2-B3: an invitation needs the company's accepted SN agreement - each refusal says what to do, never a raw code
  it('P2-B3: AGREEMENT_REQUIRED / AGREEMENT_UNAVAILABLE / AGREEMENT_UNREADABLE are explained; nothing was changed', () => {
    expect(writeOutcomeOf(409, { error: 'AGREEMENT_REQUIRED' }, 'x')).toEqual({ kind: 'refused', text: expect.stringMatching(/Accept the current Sales Navigator agreement.*Nothing was changed/) });
    expect(writeOutcomeOf(409, { error: 'AGREEMENT_UNAVAILABLE' }, 'x')).toEqual({ kind: 'refused', text: expect.stringMatching(/not available to accept yet.*Nothing was changed/) });
    expect(writeOutcomeOf(503, { error: 'AGREEMENT_UNREADABLE' }, 'x')).toEqual({ kind: 'refused', text: expect.stringMatching(/agreement could not be checked.*Nothing was changed/) });
    // each code at the status the route sends it with (accountAccessAdmin: 409 / 409 / 503)
    for (const [status, code] of [[409, 'AGREEMENT_REQUIRED'], [409, 'AGREEMENT_UNAVAILABLE'], [503, 'AGREEMENT_UNREADABLE']] as const) {
      expect(writeOutcomeOf(status, { error: code }, 'x').text).not.toContain(code);
    }
  });
  it('grant: account + member posted; revoke posts exactly that grant id', async () => {
    serve();
    render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    fireEvent.change(await screen.findByTestId('sn-access-grant-account'), { target: { value: KM } });
    fireEvent.change(screen.getByTestId('sn-access-grant-user'), { target: { value: EMP } });
    fireEvent.click(screen.getByTestId('sn-access-grant'));
    await waitFor(() => expect(posts(GRANTS_URL)).toHaveLength(1));
    expect(JSON.parse(posts(GRANTS_URL)[0][1].body)).toEqual({ accountKey: KM, granteeUserId: EMP });
    await waitFor(() => expect(screen.getByTestId('sn-access-outcome')).toHaveAttribute('data-kind', 'done'));
    fireEvent.click(await screen.findByTestId('sn-access-grant-revoke'));
    await waitFor(() => expect(posts(GRANT_REVOKE_URL)).toHaveLength(1));
    expect(JSON.parse(posts(GRANT_REVOKE_URL)[0][1].body)).toEqual({ grantId: 'g1' });
  });
  it('walk gap 4: the account shows as its label (option text and grant row); no member id is rendered or sent', async () => {
    serve();
    const { container } = render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    const select = await screen.findByTestId('sn-access-grant-account');
    expect(Array.from((select as HTMLSelectElement).options).map((o) => [o.value, o.textContent])).toContainEqual([KM, LABEL]);
    expect(screen.getByTestId('sn-access-grant-row')).toHaveTextContent(LABEL);
    fireEvent.change(select, { target: { value: KM } });
    fireEvent.change(screen.getByTestId('sn-access-grant-user'), { target: { value: EMP } });
    fireEvent.click(screen.getByTestId('sn-access-grant'));
    await waitFor(() => expect(posts(GRANTS_URL)).toHaveLength(1));
    fireEvent.click(await screen.findByTestId('sn-access-grant-revoke'));
    await waitFor(() => expect(posts(GRANT_REVOKE_URL)).toHaveLength(1));
    expect(container.innerHTML).not.toContain(M);
    expect(container.innerHTML).not.toMatch(/ACoA/);
    expect(mockApiFetch.mock.calls.map((c) => String(c[1]?.body ?? '')).join(' ')).not.toMatch(/ACoA|memberId/);
  });

  it('a failed read is "couldn\'t load", never "none" (CONTROL: an empty answer says none)', async () => {
    serve({ inv: async () => json(503, { error: 'STORE_UNREADABLE' }), grants: async () => json(503, { error: 'STORE_UNREADABLE' }) });
    const { unmount } = render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    expect(await screen.findByTestId('sn-access-invitations-error')).toBeInTheDocument();
    expect(screen.getByTestId('sn-access-grants-error')).toBeInTheDocument();
    expect(screen.queryByTestId('sn-access-invitations-none')).toBeNull();
    expect(screen.queryByTestId('sn-access-grants-none')).toBeNull();
    unmount();
    mockApiFetch.mockReset();
    serve({ inv: async () => json(200, { invitations: [] }), grants: async () => json(200, { grants: [], accounts: [] }) });
    render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    expect(await screen.findByTestId('sn-access-invitations-none')).toBeInTheDocument();
    expect(screen.getByTestId('sn-access-grants-none')).toBeInTheDocument();
  });

  it('G F2: an EXPIRED invitation still holds the slot, so it offers Revoke too; redeemed / revoked do not', async () => {
    const inv = (id: string, state: string) => ({ id, invitee_user_id: EMP, transport: 'extension', expires_at: 'x', state, redeemed_account: null });
    serve({ inv: async () => json(200, { invitations: [inv('e1', 'expired'), inv('r1', 'redeemed'), inv('v1', 'revoked'), inv('o1', 'open')] }) });
    render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    const rows = await screen.findAllByTestId('sn-access-invitation');
    const hasRevoke = Object.fromEntries(rows.map((r) => [r.getAttribute('data-state'), r.querySelector('[data-testid="sn-access-invitation-revoke"]') !== null]));
    expect(hasRevoke).toEqual({ expired: true, redeemed: false, revoked: false, open: true });
    fireEvent.click(rows.find((r) => r.getAttribute('data-state') === 'expired')!.querySelector('[data-testid="sn-access-invitation-revoke"]')!);
    await waitFor(() => expect(posts(INV_REVOKE_URL)).toHaveLength(1));
    expect(JSON.parse(posts(INV_REVOKE_URL)[0][1].body)).toEqual({ invitationId: 'e1' });
  });

  it('grant state text: usable comes from the server answer only (true / false / null are distinct)', () => {
    expect(grantStateText({ state: 'consented', usable: true })).toBe('Can use this account');
    expect(grantStateText({ state: 'consented', usable: false })).toMatch(/Not usable/);
    expect(grantStateText({ state: 'consented', usable: null })).toMatch(/Couldn't check/);
    expect(grantStateText({ state: 'pending_consent', usable: false })).toMatch(/consent/);
    expect(grantStateText({ state: 'revoked', usable: false })).toBe('Revoked');
  });
});
