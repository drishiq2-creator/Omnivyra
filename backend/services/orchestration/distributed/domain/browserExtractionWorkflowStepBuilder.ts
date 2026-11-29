/**
 * Runtime Control Tower — BrowserExtractionWorkflowStepBuilder (Agent B, 2026-11-29; WORKFLOW-SUBMISSION.md §4).
 *
 * Translates queue payloads with `workflowType='browser_extraction'` into ONE replay-safe step:
 *
 *   bx_submit   (phase: persistence)   hand the list to the Control Tower entry (submitSalesNavExtraction)
 *
 * SUBMIT-ONLY (B-Q4): the step completes once a run exists. It never executes pages, never enqueues a BullMQ job or
 * a thread_runtime entry to execute the extraction, and never selects an engine - the run is executed by whichever
 * adapter holds its lease. Downstream steps read the run by submission key (executionLifecycle.readExtractionExecution).
 *
 * GUARANTEES:
 *   - SAME STEP RETRIED -> SAME RUN: the step id is stable, the idempotency fingerprint is
 *     ['bx', companyId, executionId, 'bx_submit'], and the Control Tower's submission key is derived from
 *     `${executionId}:bx_submit` (20270315000080 unique index, every status). Three layers, one run.
 *   - A FINAL refusal (legal stop, agreement, quota, URL, ...) COMPLETES the step with a refused result (B-Q3); only a
 *     retry-safe refusal (nothing created) throws, so the queue retries before any side effect.
 *   - An engine / transport field in the params is REFUSED at build time: the Control Tower, never a workflow, chooses.
 */

import type {
  HydratedQueuePayload,
  ReplayableWorkflowStep,
  WorkflowStepBuilder,
  WorkflowStepBuilderInput,
  WorkflowStepBuilderOutput,
} from '../workflowExecutionTypes';
import type {
  BrowserExtractionContext,
  BrowserExtractionServiceHooks,
  BrowserExtractionWorkflowParams,
} from './domainWorkflowTypes';

export class BrowserExtractionBuilderError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`[BrowserExtractionWorkflowStepBuilder] ${code}: ${message}`);
    this.name = 'BrowserExtractionBuilderError';
  }
}

export const BROWSER_EXTRACTION_STEP_IDS = { submit: 'bx_submit' } as const;

/** Fields a workflow may never send: the engine is the Control Tower's decision. */
const FORBIDDEN_FIELDS = ['engine', 'transport', 'activeRoute', 'active_route', 'executionMode', 'requestedPolicy'] as const;

export interface CreateBrowserExtractionWorkflowStepBuilderOptions {
  serviceHooks: BrowserExtractionServiceHooks;
  name?: string;
}

export function createBrowserExtractionWorkflowStepBuilder(
  options: CreateBrowserExtractionWorkflowStepBuilderOptions,
): WorkflowStepBuilder<BrowserExtractionContext> {
  if (!options || !options.serviceHooks || typeof options.serviceHooks.submit !== 'function') {
    throw new BrowserExtractionBuilderError('MISSING_HOOK', 'submit hook required');
  }
  const hooks = options.serviceHooks;
  const builderName = options.name ?? 'browser_extraction_builder';

  return {
    workflowType: 'browser_extraction',
    name: builderName,
    async build(input: WorkflowStepBuilderInput<BrowserExtractionContext>): Promise<WorkflowStepBuilderOutput<BrowserExtractionContext>> {
      const params = readParams(input.hydrated);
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
      };
      const steps: ReplayableWorkflowStep<BrowserExtractionContext>[] = [{
        id: BROWSER_EXTRACTION_STEP_IDS.submit,
        phase: 'persistence',
        idempotency: {
          cls: 'node_insert',
          semanticParts: ['bx', ctx.companyId, ctx.executionId, BROWSER_EXTRACTION_STEP_IDS.submit],
        },
        async run(c) {
          c.result = await hooks.submit(c);
        },
      }];
      return { steps, context: ctx };
    },
  };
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
  if (typeof raw.url !== 'string' || raw.url.length === 0 || raw.url.length > 4000) {
    throw new BrowserExtractionBuilderError('MISSING_FIELD', 'url required');
  }
  if (typeof raw.actingUserId !== 'string' || raw.actingUserId.length === 0) {
    throw new BrowserExtractionBuilderError('MISSING_FIELD', 'actingUserId required');
  }
  return {
    subType: 'browser_extraction',
    provider: 'linkedin_sales_navigator',
    url: raw.url,
    actingUserId: raw.actingUserId,
    expectedProviderAccountId: typeof raw.expectedProviderAccountId === 'string' ? raw.expectedProviderAccountId : undefined,
    workflowId: typeof raw.workflowId === 'string' ? raw.workflowId : undefined,
  };
}
