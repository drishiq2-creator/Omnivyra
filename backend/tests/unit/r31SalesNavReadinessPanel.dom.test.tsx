/**
 * @jest-environment jsdom
 *
 * Owner 2026-12-01: under the Sales Navigator legal stop the page shows the REAL readiness of each capability and lets
 * the customer test Omnivyra's own extension sign-in - and nothing else:
 *   - the extension rows come from a status request ADDRESSED to product 'salesnav'; only that package's reply counts;
 *   - pairing redeems a claim code for 'salesnav' only; no Sales Navigator route is called (no /bind, /ack, /runs);
 *   - LinkedIn account connection, extraction and both engines are shown "Not available" with reasons, never "Ready";
 *   - no acknowledgement, list input or Extract under the stop (round 30 P0-1 unchanged);
 *   - CONTROL: a signed-in extension for THIS company shows Ready for pairing/connectivity (the "action needed"
 *     assertions are not vacuous), and a session for ANOTHER company is not treated as signed in.
 */
import React from 'react';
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
// integration 2026-12-04: this suite pins the READINESS PANEL's own bridge traffic, so the page's readiness summary
// (which sends its own status request) is a passive double here; the real summary on the page: snOperationalPage.
jest.mock('../../../components/prospects/salesnav/request/SalesNavReadinessSummary', () => ({
  __esModule: true, default: () => null,
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavReadinessPanel } = require('../../../components/prospects/salesnav/SalesNavReadinessPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'placeholder-v0', textSha256: 'a'.repeat(64), text: 'PLACEHOLDER', status: 'placeholder' };
const STOP_READINESS = {
  providerAuthorisation: { extension: false, playwright: false },
  customerAgreement: { acceptance: 'not_evaluated', providerAgreement: 'draft' },   // P2 commit 2 (named): was notice { placeholder, false }
  engines: {
    chrome: { status: 'unavailable', reasons: ['legal_not_cleared', 'governance_off', 'provider_agreement_draft'] },
    playwright: { status: 'unavailable', reasons: ['legal_not_cleared', 'browser_login_disabled', 'governance_off', 'provider_agreement_draft'] },
  },
};
const stopSetup = { transport: 'extension', ack: ACK, acked: false, gate: { allowed: false, reason: 'legal_not_cleared' }, bound: false, readiness: STOP_READINESS };
const ext = (orgId: string | null, isAuthenticated: boolean, signedOut: unknown = null) =>
  ({ detected: true, readable: true, version: '1.0.3', runtimeId: 'r', auth: { isAuthenticated, orgId, userId: 'u' }, signedOut });
const tone = (id: string) => screen.getByTestId(`readiness-${id}`).getAttribute('data-tone');

describe('SalesNavReadinessPanel under the legal stop', () => {
  it('extension not detected: install is the action; nothing is offered to pair; every provider capability Not available', async () => {
    const probe = jest.fn(async () => ({ detected: false }));
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} probe={probe} />);
    await waitFor(() => expect(tone('extension')).toBe('action'));
    expect(probe).toHaveBeenCalledWith('salesnav');
    expect(tone('pairing')).toBe('unavailable');
    expect(screen.queryByTestId('readiness-pair')).toBeNull();
    for (const id of ['account', 'agreement', 'authorisation', 'chrome', 'playwright']) expect(tone(id)).toBe('unavailable');
    expect(within(screen.getByTestId('readiness-playwright')).getByText(/managed browser is switched off/)).toBeInTheDocument();
    expect(within(screen.getByTestId('readiness-chrome')).getByText(/not completed its legal review/)).toBeInTheDocument();
    expect(screen.getByTestId('salesnav-readiness')).not.toHaveTextContent(/\bReady\b/);
  });

  it('installed but not signed in: pairing is offered for product salesnav; success re-checks; no LinkedIn account step', async () => {
    const probe = jest.fn()
      .mockResolvedValueOnce(ext(null, false, { code: 'SIGNED_OUT', at: 1 }))
      .mockResolvedValueOnce(ext(COMPANY, true));
    const pair = jest.fn(async () => ({ success: true }));
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} probe={probe} pair={pair} />);
    await waitFor(() => expect(tone('pairing')).toBe('action'));
    expect(screen.getByTestId('readiness-signed-out')).toHaveTextContent('signed out from its own menu');
    expect(within(screen.getByTestId('readiness-extension')).getByText(/version 1\.0\.3/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await waitFor(() => expect(pair).toHaveBeenCalledWith(COMPANY, 'salesnav'));
    expect(await screen.findByRole('status')).toHaveTextContent('Nothing was read from LinkedIn');
    await waitFor(() => expect(tone('pairing')).toBe('reported'));
    expect(tone('connectivity')).toBe('reported');
    expect(tone('membership')).toBe('reported');
    expect(screen.getByTestId('readiness-pairing-status')).toHaveTextContent('Reported by extension');
    expect(tone('account')).toBe('unavailable');                       // still stopped after pairing
    expect(tone('chrome')).toBe('unavailable');
  });

  it('CONTROL: a session for ANOTHER company is not "signed in here" - the action is to sign in for this company', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} probe={async () => ext(OTHER, true)} />);
    await waitFor(() => expect(tone('pairing')).toBe('action'));
    expect(screen.getByTestId('readiness-pair')).toHaveTextContent('for this company');
    expect(tone('connectivity')).toBe('action');
  });

  it('membership removed: the membership row says so and is an action, not "Ready"', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} probe={async () => ext(null, false, { code: 'MEMBERSHIP_REMOVED' })} />);
    await waitFor(() => expect(tone('membership')).toBe('action'));
    expect(screen.getByTestId('readiness-membership')).toHaveTextContent('Company Admin');
  });

  // 2026-12-07 (1C): "Is it installed?" only when the extension ALSO does not answer the status read; a failed pairing
  // with an answering extension is a failed sign-in. Either way it is an alert and nothing reports signed in.
  it('a failed pairing is an alert, and nothing reports signed in (the extension answers: "couldn\'t sign in")', async () => {
    const pair = jest.fn(async () => { throw new Error('timeout'); });
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} probe={async () => ext(null, false)} pair={pair} />);
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    expect(await screen.findByRole('alert')).toHaveTextContent("couldn't sign in. Please try again.");
    expect(screen.getByRole('alert')).not.toHaveTextContent('Is it installed');
    expect(tone('pairing')).toBe('action');
  });

  it('a failed pairing whose status read then gets NO answer says "Is it installed?"', async () => {
    const pair = jest.fn(async () => { throw new Error('timeout'); });
    const probe = jest.fn().mockResolvedValueOnce(ext(null, false)).mockResolvedValue({ detected: false });
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} probe={probe} pair={pair} retryDelaysMs={[1]} />);
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Is it installed');
    expect(screen.queryByText(/Reported by extension/)).toBeNull();
  });

  it('review I-2: an extension that answers but cannot report its state is "couldn\'t check" - never "not signed in", no sign-in offered', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} probe={async () => ({ detected: true, readable: false })} />);
    await waitFor(() => expect(tone('extension')).toBe('ready'));       // it IS installed: it answered as salesnav (probe done)
    expect(tone('pairing')).toBe('unknown');
    expect(tone('connectivity')).toBe('unknown');
    expect(screen.queryByTestId('readiness-pair')).toBeNull();
    expect(screen.getByTestId('readiness-pairing')).not.toHaveTextContent('not signed in');
  });

  it('review I-4 + round 32 (owner extra): local sign-out and server-side revocation are described as TWO different things', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} probe={async () => ext(COMPANY, true)} />);
    const row = await screen.findByTestId('readiness-revocation');
    const paras = Array.from(row.querySelectorAll(':scope > div > p')).map((p) => p.textContent);
    expect(paras[0]).toBe("There are two ways to end a session. Sign out in the extension's own menu ends it in this browser only: the extension deletes its session, signing key and linked LinkedIn account, but Omnivyra's servers are not told, so that session would stay valid there until it expires (12 hours).");
    expect(paras[1]).toBe("Sign out my extension sessions (below) ends them on Omnivyra's servers: every call they make is refused, each extension signs out at its next server call (about a minute), and pairing again is blocked for 60 seconds.");
    expect(paras[2]).toBe('Removing a person from this company stops their extension at its next call, because Omnivyra re-checks membership on every call.');
    // the old local-only wording is gone
    expect(row).not.toHaveTextContent("does not revoke the session on Omnivyra's servers");
    // D5 (2026-12-03): server-side revocation is now offered in this row (POST /api/extension-sessions/revoke)
    expect(row).not.toHaveTextContent("Revoking an extension session on Omnivyra's servers is not available yet");
    expect(within(row).getByTestId('revoke-self')).toHaveTextContent('Sign out my extension sessions');
  });

  it('review M-3: an account linked BEFORE the stop is acknowledged, still Not available', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={true} probe={async () => ({ detected: false })} />);
    await waitFor(() => expect(tone('extension')).toBe('action'));
    expect(tone('account')).toBe('unavailable');
    expect(screen.getByTestId('readiness-account-earlier')).toHaveTextContent('linked earlier is on record but is not used');
  });

  it('review M-5: a PARTIAL readiness object renders "couldn\'t check" rows instead of crashing', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={{ engines: {} } as never} bound={null} probe={async () => ({ detected: false })} />);
    await waitFor(() => expect(tone('extension')).toBe('action'));
    for (const id of ['agreement', 'authorisation', 'chrome', 'playwright']) expect(tone(id)).toBe('unknown');
  });

  it('an older server without readiness: provider rows say "couldn\'t check", never Ready or Not available', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={async () => ({ detected: false })} />);
    await waitFor(() => expect(tone('extension')).toBe('action'));
    for (const id of ['account', 'agreement', 'authorisation', 'chrome', 'playwright']) expect(tone(id)).toBe('unknown');
  });

  it('CONTROL: decided_at_submission is "Information", never "Ready"', async () => {
    const r = { ...STOP_READINESS, providerAuthorisation: { extension: true, playwright: true },
      engines: { chrome: { status: 'decided_at_submission', reasons: [] }, playwright: { status: 'decided_at_submission', reasons: [] } } };
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={r} bound={true} probe={async () => ext(COMPANY, true)} />);
    await waitFor(() => expect(tone('chrome')).toBe('info'));
    expect(tone('playwright')).toBe('info');
    expect(tone('authorisation')).toBe('ready');                       // the legal switch IS a cleared fact here
  });
});

// UAT-23/24 (2026-12-06): the readiness panel (extension sign-in + revoke) and the stopped state left the operational
// page (/prospects/salesnav) for /settings/integrations/sales-navigator. The bridge behaviour these tests pinned through
// the page is now pinned on the panel itself, mounted the way a page mounts it (the REAL bridge: no probe / pair props).
describe('the readiness panel under the legal stop, through the REAL bridge (as a page mounts it)', () => {
  let posted: any[] = [];
  beforeEach(() => {
    mockApiFetch.mockReset(); posted = [];
    (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { claim_code: 'CLAIM-1' } }) }));
    jest.spyOn(window, 'postMessage').mockImplementation(((msg: any) => { posted.push(msg); }) as never);
  });
  afterEach(() => { (window.postMessage as any).mockRestore?.(); });
  const reply = (data: unknown) => act(async () => { window.dispatchEvent(new MessageEvent('message', { data, source: window })); });

  it('the operational page under the stop: NO readiness panel, the stopped state (G F3), no Accept; the list field is shown with Extract DISABLED', async () => {
    mockApiFetch.mockResolvedValue(json(200, stopSetup));
    render(<SalesNavExtract companyId={COMPANY} />);
    expect(await screen.findByLabelText('Sales Navigator list or search link')).toBeInTheDocument();
    expect(screen.queryByTestId('salesnav-readiness')).toBeNull();
    expect(await screen.findByTestId('salesnav-stopped')).toBeInTheDocument();
    expect(screen.queryByTestId('readiness-pair')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();              // integration 2026-12-04
    expect(screen.queryByTestId('ack-text')).toBeNull();
  });

  it('the status probe is addressed to salesnav only; engagement / combined replies are not the Sales Navigator extension', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} />);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ type: 'OMNIVYRA_EXTENSION_STATUS_REQUEST', product: 'salesnav' });
    // an engagement / combined reply is not the Sales Navigator extension
    await reply({ type: 'OMNIVYRA_EXTENSION_STATUS_RESPONSE', product: 'linkedin_engagement', data: { success: true, version: '1.5.4', auth: { isAuthenticated: true, orgId: COMPANY } } });
    await reply({ type: 'OMNIVYRA_EXTENSION_STATUS_RESPONSE', product: 'combined', data: { success: true, version: '1.5.1', auth: { isAuthenticated: true, orgId: COMPANY } } });
    expect(tone('extension')).toBe('unknown');                          // still waiting for THE salesnav reply
    await reply({ type: 'OMNIVYRA_EXTENSION_STATUS_RESPONSE', product: 'salesnav', data: { success: true, version: '1.0.2', auth: { isAuthenticated: false } } });
    await waitFor(() => expect(tone('extension')).toBe('ready'));
    expect(tone('pairing')).toBe('action');
  });

  it('review I-2 through the REAL bridge: a salesnav reply with success:false (worker could not answer) is "couldn\'t check", not "not signed in"', async () => {
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} />);
    await waitFor(() => expect(posted).toHaveLength(1));
    await reply({ type: 'OMNIVYRA_EXTENSION_STATUS_RESPONSE', product: 'salesnav', data: { success: false, message: 'Extension context invalidated.' } });
    await waitFor(() => expect(tone('extension')).toBe('ready'));
    expect(tone('pairing')).toBe('unknown');
    expect(screen.queryByTestId('readiness-pair')).toBeNull();
  });

  it('pairing under the stop: a claim code for salesnav only; no /bind, /ack or /runs call', async () => {
    mockApiFetch.mockResolvedValue(json(200, stopSetup));
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} />);
    await waitFor(() => expect(posted).toHaveLength(1));
    await reply({ type: 'OMNIVYRA_EXTENSION_STATUS_RESPONSE', product: 'salesnav', data: { success: true, version: '1.0.2', auth: { isAuthenticated: false } } });
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    await waitFor(() => expect(posted.some((m) => m.type === 'OMNIVYRA_CLAIM_CODE')).toBe(true));
    expect(posted.find((m) => m.type === 'OMNIVYRA_CLAIM_CODE')).toEqual({ type: 'OMNIVYRA_CLAIM_CODE', product: 'salesnav', data: { claim_code: 'CLAIM-1' } });
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: { success: true } });
    expect(await screen.findByRole('status')).toHaveTextContent('signed in to Omnivyra for this company');
    expect((global as any).fetch).toHaveBeenCalledWith('/api/extension/bootstrap', expect.objectContaining({ method: 'POST' }));
    expect(mockApiFetch.mock.calls.map((c) => String(c[0])).filter((u) => /\/api\/salesnav\/(bind|ack|runs)/.test(u))).toEqual([]);
  });
});

// G C-3 (P2c3): the Customer agreement row (SalesNavReadinessPanel, P2) is pinned for every acceptance value x the
// provider agreement approved / draft. "unreadable" is never "accept" / action; "not_accepted" is never "try again";
// "unavailable" is Omnivyra's; "not_evaluated" names neither accept nor try again.
describe('G C-3: the Customer agreement row follows readiness.customerAgreement.acceptance', () => {
  const ROW: Record<string, { tone: string; text: RegExp; never: RegExp[] }> = {
    accepted: { tone: 'ready', text: /has accepted the Sales Navigator agreement/, never: [/try again/i, /not accepted/i] },
    not_accepted: { tone: 'action', text: /has not accepted the Sales Navigator agreement/, never: [/try again/i, /couldn't check/i] },
    unreadable: { tone: 'unknown', text: /couldn't check/i, never: [/A Company Admin accepts/i, /has not accepted/i] },
    unavailable: { tone: 'unavailable', text: /Omnivyra resolves this/, never: [/try again/i, /accepts it/i, /earlier steps/i] },
    not_evaluated: { tone: 'unavailable', text: /earlier steps/, never: [/try again/i, /accepts it/i] },
  };
  const cases = Object.keys(ROW).flatMap((a) => (['approved', 'draft'] as const).map((p) => [a, p] as const));
  it.each(cases)('acceptance %s, provider agreement %s', async (acceptance, providerAgreement) => {
    const readiness = { ...STOP_READINESS, customerAgreement: { acceptance, providerAgreement } };
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={readiness} bound={false} probe={jest.fn(async () => ({ detected: false }))} />);
    const row = await screen.findByTestId('readiness-agreement');
    const want = ROW[acceptance];
    // a draft provider agreement makes the row unavailable whatever the acceptance (the text cannot be relied on)
    expect(tone('agreement')).toBe(providerAgreement === 'draft' ? 'unavailable' : want.tone);
    expect(row).toHaveTextContent(want.text);
    for (const re of want.never) expect(row.textContent ?? '').not.toMatch(re);
    expect(row).not.toHaveTextContent(/LinkedIn notice/);
  });
});
