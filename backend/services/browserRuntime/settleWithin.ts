/**
 * A bounded await for teardown steps: resolves 'ok' / 'error' when `work` settles, or 'timeout' after `ms`.
 * Never throws, never rejects; the timer never holds the process open. A step that settles after the timeout is
 * ignored (its result is dropped).
 *
 * Leaf module (no imports) so browserLauncher.ts and browserSecurity/* can share it without an import cycle
 * (browserLauncher -> launchBaseline -> secureBrowserContext).
 */
export type Settled = 'ok' | 'timeout' | 'error';

export function settleWithin(work: () => Promise<unknown> | unknown, ms: number): Promise<Settled> {
  return new Promise<Settled>((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve()
      .then(work)
      .then(() => { clearTimeout(timer); resolve('ok'); }, () => { clearTimeout(timer); resolve('error'); });
  });
}
