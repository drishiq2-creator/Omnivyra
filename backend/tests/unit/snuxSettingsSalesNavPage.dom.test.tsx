/**
 * @jest-environment jsdom
 *
 * Owner UAT-15/-16/-17/-18/-23 (2026-12-06): the SEPARATE integration-management page
 * /settings/integrations/sales-navigator (pages/settings/integrations/sales-navigator.tsx ->
 * components/prospects/salesnav/settings/SalesNavIntegrationSettings.tsx).
 *
 * Real code: the page component, the onboarding checklist + steps, the readiness panel (extension section), the
 * agreement panel, the shared extension-auth hook. Faked: apiFetch (the server), the extension probe + pairing, the
 * revoke controls (a stub that reports a SERVER-CONFIRMED revoke through onRevoked), and Agent B's accounts panel.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));

const revokeProps: any[] = [];
jest.mock('@/components/prospects/salesnav/ExtensionSessionRevokeControls', () => ({
  __esModule: true,
  RevokeResultCarryOver: () => null,
  default: (p: any) => {
    revokeProps.push(p);
    return (
      <button type="button" data-testid="stub-revoke"
        onClick={() => p.onRevoked?.({ companyId: p.companyId, scope: 'self', product: 'salesnav' })}>revoke</button>
    );
  },
}));
const accountsProps: any[] = [];
jest.mock('@/components/prospects/salesnav/accounts/SalesNavAccountsPanel', () => ({
  __esModule: true, default: (p: any) => { accountsProps.push(p); return <section data-testid="salesnav-accounts-panel" />; },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavIntegrationSettings } = require('../../../components/prospects/salesnav/settings/SalesNavIntegrationSettings');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const USER_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const USER_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const SHA = 'd'.repeat(64);
const SN = 'salesnav:linkedin_sales_navigator';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const STOP_READINESS = {
  providerAuthorisation: { extension: false, playwright: false },
  customerAgreement: { acceptance: 'not_evaluated', providerAgreement: 'draft' },
  engines: {
    chrome: { status: 'unavailable', reasons: ['legal_not_cleared', 'governance_off'] },
    playwright: { status: 'unavailable', reasons: ['legal_not_cleared', 'browser_login_disabled'] },
  },
};
const stopSetup = { transport: 'extension', ack: { version: 'p0', textSha256: SHA, text: 'PLACEHOLDER', status: 'placeholder' }, acked: false, gate: { allowed: false, reason: 'legal_not_cleared' }, bound: false, readiness: STOP_READINESS };
const notSignedIn = { detected: true, readable: true, version: '1.0.7', runtimeId: 'r', auth: { isAuthenticated: false, orgId: null, userId: null }, signedOut: null };
const signedInAs = (userId: string) => ({ detected: true, readable: true, version: '1.0.7', runtimeId: 'r', auth: { isAuthenticated: true, orgId: COMPANY, userId }, signedOut: null });

const decision = (state: string) => ({
  allowed: state === 'current', state, agreementVersion: 'v1', acceptedVersion: state === 'required' ? null : 'v1',
  consentRecordId: null, acceptedAt: null, graceEndsAt: null, missingScopes: [],
});
const agreementsBody = (isCompanyAdmin: boolean, state = 'required') => ({
  readable: true,
  providers: [{
    key: SN, agreement: { agreementId: 'provider-salesnav', version: 'v1', status: 'approved', title: 'SN agreement', text: 'Terms.', textSha256: SHA, scopes: ['page_transfer'], placeholder: false },
    decision: decision(state),
  }],
  authorityDeclaration: { prefix: 'I confirm ', suffix: '.' }, viewer: { isCompanyAdmin },
});

function serve(given: Record<string, unknown>) {
  // G N-3 (brief §3): the page now also reads the Company Admin's unbound-member list; the served answer by default is
  // "none" (an unserved route would show that panel's "couldn't load" alert)
  const routes: Record<string, unknown> = { 'GET /api/salesnav/members/unbound': json(200, { members: [] }), ...given };
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    const r = routes[`${init?.method ?? 'GET'} ${url.split('?')[0]}`];
    if (typeof r === 'function') return (r as () => unknown)();
    return r ?? json(404, { error: 'Not found' });
  });
}
const step = (id: string) => screen.getByTestId(`onboarding-step-${id}`);
const stepStatus = (id: string) => step(id).getAttribute('data-status');

function renderPage(over: Record<string, unknown> = {}) {
  const props = {
    companyId: COMPANY, companyName: 'Acme Ltd', userName: 'Kim Admin', isCompanyAdmin: true, currentUserId: USER_B,
    retryDelaysMs: [], ...over,
  };
  return render(<SalesNavIntegrationSettings {...props} />);
}

beforeEach(() => {
  mockApiFetch.mockReset(); revokeProps.length = 0; accountsProps.length = 0;
  try { window.sessionStorage.clear(); } catch { /* none */ }
});

describe('sections, in the owner\'s order', () => {
  it('Company & you, Customer agreement, Browser extension, Accounts, Provider + execution, Outstanding prerequisites', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => notSignedIn });
    await waitFor(() => expect(stepStatus('membership')).toBe('complete'));
    const ids = Array.from(document.querySelectorAll('[data-sn-settings-section]')).map((n) => n.getAttribute('data-sn-settings-section'));
    expect(ids).toEqual(['company', 'agreement', 'extension', 'accounts', 'provider', 'outstanding']);
  });
  it('the accounts section is Agent B\'s panel, with companyId / isCompanyAdmin / currentUserId', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => notSignedIn, isCompanyAdmin: false });
    await waitFor(() => expect(screen.getByTestId('salesnav-accounts-panel')).toBeInTheDocument());
    // walk gap 5 (CT 2026-12-12, NAMED prop change): canAttestSeats = a Company Admin of THIS company (the seat route's rule)
    expect(accountsProps[accountsProps.length - 1]).toEqual({ companyId: COMPANY, isCompanyAdmin: false, canAttestSeats: false, currentUserId: USER_B });
  });
  it.each([
    ['a platform Super Admin (revoke controls, no company role)', { isCompanyAdmin: true, canAcceptCompanyAgreements: false }, false],
    ['the Company Admin of this company', { isCompanyAdmin: true, canAcceptCompanyAgreements: true }, true],
  ])('walk gap 5: %s -> canAttestSeats %s (the panel matches the seat route)', async (_n, roles, expected) => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => notSignedIn, ...roles });
    await waitFor(() => expect(screen.getByTestId('salesnav-accounts-panel')).toBeInTheDocument());
    expect(accountsProps[accountsProps.length - 1]).toEqual(expect.objectContaining({ isCompanyAdmin: true, canAttestSeats: expected }));
  });
});

describe('Company & you', () => {
  it('company name, your name, membership from the server, Company Admin authority from the SERVER answer', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup), 'GET /api/integration-governance/agreements': json(200, agreementsBody(false)) });
    renderPage({ probe: async () => notSignedIn, isCompanyAdmin: true });   // page role says admin, server says no
    const s = screen.getByTestId('sn-settings-company');
    await waitFor(() => expect(within(s).getByTestId('sn-settings-membership')).toHaveTextContent(/active member/i));
    expect(s).toHaveTextContent('Acme Ltd');
    expect(s).toHaveTextContent('Kim Admin');
    await waitFor(() => expect(within(s).getByTestId('sn-settings-authority')).toHaveTextContent(/not a Company Admin/i));
  });
  it('CONTROL: the tenant guard refused -> not an active member (never "member")', async () => {
    serve({ 'GET /api/salesnav/setup': json(403, { error: 'forbidden' }) });
    renderPage({ probe: async () => notSignedIn });
    await waitFor(() => expect(screen.getByTestId('sn-settings-membership')).toHaveTextContent(/not an active member/i));
  });
});

describe('UAT-15 / UAT-17: ONE extension sign-in control, a direct action', () => {
  it('the only sign-in button is in the Browser extension section; the checklist step links to it in-page', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => notSignedIn });
    await waitFor(() => expect(stepStatus('extension')).toBe('action_needed'));
    await waitFor(() => expect(screen.getByTestId('readiness-pair')).toBeInTheDocument());
    expect(screen.getAllByRole('button', { name: /sign in/i })).toHaveLength(1);
    expect(screen.queryByTestId('onboarding-step-extension-action')).toBeNull();
    const link = screen.getByTestId('onboarding-step-extension-link');
    expect(link).toHaveAttribute('href', '#sn-browser-extension');
    expect(document.getElementById('sn-browser-extension')).toContainElement(screen.getByTestId('readiness-pair'));
  });
  it('pressing it pairs directly (no navigation to another control)', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    const pair = jest.fn(async () => ({ success: true }));
    renderPage({ probe: async () => notSignedIn, pair });
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    await waitFor(() => expect(pair).toHaveBeenCalledWith(COMPANY, 'salesnav'));
    expect(pair).toHaveBeenCalledTimes(1);
  });
});

describe('UAT-16: one authoritative extension-auth state', () => {
  it('after a successful pairing the checklist step passes WITHOUT a reload, and never shows "Checking" while re-validating', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    let signedIn = false;
    // the re-read after pairing takes a moment: long enough that a re-read which blanks the state is SEEN
    const probe = jest.fn(async () => { if (!signedIn) return notSignedIn; await new Promise((r) => setTimeout(r, 60)); return signedInAs(USER_B); });
    const pair = jest.fn(async () => { signedIn = true; return { success: true }; });
    renderPage({ probe, pair });
    await waitFor(() => expect(stepStatus('extension')).toBe('action_needed'));
    const seen: string[] = [];
    const obs = new MutationObserver(() => {
      const s = document.querySelector('[data-testid="onboarding-step-extension"]')?.getAttribute('data-status');
      const r = document.querySelector('[data-testid="readiness-pairing"]')?.getAttribute('data-tone');
      seen.push(`${s}|${r}`);
    });
    obs.observe(document.body, { subtree: true, attributes: true, childList: true });
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await waitFor(() => expect(stepStatus('extension')).toBe('reported'));
    obs.disconnect();
    expect(screen.getByTestId('readiness-pairing').getAttribute('data-tone')).toBe('reported');
    expect(seen.some((x) => x.startsWith('checking|') || x.endsWith('|unknown'))).toBe(false);
    expect(screen.queryByText(/Connecting…/)).toBeNull();
  });
  it('a failed sign-in warning is cleared once the extension recovers', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    let signedIn = false;
    const probe = jest.fn(async () => (signedIn ? signedInAs(USER_B) : notSignedIn));
    const pair = jest.fn().mockResolvedValueOnce({ success: false }).mockImplementation(async () => { signedIn = true; return { success: true }; });
    renderPage({ probe, pair });
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    await waitFor(() => expect(screen.getByTestId('readiness-pair-note')).toHaveAttribute('role', 'alert'));
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await waitFor(() => expect(stepStatus('extension')).toBe('reported'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('a server-confirmed revoke re-reads the shared state at once (checklist and panel both follow)', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    let signedIn = true;
    const probe = jest.fn(async () => (signedIn ? signedInAs(USER_B) : { ...notSignedIn, signedOut: { code: 'SESSION_REVOKED', at: 1 } }));
    renderPage({ probe });
    await waitFor(() => expect(stepStatus('extension')).toBe('reported'));
    const before = probe.mock.calls.length;
    signedIn = false;
    fireEvent.click(screen.getByTestId('stub-revoke'));
    await waitFor(() => expect(stepStatus('extension')).toBe('action_needed'));
    expect(probe.mock.calls.length).toBeGreaterThan(before);
    expect(screen.getByTestId('readiness-pairing').getAttribute('data-tone')).toBe('action');
  });
  it('ONE probe on mount serves both the checklist and the extension section', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    const probe = jest.fn(async () => signedInAs(USER_B));
    renderPage({ probe });
    await waitFor(() => expect(stepStatus('extension')).toBe('reported'));
    await waitFor(() => expect(screen.getByTestId('readiness-pairing').getAttribute('data-tone')).toBe('reported'));
    expect(probe).toHaveBeenCalledTimes(1);
  });
  it('#503 kept: same company, ANOTHER Omnivyra user -> action in both, never "reported"', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => signedInAs(USER_A), currentUserId: USER_B });
    await waitFor(() => expect(stepStatus('extension')).toBe('action_needed'));
    await waitFor(() => expect(screen.getByTestId('readiness-pairing')).toHaveTextContent('different Omnivyra user'));
  });
  it('#504 kept: revoke controls get the company, its name, the admin flag and salesnav as the default product', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => notSignedIn, isCompanyAdmin: true });
    await waitFor(() => expect(revokeProps.length).toBeGreaterThan(0));
    expect(revokeProps[revokeProps.length - 1]).toMatchObject({ companyId: COMPANY, isCompanyAdmin: true, companyName: 'Acme Ltd', defaultProduct: 'salesnav' });
    expect(typeof revokeProps[revokeProps.length - 1].onRevoked).toBe('function');
  });
});

describe('UAT-18: every open step is actionable', () => {
  it('each open prerequisite: its NAME (no number), reason, responsible party, next action, inside/outside your company', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => notSignedIn });
    await waitFor(() => expect(stepStatus('membership')).toBe('complete'));
    await waitFor(() => expect(stepStatus('extension')).toBe('action_needed'));
    const open = screen.getAllByTestId(/^onboarding-step-[a-z_]+$/).filter((n) => !['complete', 'reported', 'no_blocker_known'].includes(n.getAttribute('data-status') ?? ''));
    expect(open.length).toBeGreaterThan(3);
    const group = screen.getByTestId('sn-outstanding-legal-group');
    for (const n of open) {
      const id = n.getAttribute('data-testid')!.replace('onboarding-step-', '');
      expect(within(n).getByTestId(`onboarding-step-${id}-title`).textContent).not.toMatch(/^\d/);
      // every open step keeps its own reason (a grouped step's is behind "Why", not repeated on screen)
      expect(within(n).getByTestId(`onboarding-step-${id}-why`).textContent!.length).toBeGreaterThan(5);
      // a grouped step's responsible party / next action / scope are the group's (said ONCE)
      const holder = group.contains(n) ? group : n;
      const pre = group.contains(n) ? 'sn-outstanding-legal-group' : `onboarding-step-${id}`;
      expect(within(holder).getAllByTestId(`${pre}-actor`)[0].textContent).toMatch(/^(You|Your Company Admin|Omnivyra|LinkedIn \/ legal clearance)/);
      expect(within(holder).getAllByTestId(`${pre}-next`)[0].textContent!.length).toBeGreaterThan(5);
      expect(within(holder).getAllByTestId(`${pre}-scope`)[0].textContent).toMatch(/^(Inside|Outside) your company$/);
    }
    // the legal stop is named with its responsible party and is outside the company
    expect(group).toContainElement(step('provider_authorisation'));
    expect(within(group).getByTestId('sn-outstanding-legal-group-actor')).toHaveTextContent('LinkedIn / legal clearance');
    expect(within(group).getByTestId('sn-outstanding-legal-group-scope')).toHaveTextContent('Outside your company');
    expect(within(step('extension')).getByTestId('onboarding-step-extension-scope')).toHaveTextContent('Inside your company');
    // the submission step names the open steps instead of numbering them
    expect(within(step('submission')).getByTestId('onboarding-step-submission-why')).toHaveTextContent('Connect the extension');
    expect(within(step('submission')).getByTestId('onboarding-step-submission-why').textContent).not.toMatch(/steps? \d/);
  });
  it('a non-admin facing a required acceptance: the responsible party is the Company Admin', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup), 'GET /api/integration-governance/agreements': json(200, agreementsBody(false)),
      'GET /api/integration-governance/history': json(200, { audience: 'member', entries: [] }) });
    renderPage({ probe: async () => notSignedIn, isCompanyAdmin: false });
    await waitFor(() => expect(stepStatus('agreement_accepted')).toBe('action_needed'));
    expect(within(step('agreement_accepted')).getByTestId('onboarding-step-agreement_accepted-actor')).toHaveTextContent('Your Company Admin');
    // the checklist links to the agreement section; the request action lives there (one control)
    expect(within(step('agreement_accepted')).getByTestId('onboarding-step-agreement_accepted-link')).toHaveAttribute('href', '#sn-customer-agreement');
    expect(within(screen.getByTestId('sn-settings-agreement')).getByTestId('sn-agreement-request-admin')).toBeInTheDocument();
  });
});

describe('Customer agreement section', () => {
  it('a server-confirmed Company Admin can open the agreement and accept it there; the checklist follows the same read', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup), 'GET /api/integration-governance/agreements': json(200, agreementsBody(true)),
      'GET /api/integration-governance/history': json(200, { audience: 'company_admin', entries: [] }) });
    renderPage({ probe: async () => notSignedIn });
    const sec = screen.getByTestId('sn-settings-agreement');
    fireEvent.click(await within(sec).findByTestId('sn-agreement-open'));
    await waitFor(() => expect(within(sec).getByText('Terms.')).toBeInTheDocument());
    // the agreement panel is shown once: not also inside the checklist
    expect(screen.getAllByText('Terms.')).toHaveLength(1);
  });
  it('TPIG off: the section says why plainly (never an accept control)', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => notSignedIn });
    const sec = screen.getByTestId('sn-settings-agreement');
    await waitFor(() => expect(sec).toHaveTextContent(/draft awaiting legal review/));
    expect(within(sec).queryByTestId('sn-agreement-open')).toBeNull();
  });
});

describe('Provider authorisation & execution readiness', () => {
  it('under the legal stop: separate lines, legal clearance said plainly with who acts; never "Not available", never green', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
    renderPage({ probe: async () => notSignedIn });
    const sec = screen.getByTestId('sn-settings-provider');
    await waitFor(() => expect(within(sec).getByTestId('sn-provider-engine-playwright').getAttribute('data-tone')).toBe('legal'));
    for (const id of ['sn-provider-auth-extension', 'sn-provider-auth-playwright', 'sn-provider-engine-chrome', 'sn-provider-engine-playwright']) {
      const line = within(sec).getByTestId(id);
      expect(line.getAttribute('data-tone')).not.toBe('ready');
      expect(line).toHaveTextContent(/legal clearance/i);
    }
    // who acts is said ONCE for the section (follow-up 2026-12-06), not on every line
    expect(within(sec).getByTestId('sn-provider-legal-note')).toHaveTextContent(/Who acts: Omnivyra legal \/ LinkedIn/);
    expect(sec).not.toHaveTextContent('Not available');
  });
  it('CONTROL: extension route cleared + chrome engine open -> only those lines move; managed browser stays blocked', async () => {
    const cleared = { ...stopSetup, readiness: { ...STOP_READINESS, providerAuthorisation: { extension: true, playwright: false },
      engines: { chrome: { status: 'decided_at_submission', reasons: [] }, playwright: { status: 'unavailable', reasons: ['browser_login_disabled'] } } } };
    serve({ 'GET /api/salesnav/setup': json(200, cleared) });
    renderPage({ probe: async () => notSignedIn });
    const sec = screen.getByTestId('sn-settings-provider');
    await waitFor(() => expect(within(sec).getByTestId('sn-provider-auth-extension').getAttribute('data-tone')).toBe('ready'));
    expect(within(sec).getByTestId('sn-provider-auth-playwright').getAttribute('data-tone')).not.toBe('ready');
    // an engine with no known blocker is NOT green: it is decided at submission
    expect(within(sec).getByTestId('sn-provider-engine-chrome').getAttribute('data-tone')).toBe('info');
    expect(within(sec).getByTestId('sn-provider-engine-playwright').getAttribute('data-tone')).toBe('blocked');
    expect(within(sec).getByTestId('sn-provider-engine-playwright')).toHaveTextContent('secure session storage');
  });
  it('setup unreadable -> "Couldn\'t check" (never "not authorised")', async () => {
    serve({ 'GET /api/salesnav/setup': json(500, { error: 'x' }) });
    renderPage({ probe: async () => notSignedIn });
    const sec = screen.getByTestId('sn-settings-provider');
    await waitFor(() => expect(within(sec).getByTestId('sn-provider-auth-extension').getAttribute('data-tone')).toBe('unknown'));
  });
});

// -- follow-up 2026-12-06: one explanation, not eight (owner: "a usable product, not a readiness dashboard") ---------

/** What a reader SEES: closed <details> bodies removed. */
function visibleText(el: HTMLElement): string {
  const c = el.cloneNode(true) as HTMLElement;
  c.querySelectorAll('details:not([open])').forEach((d) => { Array.from(d.children).forEach((x) => { if (x.tagName !== 'SUMMARY') x.remove(); }); });
  return c.textContent ?? '';
}
const count = (text: string, re: RegExp) => (text.match(new RegExp(re.source, 'gi')) ?? []).length;
const LEGAL_PHRASE = /legal review|legal clearance is outstanding|legal and provider review/;
const GROUPED = ['agreement_presented', 'agreement_accepted', 'account_association', 'subscription_eligibility', 'provider_authorisation', 'execution_engine'];

async function renderStop() {
  serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });
  renderPage({ probe: async () => notSignedIn });
  await waitFor(() => expect(stepStatus('membership')).toBe('complete'));
  await waitFor(() => expect(stepStatus('extension')).toBe('action_needed'));
  await waitFor(() => expect(screen.getByTestId('sn-provider-engine-playwright').getAttribute('data-tone')).toBe('legal'));
}

describe('Provider section: ONE shared legal explanation, four short status rows', () => {
  it('under the stop: one note (who acts, next), each line just "Waiting on legal clearance"; other blockers stay short bullets', async () => {
    await renderStop();
    const sec = screen.getByTestId('sn-settings-provider');
    const note = within(sec).getByTestId('sn-provider-legal-note');
    expect(note).toHaveTextContent(/Who acts: Omnivyra legal \/ LinkedIn/);
    expect(note).toHaveTextContent(/Nothing for your company to do/);
    expect(note).toHaveTextContent(/this page (updates|shows)/i);
    expect(count(visibleText(sec), /legal clearance is outstanding/)).toBe(1);
    for (const id of ['sn-provider-auth-extension', 'sn-provider-auth-playwright', 'sn-provider-engine-chrome', 'sn-provider-engine-playwright']) {
      const line = within(sec).getByTestId(id);
      expect(line.getAttribute('data-tone')).toBe('legal');
      expect(line).toHaveTextContent('Waiting on legal clearance');
      expect(line).not.toHaveTextContent(/Legal clearance is outstanding|Who acts: Omnivyra legal/);
    }
    // a blocker other than the legal stop stays on its own line, short
    expect(within(sec).getByTestId('sn-provider-engine-playwright')).toHaveTextContent('secure session storage');
    expect(within(sec).getByTestId('sn-provider-engine-chrome')).not.toHaveTextContent('secure session storage');
  });
  it('CONTROL: nothing waits on legal clearance -> no shared note', async () => {
    const cleared = { ...stopSetup, readiness: { ...STOP_READINESS, providerAuthorisation: { extension: true, playwright: true },
      engines: { chrome: { status: 'decided_at_submission', reasons: [] }, playwright: { status: 'unavailable', reasons: ['browser_login_disabled'] } } } };
    serve({ 'GET /api/salesnav/setup': json(200, cleared) });
    renderPage({ probe: async () => notSignedIn });
    await waitFor(() => expect(screen.getByTestId('sn-provider-auth-extension').getAttribute('data-tone')).toBe('ready'));
    expect(screen.queryByTestId('sn-provider-legal-note')).toBeNull();
  });
});

describe('Outstanding prerequisites: actionable first, ONE card for what waits on legal/provider clearance', () => {
  it('groups the externally-blocked steps into one card that NAMES each of them, says why once, who acts and what next', async () => {
    await renderStop();
    const group = screen.getByTestId('sn-outstanding-legal-group');
    expect(group).toHaveTextContent('Waiting on legal clearance and LinkedIn permission');
    for (const id of GROUPED) {
      expect(group).toContainElement(step(id));
      expect(within(step(id)).getByTestId(`onboarding-step-${id}-title`).textContent!.length).toBeGreaterThan(3);
      expect(visibleText(group)).toContain(within(step(id)).getByTestId(`onboarding-step-${id}-title`).textContent!);
    }
    expect(within(group).getByTestId('sn-outstanding-legal-group-next')).toHaveTextContent(/Nothing for your company to do/);
    // nothing turns green: every grouped step keeps its own (open) status
    for (const id of GROUPED) expect(['complete', 'reported', 'no_blocker_known']).not.toContain(stepStatus(id));
    // one explanation on screen, not one per step
    expect(count(visibleText(group), LEGAL_PHRASE)).toBeLessThanOrEqual(1);
  });
  it('steps you or a Company Admin can act on come FIRST, as their own cards (not in the group)', async () => {
    await renderStop();
    const group = screen.getByTestId('sn-outstanding-legal-group');
    expect(group).not.toContainElement(step('extension'));
    // DOCUMENT_POSITION_FOLLOWING = 4: the group follows the extension card
    expect(step('extension').compareDocumentPosition(group) & 4).toBe(4);
    expect(within(step('extension')).getByTestId('onboarding-step-extension-link')).toBeInTheDocument();
  });
  it('completed steps are collapsed at the END; every open step name is still on the page', async () => {
    await renderStop();
    const done = screen.getByTestId('sn-outstanding-completed');
    expect(done.tagName).toBe('DETAILS');
    expect(done.hasAttribute('open')).toBe(false);
    expect(done).toContainElement(step('membership'));
    expect(screen.getByTestId('sn-outstanding-legal-group').compareDocumentPosition(done) & 4).toBe(4);
    const shown = visibleText(screen.getByTestId('sn-settings-outstanding'));
    for (const id of ['extension', ...GROUPED, 'submission']) {
      expect(shown).toContain(within(step(id)).getByTestId(`onboarding-step-${id}-title`).textContent!);
    }
  });
  it('the whole page says the legal explanation far fewer times (was ~8 paragraphs)', async () => {
    await renderStop();
    expect(count(visibleText(screen.getByTestId('sn-settings-provider')) + visibleText(screen.getByTestId('sn-settings-outstanding')), /legal clearance is outstanding/)).toBeLessThanOrEqual(2);
    expect(count(visibleText(screen.getByTestId('sn-settings-outstanding')), /Omnivyra's legal and provider review is pending/)).toBe(0);
  });
  it('CONTROL: a step the customer acts on is never grouped, even when other steps wait on legal (seat not recorded -> own card)', async () => {
    const withSignal = { ...stopSetup, eligibility: { accountReadiness: {
      association: { state: 'associated', accountLabel: 'me' }, subscription: { state: 'not_yet_verifiable', reason: 'seat_not_recorded' } } } };
    serve({ 'GET /api/salesnav/setup': json(200, withSignal) });
    renderPage({ probe: async () => notSignedIn });
    await waitFor(() => expect(stepStatus('subscription_eligibility')).toBe('not_yet_verifiable'));
    await waitFor(() => expect(screen.getByTestId('sn-outstanding-legal-group')).toBeInTheDocument());
    expect(screen.getByTestId('sn-outstanding-legal-group')).not.toContainElement(step('subscription_eligibility'));
    expect(within(step('subscription_eligibility')).getByTestId('onboarding-step-subscription_eligibility-next')).toHaveTextContent(/Ask your Company Admin to attest/);   // walk gap 6 (NAMED): the Company Admin attests the seat
  });
});
