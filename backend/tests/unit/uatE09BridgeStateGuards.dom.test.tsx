/**
 * @jest-environment jsdom
 *
 * G W-4 (review of b75d42b5d): the state guards of hooks/useExtensionBridge.ts, each with the mutant it kills.
 *   WM9   a stale OLDER read (started before a pairing) that lands after the pairing's read is dropped;
 *   WM1b  a reason-less "signed out" IS believed once the bounded re-reads all say so;
 *   WM8   an auth answer that stays unknown on every re-read keeps the last known state (never "signed out");
 *   WM6   a background refresh never flips `loading` back on (every render is recorded, not only the settled one).
 * The one-read function is injected (useExtensionBridge's test options) so the order of answers is exact. The shared
 * poll throttle (5 s, module-wide) is respected by waiting it out between scenarios.
 */
import { act, renderHook, waitFor } from '@testing-library/react';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useExtensionBridge } = require('../../../hooks/useExtensionBridge');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const ST = { success: true, runtimeId: 'rt-1', version: '1.5.8', platforms: {}, signedOut: null };
const IN = { isAuthenticated: true, orgId: COMPANY, userId: 'u1' };
const OUT = { isAuthenticated: false, orgId: null, userId: null };
const ok = <T,>(value: T) => ({ status: 'fulfilled' as const, value });
const answer = (auth: unknown) => [ok(ST), ok(auth)];
const FAST: readonly number[] = Object.freeze([10, 10, 10]);
const throttle = () => new Promise((r) => setTimeout(r, 5300));

afterEach(() => { (window.postMessage as any).mockRestore?.(); });

it('WM9: a stale older read landing after the pairing\'s read is dropped', async () => {
  let releaseStale: (v: unknown) => void = () => {};
  const reads: number[] = [];
  const readOnce = jest.fn(() => {
    reads.push(reads.length + 1);
    if (reads.length === 1) return new Promise((r) => { releaseStale = r; });   // the background read, answered late
    return Promise.resolve(answer(IN));                                          // the pairing's confirmation read
  });
  (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { claim_code: 'C' } }) }));
  jest.spyOn(window, 'postMessage').mockImplementation(((msg: any) => {
    if (msg.type === 'OMNIVYRA_CLAIM_CODE') setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'OMNIVYRA_CLAIM_CODE_RESULT', data: { success: true } }, source: window })), 5);
  }) as never);
  const opts = { retryDelaysMs: FAST, readOnce };
  const { result, unmount } = renderHook(() => useExtensionBridge([], opts));
  await waitFor(() => expect(readOnce).toHaveBeenCalledTimes(1), { timeout: 5000 });       // scenario: the old read is in flight
  await act(async () => { await result.current.authenticateExtensionViaClaimCode(COMPANY); });
  expect(result.current.auth?.isAuthenticated).toBe(true);
  await act(async () => { releaseStale(answer(OUT)); await new Promise((r) => setTimeout(r, 50)); });
  expect(result.current.auth?.isAuthenticated).toBe(true);                                   // the stale answer did not land
  unmount();
}, 20000);

it('WM1b: a reason-less "signed out" is believed once every bounded re-read says so', async () => {
  await throttle();
  let signedIn = true;
  const readOnce = jest.fn(async () => answer(signedIn ? IN : OUT));
  const opts = { retryDelaysMs: FAST, readOnce };
  const { result, unmount } = renderHook(() => useExtensionBridge([], opts));
  await waitFor(() => expect(result.current.auth?.isAuthenticated).toBe(true), { timeout: 5000 });
  signedIn = false;
  await throttle();
  const before = readOnce.mock.calls.length;
  await act(async () => { await result.current.refresh(); });
  expect(readOnce.mock.calls.length - before).toBe(FAST.length + 1);                         // re-read, bounded
  expect(result.current.auth?.isAuthenticated).toBe(false);                                  // ...then believed
  unmount();
}, 30000);

it('WM8: an auth answer unknown on EVERY re-read keeps the last known state', async () => {
  await throttle();
  let unknown = false;
  const readOnce = jest.fn(async () => answer(unknown ? { isAuthenticated: false, error: 'Could not establish connection' } : IN));
  const opts = { retryDelaysMs: FAST, readOnce };
  const { result, unmount } = renderHook(() => useExtensionBridge([], opts));
  await waitFor(() => expect(result.current.auth?.isAuthenticated).toBe(true), { timeout: 5000 });
  unknown = true;
  await throttle();
  await act(async () => { await result.current.refresh(); });
  expect(result.current.auth?.isAuthenticated).toBe(true);
  expect(result.current.error).toBeNull();
  unmount();
}, 30000);

it('W-3: a definite sign-out reason is believed even when the auth answer errors', async () => {
  await throttle();
  let revoked = false;
  const readOnce = jest.fn(async () => (revoked
    ? [ok({ ...ST, signedOut: { code: 'SESSION_REVOKED', at: 1 } }), ok({ isAuthenticated: false, error: 'x' })]
    : answer(IN)));
  const opts = { retryDelaysMs: FAST, readOnce };
  const { result, unmount } = renderHook(() => useExtensionBridge([], opts));
  await waitFor(() => expect(result.current.auth?.isAuthenticated).toBe(true), { timeout: 5000 });
  revoked = true;
  await throttle();
  const before = readOnce.mock.calls.length;
  await act(async () => { await result.current.refresh(); });
  expect(readOnce.mock.calls.length - before).toBe(1);                                       // no re-reads needed
  expect(result.current.auth?.isAuthenticated).toBe(false);
  unmount();
}, 30000);

it('WM6: a background refresh never flips loading back on (every render recorded)', async () => {
  await throttle();
  const seen: boolean[] = [];
  const readOnce = jest.fn(async () => { await new Promise((r) => setTimeout(r, 30)); return answer(IN); });
  const opts = { retryDelaysMs: FAST, readOnce };
  const { result, unmount } = renderHook(() => { const b = useExtensionBridge([], opts); seen.push(b.loading); return b; });
  await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 5000 });
  const settledAt = seen.length;
  await throttle();
  // not wrapped in act: renders happen as React schedules them, each one recorded
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(readOnce.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
  await new Promise((r) => setTimeout(r, 200));
  expect(seen.slice(settledAt)).not.toContain(true);
  unmount();
}, 30000);
