/**
 * Runtime Control Tower round 4 (Agent B) - waking a SUSPENDED browser_extraction workflow, over the EXISTING engine:
 * the thread_runtime execution row (status 'waiting'), its checkpoint chain (the suspension marker), and the
 * thread_runtime queue (ONE 'execution_continuation' entry). No new engine, queue, table or scheduler.
 *
 *   onRunTransition(event)   the internal completion event (browserExtractionRunEvents.ts). A HINT: the run is
 *                            re-read; only a run created by THIS company's workflow step (080 workflow_execution_id +
 *                            workflow_step_id 'bx_submit') whose execution is suspended on bx_await is considered.
 *   sweepSuspendedBrowserExtractions()
 *                            the reconciliation sweep (the distributed runtime's existing recovery tick): every
 *                            suspended bx_await whose run is final, gone, or past its deadline is woken - this covers
 *                            events that were never delivered (SQL-side transitions, another process, a restart).
 *   cancelBrowserExtractionWorkflow()
 *                            workflow cancel -> compare-and-set the suspended execution to 'failed'
 *                            (terminal:bx_await:cancelled:workflow_cancelled), THEN cancel the run through the Control
 *                            Tower (executionLifecycle.cancelExtraction). The reverse direction (run cancelled ->
 *                            step cancelled) is the normal wake-up: bx_await reads 'cancelled' and fails terminal.
 *
 * Waking only ENQUEUES; it never runs a step and never changes the execution. The resume is decided by the
 * recovery coordinator's compare-and-set (waiting -> running) when the continuation is claimed, so a duplicate or
 * late event, a second sweep, or two processes waking at once resume the workflow at most once. Dedup key
 * `bx_resume:<executionId>:<marker checkpoint>` additionally collapses concurrent wake-ups into one live entry.
 */
import { getDefaultExecutionStore, type ExecutionStore } from '@/backend/services/threadRuntime/executionStore';
import { getDefaultExecutionQueue, type DistributedExecutionQueue } from '../../distributedExecutionQueue';
import { claimFromWaiting, failContradictedSuspension, readSuspensionMarker } from '../../../recovery/stepSuspension';
import { cancelExtraction, readExtractionExecution } from '../../../../automationControlPlane/executionLifecycle';
import { BROWSER_EXTRACTION_STEP_IDS, resumePayloadFor } from '../browserExtractionWorkflowStepBuilder';
import { setRunTransitionListener, type RunTransitionEvent } from '../browserExtractionRunEvents';

/** The run as the waker needs it (ExecutionView fields). Ids, lifecycle and the 080 correlation only. */
export interface RunCorrelationView {
  readonly runId: string;
  readonly lifecycle: string;
  readonly final: boolean;
  readonly submission: { readonly source: string | null; readonly workflowExecutionId: string | null; readonly stepId: string | null };
}

export interface BrowserExtractionResumeDeps {
  readonly executionStore?: ExecutionStore;
  readonly queue?: DistributedExecutionQueue;
  /** By run id (the event path). Default: readExtractionExecution. */
  readonly readRun?: (organizationId: string, runId: string) => Promise<RunCorrelationView | null | 'unreadable'>;
  /** By the step execution's submission key (the sweep / cancel path). Default: readExtractionExecution. */
  readonly readBySubmission?: (organizationId: string, executionId: string) => Promise<RunCorrelationView | null | 'unreadable'>;
  /** The Control Tower cancel. Default: executionLifecycle.cancelExtraction. */
  readonly cancelRun?: (organizationId: string, runId: string) => Promise<'cancelled' | 'not_open' | 'unreadable' | 'not_found'>;
  readonly now?: () => number;
}

export type WakeOutcome =
  | 'resume_enqueued' | 'not_workflow' | 'run_not_found' | 'unreadable' | 'execution_not_found' | 'tenant_mismatch'
  | 'not_suspended' | 'run_mismatch' | 'payload_missing' | 'failed_contradiction' | `kept_suspended:${string}`;

const SUBMIT = BROWSER_EXTRACTION_STEP_IDS.submit;
const AWAIT = BROWSER_EXTRACTION_STEP_IDS.await;

const defaultReadRun = async (org: string, runId: string) =>
  readExtractionExecution({ organizationId: org, initiatedBy: null }, { runId });
const defaultReadBySubmission = async (org: string, executionId: string) =>
  readExtractionExecution({ organizationId: org, initiatedBy: null },
    { submission: { source: 'workflow', idempotencyKey: `${executionId}:${SUBMIT}` } });

/** THE internal completion event handler. Never throws. */
export async function onRunTransition(e: RunTransitionEvent, deps: BrowserExtractionResumeDeps = {}): Promise<WakeOutcome> {
  try {
    const view = await (deps.readRun ?? defaultReadRun)(e.organizationId, e.runId);
    if (view === 'unreadable') return 'unreadable';
    if (!view) return 'run_not_found';
    const sub = view.submission;
    if (sub.source !== 'workflow' || !sub.workflowExecutionId || sub.stepId !== SUBMIT) return 'not_workflow';
    return await wakeIfDue(e.organizationId, sub.workflowExecutionId, view, deps);
  } catch {
    return 'unreadable';
  }
}

async function wakeIfDue(
  organizationId: string, executionId: string, view: RunCorrelationView | null | 'unreadable', deps: BrowserExtractionResumeDeps,
): Promise<WakeOutcome> {
  const store = deps.executionStore ?? getDefaultExecutionStore();
  const exec = await store.getExecution(executionId);
  if (!exec) return 'execution_not_found';
  // the run's tenant IS the execution's tenant, or nothing happens (a run can never wake another company's workflow)
  if (exec.companyId !== organizationId) return 'tenant_mismatch';
  const sus = await readSuspensionMarker(store, exec);
  if (sus === 'unreadable') return 'unreadable';
  if (sus === 'contradictory') return contradiction(store, executionId);
  if (!sus || sus.marker.stepId !== AWAIT) return 'not_suspended';
  if (view && view !== 'unreadable' && sus.marker.ref.runId && view.runId !== sus.marker.ref.runId) return 'run_mismatch';
  const nowMs = (deps.now ?? Date.now)();
  const pastDeadline = sus.marker.deadlineAt !== null && Date.parse(sus.marker.deadlineAt) <= nowMs;
  const due = view === null || (view !== 'unreadable' && view.final) || pastDeadline;
  if (!due) return `kept_suspended:${view === 'unreadable' ? 'unreadable' : view.lifecycle}`;

  const queue = deps.queue ?? getDefaultExecutionQueue();
  // R-3: rebuilt from the marker + the execution row (no dependency on a retained queue row); a marker written before
  // R-3 (no `resume`) falls back to the execution's own start entry while it is still retained
  let payload = resumePayloadFor(exec, sus.marker.resume);
  if (!payload) {
    const original = (await queue.listByExecution(executionId))
      .filter((q) => (q.payload as { workflowType?: unknown } | null)?.workflowType === 'browser_extraction')
      .sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso))[0];
    payload = original?.payload ? { ...original.payload } : null;
  }
  if (!payload) return 'payload_missing';
  await queue.enqueue({
    executionId, companyId: exec.companyId, kind: 'execution_continuation',
    dedupKey: `bx_resume:${executionId}:${sus.checkpointId}`,
    payload,
  });
  return 'resume_enqueued';
}

/** M-1: a permanent marker contradiction fails the execution terminal (CAS out of 'waiting': exactly once). */
async function contradiction(store: ExecutionStore, executionId: string): Promise<WakeOutcome> {
  const r = await failContradictedSuspension(store, executionId);
  return r === 'claimed' ? 'failed_contradiction' : r === 'unreadable' ? 'unreadable' : 'not_suspended';
}

/**
 * The reconciliation sweep: wake every suspended bx_await whose run is final / gone / past the deadline. Bounded.
 * Never throws (one failing execution never stops the sweep).
 */
export async function sweepSuspendedBrowserExtractions(
  deps: BrowserExtractionResumeDeps & { readonly limit?: number } = {},
): Promise<{ examined: number; woken: number; outcomes: Record<string, number> }> {
  const store = deps.executionStore ?? getDefaultExecutionStore();
  const outcomes: Record<string, number> = {};
  let examined = 0; let woken = 0;
  let waiting: Awaited<ReturnType<ExecutionStore['listExecutions']>> = [];
  try { waiting = await store.listExecutions({ status: 'waiting', limit: Math.max(1, Math.min(500, deps.limit ?? 100)) }); } catch { return { examined, woken, outcomes: { unreadable: 1 } }; }
  for (const exec of waiting) {
    examined += 1;
    let out: WakeOutcome;
    try {
      const sus = await readSuspensionMarker(store, exec);
      if (sus === 'contradictory') out = await contradiction(store, exec.executionId);
      else if (!sus || sus === 'unreadable' || sus.marker.stepId !== AWAIT) { out = sus === 'unreadable' ? 'unreadable' : 'not_suspended'; }
      else {
        const view = await (deps.readBySubmission ?? defaultReadBySubmission)(exec.companyId, exec.executionId);
        out = await wakeIfDue(exec.companyId, exec.executionId, view, deps);
      }
    } catch { out = 'unreadable'; }
    if (out === 'resume_enqueued') woken += 1;
    outcomes[out] = (outcomes[out] ?? 0) + 1;
  }
  return { examined, woken, outcomes };
}

/**
 * Workflow cancel -> run cancel. The suspended execution is closed FIRST (compare-and-set waiting -> failed, so no
 * wake-up can resume it afterwards), then the run is cancelled through the Control Tower. An execution that is not
 * suspended (its await step is running right now) still gets its run cancelled: the step then observes 'cancelled'
 * and fails terminal.
 */
export async function cancelBrowserExtractionWorkflow(
  input: { organizationId: string; executionId: string }, deps: BrowserExtractionResumeDeps = {},
): Promise<{ workflow: 'cancelled' | 'not_suspended' | 'execution_not_found' | 'tenant_mismatch' | 'unreadable';
             run: 'cancelled' | 'not_open' | 'unreadable' | 'not_found' | 'not_attempted' }> {
  const store = deps.executionStore ?? getDefaultExecutionStore();
  let exec;
  try { exec = await store.getExecution(input.executionId); } catch { return { workflow: 'unreadable', run: 'not_attempted' }; }
  if (!exec) return { workflow: 'execution_not_found', run: 'not_attempted' };
  if (exec.companyId !== input.organizationId) return { workflow: 'tenant_mismatch', run: 'not_attempted' };
  const claim = await claimFromWaiting(store, input.executionId, 'failed', { failureReason: `terminal:${AWAIT}:cancelled:workflow_cancelled` });
  const workflow = claim === 'claimed' ? 'cancelled' as const : claim === 'unreadable' ? 'unreadable' as const : 'not_suspended' as const;
  const view = await (deps.readBySubmission ?? defaultReadBySubmission)(exec.companyId, exec.executionId).catch(() => 'unreadable' as const);
  if (view === 'unreadable') return { workflow, run: 'unreadable' };
  if (!view) return { workflow, run: 'not_found' };
  if (view.final) return { workflow, run: 'not_open' };
  const run = await (deps.cancelRun ?? ((org, runId) => cancelExtraction({ organizationId: org, initiatedBy: null }, runId)))(exec.companyId, view.runId)
    .catch(() => 'unreadable' as const);
  return { workflow, run };
}

/** Install THE listener (domain runtime activation only; inert otherwise). Returns the uninstaller. */
export function installBrowserExtractionCompletionListener(deps: BrowserExtractionResumeDeps = {}): () => void {
  setRunTransitionListener((e) => onRunTransition(e, deps));
  return () => setRunTransitionListener(null);
}
