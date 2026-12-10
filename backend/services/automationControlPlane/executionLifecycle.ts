/**
 * RUNTIME CONTROL TOWER - the shared execution lifecycle (contracts/EXECUTION-LIFECYCLE.md; Agent B, 2026-11-29).
 *
 * The ONLY states reported to workflows and customers (reconciliation item 6). A DERIVED read model over the run row
 * (salesnav_extraction_runs, 073 + 020): status, status_code, engine_selection_reason, active_route, the uncertain
 * page and effectiveRunStatus. No status, code or column is added for it.
 *
 *   pending          queued, no engine selection recorded yet
 *   awaiting_action  queued, the selection recorded customer_intervention_required
 *   running          running (the engine is active_route)
 *   paused           paused_daily_cap (scheduled_resume) | auth_expired (needs_reconnect) |
 *                    paused_engine_unavailable (engine_unavailable)
 *   completed        completed
 *   cancelled        cancelled
 *   refused          refused (governance / identity / reader stopped an EXISTING run)
 *   failed           failed | rate_limited (retryAfter from retry_after_at)
 *   outcome_unknown  unknown (any code) - or an open run that is STALE (effectiveRunStatus) - NEVER retried
 *
 * A failed read is 'unreadable', never a state ("read failure != absence"; "status collapse hides unknown").
 * Pull is authoritative: terminal transitions also happen inside SQL (020's functions/trigger) and emit nothing.
 */
import { SALESNAV_OPEN_STATUSES, SALESNAV_PAUSE_CODES, SALESNAV_STATUS_CODES, effectiveRunStatus, type SalesNavCallerContext } from '../salesNav/contract';
import { activeExtensionBinding, storeDepsFor } from '../salesNav/memberBinding';
import { closeSalesNavRun, loadRun, loadRunSubmission, findRunBySubmissionKey, toRunStatusView, type SalesNavRunRow, type SalesNavStoreDeps } from '../salesNav/store';
import { emitOrchestrationEvent, type OrchestrationEvent, type OrchestrationEventName } from '../orchestration/orchestrationEventService';
import {
  customerEngine, describeRunExecution, describeSubmitResult, type CustomerEngine, type CustomerExecutionView, type SubmitHttpAnswer,
} from './customerExecutionStatus';
import { SALESNAV_PROVIDER, submissionKeyFor, type ControlPlaneSubmitResult, type ExtractionSubmission } from './salesNavEngineSelection';

export const EXECUTION_LIFECYCLE_STATES = [
  'pending', 'awaiting_action', 'running', 'paused', 'completed', 'cancelled', 'refused', 'failed', 'outcome_unknown',
] as const;
export type ExecutionLifecycleState = (typeof EXECUTION_LIFECYCLE_STATES)[number];
export type PauseKind = 'scheduled_resume' | 'needs_reconnect' | 'engine_unavailable';

const FINAL: ReadonlySet<ExecutionLifecycleState> = new Set(['completed', 'cancelled', 'refused', 'failed', 'outcome_unknown']);

/** The lifecycle of an (EFFECTIVE status, selection reason). Total over the contract's statuses; anything else is unknown. */
export function lifecycleOf(input: { status: string; selectionReason: string | null }): { lifecycle: ExecutionLifecycleState; pauseKind: PauseKind | null } {
  switch (input.status) {
    case 'queued':
      return { lifecycle: input.selectionReason === 'customer_intervention_required' ? 'awaiting_action' : 'pending', pauseKind: null };
    case 'running': return { lifecycle: 'running', pauseKind: null };
    case 'paused_daily_cap': return { lifecycle: 'paused', pauseKind: 'scheduled_resume' };
    case 'auth_expired': return { lifecycle: 'paused', pauseKind: 'needs_reconnect' };
    case 'paused_engine_unavailable': return { lifecycle: 'paused', pauseKind: 'engine_unavailable' };
    case 'completed': return { lifecycle: 'completed', pauseKind: null };
    case 'cancelled': return { lifecycle: 'cancelled', pauseKind: null };
    case 'refused': return { lifecycle: 'refused', pauseKind: null };
    case 'failed':
    case 'rate_limited': return { lifecycle: 'failed', pauseKind: null };
    // 'unknown' and ANY status this map does not know: never success, never retryable
    default: return { lifecycle: 'outcome_unknown', pauseKind: null };
  }
}

/** Every (status, code) the contract allows - the parity basis for the lifecycle table test. */
export function contractStatusPairs(): Array<{ status: string; code: string | null }> {
  const out: Array<{ status: string; code: string | null }> = [];
  for (const s of SALESNAV_OPEN_STATUSES) if (!(s in SALESNAV_PAUSE_CODES)) out.push({ status: s, code: null });
  for (const [s, codes] of Object.entries(SALESNAV_PAUSE_CODES)) for (const c of codes) out.push({ status: s, code: c });
  for (const [s, codes] of Object.entries(SALESNAV_STATUS_CODES)) for (const c of codes) out.push({ status: s, code: c });
  return out;
}

const nextUtcMidnightIso = (now: Date): string =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

export interface ExecutionView {
  readonly v: 1;
  readonly runId: string;
  readonly lifecycle: ExecutionLifecycleState;
  readonly final: boolean;
  readonly pauseKind: PauseKind | null;
  readonly resumesAt: string | null;
  readonly retryAfter: string | null;
  readonly engine: CustomerEngine | null;
  readonly code: string | null;
  readonly reconciliationRequired: boolean;
  readonly neverStarted: boolean;
  readonly counts: {
    readonly pagesRead: number; readonly leadsRead: number; readonly added: number; readonly updated: number;
    readonly heldForReview: number; readonly skippedAlreadyHave: number; readonly dropped: number; readonly notReadOverCap: number;
  };
  readonly submission: {
    readonly source: 'manual' | 'workflow' | null; readonly executionMode: 'interactive' | 'unattended' | null;
    readonly workflowExecutionId: string | null; readonly stepId: string | null;
  };
  readonly startedAt: string;
  readonly closedAt: string | null;
  readonly execution: CustomerExecutionView;
}

type SubmissionCols = { submission_source?: unknown; execution_mode?: unknown; workflow_execution_id?: unknown; workflow_step_id?: unknown };

/** The view of one run (pure). Never carries the member id, lease, cursor, URL or user id. */
export function toExecutionView(run: SalesNavRunRow, submission: SubmissionCols | null, now: Date): ExecutionView {
  const v = toRunStatusView(run, now);
  const eff = effectiveRunStatus({ status: run.status, code: run.status_code, lastActivityAt: run.last_activity_at }, now);
  const { lifecycle, pauseKind } = lifecycleOf({ status: eff.status, selectionReason: run.engine_selection_reason });
  const chosen = run.engine_selection_reason === 'extension_eligible' || run.engine_selection_reason === 'playwright_eligible';
  const str = (x: unknown) => (typeof x === 'string' ? x : null);
  const src = str(submission?.submission_source); const mode = str(submission?.execution_mode);
  return {
    v: 1,
    runId: run.id,
    lifecycle,
    final: FINAL.has(lifecycle),
    pauseKind,
    resumesAt: pauseKind === 'scheduled_resume' ? nextUtcMidnightIso(now) : null,
    retryAfter: eff.status === 'rate_limited' ? run.retry_after_at : null,
    engine: chosen ? customerEngine(run.active_route) : null,
    code: eff.code,
    reconciliationRequired: v.reconciliationRequired === true,
    neverStarted: v.neverStarted === true,
    counts: {
      pagesRead: run.pages_read, leadsRead: run.leads_read, added: run.created_count, updated: run.updated_count,
      heldForReview: run.held_for_review, skippedAlreadyHave: run.skipped_duplicates, dropped: run.dropped, notReadOverCap: run.quota_refused,
    },
    submission: {
      source: src === 'manual' || src === 'workflow' ? src : null,
      executionMode: mode === 'interactive' || mode === 'unattended' ? mode : null,
      workflowExecutionId: str(submission?.workflow_execution_id),
      stepId: str(submission?.workflow_step_id),
    },
    startedAt: run.created_at,
    closedAt: run.closed_at,
    execution: describeRunExecution({
      status: v.status, code: v.code, activeRoute: run.active_route, selectionReason: run.engine_selection_reason,
      selectionDetail: run.engine_selection_detail, reconciliationRequired: v.reconciliationRequired === true, neverStarted: v.neverStarted === true,
    }),
  };
}

/**
 * THE read for workflows and the customer: by run id, or by the SUBMISSION that created it (a workflow step recovers
 * its run from its own step execution id - steps return nothing). null when there is no such run; 'unreadable' when
 * the store did not answer (never "not found").
 */
export async function readExtractionExecution(
  ctx: SalesNavCallerContext,
  ref: { readonly runId: string } | { readonly submission: Pick<ExtractionSubmission, 'source' | 'idempotencyKey'> },
  deps: { readonly store?: SalesNavStoreDeps; readonly now?: () => Date } = {},
): Promise<ExecutionView | null | 'unreadable'> {
  const store = storeDepsFor(activeExtensionBinding, deps.store ?? {});
  const now = (deps.now ?? store.now ?? (() => new Date()))();
  if ('runId' in ref) {
    const run = await loadRun(ctx.organizationId, ref.runId, store);
    if (run === 'unreadable') return 'unreadable';
    if (!run) return null;
    const sub = await loadRunSubmission(ctx.organizationId, run.id, store);
    if (sub === 'unreadable') return 'unreadable';
    return toExecutionView(run, sub, now);
  }
  if (!ref.submission.idempotencyKey) return null;
  const found = await findRunBySubmissionKey(ctx.organizationId,
    submissionKeyFor(ctx.organizationId, ref.submission.source, ref.submission.idempotencyKey), store);
  if (found === 'unreadable' || found === 'unavailable') return 'unreadable';
  if (!found) return null;
  return toExecutionView(found, found, now);
}

/**
 * Round 4 (WORKFLOW-SUBMISSION.md §2.5): THE Control Tower cancel for a workflow - closeSalesNavRun(cancelled /
 * user_cancelled) with NO fence, exactly as the customer's Cancel (uiRoutes.cancelRunCore). Never governance-gated:
 * stopping work is always allowed. A run that already ended is 'not_open' (its terminal state stands).
 */
export async function cancelExtraction(
  ctx: SalesNavCallerContext, runId: string, deps: { readonly store?: SalesNavStoreDeps } = {},
): Promise<'cancelled' | 'not_open' | 'unreadable' | 'not_found'> {
  const store = storeDepsFor(activeExtensionBinding, deps.store ?? {});
  const run = await loadRun(ctx.organizationId, runId, store);
  if (run === 'unreadable') return 'unreadable';
  if (!run) return 'not_found';
  const r = await closeSalesNavRun(ctx, { runId, status: 'cancelled', code: 'user_cancelled' }, store);
  // G-FLOW D2: a cancel refused because the cool-down signal could not be recorded is a 503 (unreadable), never 'not_open'
  return r === 'ok' ? 'cancelled' : r === 'unreadable' || r === 'signal_unrecorded' ? 'unreadable' : 'not_open';
}

// -- the HTTP answer for a submission (the new refusals; everything else is describeSubmitResult) --------------------

/** describeSubmitResult plus the Control Tower phase-3 refusals (entitlement, idempotency, request shape, policy). */
export function describeSubmission(result: ControlPlaneSubmitResult): SubmitHttpAnswer {
  if (result.outcome === 'refused') {
    const execution = (message: string, codes: Array<{ code: string; text: string }> = []) =>
      ({ state: 'refused', engine: null, engineMessage: null, message, actions: codes });
    const tryAgain = [{ code: 'try_again', text: 'Please try again in a moment.' }];
    switch (result.reason) {
      case 'entitlement_quota_exceeded':
        return { status: 403, body: { error: 'PLAN_LIMIT_EXCEEDED', execution: execution('Your plan does not allow another extraction right now.',
          [{ code: 'contact_admin', text: 'Ask your Omnivyra administrator about your plan.' }]) } };
      case 'entitlement_unavailable':
        return { status: 503, body: { error: 'ENTITLEMENT_UNAVAILABLE', execution: execution("We couldn't check your plan right now.", tryAgain) } };
      case 'idempotency_unavailable':
        return { status: 503, body: { error: 'IDEMPOTENCY_UNAVAILABLE', execution: execution("We couldn't start the extraction right now.", tryAgain) } };
      case 'idempotency_key_reused':
        return { status: 409, body: { error: 'IDEMPOTENCY_KEY_REUSED', execution: execution('That request key was already used for a different list.') } };
      case 'request_invalid':
      case 'execution_policy_not_permitted':
        return { status: 400, body: { error: 'REQUEST_INVALID', execution: execution('The request could not be accepted.') } };
      case 'member_cooldown': {
        // G-FLOW N-1: not a generic "try again": a dedicated status, the end time, not retryable before it
        const until = typeof result.until === 'string' ? result.until : null;
        return { status: 429, body: { error: 'MEMBER_COOLING_DOWN', until, cause: result.cause ?? null, retryable: false,
          execution: execution(result.cause === 'checkpoint'
            ? 'LinkedIn showed a security check for this account. To protect it, Omnivyra pauses Sales Navigator reading for this account until the time shown.'
            : 'LinkedIn asked to slow down for this account. Omnivyra pauses Sales Navigator reading for this account until the time shown.',
          [{ code: 'wait_until', text: until ? `You can start again after ${until}.` : 'You can start again later.' }]) } };
      }
      case 'member_mismatch':
        return { status: 409, body: { error: 'MEMBER_MISMATCH', execution: execution('A different LinkedIn account is connected than the one expected.') } };
      default: break;
    }
  }
  return describeSubmitResult(result);
}

// -- best-effort lifecycle events (existing vocabulary only; EXECUTION-LIFECYCLE.md §4) ------------------------------

const EVENT_FOR: Record<ExecutionLifecycleState, OrchestrationEventName> = {
  pending: 'OrchestrationPlanned', awaiting_action: 'OrchestrationPlanned', running: 'OrchestrationStarted',
  paused: 'OrchestrationPartial', completed: 'OrchestrationCompleted', cancelled: 'OrchestrationFailed',
  refused: 'OrchestrationFailed', failed: 'OrchestrationFailed', outcome_unknown: 'OrchestrationFailed',
};

/** The event for a transition the Control Tower PERFORMED (a resume emits ExecutionResumed). Closed vocabularies only. */
export function lifecycleEvent(
  companyId: string, view: Pick<ExecutionView, 'runId' | 'lifecycle' | 'code' | 'engine' | 'submission'>, opts: { resumed?: boolean } = {},
): OrchestrationEvent {
  const event: OrchestrationEventName = opts.resumed ? 'ExecutionResumed' : EVENT_FOR[view.lifecycle];
  const denied = !opts.resumed && (view.lifecycle === 'cancelled' || view.lifecycle === 'refused' || view.lifecycle === 'failed' || view.lifecycle === 'outcome_unknown');
  return {
    event,
    correlationId: view.submission.workflowExecutionId ?? view.runId,
    outcome: denied ? 'denied' : 'allowed',
    companyId,
    reason: view.lifecycle,
    metadata: {
      domain: 'browser_automation', authority: 'runtime_control_tower', provider: SALESNAV_PROVIDER,
      runId: view.runId, lifecycle: view.lifecycle, code: view.code, engine: view.engine,
      retryable: false, source: view.submission.source, stepId: view.submission.stepId,
    },
  };
}

/** Emit, fire-and-forget (never throws, never blocks the transition it reports). */
export function reportLifecycle(e: OrchestrationEvent, emit: (e: OrchestrationEvent) => Promise<void> = emitOrchestrationEvent): void {
  try { void emit(e).catch(() => undefined); } catch { /* fail-safe */ }
}
