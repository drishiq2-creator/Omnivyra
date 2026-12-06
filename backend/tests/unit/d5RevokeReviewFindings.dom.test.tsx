/**
 * @jest-environment jsdom
 *
 * Agent G review of 0aabbb25c (C:/tmp/g_d5_evidence/G-REVIEW-D5-0aabbb25c.md) - every finding, each with a control:
 *   F-1 the revoke controls are reachable in EVERY gate state, not only under the legal stop;
 *   F-2 a product-specific revoke also ends product-less (legacy / combined) sessions and blocks their re-pairing for
 *       60 s (migration 20270316000030 G-2 heartbeat expiry + extensionSessionRevocation.ts forProduct) - the dialog
 *       says so; a revoke of both products needs no such sentence;
 *   F-3 a 200 {success:false, revoked_before} is not success;
 *   F-4 a revoke in flight when the company switches is reported, labelled with ITS company, never on the new one;
 *   F-5 the admin controls follow the server's role set exactly (revoke.ts ADMIN_ROLES);
 *   F-6 the member picker lists active members only;
 *   F-7 revoked_before is shown in local time with the zone; the ISO value is the title.
 *
 * UAT-23/24 (2026-12-06, Agent C): the revoke controls and the carry-over left the OPERATIONAL page
 * (/prospects/salesnav) for /settings/integrations/sales-navigator. F-1 now pins that the operational page has NO
 * revoke control in any gate state (reachability itself must be pinned where the controls now live, on the settings
 * page); F-4 runs on the controls + RevokeResultCarryOver directly (the same composition the settings page must use:
 * the carry-over OUTSIDE the per-company key); the F-5 role-set unit tests are unchanged, its page cases now pin that
 * no role sees revoke controls on the operational page.
 */
import React from 'react';
import { readFileSync } from 'fs';
import path from 'path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
// integration 2026-12-04: the page now mounts the onboarding checklist, which reads the TPIG governance routes; they
// answer 404 here (TPIG off), OUTSIDE this file's ordered mock queue, so the page's own calls are unchanged
// gap (b): the page also reads this user's recent runs on load (GET /api/salesnav/runs) - answered empty here,
// outside the ordered queue, so the page's own calls are unchanged (the recent-runs behaviour: snRecentRunsPage)
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => (String(u).startsWith('/api/integration-governance/')
  ? Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) })
  : String(u).startsWith('/api/salesnav/runs?') && !((init as { method?: string } | undefined)?.method)
    ? Promise.resolve({ ok: true, status: 200, json: async () => ({ runs: [] }) }) : mockApiFetch(u, init)) }));
let mockCompany: Record<string, unknown> = {};
jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => mockCompany }));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => React.createElement('a', { href, ...rest }, children),
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const { default: Controls, RevokeResultCarryOver } = require('../../../components/prospects/salesnav/ExtensionSessionRevokeControls');
const { default: SalesNavExtract } = require('../../../components/prospects/salesnav/SalesNavExtract');
const { default: SalesNavPage } = require('../../../pages/prospects/salesnav');
const client = require('../../../components/prospects/salesnav/extensionSessionRevokeClient');
/* eslint-enable @typescript-eslint/no-var-requires */

const A = '11111111-2222-4333-8444-555555555555';
const B = '22222222-2222-4333-8444-555555555555';
const BOB = 'bbbbbbbb-2222-4333-8444-555555555555';
const TS = '2026-12-03T10:15:00.000Z';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'v1', textSha256: 'a'.repeat(64), text: 'NOTICE', status: 'final' };
const setup = (gate: { allowed: boolean; reason: string }, over: Record<string, unknown> = {}) =>
  ({ transport: 'extension', ack: ACK, acked: true, gate, bound: false, ...over });
const LEGAL_STOP = { allowed: false, reason: 'legal_not_cleared' };
const OPEN = { allowed: true, reason: 'cleared' };
const revokeCalls = () => mockApiFetch.mock.calls.filter(([u]) => u === '/api/extension-sessions/revoke');

let posted: unknown[] = [];
beforeEach(() => {
  mockApiFetch.mockReset();
  posted = [];
  jest.spyOn(window, 'postMessage').mockImplementation(((m: unknown) => { posted.push(m); }) as never);
});
afterEach(() => { (window.postMessage as any).mockRestore?.(); });

function serve(setupBody: unknown, revoke: unknown = json(200, { success: true, scope: 'self', revoked_before: TS })) {
  mockApiFetch.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/salesnav/setup')) return json(200, setupBody);
    if (url.startsWith('/api/company/users')) return json(200, { users: [] });
    if (url === '/api/extension-sessions/revoke') return typeof revoke === 'function' ? (revoke as () => unknown)() : revoke;
    throw new Error(`unexpected ${url}`);
  });
}

describe('F-1 (UAT-23/24): the operational page carries NO revoke control in any gate state (they live on the settings page)', () => {
  it.each([
    ['open gate', OPEN],
    ['gate closed for another reason', { allowed: false, reason: 'tenant_flag_off' }],
    ['legal stop', LEGAL_STOP],
  ])('%s: no revoke control, no Extension sessions section, no readiness-panel revocation row; the settings link is there', async (_n, gate) => {
    serve(setup(gate));
    render(<SalesNavExtract companyId={A} isCompanyAdmin />);
    await screen.findByTestId('request-form');
    expect(screen.getByTestId('sn-settings-link')).toHaveAttribute('href', '/settings/integrations/sales-navigator');
    expect(screen.queryByTestId('revoke-self')).toBeNull();
    expect(screen.queryByTestId('revoke-admin')).toBeNull();
    expect(screen.queryByTestId('extension-sessions')).toBeNull();
    expect(screen.queryByTestId('readiness-revocation')).toBeNull();
    expect(revokeCalls()).toHaveLength(0);
    if (gate.allowed) expect(screen.getByTestId('pair-extension')).toBeInTheDocument();   // control: the open-gate layout is intact
  });
});

describe('F-2: a product-specific revoke names the product-less sessions it also ends', () => {
  const open = async (product: string) => {
    serve(setup(OPEN));
    render(<Controls companyId={A} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId(`revoke-product-${product}`));
    fireEvent.click(screen.getByTestId('revoke-self'));
    return screen.findByRole('dialog');
  };
  it('Sales Navigator only', async () => {
    expect(await open('salesnav')).toHaveTextContent(
      'It also signs out any older extension session that was paired without a product (an older or combined Omnivyra extension), even one being used for LinkedIn Engagement, and blocks pairing it again for 60 seconds.');
  });
  it('LinkedIn Engagement only', async () => {
    expect(await open('linkedin_engagement')).toHaveTextContent(
      'It also signs out any older extension session that was paired without a product (an older or combined Omnivyra extension), even one being used for Sales Navigator, and blocks pairing it again for 60 seconds.');
  });
  it('CONTROL both products: no legacy sentence (everything is already named)', async () => {
    expect(await open('both')).not.toHaveTextContent('paired without a product');
  });
});

describe('F-3: success needs success === true', () => {
  it('200 {success:false, revoked_before} is unknown, never success', async () => {
    serve(setup(OPEN), json(200, { success: false, revoked_before: TS }));
    render(<Controls companyId={A} isCompanyAdmin={false} />);
    fireEvent.click(screen.getByTestId('revoke-self'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByTestId('revoke-confirm'));
    const r = await screen.findByTestId('revoke-result');
    expect(r).toHaveAttribute('role', 'alert');
    expect(r).toHaveTextContent('state is unknown');
    expect(r).not.toHaveTextContent(/Done\.|were revoked/);
  });
});

describe('F-4: a revoke in flight across a company switch', () => {
  const companies = [{ company_id: A, name: 'Acme' }, { company_id: B, name: 'Beta' }];
  const REVOKED = json(200, { success: true, scope: 'self', revoked_before: TS });
  // the settings page's composition: the carry-over OUTSIDE the per-company key, the controls inside it
  const Harness = ({ companyId }: { companyId: string }) => (
    <>
      <RevokeResultCarryOver companies={companies} />
      <Controls key={companyId} companyId={companyId} isCompanyAdmin={false} />
    </>
  );
  async function startThenMaybeSwitch(switchCompany: boolean, answer: unknown = REVOKED) {
    let release: (v: unknown) => void = () => {};
    serve(setup(OPEN), () => new Promise((r) => { release = r; }));
    const view = render(<Harness companyId={A} />);
    fireEvent.click(await screen.findByTestId('revoke-self'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByTestId('revoke-confirm'));
    await waitFor(() => expect(revokeCalls()).toHaveLength(1));
    if (switchCompany) {
      view.rerender(<Harness companyId={B} />);
      await screen.findByTestId('revoke-self');                          // B's controls are mounted
    }
    await act(async () => { release(answer); });
  }
  it("the result is shown labelled with the ORIGINAL company, and B's controls show no result", async () => {
    await startThenMaybeSwitch(true);
    const note = await screen.findByTestId('revoke-carried');
    expect(note).toHaveTextContent('Revocation for Acme:');
    expect(note).toHaveTextContent('Done. Your Sales Navigator and LinkedIn Engagement extension sessions in this company were revoked.');
    expect(note).not.toHaveTextContent('Beta');
    expect(screen.queryByTestId('revoke-result')).toBeNull();
    expect(note).not.toHaveTextContent('safe to repeat');                 // control for the unknown case below
    fireEvent.click(within(note).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('revoke-carried')).toBeNull();
  });
  it('G delta-1: a carried UNKNOWN result says exactly how to retry, labelled with its company', async () => {
    await startThenMaybeSwitch(true, json(503, { error: 'Network unreachable' }));
    const note = await screen.findByTestId('revoke-carried');
    expect(note).toHaveAttribute('role', 'alert');
    expect(note).toHaveTextContent('Revocation for Acme:');
    expect(note).toHaveTextContent('state is unknown');
    expect(note).toHaveTextContent('To retry, select Acme again and repeat the revocation; it is safe to repeat.');
    expect(note).not.toHaveTextContent(/Done\./);
  });
  it('CONTROL a carried REFUSAL (403) has no retry instruction', async () => {
    await startThenMaybeSwitch(true, json(403, { error: 'Tenant access denied', code: 'NOT_A_MEMBER' }));
    const note = await screen.findByTestId('revoke-carried');
    expect(note).toHaveTextContent('Nothing was revoked.');
    expect(note).not.toHaveTextContent('safe to repeat');
  });
  it('CONTROL no switch: the result is shown in the controls, nothing is carried', async () => {
    await startThenMaybeSwitch(false);
    expect(await screen.findByTestId('revoke-result')).toHaveTextContent('Done.');
    expect(screen.queryByTestId('revoke-carried')).toBeNull();
  });
});

// G delta-1 F5-a: the role SET equals the server's, but a legacy platform super-admin session gets a SYNTHETIC
// SUPER_ADMIN for every company (company-profile mode=list legacy branch; CompanyContext user.userId
// 'legacy_super_admin'). The server refuses that session (BRIDGE_NOT_TENANT), so its admin controls are hidden.
// On the normal path the CLIENT's normalizeCompanyRole (CompanyContext.tsx:86-93) rewrites SUPER_ADMIN (and ADMIN) to
// COMPANY_ADMIN - the server's company-profile list only rewrites ADMIN - so the "real member whose role is
// SUPER_ADMIN" control below is a unit-level control of canSeeRevokeAdminControls, not a path the context produces.
describe("F-5: the admin controls follow the server's role set (a synthetic legacy super-admin role excluded)", () => {
  it('REVOKE_ADMIN_ROLES equals ADMIN_ROLES in pages/api/extension-sessions/revoke.ts', () => {
    const src = readFileSync(path.join(__dirname, '../../../pages/api/extension-sessions/revoke.ts'), 'utf8');
    const m = src.match(/const ADMIN_ROLES = \[([^\]]*)\] as const;/);
    expect(m).not.toBeNull();
    const server = (m![1].match(/'([A-Z_]+)'/g) ?? []).map((s) => s.slice(1, -1));
    expect(server.length).toBeGreaterThan(0);
    expect([...client.REVOKE_ADMIN_ROLES].sort()).toEqual([...server].sort());
  });
  it.each(['COMPANY_ADMIN', 'ADMIN', 'SUPER_ADMIN'])('%s is an admin', (r) => expect(client.isRevokeAdminRole(r)).toBe(true));
  it.each(['CONTENT_CREATOR', 'VIEW_ONLY', 'admin', '', null, undefined])('CONTROL %p is not', (r) => expect(client.isRevokeAdminRole(r)).toBe(false));
  it.each([
    ['ADMIN', { userRole: 'ADMIN', isAdmin: false }],
    ['CONTENT_CREATOR', { userRole: 'CONTENT_CREATOR', isAdmin: false }],
    ['legacy platform super-admin', { userRole: 'SUPER_ADMIN', isAdmin: true, user: { userId: 'legacy_super_admin' } }],
    ['a real SUPER_ADMIN member', { userRole: 'SUPER_ADMIN', isAdmin: true, user: { userId: 'aaaaaaaa-2222-4333-8444-555555555555' } }],
  ])('operational page (UAT-23/24): %s sees no revoke control - admin or not, they are on the settings page', async (_n, ctx) => {
    serve(setup(OPEN));
    mockCompany = { selectedCompanyId: A, companies: [], ...ctx };
    render(<SalesNavPage />);
    await screen.findByTestId('request-form');
    expect(screen.queryByTestId('revoke-self')).toBeNull();
    expect(screen.queryByTestId('revoke-admin')).toBeNull();
  });
  it.each([
    [{ userRole: 'SUPER_ADMIN', userId: 'legacy_super_admin' }, false],
    [{ userRole: 'SUPER_ADMIN', userId: 'u-1' }, true],
    [{ userRole: 'ADMIN', userId: null }, true],
    [{ userRole: 'CONTENT_ARCHITECT', userId: 'content_architect' }, false],
  ])('canSeeRevokeAdminControls(%p) = %p', (who, expected) => {
    expect(client.canSeeRevokeAdminControls(who)).toBe(expected);
  });
});

describe('F-6: only active members can be picked', () => {
  it('invited and removed members are not listed; active ones are', async () => {
    mockApiFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/company/users')) {
        return json(200, { users: [
          { user_id: BOB, email: 'bob@example.com', name: 'Bob', status: 'active' },
          { user_id: 'cccccccc-2222-4333-8444-555555555555', email: 'inv@example.com', name: 'Invited', status: 'invited' },
          { user_id: 'dddddddd-2222-4333-8444-555555555555', email: 'gone@example.com', name: 'Gone', status: 'removed' },
        ] });
      }
      throw new Error(url);
    });
    render(<Controls companyId={A} isCompanyAdmin />);
    const select = await screen.findByTestId('revoke-user-select');
    expect(within(select).getByText('Bob (bob@example.com)')).toBeInTheDocument();   // control
    expect(within(select).queryByText(/Invited/)).toBeNull();
    expect(within(select).queryByText(/Gone/)).toBeNull();
  });
  it("G delta-1: a missing or empty status is ACTIVE (the server's `row.status || 'active'`)", async () => {
    mockApiFetch.mockImplementation(async () => json(200, { users: [
      { user_id: BOB, email: 'bob@example.com', name: 'Bob' },
      { user_id: 'eeeeeeee-2222-4333-8444-555555555555', email: 'eve@example.com', name: 'Eve', status: '' },
      { user_id: 'ffffffff-2222-4333-8444-555555555555', email: 'nul@example.com', name: 'Nul', status: null },
      { user_id: 'cccccccc-2222-4333-8444-555555555555', email: 'inv@example.com', name: 'Invited', status: 'invited' },
    ] }));
    render(<Controls companyId={A} isCompanyAdmin />);
    const select = await screen.findByTestId('revoke-user-select');
    expect(within(select).getByText('Bob (bob@example.com)')).toBeInTheDocument();
    expect(within(select).getByText('Eve (eve@example.com)')).toBeInTheDocument();
    expect(within(select).getByText('Nul (nul@example.com)')).toBeInTheDocument();
    expect(within(select).queryByText(/Invited/)).toBeNull();                  // control
  });
  it('no active members: says so (a successful read), not an error', async () => {
    mockApiFetch.mockImplementation(async () => json(200, { users: [{ user_id: BOB, name: 'Bob', status: 'invited' }] }));
    render(<Controls companyId={A} isCompanyAdmin />);
    expect(await screen.findByText('This company has no active members to choose from.')).toBeInTheDocument();
  });
});

describe('F-7: revoked_before in local time with the zone', () => {
  it('formats to local time and names the zone; an invalid value is shown as given', () => {
    const f = client.formatRevokedBefore(TS);
    expect(f).not.toBe(TS);
    expect(f).toMatch(/\d{1,2}:\d{2}:\d{2}/);
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date(TS)).find((p) => p.type === 'timeZoneName')!.value;
    expect(f).toContain(zone);
    expect(client.formatRevokedBefore('not a date')).toBe('not a date');
  });
});
