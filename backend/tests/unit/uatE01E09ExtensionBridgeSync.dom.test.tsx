/**
 * @jest-environment jsdom
 *
 * Owner UAT 2026-12-03 (package I), the Engagement page's extension bridge (hooks/useExtensionBridge.ts) and its
 * auto-pairing (hooks/useBrowserAssist.ts):
 *   UAT-01  a status request posted before the extension's page bridge listens is lost: the bridge re-reads on a
 *           bounded schedule instead of needing a hard refresh;
 *   UAT-08  after a successful pairing the page reads the NEW state. refresh() is throttled (5 s) and joins a read in
 *           flight, so the post-pairing read was skipped and the page kept "Connect extension" (and auto-paired again);
 *           during the server's re-pair cooldown the page does not auto-pair, and it pairs once when it ends;
 *   UAT-09  a valid session is never dropped by a transient answer: an auth reply the extension could not produce
 *           ({ isAuthenticated:false, error } / RC7 { pending:true }), a missed reply, or a woken worker's
 *           "signed out" with no reason are re-read, not believed; and an unknown sign-in state never starts a pairing.
 * The extension is simulated at the postMessage boundary (the same envelope commandCenterBridge.js answers).
 */
import { act, renderHook, waitFor } from '@testing-library/react';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const bridge = require('../../../hooks/useExtensionBridge');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const assist = require('../../../hooks/useBrowserAssist');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PairingRefusalError } = require('../../../hooks/extensionPairingRefusal');

const { classifyBridgeRead, readExtensionWithRetry, useExtensionBridge } = bridge;
const COMPANY = '11111111-2222-4333-8444-555555555555';
const ok = <T,>(value: T) => ({ status: 'fulfilled' as const, value });
const fail = () => ({ status: 'rejected' as const, reason: new Error('Timed out') });
const ST = (over: Record<string, unknown> = {}) => ({ success: true, runtimeId: 'rt-1', version: '1.5.8', platforms: {}, signedOut: null, ...over });
const SIGNED_IN = { isAuthenticated: true, orgId: COMPANY, userId: 'u1' };
const SIGNED_OUT = { isAuthenticated: false, orgId: null, userId: null };

describe('classifyBridgeRead', () => {
  const prevIn = { status: ST(), auth: SIGNED_IN };
  it('CONTROL: a real answer is ok', () => {
    expect(classifyBridgeRead(ok(ST()), ok(SIGNED_IN), null).kind).toBe('ok');
    expect(classifyBridgeRead(ok(ST()), ok(SIGNED_OUT), null).kind).toBe('ok');
  });
  it('no status answer / success:false = unreachable', () => {
    expect(classifyBridgeRead(fail(), ok(SIGNED_IN), null).kind).toBe('unreachable');
    expect(classifyBridgeRead(ok({ success: false, message: 'x' }), ok(SIGNED_IN), null).kind).toBe('unreachable');
  });
  it('an auth answer without a state (timeout, bridge error, RC7 pending) = auth_unknown, never "signed out"', () => {
    expect(classifyBridgeRead(ok(ST()), fail(), prevIn).kind).toBe('auth_unknown');
    expect(classifyBridgeRead(ok(ST()), ok({ isAuthenticated: false, error: 'Could not establish connection' }), prevIn).kind).toBe('auth_unknown');
    expect(classifyBridgeRead(ok(ST()), ok({ isAuthenticated: false, pending: true }), prevIn).kind).toBe('auth_unknown');
  });
  it('signed in -> "signed out" with NO reason on the same runtime = unconfirmed (a woken worker)', () => {
    expect(classifyBridgeRead(ok(ST()), ok(SIGNED_OUT), prevIn).kind).toBe('unconfirmed_signout');
  });
  it('CONTROL: a sign-out WITH a reason, or on another runtime, is believed at once', () => {
    expect(classifyBridgeRead(ok(ST({ signedOut: { code: 'SESSION_REVOKED', at: 1 } })), ok(SIGNED_OUT), prevIn).kind).toBe('ok');
    expect(classifyBridgeRead(ok(ST({ runtimeId: 'rt-2' })), ok(SIGNED_OUT), prevIn).kind).toBe('ok');
  });
});

describe('readExtensionWithRetry (bounded)', () => {
  const noSleep = async () => {};
  it('UAT-01: a bridge that answers only on the 3rd read is found (no hard refresh)', async () => {
    let n = 0;
    const read = jest.fn(async () => { n += 1; return n < 3 ? [fail(), fail()] : [ok(ST()), ok(SIGNED_OUT)]; });
    const r = await readExtensionWithRetry(read, null, [1, 1, 1], undefined, noSleep);
    expect(r.kind).toBe('ok');
    expect(read).toHaveBeenCalledTimes(3);
  });
  it('is BOUNDED: no extension -> exactly delays.length + 1 reads, then unreachable', async () => {
    const read = jest.fn(async () => [fail(), fail()]);
    const r = await readExtensionWithRetry(read, null, [1, 1, 1], undefined, noSleep);
    expect(r.kind).toBe('unreachable');
    expect(read).toHaveBeenCalledTimes(4);
  });
});

/** A simulated extension behind the page bridge. */
function installExtension(state: { auth: Record<string, unknown>; statusOver?: Record<string, unknown>; authReplies?: unknown[]; silentStatus?: number }) {
  const posted: any[] = [];
  const reply = (data: unknown) => setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data, source: window })), 5);
  jest.spyOn(window, 'postMessage').mockImplementation(((msg: any) => {
    posted.push(msg);
    if (msg.type === 'OMNIVYRA_EXTENSION_STATUS_REQUEST') {
      if (state.silentStatus && state.silentStatus > 0) { state.silentStatus -= 1; return; }   // a lost request
      reply({ type: 'OMNIVYRA_EXTENSION_STATUS_RESPONSE', data: ST(state.statusOver) });
    }
    if (msg.type === 'OMNIVYRA_REQUEST_AUTH_STATE') {
      const next = state.authReplies && state.authReplies.length ? state.authReplies.shift() : state.auth;
      reply({ type: 'OMNIVYRA_EXTENSION_AUTH_STATE', data: next });
    }
    if (msg.type === 'OMNIVYRA_CLAIM_CODE') {
      state.auth = SIGNED_IN;                     // the worker stores the session, then answers
      reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', data: { success: true } });
    }
  }) as never);
  return posted;
}

describe('useExtensionBridge (the Engagement page)', () => {
  beforeEach(() => {
    (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { claim_code: 'CLAIM-1' } }) }));
  });
  afterEach(() => { (window.postMessage as any).mockRestore?.(); });

  it('UAT-08: right after a pairing the hook reports the session (the throttled refresh no longer swallows it)', async () => {
    installExtension({ auth: SIGNED_OUT });
    const { result, unmount } = renderHook(() => useExtensionBridge([]));
    await waitFor(() => expect(result.current.auth).toEqual(expect.objectContaining({ isAuthenticated: false })), { timeout: 8000 });
    // pair within the 5 s throttle window of the read that just ran
    await act(async () => { await result.current.authenticateExtensionViaClaimCode(COMPANY); });
    expect(result.current.auth?.isAuthenticated).toBe(true);
    unmount();
  }, 15000);

  it('UAT-09: a transient "couldn\'t reach the worker" auth answer keeps the valid session', async () => {
    await new Promise((r) => setTimeout(r, 5200));   // outside the previous test's 5 s shared-poll throttle
    const ext = { auth: SIGNED_IN as Record<string, unknown>, authReplies: [] as unknown[] };
    installExtension(ext);
    const { result, unmount } = renderHook(() => useExtensionBridge([]));
    await waitFor(() => expect(result.current.auth?.isAuthenticated).toBe(true), { timeout: 8000 });
    // tab returns: the woken worker's first answers carry no state
    ext.authReplies = [{ isAuthenticated: false, error: 'Could not establish connection' }, { isAuthenticated: false }];
    const seen: boolean[] = [];
    const stop = setInterval(() => seen.push(result.current.auth?.isAuthenticated === true), 50);
    await act(async () => { window.dispatchEvent(new Event('focus')); await new Promise((r) => setTimeout(r, 6000)); });
    // (focus may fall inside the 5 s throttle; drive one read directly as well)
    await act(async () => { await (result.current.refresh as () => Promise<void>)(); await new Promise((r) => setTimeout(r, 5000)); });
    clearInterval(stop);
    expect(seen.every(Boolean)).toBe(true);
    expect(result.current.auth?.isAuthenticated).toBe(true);
    expect(result.current.error).toBeNull();
    unmount();
  }, 40000);

  it('UAT-01: the first status request is lost (bridge not listening yet) - the hook still finds the extension', async () => {
    await new Promise((r) => setTimeout(r, 5200));
    installExtension({ auth: SIGNED_OUT, silentStatus: 1 });
    const { result, unmount } = renderHook(() => useExtensionBridge([]));
    await waitFor(() => expect(result.current.status?.runtimeId).toBe('rt-1'), { timeout: 15000 });
    unmount();
  }, 25000);
});

describe('useBrowserAssist auto-pairing guards', () => {
  function harness(deps: { auth: unknown; authenticate: jest.Mock }) {
    return renderHook((p: { auth: unknown }) => {
      const state = assist.useBrowserAssistState();
      const h = assist.useBrowserAssistHandlers(state, {
        organizationId: COMPANY, extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: p.auth as any, extensionError: null,
        authenticateExtensionViaClaimCode: deps.authenticate, setBrowserPlatformEnabled: jest.fn(), triggerPlatformSync: jest.fn(),
        executePlatformAction: jest.fn(), refreshExtension: jest.fn(), setWorkspacePlatformEnabled: jest.fn(), refreshWorkspacePreferences: jest.fn(),
        syncLinkedInNow: jest.fn(), refreshLinkedInOverview: jest.fn(), getBrowserActionPlatform: (x: string) => x, getBrowserPlatformState: () => null,
        refresh: jest.fn(), refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(), refreshMessages: jest.fn(),
      });
      assist.useBrowserAssistEffects(state, {
        organizationId: COMPANY, extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: p.auth as any, extensionError: null,
        bootstrapExtensionAuth: h.bootstrapExtensionAuth, syncableBrowserPlatforms: [], runPlatformSyncAndRefresh: jest.fn(), browserAssistEnabled: false,
      });
      return { state, h };
    }, { initialProps: { auth: deps.auth } });
  }

  it('UAT-09: an UNKNOWN sign-in state (auth null, extension answered) never starts a pairing', async () => {
    const authenticate = jest.fn(async () => ({ success: true }));
    harness({ auth: null, authenticate });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(authenticate).not.toHaveBeenCalled();
  });
  it('CONTROL: a known "signed out" does auto-pair', async () => {
    const authenticate = jest.fn(async () => ({ success: true }));
    harness({ auth: { isAuthenticated: false }, authenticate });
    await waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
  });
  it('UAT-08: inside the server cooldown nothing re-pairs; when it ends the page pairs once by itself', async () => {
    const authenticate: jest.Mock = jest.fn(async (): Promise<unknown> => { throw new PairingRefusalError('wait', 'PAIRING_RECENTLY_REVOKED', Date.now() + 600); });
    const { result, rerender } = harness({ auth: { isAuthenticated: false }, authenticate });
    await waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
    // re-reads during the cooldown (new auth objects, focus) must not try again
    rerender({ auth: { isAuthenticated: false } });
    await act(async () => { window.dispatchEvent(new Event('focus')); await result.current.h.bootstrapExtensionAuth(); });
    expect(authenticate).toHaveBeenCalledTimes(1);
    authenticate.mockImplementation(async () => ({ success: true }));
    await waitFor(() => expect(authenticate).toHaveBeenCalledTimes(2), { timeout: 3000 });
  });
});
