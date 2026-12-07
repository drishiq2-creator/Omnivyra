/**
 * @jest-environment jsdom
 *
 * 2026-12-07 (Control Tower diagnosis at 5179bae2): the Sales Navigator settings page misread a signed-in extension.
 *
 *   1A  the SN service worker answers GET_EXTENSION_STATUS with auth.pending = true while it restores its stored session
 *       (worker: 3 s hydration wait, validate up to 15 s). requestProductExtensionStatus dropped `pending`, so the
 *       reply read as a FINAL "not signed in" (isSettledProductStatus) - the panel / checklist said "Action needed".
 *   1B  the sign-in's `finally` background refresh read the worker mid-pairing and believed "not signed in".
 *   1C  the pairing waited 15 s; the worker's redeem can take longer, so the page said "We couldn't reach ... Is it
 *       installed?" and the worker then succeeded with nobody listening (a lost response).
 *
 * Every new assertion was run RED on 5179bae2 before the fix (see the commit message). Controls: a real sign-out
 * reason is still shown; a revocation cooldown still shows; an extension that answers nothing still "couldn't reach";
 * the engagement pairing (no product) keeps its 15 s wait and its throw.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const bridge = require('../../../hooks/useExtensionBridge');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavReadinessPanel } = require('../../../components/prospects/salesnav/SalesNavReadinessPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildOnboardingSteps } = require('../../../components/prospects/salesnav/onboarding/onboardingSteps');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const STOP_READINESS = {
  providerAuthorisation: { extension: false, playwright: false },
  customerAgreement: { notice: { wordingStatus: 'placeholder', accepted: false }, providerAgreement: 'draft' },
  engines: {
    chrome: { status: 'unavailable', reasons: ['legal_not_cleared'] },
    playwright: { status: 'unavailable', reasons: ['legal_not_cleared'] },
  },
};

// What the SN worker (background/serviceWorker.js GET_EXTENSION_STATUS) answers, inside the bridge's reply envelope.
const NOT_SIGNED_IN = { success: true, version: '1.0.3', runtimeId: 'rt', auth: { isAuthenticated: false, orgId: null, userId: null }, signedOut: null };
const PENDING = { ...NOT_SIGNED_IN, auth: { ...NOT_SIGNED_IN.auth, pending: true } };
const SIGNED_IN = { success: true, version: '1.0.3', runtimeId: 'rt', auth: { isAuthenticated: true, orgId: COMPANY, userId: 'u' }, signedOut: null };
const REVOKED = { ...NOT_SIGNED_IN, signedOut: { code: 'SESSION_REVOKED', at: 1 } };

/**
 * A scripted extension. Each status request takes the next reply (the last one repeats); null = no answer at all.
 * The claim-code reply comes `atMs` after the claim code is posted (null = never).
 */
let posted: any[] = [];
let statusReplies: (unknown | null)[] = [];
let pairReply: { atMs: number; data: unknown } | null = null;
const dispatch = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data, source: window }));
const statusRequests = () => posted.filter((m) => m?.type === 'OMNIVYRA_EXTENSION_STATUS_REQUEST').length;
const claims = () => posted.filter((m) => m?.type === 'OMNIVYRA_CLAIM_CODE');

beforeEach(() => {
  jest.useFakeTimers();
  posted = []; statusReplies = []; pairReply = null;
  mockApiFetch.mockReset();
  (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { claim_code: 'CLAIM-1' } }) }));
  jest.spyOn(window, 'postMessage').mockImplementation(((msg: any) => {
    posted.push(msg);
    if (msg?.type === 'OMNIVYRA_EXTENSION_STATUS_REQUEST') {
      const r = statusReplies.length > 1 ? statusReplies.shift() : statusReplies[0];
      // a function reply is built when the request arrives (a sign-out dated "now", after the pairing started)
      if (r !== null && r !== undefined) setTimeout(() => dispatch({ type: 'OMNIVYRA_EXTENSION_STATUS_RESPONSE', product: 'salesnav', data: typeof r === 'function' ? r() : r }), 1);
    }
    if (msg?.type === 'OMNIVYRA_CLAIM_CODE' && pairReply) {
      const p = pairReply;
      setTimeout(() => dispatch({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: p.data }), p.atMs);
    }
  }) as never);
});
afterEach(() => {
  (window.postMessage as any).mockRestore?.();
  jest.useRealTimers();
});

const advance = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const tone = (id: string) => screen.getByTestId(`readiness-${id}`).getAttribute('data-tone');
const pairingText = () => screen.getByTestId('readiness-pairing').textContent ?? '';
const renderPanel = () => render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP_READINESS} bound={false} retryDelaysMs={[5, 5, 5]} />);

describe('1A: a pending status reply is never a final "not signed in"', () => {
  it('the bridge carries auth.pending: the answer is NOT a readable sign-in state and is not settled', async () => {
    statusReplies = [PENDING];
    const p = bridge.requestProductExtensionStatus('salesnav');
    await jest.advanceTimersByTimeAsync(2);
    const s = await p;
    expect(s.detected).toBe(true);
    expect(s.readable).toBe(false);
    expect(s.pending).toBe(true);
    expect(bridge.isSettledProductStatus(s, null)).toBe(false);
  });

  it('FAIL-CLOSED: a pending reply that claims isAuthenticated is still not a session', async () => {
    statusReplies = [{ ...SIGNED_IN, auth: { ...SIGNED_IN.auth, pending: true } }];
    const p = bridge.requestProductExtensionStatus('salesnav');
    await jest.advanceTimersByTimeAsync(2);
    const s = await p;
    expect(s.readable).toBe(false);
    expect(s.auth).toBeUndefined();
  });

  it('CONTROL: a pending reply WITH a sign-out reason is a settled sign-out (the extension recorded why it stopped)', async () => {
    statusReplies = [{ ...PENDING, signedOut: { code: 'SESSION_REVOKED', at: 1 } }];
    const p = bridge.requestProductExtensionStatus('salesnav');
    await jest.advanceTimersByTimeAsync(2);
    const s = await p;
    expect(s.readable).toBe(true);
    expect(s.auth.isAuthenticated).toBe(false);
    expect(s.signedOut.code).toBe('SESSION_REVOKED');
    expect(bridge.isSettledProductStatus(s, null)).toBe(true);
  });

  it('the panel shows a neutral "Checking" (never "Action needed" / "not signed in") and re-reads until the session is reported', async () => {
    statusReplies = [PENDING, PENDING, SIGNED_IN];
    renderPanel();
    await advance(2);                                                    // the first (pending) answer is shown
    expect(statusRequests()).toBe(1);
    expect(tone('pairing')).toBe('checking');
    expect(screen.getByTestId('readiness-pairing-status')).toHaveTextContent('Checking');
    expect(pairingText()).not.toMatch(/not signed in/);
    expect(screen.queryByTestId('readiness-pair')).toBeNull();
    await advance(50);
    expect(statusRequests()).toBe(3);                                    // re-reads followed
    expect(tone('pairing')).toBe('reported');
  });

  it('the onboarding checklist step for a pending reply is "checking", never "action_needed"', async () => {
    statusReplies = [PENDING];
    const p = bridge.requestProductExtensionStatus('salesnav');
    await jest.advanceTimersByTimeAsync(2);
    const extension = await p;
    const steps = buildOnboardingSteps({ companyId: COMPANY, extension, setup: { state: 'loading' }, governance: { surface: 'disabled' }, account: undefined, isCompanyAdmin: false });
    const step = steps.find((s: { id: string }) => s.id === 'extension');
    expect(step.status).toBe('checking');
    expect(step.whyUnavailable).not.toMatch(/not signed in/);
  });

  it('CONTROL: a SESSION_REVOKED reply still shows signed out, with its reason, and offers sign-in', async () => {
    statusReplies = [REVOKED];
    renderPanel();
    await advance(2);
    expect(tone('pairing')).toBe('action');
    expect(pairingText()).toMatch(/not signed in/);
    expect(screen.getByTestId('readiness-signed-out')).toHaveTextContent('ended by Omnivyra');
    expect(screen.getByTestId('readiness-pair')).toBeInTheDocument();
    await advance(50);
    expect(statusRequests()).toBe(1);                                    // settled: no re-read
  });
});

describe('1B/1C: a sign-in is confirmed by reading the extension, never by one early read or a 15 s wait', () => {
  it('the SN pairing wait is above the worker worst case (>= 35 s); the engagement wait is unchanged', () => {
    expect(bridge.PRODUCT_PAIR_RESPONSE_TIMEOUT_MS).toBeGreaterThanOrEqual(35000);
  });

  it('a LATE pair reply (20 s) + a probe going not-signed-in -> signed-in: no "couldn\'t reach", ends Connected', async () => {
    statusReplies = [NOT_SIGNED_IN, NOT_SIGNED_IN, SIGNED_IN];
    pairReply = { atMs: 20000, data: { success: true } };
    renderPanel();
    await advance(2);
    expect(tone('pairing')).toBe('action');
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(0);
    expect(claims()).toHaveLength(1);
    await advance(16000);                                                // past the old 15 s wait
    expect(screen.queryByText(/couldn.t reach/)).toBeNull();
    await advance(10000);                                                // the late reply + the confirming re-reads
    expect(screen.queryByText(/couldn.t reach/)).toBeNull();
    expect(tone('pairing')).toBe('reported');
    expect(screen.getByTestId('readiness-pairing-status')).toHaveTextContent('Reported by extension');
  });

  it('no pair reply at all (PAIR_UNCONFIRMED), but the extension then reports the session: Connected, no "couldn\'t reach"', async () => {
    statusReplies = [NOT_SIGNED_IN, PENDING, SIGNED_IN];
    pairReply = null;
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(60000);
    expect(screen.queryByText(/couldn.t reach/)).toBeNull();
    expect(tone('pairing')).toBe('reported');
  });

  it('pending then authenticated after a successful pair ends Connected (the background refresh does not believe the mid-pairing read)', async () => {
    statusReplies = [NOT_SIGNED_IN, PENDING, NOT_SIGNED_IN, SIGNED_IN];
    pairReply = { atMs: 100, data: { success: true } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(200);
    // the pending read did not end the sign-in: it is still being confirmed (the pre-pairing row stays until then)
    expect(screen.getByTestId('readiness-pair')).toHaveTextContent('Signing in…');
    await advance(10000);
    expect(statusRequests()).toBeGreaterThanOrEqual(4);
    expect(tone('pairing')).toBe('reported');
    expect(screen.getByRole('status')).toHaveTextContent('signed in to Omnivyra for this company');
  });

  it('CONTROL: PAIRING_RECENTLY_REVOKED still shows the cooldown message', async () => {
    statusReplies = [NOT_SIGNED_IN];
    pairReply = { atMs: 100, data: { success: false, code: 'PAIRING_RECENTLY_REVOKED', retryAfterSeconds: 60 } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(300);
    expect(screen.getByRole('alert')).toHaveTextContent(/Extension access was just revoked\. Wait \d+ seconds/);
    expect(tone('pairing')).toBe('action');
  });

  it('CONTROL: an extension that answers NOTHING (no pair reply, no status reply) still says "couldn\'t reach"', async () => {
    statusReplies = [NOT_SIGNED_IN, null];
    pairReply = null;
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(120000);
    expect(screen.getByRole('alert')).toHaveTextContent("We couldn't reach the Omnivyra Sales Navigator extension");
    expect(tone('pairing')).not.toBe('reported');
  });

  // Coordinator 2026-12-07 (extension RC8.4, built in parallel): the pair reply may be
  // { success:false, pending:true, retryable:true, code:'ACCEPT_UNVERIFIED' } (token kept, verified in the background,
  // no re-pair) or { success:false, retryable:true, code:'REDEEM_TIMEOUT' } (nothing destroyed). RC8.3 sends neither.
  it('RC8.4 ACCEPT_UNVERIFIED then authenticated: "Checking" (not an error), NO second redeem, ends Connected', async () => {
    statusReplies = [NOT_SIGNED_IN, PENDING, SIGNED_IN];
    pairReply = { atMs: 100, data: { success: false, pending: true, retryable: true, code: 'ACCEPT_UNVERIFIED', message: 'x' } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(102);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('readiness-pair-note')).toHaveTextContent('Checking');
    await advance(10000);
    expect(claims()).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(tone('pairing')).toBe('reported');
    expect(screen.getByRole('status')).toHaveTextContent('signed in to Omnivyra for this company');
  });

  it('RC8.4 REDEEM_TIMEOUT: a retryable message (not "couldn\'t reach"), sign-in offered again, no automatic retry', async () => {
    statusReplies = [NOT_SIGNED_IN];
    pairReply = { atMs: 100, data: { success: false, retryable: true, code: 'REDEEM_TIMEOUT', message: 'x' } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(10000);
    const note = screen.getByRole('alert');
    expect(note).toHaveTextContent('took too long to sign in. Nothing was changed. Sign in again.');
    expect(note).not.toHaveTextContent(/couldn.t reach/);
    expect(screen.getByTestId('readiness-pair')).not.toBeDisabled();
    expect(claims()).toHaveLength(1);
  });

  // G review of ffed85885 (BLOCKING 1): the extension keeps omvx_signed_out { code, at: Date.now() } until a session is
  // VERIFIED (RC8.4 core/authBridge.js:916 sets it, :435 adoptVerifiedSession removes it; getSignedOut returns it while
  // unauthenticated). So after any earlier sign-out, every re-pair reads a STALE reason. Inside the confirm window a
  // reason counts only when it is dated AFTER the pairing started. G's probe file was not found under
  // release-gates/probes/ (no name contains ffed85885), so P1, P2 and P4 are written here from the review text.
  const STALE_REVOKED = { ...NOT_SIGNED_IN, signedOut: { code: 'SESSION_REVOKED', at: 1 } };
  const STALE_REVOKED_PENDING = { ...STALE_REVOKED, auth: { ...STALE_REVOKED.auth, pending: true } };
  const FRESH_REVOKED = () => ({ ...NOT_SIGNED_IN, signedOut: { code: 'SESSION_REVOKED', at: Date.now() } });

  it('G P1: ACCEPT_UNVERIFIED with a STALE SESSION_REVOKED (dated before the pairing) ends in "Checking", not "couldn\'t sign in"', async () => {
    statusReplies = [STALE_REVOKED, STALE_REVOKED_PENDING];
    pairReply = { atMs: 100, data: { success: false, pending: true, retryable: true, code: 'ACCEPT_UNVERIFIED', message: 'x' } };
    renderPanel();
    await advance(2);
    expect(screen.getByTestId('readiness-signed-out')).toHaveTextContent('ended by Omnivyra');   // before: believed (today's rule)
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(15000);
    expect(screen.queryByText(/Please try again/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('readiness-signed-out')).toBeNull();
    expect(tone('pairing')).toBe('checking');
    expect(claims()).toHaveLength(1);
  });

  it('G P2: no pair reply in 45 s with a STALE SESSION_REVOKED ends in "Checking", not "couldn\'t sign in"', async () => {
    statusReplies = [STALE_REVOKED];
    pairReply = null;
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(60000);
    expect(screen.queryByText(/Please try again/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('readiness-signed-out')).toBeNull();
    expect(tone('pairing')).toBe('checking');
    expect(claims()).toHaveLength(1);
  });

  it('G CONTROL: a reason dated AFTER the pairing started still ends the window at once as signed out, with its reason', async () => {
    statusReplies = [STALE_REVOKED, FRESH_REVOKED];
    pairReply = { atMs: 100, data: { success: true } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(10000);
    expect(statusRequests()).toBe(2);                                    // no further confirming re-reads
    expect(tone('pairing')).toBe('action');
    expect(screen.getByTestId('readiness-signed-out')).toHaveTextContent('ended by Omnivyra');
    expect(screen.queryByText(/signed in to Omnivyra for this company/)).toBeNull();
  });

  it('G CONTROL: outside a pairing a stale reason keeps today\'s rule (signed out, with its reason)', async () => {
    statusReplies = [STALE_REVOKED_PENDING];
    renderPanel();
    await advance(2);
    expect(tone('pairing')).toBe('action');
    expect(screen.getByTestId('readiness-signed-out')).toHaveTextContent('ended by Omnivyra');
  });

  it('G P4: success:true but the extension never reports the session: the "signed in" note does not stay', async () => {
    statusReplies = [NOT_SIGNED_IN];
    pairReply = { atMs: 100, data: { success: true } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(15000);
    expect(tone('pairing')).not.toBe('reported');
    expect(screen.queryByText(/signed in to Omnivyra for this company/)).toBeNull();
    expect(screen.queryByText(/Please try again/)).toBeNull();
  });

  it('G 4: an unconfirmed outcome says the extension checks automatically and to wait, keeping the sign-in button', async () => {
    statusReplies = [NOT_SIGNED_IN];
    pairReply = { atMs: 100, data: { success: false, pending: true, retryable: true, code: 'ACCEPT_UNVERIFIED', message: 'x' } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(15000);
    const note = screen.getByTestId('readiness-pair-note');
    expect(note).toHaveTextContent('checks the sign-in automatically');
    expect(note).toHaveTextContent('Wait');
    expect(note).not.toHaveTextContent(/try again/i);
    expect(screen.getByTestId('readiness-pair')).not.toBeDisabled();
  });

  // G review of 3204fcaed (a, b): after the confirm window ends UNCONFIRMED the row must not promise "a few seconds",
  // and the sign-in button next to the "wait" note must say when to use it.
  it('G a: after an unconfirmed window the row says "Still checking … Check again in a minute", not "a few seconds"', async () => {
    statusReplies = [NOT_SIGNED_IN];
    pairReply = { atMs: 100, data: { success: false, pending: true, retryable: true, code: 'ACCEPT_UNVERIFIED', message: 'x' } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(15000);
    expect(tone('pairing')).toBe('checking');
    expect(pairingText()).toMatch(/Still checking the sign-in\. Press Check again in a minute\./);
    expect(pairingText()).not.toMatch(/a few seconds/);
  });

  it('G a CONTROL: a pending answer with no sign-in here keeps "restoring … a few seconds" and offers no button', async () => {
    statusReplies = [PENDING];
    renderPanel();
    await advance(2);
    expect(pairingText()).toMatch(/still restoring its Omnivyra session\. This usually takes a few seconds\./);
    expect(screen.queryByTestId('readiness-pair')).toBeNull();
  });

  it('G b: the button beside the "wait" note is labelled for when to use it', async () => {
    statusReplies = [NOT_SIGNED_IN];
    pairReply = null;
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(60000);
    const btn = screen.getByTestId('readiness-pair');
    expect(btn).toHaveTextContent('Sign in again (only if still not signed in after a minute)');
    expect(btn).not.toBeDisabled();
  });

  it('G 5: while the pairing wait runs, a checking note appears after 5 s (not only a disabled button)', async () => {
    statusReplies = [NOT_SIGNED_IN];
    pairReply = null;
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(1000);
    expect(screen.queryByTestId('readiness-pair-note')).toBeNull();
    await advance(5000);
    expect(screen.getByTestId('readiness-pair-note')).toHaveTextContent('Checking');
  });

  // Coordinator RC8.4 addendum: RC8.4 adds `pending: acceptPending` to the GET_EXTENSION_STATUS reply (top level) as well
  // as to publicAuthView (auth.pending), and hides a stale reason at the source. The web keeps its own timestamp rule.
  it('RC8.4 status shape: a TOP-LEVEL pending:true is read (not settled, never a session, whatever auth says)', async () => {
    statusReplies = [{ ...SIGNED_IN, pending: true }];
    const p = bridge.requestProductExtensionStatus('salesnav');
    await jest.advanceTimersByTimeAsync(2);
    const s = await p;
    expect(s.readable).toBe(false);
    expect(s.pending).toBe(true);
    expect(bridge.isSettledProductStatus(s, null)).toBe(false);
  });

  it('RC8.4 status shape during a sign-in: { pending:true, isAuthenticated:false, signedOut:{ code, at: before start } } shows "Checking"', async () => {
    const RC84_PENDING_STALE = { ...NOT_SIGNED_IN, pending: true, auth: { ...NOT_SIGNED_IN.auth, pending: true }, signedOut: { code: 'SESSION_REVOKED', at: 1 } };
    statusReplies = [NOT_SIGNED_IN, RC84_PENDING_STALE];
    pairReply = { atMs: 100, data: { success: false, pending: true, retryable: true, code: 'ACCEPT_UNVERIFIED', message: 'x' } };
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(15000);
    expect(tone('pairing')).toBe('checking');
    expect(screen.queryByTestId('readiness-signed-out')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(claims()).toHaveLength(1);
  });

  it('G 2a (M3): pairProductExtension resolves PAIR_UNCONFIRMED after 46 s with no reply (never rejects)', async () => {
    const p = bridge.pairProductExtension(COMPANY, 'salesnav');
    const settled = p.then((r: { code?: string }) => r.code, (e: Error) => `rejected: ${e.message}`);
    await jest.advanceTimersByTimeAsync(46000);
    expect(await settled).toBe('PAIR_UNCONFIRMED');
  });

  it('G 2b (M3): no pair reply + NOT_SIGNED_IN x3 then SIGNED_IN: no alert after 47 s and the row is reported', async () => {
    statusReplies = [NOT_SIGNED_IN, NOT_SIGNED_IN, NOT_SIGNED_IN, SIGNED_IN];
    pairReply = null;
    renderPanel();
    await advance(2);
    fireEvent.click(screen.getByTestId('readiness-pair'));
    await advance(47000);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(tone('pairing')).toBe('reported');
  });

  it('CONTROL (engagement path unchanged): an unaddressed pairing still rejects after 15 s with no reply', async () => {
    const p = bridge.pairExtensionWithClaimCode(COMPANY);
    const settled = p.then(() => 'resolved', (e: Error) => e.message);
    await jest.advanceTimersByTimeAsync(14000);
    await jest.advanceTimersByTimeAsync(1100);
    expect(await settled).toBe('Timed out waiting for OMNIVYRA_CLAIM_CODE_RESULT');
  });
});

describe('G 6: the operational page readiness summary re-reads a pending extension (bounded)', () => {
  it('pending then signed in: the extension prerequisite leaves "Still being checked" without pressing Check again', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { default: SalesNavReadinessSummary } = require('../../../components/prospects/salesnav/request/SalesNavReadinessSummary');
    mockApiFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) });
    const probe = jest.fn()
      .mockResolvedValueOnce({ detected: true, readable: false, pending: true })
      .mockResolvedValue({ detected: true, readable: true, version: '1.0.3', runtimeId: 'rt', auth: { isAuthenticated: true, orgId: COMPANY, userId: 'u' }, signedOut: null });
    render(<SalesNavReadinessSummary companyId={COMPANY} setupState={{ state: 'loading' }} probe={probe} />);
    await advance(10);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sn-prereq-extension')).toBeInTheDocument();
    await advance(2000);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('sn-prereq-extension')).toBeNull();
  });
});

describe('G c: the readiness summary shows only the NEWEST extension read', () => {
  it('a slow older read (signed out) that lands after a newer Check again read (signed in) does not overwrite it', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { default: SalesNavReadinessSummary } = require('../../../components/prospects/salesnav/request/SalesNavReadinessSummary');
    mockApiFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) });
    let releaseOld: (v: unknown) => void = () => undefined;
    const OLD = { detected: true, readable: true, version: '1.0.3', runtimeId: 'rt', auth: { isAuthenticated: false, orgId: null, userId: null }, signedOut: { code: 'SIGNED_OUT', at: 1 } };
    const NEW = { detected: true, readable: true, version: '1.0.3', runtimeId: 'rt', auth: { isAuthenticated: true, orgId: COMPANY, userId: 'u' }, signedOut: null };
    const probe = jest.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { releaseOld = resolve; }))
      .mockResolvedValue(NEW);
    render(<SalesNavReadinessSummary companyId={COMPANY} setupState={{ state: 'loading' }} probe={probe} />);
    await advance(10);
    fireEvent.click(screen.getByTestId('sn-readiness-check-again'));
    await advance(10);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('sn-prereq-extension')).toBeNull();         // the newer read: signed in here
    await act(async () => { releaseOld(OLD); await jest.advanceTimersByTimeAsync(10); });
    expect(screen.queryByTestId('sn-prereq-extension')).toBeNull();         // the older read did not overwrite it
  });
});
