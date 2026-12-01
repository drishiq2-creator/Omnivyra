/**
 * Runtime Control Tower — production hooks for the 'browser_extraction' workflow step (Agent B, 2026-11-29).
 *
 * The step's ONLY side effect is THE Control Tower entry, submitSalesNavExtraction - the SAME function the manual
 * route (POST /api/salesnav/extractions) and the legacy POST /api/salesnav/runs call. The request is the canonical
 * ExtractionSubmission with source 'workflow', policy 'unattended' (a workflow can never ask for 'interactive') and
 * idempotency key `${executionId}:${stepId}` (stable across queue retries -> the same run, in any status).
 *
 * Outcome mapping (B-Q3):
 *   a run exists (engine_selected / customer_intervention_required / existing_run) -> the step completes
 *   refused, retryable (nothing created: store/entitlement unavailable, member busy, ...) -> THROW (queue retry)
 *   refused, final (legal stop, agreement, quota, URL, ...) -> the step COMPLETES with the refused result (no throw,
 *     no dead-lettering of a decision)
 */

import { controlTowerEngineDeps } from '../../../../automationControlPlane/controlTowerWiring';
import {
  submitSalesNavExtraction, type ControlPlaneSubmitResult, type EngineSelectionDeps, type ExtractionSubmission,
} from '../../../../automationControlPlane/salesNavEngineSelection';
import { cancelExtraction, readExtractionExecution } from '../../../../automationControlPlane/executionLifecycle';
import type {
  BrowserExtractionContext, BrowserExtractionServiceHooks, BrowserExtractionStepResult,
} from '../domainWorkflowTypes';

/** A refusal that happened BEFORE any side effect: the queue may retry the same step. */
export class RetryableSubmissionError extends Error {
  constructor(public readonly reason: string) {
    super(`browser_extraction submit refused (retryable): ${reason}`);
    this.name = 'RetryableSubmissionError';
  }
}

export interface BrowserExtractionServiceDeps {
  /** THE entry (default: submitSalesNavExtraction). Tests only. */
  submit?: typeof submitSalesNavExtraction;
  /** The Control Tower ports (default: controlTowerEngineDeps()). Tests only. */
  engine?: () => EngineSelectionDeps;
  /** Round 4 (await_result): THE run read (default: readExtractionExecution by submission key). Tests only. */
  read?: BrowserExtractionServiceHooks['read'];
  /** Round 4 (timeout policy fail_and_cancel_run): THE Control Tower cancel (default: cancelExtraction). Tests only. */
  cancelRun?: BrowserExtractionServiceHooks['cancelRun'];
}

/** The canonical workflow request for one step execution. Pure. */
export function workflowSubmission(ctx: BrowserExtractionContext): ExtractionSubmission {
  const stepExecutionId = `${ctx.executionId}:${ctx.stepId}`;
  return {
    v: 1,
    source: 'workflow',
    organizationId: ctx.companyId,
    actingUserId: ctx.actingUserId,
    expectedProviderAccountId: ctx.expectedProviderAccountId,
    provider: ctx.provider,
    url: ctx.url,
    workflow: { workflowType: 'browser_extraction', workflowId: ctx.workflowId, workflowExecutionId: ctx.executionId, stepExecutionId },
    idempotencyKey: stepExecutionId,
    requestedPolicy: 'unattended',
  };
}

export function stepResultOf(r: ControlPlaneSubmitResult): BrowserExtractionStepResult {
  if (r.outcome === 'refused') return { outcome: 'refused', runId: null, reason: r.reason };
  return { outcome: r.outcome, runId: r.runId, reason: r.outcome === 'existing_run' ? r.reason : r.outcome === 'engine_selected' ? r.reason : null };
}

export function createProductionBrowserExtractionHooks(input: { deps?: BrowserExtractionServiceDeps } = {}): BrowserExtractionServiceHooks {
  const submit = input.deps?.submit ?? submitSalesNavExtraction;
  const engine = input.deps?.engine ?? controlTowerEngineDeps;
  return {
    async submit(ctx) {
      const r = await submit(workflowSubmission(ctx), engine());
      if (r.outcome === 'refused' && r.retryable === true) throw new RetryableSubmissionError(r.reason);
      return stepResultOf(r);
    },
    // round 4: the await step reads the run THIS step execution submitted - by its submission key, never by a run
    // id carried in a payload (pull is authoritative; an event or payload can only prompt a re-read)
    read: input.deps?.read ?? (async (ctx) => {
      const req = workflowSubmission(ctx);
      return readExtractionExecution({ organizationId: ctx.companyId, initiatedBy: ctx.actingUserId || null },
        { submission: { source: req.source, idempotencyKey: req.idempotencyKey } });
    }),
    cancelRun: input.deps?.cancelRun ?? (async (ctx, runId) =>
      cancelExtraction({ organizationId: ctx.companyId, initiatedBy: ctx.actingUserId || null }, runId)),
  };
}
