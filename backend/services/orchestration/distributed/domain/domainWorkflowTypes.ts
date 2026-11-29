/**
 * Phase 24 — Shared domain workflow types.
 *
 * The four domain builders (long-form, campaign, publish, reconciliation)
 * share a common shape:
 *   - A typed `workflowParams` interface describing the queue payload's
 *     domain-specific fields.
 *   - A typed `Context` shape passed to every step.
 *   - A `serviceHooks` interface that the boot wiring injects with real
 *     service calls (production) or stubs (tests).
 *
 * Keeping the service-hook layer caller-injected preserves replay safety:
 * the builder constructs DETERMINISTIC steps with stable IDs; the actual
 * domain mutation happens inside the injected hook, which can be wrapped
 * with idempotency / retry / observability without touching the builder.
 *
 * Pure types. No I/O.
 */

import type {
  DomainWorkflowType,
  ReplayableWorkflowStep,
} from '../workflowExecutionTypes';

// ────────────────────────────────────────────────────────────────────
// Long-form generation
// ────────────────────────────────────────────────────────────────────

export interface LongFormWorkflowParams {
  /** Domain-specific subType discriminator. */
  subType: 'long_form_generation';
  /** Logical generation request id (used for idempotency + dedup). */
  generationId: string;
  /** Optional company-context bag (read-only inside steps). */
  companyContext?: Record<string, unknown>;
  /** Section ids to generate. Used as stable step IDs. */
  sectionIds: string[];
  /** Per-section tone / style hint (informational, optional). */
  styleHint?: string;
  /** Whether enrichment phase runs after generation. Default true. */
  runEnrichment?: boolean;
  /** Whether the finalize phase emits a recommendation card. Default true. */
  emitRecommendationCard?: boolean;
}

export interface LongFormContext {
  executionId: string;
  generationId: string;
  companyContext: Record<string, unknown>;
}

export interface LongFormServiceHooks {
  runPrecheck?: (ctx: LongFormContext) => Promise<void>;
  runGenerationSection: (ctx: LongFormContext, sectionId: string) => Promise<void>;
  runEnrichment?: (ctx: LongFormContext) => Promise<void>;
  runRecommendationCard?: (ctx: LongFormContext) => Promise<void>;
  runFinalize?: (ctx: LongFormContext) => Promise<void>;
}

// ────────────────────────────────────────────────────────────────────
// Campaign execution
// ────────────────────────────────────────────────────────────────────

export interface CampaignWorkflowParams {
  subType: 'campaign_execution';
  campaignId: string;
  /** Posts in the campaign — each becomes a workflow step. */
  posts: Array<{
    postId: string;
    /** Optional scheduled time (informational). */
    scheduledAtIso?: string;
    /** Optional payload bag for the post (read-only inside steps). */
    meta?: Record<string, unknown>;
  }>;
  /** Stagger interval in ms applied between posts (advisory). */
  staggerMs?: number;
  /** Whether to abort the whole campaign on any single-post failure. Default false. */
  failFast?: boolean;
}

export interface CampaignContext {
  executionId: string;
  campaignId: string;
  totalPosts: number;
}

export interface CampaignServiceHooks {
  /** Called once before any post runs. */
  runCampaignPrecheck?: (ctx: CampaignContext) => Promise<void>;
  /** Called per post. Must be idempotent on (campaignId, postId). */
  runPost: (ctx: CampaignContext, postId: string, meta: Record<string, unknown>) => Promise<void>;
  /** Called once after all posts complete (or first failure, when failFast). */
  runCampaignFinalize?: (ctx: CampaignContext) => Promise<void>;
}

// ────────────────────────────────────────────────────────────────────
// Social publish
// ────────────────────────────────────────────────────────────────────

export type SocialPlatform =
  | 'x' | 'linkedin' | 'instagram' | 'facebook'
  | 'tiktok' | 'youtube' | 'pinterest' | 'reddit' | 'spotify';

export interface SocialPublishWorkflowParams {
  subType: 'social_publish';
  /** Authoritative provider + account combo. */
  provider: SocialPlatform;
  socialAccountId: string;
  /** Content references (existing scheduled_posts row id). */
  scheduledPostId: string;
  /** Content fingerprint — used for duplicate-publish suppression. */
  contentFingerprint: string;
  /** Optional thread root id (for thread-style publishing). */
  threadRootId?: string;
  /** Optional retry advisory; the queue's own retry policy is authoritative. */
  retryBudgetHint?: number;
}

export interface SocialPublishContext {
  executionId: string;
  provider: SocialPlatform;
  socialAccountId: string;
  scheduledPostId: string;
  contentFingerprint: string;
  threadRootId: string | null;
}

export interface SocialPublishServiceHooks {
  /** Optional pre-publish validation (e.g. token freshness). */
  runPublishValidate?: (ctx: SocialPublishContext) => Promise<void>;
  /** Performs the actual provider publish. MUST be idempotent on
   *  (provider, socialAccountId, contentFingerprint). */
  runProviderPublish: (ctx: SocialPublishContext) => Promise<void>;
  /** Optional post-publish confirmation (e.g. provider verification). */
  runPublishConfirm?: (ctx: SocialPublishContext) => Promise<void>;
}

// ────────────────────────────────────────────────────────────────────
// Provider reconciliation
// ────────────────────────────────────────────────────────────────────

export interface ReconciliationWorkflowParams {
  subType: 'provider_reconciliation';
  /** Single row id targeted by reconciliation. */
  rowId: string;
  /** Provider scope (informational). */
  provider: SocialPlatform;
  /** Optional drift-analysis hint (rows to compare). */
  driftAnalysisHint?: string[];
  /** Whether to take a reconciliation snapshot. Default true. */
  takeSnapshot?: boolean;
}

export interface ReconciliationContext {
  executionId: string;
  rowId: string;
  provider: SocialPlatform;
}

export interface ReconciliationServiceHooks {
  /** Fetch + compare provider state. */
  runFetchProviderState?: (ctx: ReconciliationContext) => Promise<void>;
  /** Compute drift between local + provider state. */
  runDriftAnalysis?: (ctx: ReconciliationContext) => Promise<void>;
  /** Apply the reconciliation (e.g. update local row). */
  runReconcileRow: (ctx: ReconciliationContext) => Promise<void>;
  /** Optional snapshot for forensic archive. */
  runReconciliationSnapshot?: (ctx: ReconciliationContext) => Promise<void>;
}

// ────────────────────────────────────────────────────────────────────
// Browser extraction (Runtime Control Tower; submit_only | await_result)
// ────────────────────────────────────────────────────────────────────

export interface BrowserExtractionWorkflowParams {
  subType: 'browser_extraction';
  /** The only provider: LinkedIn Sales Navigator. */
  provider: 'linkedin_sales_navigator';
  /** The list / search URL (allowlisted and canonicalised by the Control Tower, never here). */
  url: string;
  /** The person on whose behalf the list is imported (their binding names the provider account). */
  actingUserId: string;
  /** Optional expectation of the provider account; it never selects it. */
  expectedProviderAccountId?: string;
  /** Logical workflow id (the campaign / lead-intelligence record that owns the workflow). Informational. */
  workflowId?: string;
  /**
   * Round 4. 'await_result' (DEFAULT): the workflow SUSPENDS after the submission until the extraction reaches a
   * terminal outcome; steps that depend on the extraction run only after it completed. 'submit_only': the step
   * completes once the canonical run is accepted (nothing waits for the extraction).
   */
  completion?: BrowserExtractionCompletion;
  /** await_result only: how long to wait, from the run's creation. Default 86 400 s (24 h); 60 s .. 30 days. */
  awaitTimeoutSeconds?: number;
  /**
   * await_result only: what a timeout does. 'fail' (DEFAULT): the step fails with outcome 'timeout' and the run is
   * left alone. 'fail_and_cancel_run': the run is also cancelled through the Control Tower first.
   */
  onTimeout?: BrowserExtractionTimeoutPolicy;
  /** Round 4 R-3: set ONLY on a continuation rebuilt from the suspension marker (no url / actingUserId then). */
  resume?: true;
}

export type BrowserExtractionCompletion = 'submit_only' | 'await_result';
export type BrowserExtractionTimeoutPolicy = 'fail' | 'fail_and_cancel_run';

/**
 * What the await step observes of the run (structurally the Control Tower's ExecutionView, executionLifecycle.ts):
 * ids, the lifecycle, the closed code and counts - never a lead, member, URL or user.
 */
export interface BrowserExtractionObservation {
  readonly runId: string;
  readonly lifecycle: string;
  readonly final: boolean;
  readonly pauseKind?: string | null;
  readonly code: string | null;
  readonly startedAt: string;
  readonly counts: Readonly<Record<string, number>>;
}

/** The result reference handed to dependent steps: run id + lifecycle + counts. NO lead data. */
export interface BrowserExtractionResultRef {
  readonly runId: string;
  readonly lifecycle: 'completed';
  readonly code: string | null;
  readonly counts: Readonly<Record<string, number>>;
}

/** What the submit step produced (set by the step; read by later steps of the SAME build only). */
export interface BrowserExtractionStepResult {
  readonly outcome: 'refused' | 'engine_selected' | 'customer_intervention_required' | 'existing_run';
  readonly runId: string | null;
  readonly reason: string | null;
}

export interface BrowserExtractionContext {
  executionId: string;
  companyId: string;
  workflowId: string | null;
  provider: 'linkedin_sales_navigator';
  url: string;
  actingUserId: string;
  expectedProviderAccountId: string | null;
  /** The stable step id the submission key is derived from. */
  stepId: string;
  /** Filled by the submit step: a FINAL refusal completes the step with this result (it never throws). */
  result: BrowserExtractionStepResult | null;
  /** Round 4: the completion semantics (default 'await_result'). */
  completion: BrowserExtractionCompletion;
  awaitTimeoutSeconds: number;
  onTimeout: BrowserExtractionTimeoutPolicy;
  /** When an earlier attempt of the await step suspended: its first suspension time (from the checkpoint marker). */
  suspendedSince: string | null;
  /** Filled by the await step on a COMPLETED extraction (read by the dependent steps of the same build). */
  awaited: BrowserExtractionResultRef | null;
  /** Round 4 R-3: built from a marker continuation (url / actingUserId are empty; the submit step must be done). */
  resumed?: boolean;
}

export interface BrowserExtractionServiceHooks {
  /**
   * Submit through THE Control Tower entry. Resolves with the result for a run that exists AND for a FINAL refusal;
   * throws ONLY for a retry-safe refusal (nothing was created), so the queue retries.
   */
  submit: (ctx: BrowserExtractionContext) => Promise<BrowserExtractionStepResult>;
  /**
   * await_result: read the run this step execution submitted (by its submission key). null = no such run;
   * 'unreadable' = the store did not answer (NEVER "not found", NEVER a state). Required for await_result.
   */
  read?: (ctx: BrowserExtractionContext) => Promise<BrowserExtractionObservation | null | 'unreadable'>;
  /** Cancel the run through the Control Tower (timeout policy 'fail_and_cancel_run'). */
  cancelRun?: (ctx: BrowserExtractionContext, runId: string) => Promise<'cancelled' | 'not_open' | 'unreadable' | 'not_found'>;
  /**
   * The DEPENDENT step (bx_result): runs only after the extraction COMPLETED, with the result reference. At-least-once
   * (checkpointed; a crash before its checkpoint re-runs it): key any side effect by ref.runId.
   */
  consume?: (ctx: BrowserExtractionContext, ref: BrowserExtractionResultRef) => Promise<void>;
  /** Clock (tests). Default Date.now. */
  now?: () => number;
}

// ────────────────────────────────────────────────────────────────────
// Step-builder utility return shape (re-exported for consistency)
// ────────────────────────────────────────────────────────────────────

export interface DomainBuilderResult<TCtx> {
  steps: ReplayableWorkflowStep<TCtx>[];
  context: TCtx;
}

// ────────────────────────────────────────────────────────────────────
// Re-export the domain workflow type union for ergonomic imports
// ────────────────────────────────────────────────────────────────────

export type { DomainWorkflowType };
