/**
 * @jest-environment jsdom
 *
 * Follow-up 2026-12-06 (Agent C): the pins that left the operational page (/prospects/salesnav), re-hosted on the
 * settings page /settings/integrations/sales-navigator - with the REAL bridge pairing, the REAL revoke controls and
 * the REAL route. Only the server (apiFetch / fetch), the window messages and Agent B's accounts panel are faked.
 *
 *   UAT-17 pairing (from salesNavPairExtension, d5PairingRevocationRefusal "SalesNavExtract" surface,
 *     controlTowerExtractPage needs-action pair): a claim code ADDRESSED to salesnav; only the salesnav reply counts;
 *     a refusal says so in its own words (revoked -> cooldown, user invalid, no code -> the existing message); a
 *     success re-reads /setup and the extension state; pairing starts nothing (no /runs, /extractions, /bind, /ack).
 *   The LinkedIn notice (from salesNavExtractPage, r30, r31, snCompleteWorkflowPage): accepted in the Customer
 *     agreement section with the SHOWN version + hash; never offered under the legal stop; acked===null is "couldn't
 *     check"; a stale text says so.
 *   G F-1 (from d5RevokeReviewFindings): revoke reachable, once, in every gate state.
 *   G delta-1 D2 / delta-2 (from controlTowerExtractPage): the revoke controls hold only allowlisted controls; the
 *     admin "Person" picker only for an admin.
 *   G F-4 (from d5RevokeReviewFindings): RevokeResultCarryOver OUTSIDE the per-company key, on the route.
 *   G F-5 (from d5RevokeReviewFindings): the admin controls follow canSeeRevokeAdminControls, on the route.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
jest.mock('@/components/prospects/salesnav/accounts/SalesNavAccountsPanel', () => ({
  __esModule: true, default: () => <section data-testid="salesnav-accounts-panel" />,
}));
let mockCompany: Record<string, unknown> = {};
jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => mockCompany }));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => React.createElement('a', { href, ...rest }, children),
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const { default: SalesNavIntegrationSettings } = require('../../../components/prospects/salesnav/settings/SalesNavIntegrationSettings');
const { default: SettingsRoute } = require('../../../pages/settings/integrations/sales-navigator');
/* eslint-enable @typescript-eslint/no-var-requires */

const A = '11111111-2222-4333-8444-555555555555';
const B = '22222222-2222-4333-8444-555555555555';
const BOB = 'bbbbbbbb-2222-4333-8444-555555555555';
const USER = 'cccccccc-0000-4000-8000-00000000000c';
const TS = '2026-12-03T10:15:00.000Z';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'n-1', textSha256: 'a'.repeat(64), text: 'LinkedIn may restrict accounts. Exact notice text.', status: 'final' };
const STOP_READINESS = {
  providerAuthorisation: { extension: false, playwright: false },
  customerAgreement: { notice: { wordingStatus: 'placeholder', accepted: false }, providerAgreement: 'draft' },
  engines: { chrome: { status: 'unavailable', reasons: ['legal_not_cleared'] }, playwright: { status: 'unavailable', reasons: ['legal_not_cleared'] } },
};
const setup = (gate: { allowed: boolean; reason: string }, over: Record<string, unknown> = {}) =>
  ({ transport: 'extension', ack: ACK, acked: true, gate, bound: false, readiness: STOP_READINESS, ...over });
const OPEN = { allowed: true, reason: 'cleared' };
const LEGAL_STOP = { allowed: false, reason: 'legal_not_cleared' };
const notSignedIn = { detected: true, readable: true, version: '1.0.7', runtimeId: 'r', auth: { isAuthenticated: false, orgId: null, userId: null }, signedOut: null };

/** Route by "METHOD /path"; values are a response or a function of (url, init). Anything else 404. */
function serve(routes: Record<string, unknown>) {
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const r = routes[`${init?.method ?? 'GET'} ${String(url).split('?')[0]}`];
    if (typeof r === 'function') return (r as (u: string, i: unknown) => unknown)(url, init);
    return r ?? json(404, { error: 'Not found' });
  });
}
const calls = (prefix: string, method = 'GET') => mockApiFetch.mock.calls.filter(([u, i]) => String(u).startsWith(prefix) && ((i as { method?: string } | undefined)?.method ?? 'GET') === method);
const forbidden = () => mockApiFetch.mock.calls.map(([u]) => String(u)).filter((u) => /\/api\/salesnav\/(runs|extractions|bind|ack)/.test(u));

let posted: any[] = [];
beforeEach(() => {
  mockApiFetch.mockReset();
  posted = [];
  (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { claim_code: 'CLAIM-1' } }) }));
  jest.spyOn(window, 'postMessage').mockImplementation(((m: any) => { posted.push(m); }) as never);
  try { window.sessionStorage.clear(); } catch { /* none */ }
});
afterEach(() => { (window.postMessage as any).mockRestore?.(); });
const reply = (data: unknown) => act(async () => { window.dispatchEvent(new MessageEvent('message', { data, source: window })); });
const claims = () => posted.filter((m) => m?.type === 'OMNIVYRA_CLAIM_CODE');

function renderSettings(over: Record<string, unknown> = {}) {
  // G B-1: the company-agreement Accept follows its OWN flag (Company Admin only); by default it mirrors isCompanyAdmin
  const accept = { canAcceptCompanyAgreements: over.isCompanyAdmin === true };
  return render(<SalesNavIntegrationSettings companyId={A} companyName="Acme" isCompanyAdmin={false} currentUserId={USER} retryDelaysMs={[]} {...accept} {...over} />);
}

// -- UAT-17: the ONE sign-in (pairing pins) ------------------------------------------------------------------------

describe('UAT-17: pairing from the settings page\'s one sign-in (Browser extension section)', () => {
  async function signIn(gate = OPEN) {
    const probe = jest.fn(async () => notSignedIn);
    serve({ 'GET /api/salesnav/setup': json(200, setup(gate)) });
    renderSettings({ probe });
    const section = screen.getByTestId('sn-settings-extension');
    fireEvent.click(await within(section).findByTestId('readiness-pair'));
    await waitFor(() => expect(claims()).toHaveLength(1));
    return { probe, section };
  }
  it('posts a claim code ADDRESSED to salesnav; combined / engagement replies are ignored; the salesnav reply signs in; NO run is started', async () => {
    await signIn();
    expect(claims()[0]).toEqual({ type: 'OMNIVYRA_CLAIM_CODE', product: 'salesnav', data: { claim_code: 'CLAIM-1' } });
    expect((global as any).fetch).toHaveBeenCalledWith('/api/extension/bootstrap', expect.objectContaining({ method: 'POST', body: JSON.stringify({ organization_id: A }) }));
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'combined', data: { success: true } });
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'linkedin_engagement', data: { success: true } });
    expect(screen.queryByTestId('readiness-pair-note')).toBeNull();            // still waiting for THE salesnav reply
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: { success: true } });
    expect(await screen.findByTestId('readiness-pair-note')).toHaveTextContent('Sales Navigator extension is signed in');
    expect(forbidden()).toEqual([]);
  });
  it('a success RE-READS /setup and the extension state (the old page re-read setup after pairing)', async () => {
    const { probe } = await signIn();
    const probesBefore = probe.mock.calls.length;
    expect(calls('/api/salesnav/setup')).toHaveLength(1);
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: { success: true } });
    await waitFor(() => expect(calls('/api/salesnav/setup')).toHaveLength(2));
    expect(probe.mock.calls.length).toBeGreaterThan(probesBefore);
  });
  it('a refused redemption (no code) keeps the existing message (alert); /setup is NOT re-read; nothing is started', async () => {
    await signIn();
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: { success: false } });
    const note = await screen.findByTestId('readiness-pair-note');
    expect(note).toHaveAttribute('role', 'alert');
    expect(note).toHaveTextContent("The Sales Navigator extension couldn't sign in. Please try again.");
    expect(calls('/api/salesnav/setup')).toHaveLength(1);
    expect(forbidden()).toEqual([]);
  });
  it.each([
    ['PAIRING_RECENTLY_REVOKED with 30 seconds -> the cooldown', { success: false, code: 'PAIRING_RECENTLY_REVOKED', retryable: true, retryAfterSeconds: 30, message: 'x' }, 'Extension access was just revoked. Wait 30 seconds, then connect again.'],
    ['PAIRING_USER_INVALID', { success: false, code: 'PAIRING_USER_INVALID', message: 'x' }, "This Omnivyra account can't pair an extension. Sign in as an active member of this company."],
    ['SESSION_REVOCATION_LOOKUP_ERROR', { success: false, code: 'SESSION_REVOCATION_LOOKUP_ERROR', message: 'x' }, "Omnivyra couldn't check this extension's access just now. Try again in a moment."],
  ])('D5 item 3 through the real bridge: %s', async (_n, data, text) => {
    await signIn();
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data });
    const note = await screen.findByTestId('readiness-pair-note');
    expect(note).toHaveAttribute('role', 'alert');
    expect(note).toHaveTextContent(text);
    expect(note).not.toHaveTextContent("couldn't sign in. Please try again.");
  });
  it('under the LEGAL stop the settings sign-in is still offered (Omnivyra\'s own infrastructure) and nothing is redeemed unasked', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, setup(LEGAL_STOP, { acked: false })) });
    renderSettings({ probe: async () => notSignedIn });
    expect(await within(screen.getByTestId('sn-settings-extension')).findByTestId('readiness-pair')).toBeInTheDocument();
    expect(claims()).toHaveLength(0);
    expect(forbidden()).toEqual([]);
  });
});

// -- the LinkedIn notice (moved from the operational page) -----------------------------------------------------------

describe('the LinkedIn notice is acknowledged in the Customer agreement section (#sn-customer-agreement)', () => {
  it('shows the EXACT text; Accept needs the checkbox; records the SHOWN version + hash; then re-reads /setup', async () => {
    let acked = false;
    serve({
      'GET /api/salesnav/setup': () => json(200, setup({ allowed: false, reason: 'ack_missing' }, { acked })),
      'POST /api/salesnav/ack': () => { acked = true; return json(200, {}); },
    });
    renderSettings({ probe: async () => notSignedIn, isCompanyAdmin: true });
    const section = screen.getByTestId('sn-settings-agreement');
    expect(section).toHaveAttribute('id', 'sn-customer-agreement');
    expect(await within(section).findByTestId('ack-text')).toHaveTextContent(ACK.text);
    const accept = within(section).getByRole('button', { name: 'Accept' });
    expect(accept).toBeDisabled();
    fireEvent.click(within(section).getByRole('checkbox'));
    fireEvent.click(accept);
    await waitFor(() => expect(calls('/api/salesnav/ack', 'POST')).toHaveLength(1));
    const [url, init] = calls('/api/salesnav/ack', 'POST')[0];
    expect(url).toBe(`/api/salesnav/ack?companyId=${A}`);
    expect(JSON.parse((init as { body: string }).body)).toEqual({ transport: 'extension', shownVersion: ACK.version, shownTextSha256: ACK.textSha256 });
    await waitFor(() => expect(calls('/api/salesnav/setup').length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.queryByTestId('ack-panel')).toBeNull());       // accepted -> no longer offered
  });
  it('SN B1: a NON-admin sees the notice and "Your Company Admin completes this step" - never the checkbox or Accept', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, setup({ allowed: false, reason: 'ack_missing' }, { acked: false })) });
    renderSettings({ probe: async () => notSignedIn, isCompanyAdmin: false });
    const panel = await screen.findByTestId('ack-panel');
    // the scenario EXISTS: the notice is offered (not accepted, legal open) and its text is shown
    expect(within(panel).getByTestId('ack-text')).toHaveTextContent(ACK.text);
    expect(within(panel).getByTestId('ack-admin-only')).toHaveTextContent('Your Company Admin completes this step.');
    expect(within(panel).queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(within(panel).queryByRole('checkbox')).toBeNull();
    expect(calls('/api/salesnav/ack', 'POST')).toHaveLength(0);
  });
  it('G B-1 RED-FIRST: a viewer who sees admin controls (e.g. a platform Super Admin) but is NOT a Company Admin is never offered Accept', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, setup({ allowed: false, reason: 'ack_missing' }, { acked: false })) });
    renderSettings({ probe: async () => notSignedIn, isCompanyAdmin: true, canAcceptCompanyAgreements: false });
    const panel = await screen.findByTestId('ack-panel');
    expect(within(panel).getByTestId('ack-text')).toHaveTextContent(ACK.text);          // the scenario exists: offered
    expect(within(panel).getByTestId('ack-admin-only')).toHaveTextContent('Your Company Admin completes this step.');
    expect(within(panel).queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(within(panel).queryByRole('checkbox')).toBeNull();
  });
  it('acceptance unreadable ->"couldn\'t check", NO Accept (never "not accepted")', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, setup(OPEN, { acked: null })) });
    renderSettings({ probe: async () => notSignedIn });
    const panel = await screen.findByTestId('ack-panel');
    expect(panel).toHaveTextContent("We couldn't check whether you've already accepted this notice");
    expect(within(panel).queryByRole('button', { name: 'Accept' })).toBeNull();
  });
  it('a text that changed while being read says so', async () => {
    serve({
      'GET /api/salesnav/setup': json(200, setup({ allowed: false, reason: 'ack_missing' }, { acked: false })),
      'POST /api/salesnav/ack': json(409, { error: 'ACK_TEXT_STALE' }),
    });
    renderSettings({ probe: async () => notSignedIn, isCompanyAdmin: true });
    const panel = await screen.findByTestId('ack-panel');
    fireEvent.click(within(panel).getByRole('checkbox'));
    fireEvent.click(within(panel).getByRole('button', { name: 'Accept' }));
    expect(await screen.findByText('The notice changed while you were reading it. Please read the new text.')).toBeInTheDocument();
  });
  it.each([['not accepted', false], ['accepted', true], ['unreadable', null]])('under the LEGAL stop (%s) the notice is never offered', async (_n, acked) => {
    serve({ 'GET /api/salesnav/setup': json(200, setup(LEGAL_STOP, { acked })) });
    renderSettings({ probe: async () => notSignedIn });
    await waitFor(() => expect(calls('/api/salesnav/setup')).toHaveLength(1));
    await screen.findByTestId('sn-settings-agreement');
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('ack-panel')).toBeNull();
    expect(screen.queryByTestId('ack-text')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  });
  it('CONTROL: already accepted -> nothing offered', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, setup(OPEN, { acked: true })) });
    renderSettings({ probe: async () => notSignedIn });
    await waitFor(() => expect(calls('/api/salesnav/setup')).toHaveLength(1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('ack-panel')).toBeNull();
  });
});

// -- G F-1: revoke reachable in every gate state ---------------------------------------------------------------------

const revokeCalls = () => mockApiFetch.mock.calls.filter(([u]) => u === '/api/extension-sessions/revoke');

describe('G F-1 (re-hosted): the revoke controls are reachable, once, in every gate state', () => {
  it.each([['open gate', OPEN], ['gate closed for another reason', { allowed: false, reason: 'tenant_flag_off' }], ['legal stop', LEGAL_STOP]])(
    '%s: one "Sign out my extension sessions", inside the Browser extension section', async (_n, gate) => {
      serve({ 'GET /api/salesnav/setup': json(200, setup(gate)) });
      renderSettings({ probe: async () => notSignedIn });
      const section = screen.getByTestId('sn-settings-extension');
      expect(await within(section).findByTestId('revoke-self')).toBeInTheDocument();
      expect(screen.getAllByTestId('revoke-self')).toHaveLength(1);
    },
  );
});

// -- G delta-1 D2 / delta-2: the revoke controls' allowlist ----------------------------------------------------------

describe('G delta-1 D2 / delta-2 (re-hosted): the revoke controls hold only allowlisted controls', () => {
  const SESSION_BUTTONS = new Set([
    'Sign out my extension sessions', "Revoke a user's extension sessions", 'Revoke all extension sessions in this company',
    'Confirm', 'Cancel', 'Try again', 'Retry',
  ]);
  const INTERACTIVE = 'button, input, select, textarea, a[href], [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="textbox"], [role="slider"], [role="tab"], [role="menuitem"], [tabindex], [contenteditable="true"]';
  function assertAllowlist(admin: boolean) {
    const box = screen.getByTestId('revoke-controls');
    for (const el of Array.from(box.querySelectorAll<HTMLElement>(INTERACTIVE))) {
      const tag = el.tagName.toLowerCase();
      const type = (el as HTMLInputElement).type;
      if (tag === 'button') {
        expect(el.getAttribute('role')).toBeNull();
        expect(el.hasAttribute('aria-pressed')).toBe(false);
        expect(SESSION_BUTTONS.has((el.textContent ?? '').trim())).toBe(true);
      } else if (tag === 'input' && type === 'radio') {
        expect(['both', 'salesnav', 'linkedin_engagement']).toContain((el as HTMLInputElement).value);
        expect((el as HTMLInputElement).name).toBe(`revoke-product-${A}`);
        expect(el.closest('fieldset')?.querySelector('legend')?.textContent).toBe('Which extension');
      } else if (tag === 'select') {
        expect(admin).toBe(true);
        expect(el.getAttribute('aria-label')).toBe('Person');
      } else {
        throw new Error(`unexpected interactive element in the revoke controls: <${tag}${type ? ` type=${type}` : ''}>`);
      }
    }
    expect(within(box).queryAllByRole('checkbox')).toHaveLength(0);
    expect(within(box).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(box).queryAllByRole('switch')).toHaveLength(0);
  }
  it.each([false, true])('admin=%p: only the expected buttons, 3 product radios, the "Person" picker only for an admin - also with the dialog open', async (admin) => {
    serve({
      'GET /api/salesnav/setup': json(200, setup(OPEN)),
      'GET /api/company/users': json(200, { users: [{ user_id: BOB, name: 'Bob', email: 'bob@example.com', status: 'active' }] }),
    });
    renderSettings({ probe: async () => notSignedIn, isCompanyAdmin: admin });
    const box = await screen.findByTestId('revoke-controls');
    if (admin) await within(box).findByRole('combobox', { name: 'Person' });
    else expect(within(box).queryAllByRole('combobox')).toHaveLength(0);
    const names = within(box).getAllByRole('button').map((b) => b.textContent?.trim()).sort();
    expect(names).toEqual((admin
      ? ['Sign out my extension sessions', "Revoke a user's extension sessions", 'Revoke all extension sessions in this company']
      : ['Sign out my extension sessions']).sort());
    expect(within(box).getAllByRole('radio')).toHaveLength(3);
    assertAllowlist(admin);
    fireEvent.click(within(box).getByRole('button', { name: 'Sign out my extension sessions' }));
    await within(box).findByRole('dialog');
    expect(within(box).getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
    assertAllowlist(admin);
  });
});

// -- G F-4: the carry-over on the ROUTE (outside the per-company key) ------------------------------------------------

describe('G F-4 (re-hosted on the route): a revoke in flight across a company switch', () => {
  const companies = [{ company_id: A, name: 'Acme' }, { company_id: B, name: 'Beta' }];
  const REVOKED = json(200, { success: true, scope: 'self', revoked_before: TS });
  async function startThenMaybeSwitch(switchCompany: boolean, answer: unknown = REVOKED) {
    let release: (v: unknown) => void = () => {};
    serve({
      'GET /api/salesnav/setup': json(200, setup(OPEN)),
      'POST /api/extension-sessions/revoke': () => new Promise((r) => { release = r; }),
    });
    mockCompany = { selectedCompanyId: A, companies, userRole: 'CONTENT_CREATOR', isAdmin: false, user: { userId: USER, userIdSource: 'server' } };
    const view = render(<SettingsRoute />);
    fireEvent.click(await screen.findByTestId('revoke-self'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByTestId('revoke-confirm'));
    await waitFor(() => expect(revokeCalls()).toHaveLength(1));
    if (switchCompany) {
      mockCompany = { ...mockCompany, selectedCompanyId: B };
      view.rerender(<SettingsRoute />);
      await screen.findByTestId('revoke-self');                          // B's controls are mounted
    }
    await act(async () => { release(answer); });
  }
  it("the result is shown labelled with the ORIGINAL company, and B's controls show no result", async () => {
    await startThenMaybeSwitch(true);
    const note = await screen.findByTestId('revoke-carried');
    expect(note).toHaveTextContent('Revocation for Acme:');
    // G review F4: the exact sentence, with the PRODUCT revoked (the settings page opens on Sales Navigator, #504)
    expect(note).toHaveTextContent('Done. Your Sales Navigator extension sessions in this company were revoked.');
    expect(JSON.parse((revokeCalls()[0][1] as { body: string }).body)).toEqual({ organization_id: A, scope: 'self', product: 'salesnav' });
    expect(note).not.toHaveTextContent('Beta');
    expect(screen.queryByTestId('revoke-result')).toBeNull();
    expect(note).not.toHaveTextContent('safe to repeat');
    fireEvent.click(within(note).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('revoke-carried')).toBeNull();
  });
  it('G delta-1: a carried UNKNOWN result says exactly how to retry, labelled with its company', async () => {
    await startThenMaybeSwitch(true, json(503, { error: 'Network unreachable' }));
    const note = await screen.findByTestId('revoke-carried');
    expect(note).toHaveAttribute('role', 'alert');
    expect(note).toHaveTextContent('Revocation for Acme:');
    expect(note).toHaveTextContent('state is unknown');                     // G review F4: restored
    expect(note).toHaveTextContent('To retry, select Acme again and repeat the revocation; it is safe to repeat.');
    expect(note).not.toHaveTextContent(/Done\./);                          // G review F4: restored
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

// -- G F-5: the admin controls follow canSeeRevokeAdminControls, on the route ----------------------------------------

describe('G F-5 (re-hosted on the route): the admin revoke controls follow the server\'s role set', () => {
  it.each([
    ['ADMIN (isAdmin false in the context): shown', { userRole: 'ADMIN', isAdmin: false }, true],
    ['CONTROL CONTENT_CREATOR: hidden', { userRole: 'CONTENT_CREATOR', isAdmin: false }, false],
    ['legacy platform super-admin (synthetic SUPER_ADMIN): hidden', { userRole: 'SUPER_ADMIN', isAdmin: true, user: { userId: 'legacy_super_admin' } }, false],
    ['CONTROL a real member whose role is SUPER_ADMIN: shown', { userRole: 'SUPER_ADMIN', isAdmin: true, user: { userId: 'aaaaaaaa-2222-4333-8444-555555555555' } }, true],
  ])('%s', async (_n, ctx, shown) => {
    serve({ 'GET /api/salesnav/setup': json(200, setup(OPEN)), 'GET /api/company/users': json(200, { users: [] }) });
    mockCompany = { selectedCompanyId: A, companies: [], ...ctx };
    render(<SettingsRoute />);
    await screen.findByTestId('revoke-self');
    expect(!!screen.queryByTestId('revoke-admin')).toBe(shown);
  });
});

// -- G review F4: only a SERVER-CONFIRMED revoke re-reads the extension state --------------------------------------

describe('G review F4: a revoke whose outcome is not confirmed never triggers a background re-read', () => {
  async function revokeWith(answer: () => unknown) {
    const probe = jest.fn(async () => notSignedIn);
    serve({ 'GET /api/salesnav/setup': json(200, setup(OPEN)), 'POST /api/extension-sessions/revoke': answer });
    renderSettings({ probe });
    const box = await screen.findByTestId('revoke-controls');
    await waitFor(() => expect(probe).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    const before = { probes: probe.mock.calls.length, setups: calls('/api/salesnav/setup').length };
    fireEvent.click(within(box).getByRole('button', { name: 'Sign out my extension sessions' }));
    fireEvent.click(within(await within(box).findByRole('dialog')).getByTestId('revoke-confirm'));
    await waitFor(() => expect(revokeCalls()).toHaveLength(1));
    const result = await within(box).findByTestId('revoke-result');
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    return { probe, before, result };
  }
  it('a 503 -> "state is unknown", and NO re-read of the extension state or /setup', async () => {
    const { probe, before, result } = await revokeWith(() => json(503, { error: 'Service unavailable' }));
    expect(result).toHaveTextContent('state is unknown');
    expect(result).not.toHaveTextContent(/Done\./);
    expect(probe.mock.calls.length).toBe(before.probes);
    expect(calls('/api/salesnav/setup')).toHaveLength(before.setups);
  });
  it('a lost response (the request throws) -> "state is unknown", and NO re-read of the extension state or /setup', async () => {
    const { probe, before, result } = await revokeWith(() => { throw new TypeError('Failed to fetch'); });
    expect(result).toHaveTextContent('state is unknown');
    expect(result).not.toHaveTextContent(/Done\./);
    expect(probe.mock.calls.length).toBe(before.probes);
    expect(calls('/api/salesnav/setup')).toHaveLength(before.setups);
  });
  it('CONTROL: a server-confirmed revoke DOES re-read the extension state (the observation is not vacuous)', async () => {
    const { probe, before, result } = await revokeWith(() => json(200, { success: true, scope: 'self', revoked_before: TS }));
    expect(result).toHaveTextContent('Done. Your Sales Navigator extension sessions in this company were revoked.');
    await waitFor(() => expect(probe.mock.calls.length).toBeGreaterThan(before.probes));
  });
});
