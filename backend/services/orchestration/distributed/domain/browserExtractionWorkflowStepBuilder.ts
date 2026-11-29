/**
 * Runtime Control Tower — BrowserExtractionWorkflowStepBuilder (Agent B; WORKFLOW-SUBMISSION.md §4, round 4 §2.3 b).
 *
 * Translates queue payloads with `workflowType='browser_extraction'` into replay-safe steps of the EXISTING engine:
 *
 *   bx_submit   (persistence)  hand the list to the Control Tower entry (submitSalesNavExtraction)
 *   bx_await    (persistence)  await_result only: SUSPEND until the run reaches a terminal outcome
 *   bx_result   (finalize)     await_result + a consume hook only: the DEPENDENT step, with the result reference
 *
 * Two explicit semantics (params.completion):
 *   'submit_only'   the workflow step completes when the canonical run is accepted (a run exists). Nothing waits.
 *   'await_result'  (DEFAULT) bx_await reads the run; while it is not final the step throws StepAwaitingExternal and
 *                   the replay engine suspends the execution (thread_runtime 'waiting' + a checkpoint marker). A
 *                   run terminal transition (or the reconciliation sweep) enqueues ONE continuation; the resume is a
 *                   compare-and-set, the submit step is skipped by checkpoint, bx_await re-reads and decides:
 *                     completed                       -> the step completes; ctx.awaited = { runId, counts }
 *                     cancelled/refused/failed/unknown -> StepTerminalOutcome: the execution FAILS with that outcome
 *                     not final, deadline passed       -> StepTerminalOutcome 'timeout' (the run is cancelled ONLY
 *                                                         when onTimeout = 'fail_and_cancel_run')
 *                   NEVER reported as a successful extraction unless the run COMPLETED.
 *
 * bx_await and bx_result carry NO idempotency fingerprint: the governor records a fingerprint BEFORE the step runs,
 * so a step that suspended (or threw) would be "suppressed" on its resume and checkpointed as done without having
 * observed anything. bx_submit has none either (finding, round 4): a RetryableSubmissionError used to be suppressed
 * on the queue retry the same way - the step "completed" without a run. Its idempotency is the 080 submission key
 * (same step execution -> same run, any status) plus the checkpoint.
 *
 * An engine / transport field in the params is REFUSED at build time: the Control Tower, never a workflow, chooses.
 */

import type {
  HydratedQueuePayload,
  ReplayableWorkflowStep,
  WorkflowStepBuilder,
  WorkflowStepBuilderInput,
  WorkflowStepBuilderOutput,
} from '../workflowExecutionTypes';
import type {
  BrowserExtractionCompletion,
  BrowserExtractionContext,
  BrowserExtractionObservation,
  BrowserExtractionResultRef,
  BrowserExtractionServiceHooks,
  BrowserExtractionTimeoutPolicy,
  BrowserExtractionWorkflowParams,
} from './domainWorkflowTypes';
import {
  StepAwaitingExternal,
  StepTerminalOutcome,
  SUSPENSION_MARKER_KEY,
} from '../../recovery/stepSuspension';

export class BrowserExtractionBuilderError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`[BrowserExtractionWorkflowStepBuilder] ${code}: ${message}`);
    this.name = 'BrowserExtractionBuilderError';
  }
}

export const BROWSER_EXTRACTION_STEP_IDS = { submit: 'bx_submit', await: 'bx_await', result: 'bx_result' } as const;

export const BROWSER_EXTRACTION_AWAIT_DEFAULT_SECONDS = 86_400;
export const BROWSER_EXTRACTION_AWAIT_MIN_SECONDS = 60;
export const BROWSER_EXTRACTION_AWAIT_MAX_SECONDS = 30 * 86_400;

/** Fields a workflow may never send: the engine is the Control Tower's decision. */
const FORBIDDEN_FIELDS = ['engine', 'transport', 'activeRoute', 'active_route', 'executionMode', 'requestedPolicy'] as const;

export interface CreateBrowserExtractionWorkflowStepBuilderOptions {
  serviceHooks: BrowserExtractionServiceHooks;
  name?: string;
}

/** The await step's decision for one observation. Pure. */
export type AwaitDecision =
  | { readonly kind: 'complete'; readonly ref: BrowserExtractionResultRef }
  | { readonly kind: 'suspend'; readonly runId: string | null; readonly observed: string; readonly deadlineAt: string }
  | { readonly kind: 'terminal'; readonly outcome: string; readonly detail: string | null; readonly runId: string | null };

const TERMINAL_OF: Record<string, string> = {
  cancelled: 'cancelled', refused: 'refused', failed: 'failed', outcome_unknown: 'outcome_unknown',
};

export function decideAwait(input: {
  observation: BrowserExtractionObservation | null | 'unreadable';
  nowMs: number;
  timeoutSeconds: number;
  /** The first suspension of an earlier attempt (the deadline base when the run cannot be read). */
  suspendedSince: string | null;
}): AwaitDecision {
  const o = input.observation;
  // the deadline counts from the run's creation; else from the first suspension; else from now (first look)
  const finite = (iso: string | null | undefined) => (typeof iso === 'string' && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : null);
  const baseMs = finite(o && o !== 'unreadable' ? o.startedAt : null) ?? finite(input.suspendedSince) ?? input.nowMs;
  const deadlineMs = baseMs + input.timeoutSeconds * 1000;
  const deadlineAt = new Date(deadlineMs).toISOString();
  if (o === null) return { kind: 'terminal', outcome: 'run_not_found', detail: null, runId: null };
  if (o !== 'unreadable' && o.final) {
    if (o.lifecycle === 'completed') {
      return { kind: 'complete', ref: { runId: o.runId, lifecycle: 'completed', code: o.code, counts: { ...o.counts } } };
    }
    // anything final that is not 'completed' is a decided NON-success; an unmapped lifecycle is unknown, never success
    return { kind: 'terminal', outcome: TERMINAL_OF[o.lifecycle] ?? 'outcome_unknown', detail: o.code, runId: o.runId };
  }
  const runId = o === 'unreadable' ? null : o.runId;
  if (input.nowMs >= deadlineMs) return { kind: 'terminal', outcome: 'timeout', detail: o === 'unreadable' ? 'unreadable' : o.lifecycle, runId };
  const observed = o === 'unreadable' ? 'unreadable' : o.pauseKind ? `${o.lifecycle}:${o.pauseKind}` : o.lifecycle;
  return { kind: 'suspend', runId, observed, deadlineAt };
}

export function createBrowserExtractionWorkflowStepBuilder(
  options: CreateBrowserExtractionWorkflowStepBuilderOptions,
): WorkflowStepBuilder<BrowserExtractionContext> {
  if (!options || !options.serviceHooks || typeof options.serviceHooks.submit !== 'function') {
    throw new BrowserExtractionBuilderError('MISSING_HOOK', 'submit hook required');
  }
  const hooks = options.serviceHooks;
  const builderName = options.name ?? 'browser_extraction_builder';
  const now = () => (hooks.now ? hooks.now() : Date.now());

  async function awaitRun(c: BrowserExtractionContext): Promise<void> {
    // a FINAL submission refusal (bx_submit completed with it, B-Q3) is a decided non-success - never awaited
    if (c.result?.outcome === 'refused') throw new StepTerminalOutcome('refused', c.result.reason ?? null, null);
    const observation = await hooks.read!(c);
    const d = decideAwait({ observation, nowMs: now(), timeoutSeconds: c.awaitTimeoutSeconds, suspendedSince: c.suspendedSince });
    if (d.kind === 'complete') { c.awaited = d.ref; return; }
    if (d.kind === 'suspend') {
      throw new StepAwaitingExternal({
        ref: { type: 'salesnav_run', runId: d.runId }, lastObserved: d.observed, deadlineAt: d.deadlineAt,
        suspendedAt: c.suspendedSince ?? new Date(now()).toISOString(),
        // R-3: everything a continuation needs - settings + ids only (no URL, no user): see resumePayloadFor
        resume: { awaitTimeoutSeconds: c.awaitTimeoutSeconds, onTimeout: c.onTimeout, workflowId: c.workflowId },
      });
    }
    let detail = d.detail;
    if (d.outcome === 'timeout' && c.onTimeout === 'fail_and_cancel_run' && d.runId && hooks.cancelRun) {
      const cancelled = await hooks.cancelRun(c, d.runId).catch(() => 'unreadable' as const);
      detail = `${detail ?? 'open'}:run_${cancelled}`;
    }
    throw new StepTerminalOutcome(d.outcome, detail, d.runId ? { runId: d.runId } : null);
  }

  async function resultRef(c: BrowserExtractionContext): Promise<BrowserExtractionResultRef> {
    if (c.awaited) return c.awaited;
    // the await step completed in an EARLIER attempt (skipped by checkpoint now): the run is re-read; it can only
    // still be completed (terminal states do not change) - anything else is never treated as a result
    const d = decideAwait({ observation: await hooks.read!(c), nowMs: now(), timeoutSeconds: c.awaitTimeoutSeconds, suspendedSince: c.suspendedSince });
    if (d.kind === 'complete') { c.awaited = d.ref; return d.ref; }
    if (d.kind === 'suspend') throw new Error(`browser_extraction result unavailable (${d.observed}); retry`);
    throw new StepTerminalOutcome(d.outcome, d.detail, d.runId ? { runId: d.runId } : null);
  }

  return {
    workflowType: 'browser_extraction',
    name: builderName,
    // R-2: opted in - no step carries a pre-recorded idempotency fingerprint (see the header), so a re-run is safe
    runsClaimedExecutions: true,
    async build(input: WorkflowStepBuilderInput<BrowserExtractionContext>): Promise<WorkflowStepBuilderOutput<BrowserExtractionContext>> {
      const params = readParams(input.hydrated);
      const completion: BrowserExtractionCompletion = params.completion ?? 'await_result';
      if (completion === 'await_result' && typeof hooks.read !== 'function') {
        throw new BrowserExtractionBuilderError('MISSING_HOOK', "read hook required for completion 'await_result'");
      }
      const ctx: BrowserExtractionContext = {
        executionId: input.hydrated.payload.executionId,
        companyId: input.hydrated.payload.companyId,
        workflowId: params.workflowId ?? input.hydrated.payload.threadId ?? null,
        provider: params.provider,
        url: params.url,
        actingUserId: params.actingUserId,
        expectedProviderAccountId: params.expectedProviderAccountId ?? null,
        stepId: BROWSER_EXTRACTION_STEP_IDS.submit,
        result: null,
        completion,
        awaitTimeoutSeconds: params.awaitTimeoutSeconds ?? BROWSER_EXTRACTION_AWAIT_DEFAULT_SECONDS,
        onTimeout: params.onTimeout ?? 'fail',
        suspendedSince: firstSuspension(input.hydrated, BROWSER_EXTRACTION_STEP_IDS.await),
        resumed: params.resume === true,
        awaited: null,
      };
      const steps: ReplayableWorkflowStep<BrowserExtractionContext>[] = [{
        id: BROWSER_EXTRACTION_STEP_IDS.submit,
        phase: 'persistence',
        async run(c) {
          // R-3: a continuation rebuilt from the suspension marker carries no list / user - its submit step is
          // checkpointed as done; if it ever were not, nothing is submitted and the outcome is never success
          if (c.resumed) throw new StepTerminalOutcome('outcome_unknown', 'resume_without_submission', null);
          c.result = await hooks.submit(c);
        },
      }];
      if (completion === 'await_result') {
        // SAME phase as bx_submit, after it: a resume re-checkpoints 'persistence' only (no phase regression)
        steps.push({ id: BROWSER_EXTRACTION_STEP_IDS.await, phase: 'persistence', run: awaitRun });
        if (typeof hooks.consume === 'function') {
          const consume = hooks.consume;
          steps.push({
            id: BROWSER_EXTRACTION_STEP_IDS.result,
            phase: 'finalize',
            async run(c) { await consume(c, await resultRef(c)); },
          });
        }
      }
      return { steps, context: ctx };
    },
  };
}

/** The suspendedAt of the FIRST suspension marker of `stepId` in the restored checkpoint chain, or null. */
function firstSuspension(hydrated: HydratedQueuePayload, stepId: string): string | null {
  for (const cp of hydrated.restored?.chain ?? []) {
    const m = (cp.recoveryProgress as Record<string, unknown> | null | undefined)?.[SUSPENSION_MARKER_KEY] as
      { stepId?: unknown; suspendedAt?: unknown } | undefined;
    if (m && m.stepId === stepId && typeof m.suspendedAt === 'string') return m.suspendedAt;
  }
  return null;
}

function readParams(hydrated: HydratedQueuePayload): BrowserExtractionWorkflowParams {
  const raw = (hydrated.payload.workflowParams ?? {}) as Record<string, unknown>;
  if (typeof raw.subType === 'string' && raw.subType !== 'browser_extraction') {
    throw new BrowserExtractionBuilderError('SUBTYPE_MISMATCH', `expected 'browser_extraction', got '${raw.subType}'`);
  }
  for (const k of FORBIDDEN_FIELDS) {
    if (k in raw) throw new BrowserExtractionBuilderError('ENGINE_FIELD_FORBIDDEN', `'${k}' is chosen by the Runtime Control Tower, never by a workflow`);
  }
  if (raw.provider !== 'linkedin_sales_navigator') {
    throw new BrowserExtractionBuilderError('INVALID_PROVIDER', `unknown provider='${String(raw.provider)}'`);
  }
  // R-3: a continuation payload rebuilt from the suspension marker (resumePayloadFor) has no list URL / user
  const resumed = raw.resume === true;
  if (!resumed && (typeof raw.url !== 'string' || raw.url.length === 0 || raw.url.length > 4000)) {
    throw new BrowserExtractionBuilderError('MISSING_FIELD', 'url required');
  }
  if (!resumed && (typeof raw.actingUserId !== 'string' || raw.actingUserId.length === 0)) {
    throw new BrowserExtractionBuilderError('MISSING_FIELD', 'actingUserId required');
  }
  if (raw.completion !== undefined && raw.completion !== 'submit_only' && raw.completion !== 'await_result') {
    throw new BrowserExtractionBuilderError('INVALID_COMPLETION', `completion must be 'submit_only' or 'await_result'`);
  }
  if (raw.awaitTimeoutSeconds !== undefined && (typeof raw.awaitTimeoutSeconds !== 'number' || !Number.isInteger(raw.awaitTimeoutSeconds)
    || raw.awaitTimeoutSeconds < BROWSER_EXTRACTION_AWAIT_MIN_SECONDS || raw.awaitTimeoutSeconds > BROWSER_EXTRACTION_AWAIT_MAX_SECONDS)) {
    throw new BrowserExtractionBuilderError('INVALID_TIMEOUT',
      `awaitTimeoutSeconds must be an integer ${BROWSER_EXTRACTION_AWAIT_MIN_SECONDS}..${BROWSER_EXTRACTION_AWAIT_MAX_SECONDS}`);
  }
  if (raw.onTimeout !== undefined && raw.onTimeout !== 'fail' && raw.onTimeout !== 'fail_and_cancel_run') {
    throw new BrowserExtractionBuilderError('INVALID_TIMEOUT_POLICY', `onTimeout must be 'fail' or 'fail_and_cancel_run'`);
  }
  return {
    subType: 'browser_extraction',
    provider: 'linkedin_sales_navigator',
    url: resumed ? '' : raw.url as string,
    actingUserId: resumed ? '' : raw.actingUserId as string,
    resume: resumed ? true : undefined,
    expectedProviderAccountId: typeof raw.expectedProviderAccountId === 'string' ? raw.expectedProviderAccountId : undefined,
    workflowId: typeof raw.workflowId === 'string' ? raw.workflowId : undefined,
    completion: raw.completion as BrowserExtractionCompletion | undefined,
    awaitTimeoutSeconds: raw.awaitTimeoutSeconds as number | undefined,
    onTimeout: raw.onTimeout as BrowserExtractionTimeoutPolicy | undefined,
  };
}

/**
 * Round 4 R-3: the continuation payload for a suspended browser_extraction execution, rebuilt from the suspension
 * marker's `resume` settings and the execution row - so waking a workflow never depends on a retained queue row.
 * Only whitelisted settings are copied. null when the marker carries none (written before R-3).
 */
export function resumePayloadFor(
  exec: { executionId: string; companyId: string; threadId: string | null },
  resume: Readonly<Record<string, unknown>> | null,
): Record<string, unknown> | null {
  if (!resume) return null;
  const params: Record<string, unknown> = { subType: 'browser_extraction', provider: 'linkedin_sales_navigator', completion: 'await_result', resume: true };
  if (typeof resume.awaitTimeoutSeconds === 'number') params.awaitTimeoutSeconds = resume.awaitTimeoutSeconds;
  if (resume.onTimeout === 'fail' || resume.onTimeout === 'fail_and_cancel_run') params.onTimeout = resume.onTimeout;
  if (typeof resume.workflowId === 'string') params.workflowId = resume.workflowId;
  return {
    schemaVersion: 1, workflowType: 'browser_extraction', executionId: exec.executionId, companyId: exec.companyId,
    ...(exec.threadId ? { threadId: exec.threadId } : {}), workflowParams: params,
  };
}
