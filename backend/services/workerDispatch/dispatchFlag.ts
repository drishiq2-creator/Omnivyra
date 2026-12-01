/**
 * WORKER-DISPATCH (A-Q7): the ONE switch for the Sales Navigator Playwright worker dispatch. Strict 'true', default
 * OFF. Pure (no imports) so backend/workers/main.ts can read it before loading anything else: with the flag off the
 * dispatch module is never even imported, no timer starts and no worker_health row is written - so the Control Tower's
 * worker-availability read finds no healthy worker and never selects Playwright.
 */
export const SALESNAV_WORKER_DISPATCH_FLAG = 'SALESNAV_WORKER_DISPATCH_ENABLED' as const;

export function salesNavWorkerDispatchEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[SALESNAV_WORKER_DISPATCH_FLAG] === 'true';
}
