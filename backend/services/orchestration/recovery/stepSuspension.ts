/**
 * Runtime Control Tower (Agent B, round 4, 2026-11-29) - durable step SUSPENSION for the existing resumable engine.
 *
 * The engine (threadRuntime/resumableWorkflowEngine) has no wait primitive: a step completes or throws. A step that
 * must wait for an EXTERNAL outcome (a browser extraction run reaching a terminal state) throws one of the two typed
 * signals below. ReplayContinuationEngine recognises them:
 *
 *   StepAwaitingExternal -> the step is NOT checkpointed as completed (it re-runs on resume), the steps after it do
 *                           NOT run (failFast), a SUSPENSION MARKER checkpoint is recorded (recovery_progress of the
 *                           EXISTING thread_runtime_checkpoints row) and the execution moves running -> waiting
 *                           (an existing legal transition). The queue entry is acked without retry.
 *   StepTerminalOutcome  -> a decided NON-success outcome (failed / refused / cancelled / unknown / timeout): the
 *                           execution moves to 'failed' with the typed reason; it is never reported as completed and
 *                           never retried by the queue.
 *
 * Resuming is a compare-and-set on the execution row: waiting -> running happens for EXACTLY ONE caller
 * (claimResumeFromWaiting). A duplicate or late completion event finds the row no longer 'waiting' and resumes
 * nothing. The marker holds references only (run id, deadline) - never lead or person data.
 */
import type { ExecutionRecord, ExecutionStatus } from '@/backend/services/threadRuntime/threadRuntimeTypes';
import type { ExecutionStore } from '@/backend/services/threadRuntime/executionStore';

/**
 * The sweep run on every recovery tick of a STARTED distributed runtime (startupDistributedRuntime.ts), e.g.
 * sweepSuspendedBrowserExtractions. Registered only by the domain runtime activation: nothing is registered while
 * that runtime is disabled.
 */
let suspensionSweep: (() => Promise<unknown>) | null = null;
export function registerSuspensionSweep(fn: (() => Promise<unknown>) | null): void { suspensionSweep = fn; }
export function registeredSuspensionSweep(): (() => Promise<unknown>) | null { return suspensionSweep; }

/** The key under ExecutionCheckpoint.recoveryProgress that marks a suspended step. */
export const SUSPENSION_MARKER_KEY = 'awaitingExternal' as const;

export interface AwaitingExternalMarker {
  readonly v: 1;
  /** The suspended step (re-runs on resume). */
  readonly stepId: string;
  /** What the step waits for. Ids only. */
  readonly ref: { readonly type: 'salesnav_run'; readonly runId: string | null };
  /** The lifecycle last observed (diagnostics only; the authoritative state is re-read on resume). */
  readonly lastObserved: string;
  readonly suspendedAt: string;
  /** After this the step resolves with a TIMEOUT outcome (never success). null = no deadline. */
  readonly deadlineAt: string | null;
  /**
   * Round 4 R-3: what a continuation needs to rebuild the suspended workflow - so a wake-up never depends on a
   * retained queue row (the compactor prunes completed entries after 7 days; a wait may last 30). Opaque to the
   * engine; written by the suspending step. Settings and ids only - never a lead, member, URL or user.
   */
  readonly resume: Readonly<Record<string, unknown>> | null;
}

/** Thrown by a step that must wait for an external outcome. */
export class StepAwaitingExternal extends Error {
  readonly signal = 'awaiting_external' as const;
  constructor(readonly marker: Omit<AwaitingExternalMarker, 'v' | 'suspendedAt' | 'stepId' | 'resume'> & { readonly suspendedAt?: string; readonly resume?: Readonly<Record<string, unknown>> | null }) {
    super(`step awaiting external outcome (${marker.ref.type}:${marker.ref.runId ?? 'none'}; observed ${marker.lastObserved})`);
    this.name = 'StepAwaitingExternal';
  }
}

/** Thrown by a step whose external outcome is DECIDED and is not a success. */
export class StepTerminalOutcome extends Error {
  readonly signal = 'terminal_outcome' as const;
  constructor(readonly outcome: string, readonly detail: string | null, readonly ref: Record<string, unknown> | null = null) {
    super(`terminal outcome ${outcome}${detail ? `:${detail}` : ''}`);
    this.name = 'StepTerminalOutcome';
  }
}

export const isAwaitingExternal = (e: unknown): e is StepAwaitingExternal =>
  !!e && typeof e === 'object' && (e as { signal?: unknown }).signal === 'awaiting_external';
export const isTerminalOutcome = (e: unknown): e is StepTerminalOutcome =>
  !!e && typeof e === 'object' && (e as { signal?: unknown }).signal === 'terminal_outcome';

/** The failure_reason written for a terminal outcome. Never contains person data (outcome + closed code). */
export const terminalFailureReason = (stepId: string, e: Pick<StepTerminalOutcome, 'outcome' | 'detail'>): string =>
  `terminal:${stepId}:${e.outcome}${e.detail ? `:${e.detail}` : ''}`.slice(0, 500);

function markerOf(progress: unknown): AwaitingExternalMarker | null {
  const m = progress && typeof progress === 'object' ? (progress as Record<string, unknown>)[SUSPENSION_MARKER_KEY] : null;
  if (!m || typeof m !== 'object') return null;
  const r = m as Record<string, unknown>;
  const ref = r.ref as Record<string, unknown> | undefined;
  if (r.v !== 1 || typeof r.stepId !== 'string' || !ref || ref.type !== 'salesnav_run') return null;
  return {
    v: 1, stepId: r.stepId,
    ref: { type: 'salesnav_run', runId: typeof ref.runId === 'string' ? ref.runId : null },
    lastObserved: typeof r.lastObserved === 'string' ? r.lastObserved : 'unknown',
    suspendedAt: typeof r.suspendedAt === 'string' ? r.suspendedAt : new Date(0).toISOString(),
    deadlineAt: typeof r.deadlineAt === 'string' ? r.deadlineAt : null,
    resume: r.resume && typeof r.resume === 'object' ? (r.resume as Record<string, unknown>) : null,
  };
}

/**
 * The suspension marker of an execution that is 'waiting' on an external outcome. null = not suspended on an external
 * outcome; 'unreadable' = the store did not answer (TRANSIENT: retry later; never "not suspended");
 * 'contradictory' = the persisted markers contradict each other (PERMANENT - they never change: the sweep fails the
 * execution terminal, failContradictedSuspension; never success, never a guess).
 *
 * NO single checkpoint is trusted by position (round 4 R-4 / N-3): replay_checkpoint_id is bumped best-effort and
 * takenAt comes from whichever worker's clock wrote it - the table has no monotonic per-execution sequence
 * (20260808_thread_runtime_executions.sql: checkpoint_id text, taken_at = caller time). Instead every marker of a
 * step that is still PENDING (not in any checkpoint's completed set) is considered:
 *   - they must name ONE step, and at most one run id - else 'contradictory' (round 4 M-1);
 *   - the deadline is the EARLIEST one and suspendedAt the earliest, so clock skew can only bring a timeout forward,
 *     never postpone it; runId is the non-null one; resume / lastObserved / checkpointId come from the newest by
 *     takenAt (the resume settings are identical across re-suspensions; the checkpoint id only names the dedup key).
 */
export async function readSuspensionMarker(
  store: Pick<ExecutionStore, 'getCheckpoint' | 'listCheckpoints'>, exec: Pick<ExecutionRecord, 'executionId' | 'executionStatus' | 'replayCheckpointId'>,
): Promise<{ checkpointId: string; marker: AwaitingExternalMarker } | null | 'unreadable' | 'contradictory'> {
  if (exec.executionStatus !== 'waiting') return null;
  let all;
  try { all = await store.listCheckpoints(exec.executionId); } catch { return 'unreadable'; }
  const completed = new Set<string>();
  for (const c of all) for (const id of c.completedNodeOperationIds ?? []) completed.add(id);
  const found: Array<{ checkpointId: string; takenAt: string; marker: AwaitingExternalMarker }> = [];
  for (const c of all) {
    const m = markerOf(c.recoveryProgress);
    if (m && !completed.has(m.stepId)) found.push({ checkpointId: c.checkpointId, takenAt: c.takenAt, marker: m });
  }
  if (found.length === 0) return null;
  if (new Set(found.map((f) => f.marker.stepId)).size !== 1) return 'contradictory';
  const runIds = new Set(found.map((f) => f.marker.ref.runId).filter((r): r is string => r !== null));
  if (runIds.size > 1) return 'contradictory';
  let newest = found[0];
  for (const f of found) if (f.takenAt >= newest.takenAt) newest = f;
  const deadlines = found.map((f) => f.marker.deadlineAt).filter((d): d is string => d !== null).sort();
  const suspended = found.map((f) => f.marker.suspendedAt).sort();
  return {
    checkpointId: newest.checkpointId,
    marker: { ...newest.marker, ref: { type: 'salesnav_run', runId: runIds.size ? [...runIds][0] : null },
      deadlineAt: deadlines[0] ?? null, suspendedAt: suspended[0] },
  };
}

/** A store that can compare-and-set the execution status atomically (SupabaseExecutionStore). */
export interface CasCapableExecutionStore {
  casExecutionStatus(input: {
    executionId: string; from: ExecutionStatus; to: ExecutionStatus;
    patch?: { heartbeatAt?: string; failureReason?: string | null; completedAt?: string | null };
  }): Promise<'ok' | 'not_in_expected_state' | 'unreadable'>;
}
const isCasCapable = (s: unknown): s is CasCapableExecutionStore =>
  !!s && typeof (s as { casExecutionStatus?: unknown }).casExecutionStatus === 'function';

// In-process stores (the in-memory default) have no conditional update: serialise the read-compare-write per
// execution inside this process. That is exact for a single-process store; the durable store uses a real CAS.
const inProcessLocks = new Map<string, Promise<unknown>>();
async function withInProcessLock<T>(key: string, body: () => Promise<T>): Promise<T> {
  const prior = inProcessLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  const chained = prior.then(() => mine);
  inProcessLocks.set(key, chained);
  try {
    await prior;
    return await body();
  } finally {
    release();
    if (inProcessLocks.get(key) === chained) inProcessLocks.delete(key);
  }
}

/**
 * THE compare-and-set out of a suspension: 'waiting' -> `to` for exactly one caller.
 *   to 'running': a resume (the suspended step re-runs, then the dependent steps);
 *   to 'failed':  a workflow cancellation of the suspended step.
 * 'not_waiting' = someone else already resumed/cancelled it (or it never suspended) - the caller does nothing.
 */
export async function claimFromWaiting(
  store: ExecutionStore, executionId: string, to: 'running' | 'failed',
  opts: { nowIso?: string; failureReason?: string } = {},
): Promise<'claimed' | 'not_waiting' | 'unreadable'> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const patch = to === 'running'
    ? { heartbeatAt: nowIso }
    : { heartbeatAt: nowIso, failureReason: opts.failureReason ?? 'cancelled', completedAt: nowIso };
  if (isCasCapable(store)) {
    let r: 'ok' | 'not_in_expected_state' | 'unreadable';
    try { r = await store.casExecutionStatus({ executionId, from: 'waiting', to, patch }); } catch { r = 'unreadable'; }
    return r === 'ok' ? 'claimed' : r === 'unreadable' ? 'unreadable' : 'not_waiting';
  }
  return withInProcessLock(`exec:${executionId}`, async () => {
    let cur: ExecutionRecord | null;
    try { cur = await store.getExecution(executionId); } catch { return 'unreadable' as const; }
    if (!cur || cur.executionStatus !== 'waiting') return 'not_waiting' as const;
    try { await store.updateExecution(executionId, { executionStatus: to, ...patch }); } catch { return 'unreadable' as const; }
    return 'claimed' as const;
  });
}

/**
 * The recovery coordinator's gate for a QUEUE-CLAIMED execution: null = proceed; otherwise the no-op detail.
 * Round 4 R-1: it proceeds ONLY from pending / running / recovering, or from 'waiting' WITH a suspension marker when
 * this caller is a continuation that wins the resume compare-and-set. Every other status (failed - e.g. a workflow
 * cancel or a timeout -, abandoned, waiting without a marker, anything unknown) is left alone: a claim never
 * reopens a decided execution. A suspended execution resumes only through the step that suspended it (an empty or
 * suppressed build must never "complete" a workflow whose await step did not run).
 */
export async function suspendedResumeGate(
  store: ExecutionStore, exec: ExecutionRecord, input: { resumeSuspended?: boolean; stepIds: string[] },
): Promise<string | null> {
  if (exec.executionStatus === 'pending' || exec.executionStatus === 'running' || exec.executionStatus === 'recovering') return null;
  if (exec.executionStatus !== 'waiting') return `claimed_execution_not_runnable:${exec.executionStatus}`;
  const sus = await readSuspensionMarker(store, exec);
  if (sus === 'unreadable') return 'suspension_marker_unreadable';
  if (sus === 'contradictory') return 'suspension_marker_contradictory';
  if (!sus) return 'claimed_execution_not_runnable:waiting_without_marker';
  if (!input.resumeSuspended) return `suspended: ${sus.marker.stepId} awaits ${sus.marker.ref.type}`;
  if (!input.stepIds.includes(sus.marker.stepId)) return `suspended: ${sus.marker.stepId} not in the built steps`;
  const claim = await claimFromWaiting(store, exec.executionId, 'running');
  return claim === 'claimed' ? null : `suspension_resume_not_claimed:${claim}`;
}

/** Round 4 M-1: the failure_reason of an execution whose persisted suspension markers contradict each other. */
export const SUSPENSION_CONTRADICTION_REASON = 'terminal:suspension_contradiction';

/**
 * Round 4 M-1: a PERMANENT contradiction (readSuspensionMarker 'contradictory') would otherwise wedge the execution
 * forever (the gate, the waker and the reconciler all leave a suspended execution alone). It is failed terminal with
 * the same compare-and-set out of 'waiting' as a resume or a cancel, so of concurrent sweeps exactly one does it.
 */
export async function failContradictedSuspension(
  store: ExecutionStore, executionId: string,
): Promise<'claimed' | 'not_waiting' | 'unreadable'> {
  return claimFromWaiting(store, executionId, 'failed', { failureReason: SUSPENSION_CONTRADICTION_REASON });
}
