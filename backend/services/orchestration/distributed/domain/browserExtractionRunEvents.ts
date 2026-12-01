/**
 * Runtime Control Tower round 4 (Agent B) - the INTERNAL run-transition event channel (no imports, on purpose: the
 * Sales Navigator store emits through it without pulling the orchestration engine into the extension routes).
 *
 * WHAT IT IS: an in-process, server-side hook. There is NO HTTP route, NO public endpoint and nothing a client can
 * call: the only emitters are the store's own terminal / pause writes (salesNav/store.ts, after the guarded update
 * reported exactly one row changed). The only listener is installed by the domain workflow runtime's activation
 * (productionDomainBootWiring) - while that runtime is DISABLED there is no listener and an emit is a no-op.
 *
 * WHY IT CANNOT BE FORGED INTO A RESUME: the event is a HINT. The listener (browserExtractionResumeService) never
 * trusts its status: it re-reads the run row, requires the run to carry THIS company's workflow execution id
 * (080's workflow_execution_id) and that the execution is SUSPENDED on exactly that step; the resume itself is a
 * compare-and-set on the execution row. A stray, duplicate or late event at most causes one extra read.
 *
 * LOSSY BY CONSTRUCTION: transitions inside SQL functions (lease close-uncertain, handoff, reconcile,
 * stop-not-attempted, the lazy stale close) and events emitted in a process without the listener (the web process)
 * are not delivered. The reconciliation sweep (sweepSuspendedBrowserExtractions) resumes those.
 */

export interface RunTransitionEvent {
  readonly v: 1;
  readonly organizationId: string;
  readonly runId: string;
  /** The status the run moved to (terminal or a pause). A hint only - the listener re-reads the row. */
  readonly status: string;
  readonly code: string | null;
}

export type RunTransitionListener = (e: RunTransitionEvent) => unknown;

let listener: RunTransitionListener | null = null;

/** Install (or with null remove) THE listener. Called only by the domain runtime activation (and tests). */
export function setRunTransitionListener(fn: RunTransitionListener | null): void {
  listener = fn;
}

export function hasRunTransitionListener(): boolean {
  return listener !== null;
}

/** Emit, fire-and-forget: never throws, never awaits, never blocks or changes the write it reports. */
export function emitRunTransition(organizationId: string, runId: string, status: string, code: string | null): void {
  const fn = listener;
  if (!fn) return;
  try {
    const r = fn({ v: 1, organizationId, runId, status, code });
    if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(() => undefined);
  } catch { /* fail-safe: a listener fault never reaches the store */ }
}
