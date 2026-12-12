/**
 * @jest-environment jsdom
 *
 * Company Admin walk, CT rulings 2026-12-12 - the panels must match their routes:
 *   gap 5: the seat-attestation route refuses everyone but THIS company's Company Admin (403 COMPANY_ADMIN_REQUIRED -
 *          a Super Admin records evidence on its own route). The Team seats panel says so in its own words (never "could
 *          not be read"), and the accounts panel does not mount it for a viewer the route refuses (canAttestSeats false).
 *   gap 8: the panels render the SERVER's values - the attestation term (defaults.termDays / maxTermDays), the
 *          invitation lifetime (invitations GET limits) and the allocation input max (the policy max, capped by the
 *          company's entitlement) - never a number of their own.
 *   gap 9: every code the allocation route answers has words; a definite 4xx never reads "could not be confirmed".
 * Every closed state is paired with a control.
 */
import React from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavTeamSeatsPanel } = require('../../../components/prospects/salesnav/onboarding/SalesNavTeamSeatsPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavAccountsPanel } = require('../../../components/prospects/salesnav/accounts/SalesNavAccountsPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: AccountAccessPanel } = require('../../../components/prospects/salesnav/settings/AccountAccessPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const alloc = require('../../../components/prospects/salesnav/allocation/SalesNavAllocationPanel');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const ME = 'aaaaaaaa-0000-4000-8000-00000000000a';
const K1 = `acct_${'1'.repeat(24)}`;
const SHA = 'c'.repeat(64);
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
type Routes = Record<string, (init?: { method?: string; body?: string }) => unknown>;
function serve(routes: Routes) {
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    return key ? routes[key](init) : json(404, { error: 'Not found' });
  });
}
const seatCalls = () => mockApiFetch.mock.calls.filter(([u]) => String(u).startsWith('/api/salesnav/seat-attestation'));
beforeEach(() => mockApiFetch.mockReset());

const seatListing = (over: Record<string, unknown> = {}) => ({
  members: [{ accountKey: K1, label: 'LinkedIn account ending 0001', state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null, dailyAllocation: null, suspended: false }],
  agreement: { accepted: true, state: 'current', agreementVersion: 'v1' },
  attestationText: { version: 'sn-att.0123456789ab', text: 'Wording.', sha256: SHA },
  defaults: { termDays: 180, maxTermDays: 210 },
  ...over,
});
const allocView = (company: Record<string, unknown> = {}) => ({
  company: { cap: 270, usedToday: 0, entitlementDaily: 300, policyMax: 200, policyDefault: 150, eligibleAllocationTotal: 0, ...company },
  accounts: [{ accountKey: K1, label: 'LinkedIn account ending 0001', state: 'verified', dailyAllocation: 50, suspended: false, allowance: 50, usedToday: 0, refusal: null, ownerUserIds: [ME], seat: { mechanism: null, verifiedAt: null, expiresAt: null } }],
});
const SETUP = { setup: { bound: true } };
function accountsRoutes(extra: Routes = {}): Routes {
  return {
    '/api/salesnav/allocation?': () => json(200, allocView()),
    '/api/salesnav/setup': () => json(200, SETUP),
    '/api/company/users?': () => json(200, { users: [{ user_id: ME, name: 'Kim', status: 'active' }] }),
    '/api/salesnav/seat-attestation?': () => json(200, seatListing()),
    ...extra,
  };
}

// ---- gap 5 -----------------------------------------------------------------------------------------------------------
describe('walk gap 5: the Team seats panel matches its route (Company Admin of THIS company only)', () => {
  it.each(['COMPANY_ADMIN_REQUIRED', 'ALLOWANCE_ADMIN_REQUIRED'])('a 403 %s says who attests seats - never "could not be read", no controls', async (error) => {
    serve({ '/api/salesnav/seat-attestation?': () => json(403, { error }) });
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    const note = await screen.findByTestId('team-seats-not-admin');
    expect(note).toHaveTextContent('Only a Company Admin of this company attests its team\'s Sales Navigator seats. Omnivyra records seat evidence from its own admin console, not here.');
    expect(screen.queryByTestId('team-seats-error')).toBeNull();
    expect(screen.queryByText(/could not be read/i)).toBeNull();
  });
  it('CONTROL: a 503 is still "could not be read" (never the not-admin words)', async () => {
    serve({ '/api/salesnav/seat-attestation?': () => json(503, { error: 'UNREADABLE' }) });
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByTestId('team-seats-error')).toHaveTextContent(/could not be read/i);
    expect(screen.queryByTestId('team-seats-not-admin')).toBeNull();
  });
  it('the accounts panel does NOT mount Team seats for a viewer the route refuses (canAttestSeats false: no call, own words)', async () => {
    serve(accountsRoutes());
    render(<SalesNavAccountsPanel companyId={COMPANY} isCompanyAdmin canAttestSeats={false} currentUserId={ME} />);
    expect(await screen.findByTestId('team-seats-not-admin')).toHaveTextContent(/Only a Company Admin of this company attests/);
    expect(screen.queryByTestId('team-seats')).toBeNull();
    expect(seatCalls()).toHaveLength(0);
  });
  it('CONTROL: canAttestSeats true mounts Team seats (it reads the route)', async () => {
    serve(accountsRoutes());
    render(<SalesNavAccountsPanel companyId={COMPANY} isCompanyAdmin canAttestSeats currentUserId={ME} />);
    expect(await screen.findByTestId('team-seats')).toBeInTheDocument();
    await waitFor(() => expect(seatCalls().length).toBeGreaterThan(0));
    expect(screen.queryByTestId('team-seats-not-admin')).toBeNull();
  });
});

// ---- gap 8 -----------------------------------------------------------------------------------------------------------
describe('walk gap 8: the panels render the server\'s values', () => {
  it('Team seats: the term and its maximum come from defaults (180 / 210 here, not 365 / 400)', async () => {
    serve({ '/api/salesnav/seat-attestation?': () => json(200, seatListing()) });
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    const intro = await screen.findByTestId('team-seats-term');
    expect(intro).toHaveTextContent('Each attestation lasts 180 days unless you choose fewer (at most 210)');
    expect(screen.getByTestId('team-seats')).not.toHaveTextContent(/365|400/);
  });
  it('CONTROL: before the server answered, no term number is shown', async () => {
    serve({ '/api/salesnav/seat-attestation?': () => new Promise(() => undefined) });
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(screen.queryByTestId('team-seats-term')).toBeNull();
    expect(screen.getByTestId('team-seats')).not.toHaveTextContent(/\d+ days/);
  });
  const accessRoutes = (invitations: unknown): Routes => ({
    '/api/salesnav/admin/invitations?': () => invitations,
    '/api/salesnav/admin/grants?': () => json(200, { grants: [], accounts: [] }),
    '/api/company/users?': () => json(200, { users: [] }),
  });
  it.each([
    [{ defaultHours: 48, maxHours: 96 }, 'Invitations last 2 days.'],
    [{ defaultHours: 36, maxHours: 168 }, 'Invitations last 36 hours.'],
    [{ defaultHours: 24, maxHours: 168 }, 'Invitations last 1 day.'],
  ])('Account access: the invitation lifetime is the server\'s (%j -> %s)', async (limits, text) => {
    serve(accessRoutes(json(200, { invitations: [], limits })));
    render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    expect(await screen.findByTestId('sn-access-invitation-lifetime')).toHaveTextContent(text);
    expect(screen.getByTestId('sn-access-invitations')).not.toHaveTextContent(/3 days/);
  });
  it('CONTROL: an invitations read without limits shows no lifetime number', async () => {
    serve(accessRoutes(json(200, { invitations: [] })));
    render(<AccountAccessPanel companyId={COMPANY} isCompanyAdmin />);
    await screen.findByTestId('sn-access-invitations-none');
    expect(screen.queryByTestId('sn-access-invitation-lifetime')).toBeNull();
  });
  it('Account access: EXPIRY_INVALID names no lifetime of its own', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { writeOutcomeOf } = require('../../../components/prospects/salesnav/settings/AccountAccessPanel');
    const o = writeOutcomeOf(400, { error: 'EXPIRY_INVALID' }, 'x');
    expect(o.kind).toBe('refused');
    expect(o.text).not.toMatch(/\d/);
  });
  it.each([
    [{ policyMax: 200, entitlementDaily: 120 }, '120'],
    [{ policyMax: 90, entitlementDaily: 300 }, '90'],
    [{ policyMax: 200, entitlementDaily: null }, '200'],
  ])('Allocation: the input max is the policy max capped by the entitlement (%j -> %s)', async (company, max) => {
    serve(accountsRoutes({ '/api/salesnav/allocation?': () => json(200, allocView(company)) }));
    render(<SalesNavAccountsPanel companyId={COMPANY} isCompanyAdmin canAttestSeats currentUserId={ME} />);
    const row = await screen.findByTestId(`sn-account-row-${K1}`);
    expect(within(row).getByRole('spinbutton')).toHaveAttribute('max', max);
  });
});

// ---- gap 9 -----------------------------------------------------------------------------------------------------------
describe('walk gap 9: every allocation route code has words; a definite 4xx never reads "could not be confirmed"', () => {
  const ROUTE = readFileSync(join(__dirname, '../../apiHandlers/salesNav/allocationRoutes.ts'), 'utf8');
  const ACTOR = readFileSync(join(__dirname, '../../services/salesNav/allowanceActor.ts'), 'utf8');
  const codesIn = (src: string) => Array.from(src.matchAll(/error: '([A-Z_]+)'/g), (m) => m[1]);
  // the writers' own refusals the route passes through (allowancePolicy setAccountAllocation / setAccountSuspended)
  const WRITER = ['FORBIDDEN', 'INVALID', 'UNREADABLE', 'NOT_OWNED', 'OUT_OF_BOUNDS', 'WRITE_FAILED'];
  // may have committed: honestly "could not be confirmed"
  const MAY_HAVE_COMMITTED = new Set(['WRITE_FAILED']);
  const ALL = Array.from(new Set([...codesIn(ROUTE), ...codesIn(ACTOR), ...WRITER])).sort();
  it('the scan finds the route\'s codes (not vacuous)', () => {
    expect(ALL).toEqual(expect.arrayContaining(['ACCOUNT_KEY_REQUIRED', 'COMPANY_MISMATCH', 'COMPANY_REQUIRED', 'COMPANY_NOT_ENTITLED', 'ROLE_UNREADABLE', 'NOT_AUTHENTICATED']));
  });
  it.each(ALL.filter((c) => !MAY_HAVE_COMMITTED.has(c)))('%s has its own words, and they never say "could not be confirmed"', (code) => {
    expect(alloc.ERROR_TEXT[code]).toEqual(expect.any(String));
    expect(alloc.ERROR_TEXT[code]).not.toMatch(/could not be confirmed/i);
  });
  it.each([
    [400, 'SOMETHING_NEW'], [403, 'Forbidden'], [404, undefined], [409, 'OTHER'],
  ])('an unmapped definite %i (%s) says the change was refused - nothing changed - never "could not be confirmed"', (status, code) => {
    const t = alloc.allocationErrorText(status, code);
    expect(t).toMatch(/not changed/i);
    expect(t).not.toMatch(/could not be confirmed/i);
  });
  it.each([[503, 'WRITE_FAILED'], [500, undefined], [502, 'X']])('CONTROL: %i (%s) may have committed -> "could not be confirmed"', (status, code) => {
    expect(alloc.allocationErrorText(status, code)).toMatch(/could not be confirmed/i);
  });
  it('the accounts panel shows the route\'s words for a definite 400 (ACCOUNT_KEY_REQUIRED)', async () => {
    serve(accountsRoutes({
      '/api/salesnav/allocation?': (init) => ((init?.method ?? 'GET') === 'POST' ? json(400, { error: 'ACCOUNT_KEY_REQUIRED' }) : json(200, allocView())),
    }));
    render(<SalesNavAccountsPanel companyId={COMPANY} isCompanyAdmin canAttestSeats currentUserId={ME} />);
    const row = await screen.findByTestId(`sn-account-row-${K1}`);
    fireEvent.click(within(row).getByRole('button', { name: 'Suspend' }));
    const err = await screen.findByTestId('sn-accounts-action-error');
    expect(err).toHaveTextContent(alloc.ERROR_TEXT.ACCOUNT_KEY_REQUIRED);
    expect(err).not.toHaveTextContent(/could not be confirmed/i);
  });
});
