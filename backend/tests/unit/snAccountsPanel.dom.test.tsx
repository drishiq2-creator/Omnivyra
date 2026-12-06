/**
 * @jest-environment jsdom
 *
 * SNUX-B (owner UAT-19, UAT-21, UAT-22): the customer-facing Sales Navigator ACCOUNTS, SEATS AND ALLOWANCE section that
 * the settings page /settings/integrations/sales-navigator places. Real component; faked apiFetch (the server answers):
 *   GET  /api/salesnav/allocation   (Company Admin: policy, entitlement, aggregate, company allowance, accounts + owners)
 *   POST /api/salesnav/allocation   (Company Admin: allocation / suspension by the opaque account key)
 *   GET  /api/salesnav/setup        (everyone: THIS user's account signals, allowance and provider authorisation)
 *   GET  /api/company/users         (Company Admin: member names, and who has no account yet)
 * The seat-attestation panel and the extension-session revoke controls are REUSED (stubbed here to prove the wiring).
 * Every closed state is paired with a control; a failed read is never shown as zero or empty, and nothing says "Unknown".
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
const mockSeats = jest.fn();
jest.mock('../../../components/prospects/salesnav/onboarding/SalesNavTeamSeatsPanel', () => ({
  __esModule: true,
  default: (p: Record<string, unknown>) => { mockSeats(p); return <div data-testid="stub-team-seats">{String(p.companyId)}</div>; },
}));
const mockRevoke = jest.fn();
jest.mock('../../../components/prospects/salesnav/ExtensionSessionRevokeControls', () => ({
  __esModule: true,
  default: (p: Record<string, unknown>) => { mockRevoke(p); return <div data-testid="stub-revoke">{String(p.defaultProduct)}</div>; },
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavAccountsPanel, MEMBER_CONNECT_PATH } = require('../../../components/prospects/salesnav/accounts/SalesNavAccountsPanel');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const ME = 'aaaaaaaa-0000-4000-8000-000000000001';
const ASHA = 'aaaaaaaa-0000-4000-8000-000000000002';
const RAVI = 'aaaaaaaa-0000-4000-8000-000000000003';
const K1 = 'acct_00000000000000000000aaa1';
const K2 = 'acct_00000000000000000000aaa2';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const view = (over: { company?: Record<string, unknown>; accounts?: unknown[] } = {}) => ({
  company: { cap: 270, usedToday: 27, entitlementDaily: 300, policyMax: 200, policyDefault: 150, eligibleAllocationTotal: 270, ...over.company },
  accounts: over.accounts ?? [
    { accountKey: K1, label: 'LinkedIn account ending 0001', state: 'verified', dailyAllocation: 120, suspended: false, allowance: 120, usedToday: 20,
      refusal: null, ownerUserIds: [ME], seat: { mechanism: 'company_admin_seat_attestation', verifiedAt: '2026-12-01T00:00:00.000Z', expiresAt: '2027-12-01T00:00:00.000Z' } },
    { accountKey: K2, label: 'LinkedIn account ending 0002', state: 'unverified', dailyAllocation: null, suspended: false, allowance: 0, usedToday: 0,
      refusal: 'not_eligible', ownerUserIds: [ASHA], seat: { mechanism: null, verifiedAt: null, expiresAt: null } },
  ],
});
const USERS = { users: [
  { user_id: ME, name: 'Kuldeep', email: 'k@example.com', status: 'active' },
  { user_id: ASHA, name: 'Asha', email: 'a@example.com', status: 'active' },
  { user_id: RAVI, name: 'Ravi', email: 'r@example.com', status: 'active' },
] };
const setup = (over: { providerAuthorisation?: { extension: boolean; playwright: boolean }; allowance?: unknown; subscription?: string; association?: string; chrome?: string; managed?: string } = {}) => {
  const pa = over.providerAuthorisation ?? { extension: false, playwright: false };
  return {
    transport: 'extension', ack: { version: 'v1', textSha256: 'x', text: 't', status: 'final' }, acked: true, gate: { allowed: false, reason: 'legal' }, bound: true,
    readiness: { providerAuthorisation: pa, customerAgreement: { notice: { wordingStatus: 'final', accepted: true }, providerAgreement: 'approved' },
      engines: { chrome: { status: 'unavailable', reasons: [] }, playwright: { status: 'unavailable', reasons: [] } } },
    eligibility: {
      signals: { omnivyraUser: 'present', companyMembership: 'active', linkedinOAuth: 'connected', providerIdentity: 'bound',
        subscription: { state: over.subscription ?? 'verified', mechanism: 'company_admin_seat_attestation', verifiedAt: null, expiresAt: null },
        chromeSession: over.chrome ?? 'ready', managedBrowserSession: over.managed ?? 'login_disabled', agreement: 'accepted', providerAuthorisation: pa, integration: 'enabled' },
      readiness: { states: [], blockers: [], canSubmit: false, account: { eligible: true, refusal: null },
        engines: { chrome: { ready: true }, managedBrowser: { ready: false, why: 'login_disabled' } } },
      allowance: over.allowance === undefined ? { dailyLimit: 120, usedToday: 20, remaining: 100, companyCap: 270, companyRemaining: 243, refusal: null } : over.allowance,
      accountReadiness: { association: { state: over.association ?? 'associated' }, subscription: { state: 'verified' } },
      subscriptionVerification: { mechanism: 'none' }, quantityLimit: 'not_supported',
    },
  };
};

type Answer = ReturnType<typeof json> | Error;
function serve(a: { allocation?: Answer; setup?: Answer; users?: Answer; post?: (b: Record<string, unknown>) => Answer }) {
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const pick = (x: Answer | undefined) => { if (x instanceof Error) throw x; return x ?? json(404, { error: 'Not found' }); };
    if (url.startsWith('/api/salesnav/allocation?')) {
      if ((init?.method ?? 'GET') === 'POST') return pick(a.post ? a.post(JSON.parse(init?.body ?? '{}')) : json(500, {}));
      return pick(a.allocation);
    }
    if (url.startsWith('/api/salesnav/setup?')) return pick(a.setup);
    if (url.startsWith('/api/company/users?')) return pick(a.users);
    return json(404, { error: 'Not found' });
  });
}
const calls = (prefix: string) => mockApiFetch.mock.calls.filter(([u]) => String(u).startsWith(prefix));
const admin = () => render(<SalesNavAccountsPanel companyId={COMPANY} isCompanyAdmin currentUserId={ME} />);
const member = () => render(<SalesNavAccountsPanel companyId={COMPANY} isCompanyAdmin={false} currentUserId={ME} />);
beforeEach(() => { mockApiFetch.mockReset(); mockSeats.mockReset(); mockRevoke.mockReset(); });

describe('UAT-19: discoverable account management', () => {
  it('a clear heading and how an account gets linked (each person connects their OWN account), for admins and members', async () => {
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS) });
    const { unmount } = admin();
    expect(screen.getByRole('heading', { name: 'Sales Navigator accounts, seats and allowance' })).toBeInTheDocument();
    expect(screen.getByTestId('sn-accounts-how-linked')).toHaveTextContent(/connects their own LinkedIn account/i);
    expect(screen.getByTestId('sn-accounts-how-linked')).toHaveTextContent(/Omnivyra extension/i);
    await screen.findByTestId(`sn-account-row-${K1}`);
    unmount();
    serve({ setup: json(200, setup()) });
    member();
    expect(screen.getByRole('heading', { name: 'Sales Navigator accounts, seats and allowance' })).toBeInTheDocument();
    expect(screen.getByTestId('sn-accounts-how-linked')).toBeInTheDocument();
  });
});

describe('UAT-21: the allowance block, every figure shown separately (Company Admin)', () => {
  it('global default, global maximum, entitlement, eligible aggregate, company allowance, consumed, reserved, remaining, reset', async () => {
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS) });
    admin();
    const b = await screen.findByTestId('sn-allowance');
    expect(calls('/api/salesnav/allocation?')[0][0]).toBe(`/api/salesnav/allocation?companyId=${COMPANY}`);
    expect(within(b).getByTestId('sn-allow-policy-default')).toHaveTextContent('150');
    expect(within(b).getByTestId('sn-allow-policy-max')).toHaveTextContent('200');
    expect(within(b).getByTestId('sn-allow-entitlement')).toHaveTextContent('300');
    expect(within(b).getByTestId('sn-allow-eligible-total')).toHaveTextContent('270');
    expect(within(b).getByTestId('sn-allow-company')).toHaveTextContent('270');
    expect(within(b).getByTestId('sn-allow-consumed')).toHaveTextContent('27');
    expect(within(b).getByTestId('sn-allow-reserved')).toHaveTextContent(/included in consumed/i);
    expect(within(b).getByTestId('sn-allow-remaining')).toHaveTextContent('243');
    expect(within(b).getByTestId('sn-allow-reset')).toHaveTextContent(/00:00 UTC/);
    expect(within(b).getByTestId('sn-allow-free')).toHaveTextContent(/free LinkedIn accounts.*0/i);
    expect(b).not.toHaveTextContent(/unknown/i);
  });

  it('a READ FAILURE says "temporarily unavailable" and shows NO figures (never zero, never "no accounts"); control: a good read shows them', async () => {
    for (const bad of [json(503, { error: 'UNREADABLE' }), new Error('network'), json(200, { company: null })]) {
      mockApiFetch.mockReset();
      serve({ allocation: bad, setup: json(200, setup()), users: json(200, USERS) });
      const { unmount } = admin();
      expect(await screen.findByTestId('sn-allowance-state-unavailable')).toHaveTextContent(/temporarily unavailable/i);
      expect(screen.queryByTestId('sn-allow-consumed')).toBeNull();
      expect(screen.queryByTestId('sn-allow-remaining')).toBeNull();
      expect(screen.queryByTestId('sn-allowance-state-zero_usage')).toBeNull();
      expect(screen.queryByTestId('sn-allowance-state-no_eligible_accounts')).toBeNull();
      expect(screen.getByTestId('sn-accounts-table-unavailable')).toHaveTextContent(/temporarily unavailable/i);
      expect(screen.queryByTestId('sn-accounts-table')).toBeNull();
      unmount();
    }
    mockApiFetch.mockReset();
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS) });
    admin();
    expect(await screen.findByTestId('sn-allow-consumed')).toHaveTextContent('27');
    expect(screen.queryByTestId('sn-allowance-state-unavailable')).toBeNull();
  });
});

describe('UAT-22: DISTINCT states, never a generic "Unknown"', () => {
  const states = async (v: ReturnType<typeof view>, s = setup()) => {
    serve({ allocation: json(200, v), setup: json(200, s), users: json(200, USERS) });
    const r = admin();
    await screen.findByTestId('sn-allowance');
    const found = Array.from(document.querySelectorAll('[data-testid^="sn-allowance-state-"]')).map((e) => e.getAttribute('data-testid')!.slice('sn-allowance-state-'.length));
    expect(screen.getByTestId('sn-allowance')).not.toHaveTextContent(/unknown/i);
    r.unmount();
    return found;
  };
  it('zero usage (control: some usage)', async () => {
    expect(await states(view({ company: { usedToday: 0 } }))).toContain('zero_usage');
    expect(await states(view())).not.toContain('zero_usage');
  });
  it('no eligible linked accounts: none linked, or none with a seat (control: one eligible account)', async () => {
    expect(await states(view({ company: { cap: null, usedToday: null, eligibleAllocationTotal: 0 }, accounts: [] }))).toContain('no_eligible_accounts');
    expect(await states(view({ accounts: [view().accounts[1]] }))).toContain('no_eligible_accounts');
    expect(await states(view())).not.toContain('no_eligible_accounts');
  });
  it('no linked accounts: the company allowance says WHY it is 0 (no "unknown" cap); control: a cap is shown as a number', async () => {
    serve({ allocation: json(200, view({ company: { cap: null, usedToday: null, eligibleAllocationTotal: 0 }, accounts: [] })), setup: json(200, setup()), users: json(200, USERS) });
    admin();
    expect(await screen.findByTestId('sn-allow-company')).toHaveTextContent(/no eligible linked accounts/i);
    expect(screen.getByTestId('sn-allow-consumed')).toHaveTextContent(/nothing used/i);
  });
  it('entitlement not configured (control: entitled)', async () => {
    const s = await states(view({ company: { entitlementDaily: null, cap: 0 } }));
    expect(s).toContain('entitlement_not_configured');
    serve({ allocation: json(200, view({ company: { entitlementDaily: null, cap: 0 } })), setup: json(200, setup()), users: json(200, USERS) });
    const r = admin();
    expect(await screen.findByTestId('sn-allow-entitlement')).toHaveTextContent(/not configured/i);
    r.unmount();
    expect(await states(view())).not.toContain('entitlement_not_configured');
  });
  it('allowance exhausted: company used up, or an account refused "exhausted" (control: room left)', async () => {
    expect(await states(view({ company: { usedToday: 270 } }))).toContain('exhausted');
    expect(await states(view({ accounts: [{ ...(view().accounts[0] as Record<string, unknown>), refusal: 'exhausted' }] }))).toContain('exhausted');
    expect(await states(view())).not.toContain('exhausted');
  });
  it('execution restricted: provider authorisation not cleared, or the company suspended (control: cleared and not suspended)', async () => {
    expect(await states(view())).toContain('restricted');
    expect(await states(view({ accounts: [{ ...(view().accounts[0] as Record<string, unknown>), refusal: 'company_suspended' }] }), setup({ providerAuthorisation: { extension: true, playwright: false } }))).toContain('restricted');
    expect(await states(view(), setup({ providerAuthorisation: { extension: true, playwright: false } }))).not.toContain('restricted');
  });
});

describe('the accounts table (Company Admin)', () => {
  it('every account: identity, owner (you), eligibility, seat evidence, allocation and today, restrictions; own row has browser readiness', async () => {
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS) });
    admin();
    const r1 = await screen.findByTestId(`sn-account-row-${K1}`);
    expect(r1).toHaveTextContent('LinkedIn account ending 0001');
    expect(within(r1).getByTestId('sn-account-owner')).toHaveTextContent('Kuldeep (you)');
    expect(within(r1).getByTestId('sn-account-eligibility')).toHaveTextContent(/eligible/i);
    expect(within(r1).getByTestId('sn-account-seat')).toHaveTextContent(/Company Admin attestation/);
    expect(within(r1).getByTestId('sn-account-today')).toHaveTextContent('20 of 120 used today');
    expect(within(r1).getByLabelText('Daily allocation')).toHaveValue(120);
    expect(within(r1).getByTestId('sn-account-browser')).toHaveTextContent(/Chrome extension: ready/i);
    expect(within(r1).getByTestId('sn-account-browser')).toHaveTextContent(/Managed browser: sign-in disabled/i);
    const r2 = screen.getByTestId(`sn-account-row-${K2}`);
    expect(within(r2).getByTestId('sn-account-owner')).toHaveTextContent('Asha');
    expect(within(r2).getByTestId('sn-account-eligibility')).toHaveTextContent(/no seat on record/i);
    expect(within(r2).getByTestId('sn-account-restriction')).toHaveTextContent(/free LinkedIn accounts get 0/i);
    expect(within(r2).getByTestId('sn-account-browser')).toHaveTextContent(/only to the account owner/i);
    expect(screen.getByTestId('sn-accounts-table')).not.toHaveTextContent(/unknown/i);
  });

  it('a member WITHOUT an account gets a "connect your own account" instruction (no admin action on their behalf)', async () => {
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS) });
    admin();
    const r = await screen.findByTestId(`sn-member-unconnected-${RAVI}`);
    expect(r).toHaveTextContent('Ravi');
    expect(r).toHaveTextContent(/No Sales Navigator account connected/i);
    expect(within(r).getByTestId('sn-connect-instruction')).toHaveTextContent(/sign in as themselves/i);
    expect(within(r).getByRole('link')).toHaveAttribute('href', MEMBER_CONNECT_PATH);
    expect(within(r).queryByRole('button', { name: /save|suspend|connect for/i })).toBeNull();
  });

  it('an unreadable OWNER read says so - never "no owner" - and no "not connected" rows are invented', async () => {
    const v = view(); (v.accounts[0] as Record<string, unknown>).ownerUserIds = null;
    serve({ allocation: json(200, v), setup: json(200, setup()), users: json(200, USERS) });
    admin();
    const r1 = await screen.findByTestId(`sn-account-row-${K1}`);
    expect(within(r1).getByTestId('sn-account-owner')).toHaveTextContent(/could not be read/i);
    expect(screen.queryByTestId(`sn-member-unconnected-${RAVI}`)).toBeNull();
    expect(screen.queryByTestId(`sn-member-unconnected-${ME}`)).toBeNull();
  });

  it('a failed member-name read: owners are "a company member", no invented "not connected" rows; control above shows names', async () => {
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(500, {}) });
    admin();
    const r2 = await screen.findByTestId(`sn-account-row-${K2}`);
    expect(within(r2).getByTestId('sn-account-owner')).toHaveTextContent(/names could not be loaded/i);
    expect(screen.queryByTestId(`sn-member-unconnected-${RAVI}`)).toBeNull();
    expect(screen.getByTestId('sn-members-unavailable')).toBeInTheDocument();
  });

  it('Save sets an allocation by the opaque key (existing POST); Suspend sends suspended; a refusal is a plain sentence', async () => {
    const posts: Array<Record<string, unknown>> = [];
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS),
      post: (b) => { posts.push(b); return posts.length === 3 ? json(409, { error: 'COMPANY_NOT_ENTITLED' }) : json(200, { ok: true, account: null }); } });
    admin();
    const r1 = await screen.findByTestId(`sn-account-row-${K1}`);
    fireEvent.change(within(r1).getByLabelText('Daily allocation'), { target: { value: '90' } });
    fireEvent.click(within(r1).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ companyId: COMPANY, accountKey: K1, dailyAllocation: 90 });
    expect(calls('/api/salesnav/allocation?').filter(([, i]) => (i as { method?: string })?.method === 'POST')[0][0]).toBe(`/api/salesnav/allocation?companyId=${COMPANY}`);
    await waitFor(() => expect(within(screen.getByTestId(`sn-account-row-${K1}`)).getByRole('button', { name: 'Suspend' })).not.toBeDisabled());
    fireEvent.click(within(screen.getByTestId(`sn-account-row-${K1}`)).getByRole('button', { name: 'Suspend' }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({ companyId: COMPANY, accountKey: K1, suspended: true });
    await waitFor(() => expect(within(screen.getByTestId(`sn-account-row-${K1}`)).getByRole('button', { name: 'Save' })).not.toBeDisabled());
    fireEvent.click(within(screen.getByTestId(`sn-account-row-${K1}`)).getByRole('button', { name: 'Save' }));
    expect(await screen.findByTestId('sn-accounts-action-error')).toHaveTextContent(/no Sales Navigator entitlement/i);
  });

  it('REUSES the seat-attestation panel; revoke is NOT duplicated here (UAT-15) - it links to the Browser extension section', async () => {
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS) });
    admin();
    await screen.findByTestId(`sn-account-row-${K1}`);
    expect(screen.getByTestId('stub-team-seats')).toHaveTextContent(COMPANY);
    expect(mockSeats).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY }));
    expect(mockRevoke).not.toHaveBeenCalled();
    expect(screen.getByTestId('sn-accounts-revoke-link').querySelector('a')).toHaveAttribute('href', '#sn-browser-extension');
    expect(screen.getByTestId('sn-seat-evidence-note')).toHaveTextContent(/not LinkedIn's authorisation/i);
    expect(screen.getByTestId('sn-seat-evidence-note')).toHaveTextContent(/Omnivyra revoked.*only by Omnivyra/i);
  });
});

describe('provider authorisation is a SEPARATE prerequisite (never implied by seat evidence or ownership)', () => {
  it('not cleared: outstanding, with the responsible party; cleared: says so; unreadable: "could not be checked"', async () => {
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS) });
    const a = admin();
    const p = await screen.findByTestId('sn-provider-authorisation');
    await waitFor(() => expect(p).toHaveTextContent(/outstanding/i));
    expect(p).toHaveTextContent(/LinkedIn/);
    expect(p).toHaveTextContent(/Omnivyra legal/i);
    expect(p).toHaveTextContent(/seat evidence and account ownership are not provider authorisation/i);
    // owner 2026-12-06: one line here; the full explanation lives once in the settings page's Provider section
    expect(screen.getByTestId('sn-provider-authorisation-link')).toHaveAttribute('href', '#sn-provider');
    expect(p.textContent!.length).toBeLessThan(260);
    a.unmount();
    serve({ allocation: json(200, view()), setup: json(200, setup({ providerAuthorisation: { extension: true, playwright: false } })), users: json(200, USERS) });
    const b = admin();
    await waitFor(() => expect(screen.getByTestId('sn-provider-authorisation')).toHaveTextContent(/cleared for the Chrome extension/i));
    expect(screen.getByTestId('sn-provider-authorisation')).not.toHaveTextContent(/outstanding/i);
    b.unmount();
    serve({ allocation: json(200, view()), setup: json(503, {}), users: json(200, USERS) });
    admin();
    await waitFor(() => expect(screen.getByTestId('sn-provider-authorisation')).toHaveTextContent(/could not be checked/i));
    expect(screen.getByTestId('sn-provider-authorisation')).not.toHaveTextContent(/outstanding|cleared for/i);
  });
});

describe('members (not Company Admin): their OWN row and allowance, read-only', () => {
  it('reads only /setup (never the admin routes); shows own allowance and row; no admin controls', async () => {
    serve({ setup: json(200, setup()) });
    member();
    const row = await screen.findByTestId('sn-own-account-row');
    expect(calls('/api/salesnav/allocation')).toHaveLength(0);
    expect(calls('/api/company/users')).toHaveLength(0);
    expect(row).toHaveTextContent(/Your LinkedIn account/i);
    expect(within(row).getByTestId('sn-account-eligibility')).toHaveTextContent(/eligible/i);
    expect(within(row).getByTestId('sn-account-browser')).toHaveTextContent(/Chrome extension: ready/i);
    const b = screen.getByTestId('sn-allowance');
    expect(within(b).getByTestId('sn-allow-account')).toHaveTextContent('120');
    expect(within(b).getByTestId('sn-allow-consumed')).toHaveTextContent('20');
    expect(within(b).getByTestId('sn-allow-remaining')).toHaveTextContent('100');
    expect(within(b).getByTestId('sn-allow-company')).toHaveTextContent('270');
    expect(within(b).getByTestId('sn-allow-policy-default')).toHaveTextContent(/company administrators/i);
    expect(screen.queryByRole('button', { name: /save|suspend|resume/i })).toBeNull();
    expect(screen.queryByTestId('stub-team-seats')).toBeNull();
    expect(screen.queryByTestId('stub-revoke')).toBeNull();
    expect(screen.queryByLabelText('Daily allocation')).toBeNull();
  });
  it('no account connected: says so with the connect instruction (no_eligible_accounts), not "unavailable"', async () => {
    serve({ setup: json(200, setup({ allowance: null, association: 'not_associated', subscription: 'unverified', chrome: 'account_not_associated' })) });
    member();
    expect(await screen.findByTestId('sn-allowance-state-no_eligible_accounts')).toBeInTheDocument();
    expect(screen.queryByTestId('sn-allowance-state-unavailable')).toBeNull();
    expect(screen.getByTestId('sn-own-account-row')).toHaveTextContent(/not connected/i);
    expect(screen.getByTestId('sn-connect-instruction')).toBeInTheDocument();
  });
  it('a CONNECTED account whose allowance read failed is temporarily unavailable - never "no eligible account" or 0', async () => {
    serve({ setup: json(200, setup({ allowance: null, association: 'associated' })) });
    member();
    expect(await screen.findByTestId('sn-allowance-state-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('sn-allowance-state-no_eligible_accounts')).toBeNull();
    expect(screen.queryByTestId('sn-allow-consumed')).toBeNull();
  });
  it('a free LinkedIn account is 0, said in words', async () => {
    serve({ setup: json(200, setup({ subscription: 'free_account', allowance: { dailyLimit: 0, usedToday: 0, remaining: 0, companyCap: 270, companyRemaining: 270, refusal: 'free_account' } })) });
    member();
    const row = await screen.findByTestId('sn-own-account-row');
    expect(within(row).getByTestId('sn-account-eligibility')).toHaveTextContent(/free LinkedIn account.*0/i);
  });
  it('a failed /setup read is "temporarily unavailable" - never 0 or "not connected"', async () => {
    serve({ setup: json(503, { error: 'x' }) });
    member();
    expect(await screen.findByTestId('sn-allowance-state-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('sn-allow-consumed')).toBeNull();
    expect(screen.queryByText(/not connected/i)).toBeNull();
  });
});

describe('G F2 (UI): an unknown combined total says so, never a number', () => {
  it('eligibleAllocationTotal null -> "Temporarily unavailable"; CONTROL: a number shows the number', async () => {
    serve({ allocation: json(200, view({ company: { eligibleAllocationTotal: null } })), setup: json(200, setup()), users: json(200, USERS) });
    const a = admin();
    await waitFor(() => expect(screen.getByTestId('sn-allow-eligible-total')).toHaveTextContent('Temporarily unavailable'));
    a.unmount();
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS) });
    admin();
    await waitFor(() => expect(screen.getByTestId('sn-allow-eligible-total')).toHaveTextContent('270'));
  });
});

describe('G F6: clearing the allocation never silently resets it to the policy default', () => {
  const postsOf = () => calls('/api/salesnav/allocation?').filter(([, i]) => (i as { method?: string })?.method === 'POST');
  it('a custom allocation cleared + Save asks to confirm "reset to the default"; nothing is sent until confirmed; Cancel sends nothing', async () => {
    const posts: Array<Record<string, unknown>> = [];
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS), post: (b) => { posts.push(b); return json(200, { ok: true, account: null }); } });
    admin();
    const r1 = await screen.findByTestId(`sn-account-row-${K1}`);                       // K1 has a custom 120
    fireEvent.change(within(r1).getByLabelText('Daily allocation'), { target: { value: '' } });
    fireEvent.click(within(r1).getByRole('button', { name: 'Save' }));
    const ask = await within(r1).findByTestId('sn-alloc-reset-confirm');
    expect(ask).toHaveTextContent(/default \(150\)/);
    expect(postsOf()).toHaveLength(0);
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(within(r1).queryByTestId('sn-alloc-reset-confirm')).toBeNull();
    expect(postsOf()).toHaveLength(0);
    fireEvent.click(within(r1).getByRole('button', { name: 'Save' }));
    fireEvent.click(within(await within(r1).findByTestId('sn-alloc-reset-confirm')).getByRole('button', { name: /reset to default/i }));
    await waitFor(() => expect(posts).toEqual([{ companyId: COMPANY, accountKey: K1, dailyAllocation: null }]));
  });
  it('an account ALREADY on the default: an empty Save sends nothing and asks nothing', async () => {
    serve({ allocation: json(200, view()), setup: json(200, setup()), users: json(200, USERS), post: () => json(200, { ok: true, account: null }) });
    admin();
    const r2 = await screen.findByTestId(`sn-account-row-${K2}`);                       // K2 dailyAllocation null
    fireEvent.click(within(r2).getByRole('button', { name: 'Save' }));
    expect(within(r2).queryByTestId('sn-alloc-reset-confirm')).toBeNull();
    expect(postsOf()).toHaveLength(0);
  });
});
