/**
 * Cron Scheduler Entry Point
 * 
 * Background process that runs every 60 seconds (or configurable interval)
 * to find scheduled posts due for publishing and enqueue them in BullMQ.
 * 
 * In production, this should be replaced with:
 * - Vercel Cron Jobs (for Vercel deployments)
 * - systemd timer (for Linux servers)
 * - Kubernetes CronJob (for K8s)
 * - Cloud Scheduler (GCP) / EventBridge (AWS)
 * 
 * Run: npm run start:cron
 * Or: node -r ts-node/register backend/scheduler/cron.ts
 * 
 * Environment Variables:
 * - SUPABASE_URL (required)
 * - SUPABASE_SECRET_KEY (required)
 * - REDIS_URL (required)
 * - CRON_INTERVAL_SECONDS=60 (optional, default 60)
 */

import { validateCronEnv } from '../utils/validateEnv';
import { triggerSafetyNetDrain } from '../queue/safetyNetTrigger';
import { config } from '@/config';
import { CronGuard } from '../utils/cronGuard';
import { cronInstr } from '../utils/cronInstrumentation';
import { createCycleGate, DEFAULT_CYCLE_STOP_BOUND_MS, type CycleStopResult } from './schedulerCycleGate';
// W6-1 / W6-3 (Foundation Batch E)
import { withLease, lockInstanceId } from '../../lib/platform/distributedLock';
import { defineRolloutFlag, resolveRolloutSync } from '../../lib/platform/rollout';
import { recordRawCounter, recordRawHistogram } from '../observability';
import { shutdownAdminRuntimeConfig, getCronAdminConfig, shouldRunCronJob } from '../services/adminRuntimeConfig';
import {
  warmIntentContext,
  triggerIntentJobs,
  recordUserActivity,
  shutdownIntentExecutionRedis,
} from '../services/intentExecutionService';

function formatCaughtError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack || error.message;
  }
  try {
    return typeof error === 'string' ? error : JSON.stringify(error);
  } catch {
    return String(error);
  }
}

// Fail fast if required env vars are missing
validateCronEnv();

// ── Phase 17: thread-runtime persistence boot wiring ──
// The cron process is separate from the Next.js server and workers, so the
// bootstrap helper must be invoked here as well. Idempotent in-process.
// Memory mode = no-op; supabase mode HARD-FAILS (process.exit) on
// registration / smoke-test failure — no silent downgrade.
//
// Top-level await isn't available in this module shape, so we run the
// bootstrap as a fire-and-await wrapped in an IIFE. Cron boots are
// long-lived; the 30-50ms delay is acceptable.
import { bootstrapThreadRuntimeExecutionStore } from '../services/orchestration/persistence/bootstrapExecutionStore';
void (async () => {
  try {
    await bootstrapThreadRuntimeExecutionStore({ processKind: 'cron' });
  } catch (err) {
    // Supabase mode hard-fails inside the bootstrap. Memory mode never throws.
    // Any unexpected error reaching here logs but doesn't block cron boot.
    console.error('[thread-runtime.persistence] cron boot register error:', (err as Error)?.message ?? err);
  }

  // ── Phase 22A: distributed runtime wiring (cron process) ──
  // Env-gated via ENABLE_DURABLE_DISTRIBUTED_RUNTIME=1. Default skipped.
  // The activation governor runs FIRST when enabled and hard-fails on
  // unmet preconditions. Cron registers as 'cron' worker kind with
  // recovery_scheduling capability — it doesn't poll the queue itself,
  // it just participates in heartbeat + recovery scheduling.
  try {
    const { wireDistributedRuntime } = await import(
      '../services/orchestration/distributed/bootWireDistributedRuntime'
    );
    await wireDistributedRuntime({ processKind: 'cron' });
  } catch (err) {
    if (err instanceof Error && err.name === 'DistributedRuntimeActivationError') {
      // Activation governor refused — let cron supervisor restart.
      console.error('[distributed-runtime] cron activation refused:', err.message);
      process.exit(1);
    }
    console.error('[distributed-runtime] cron wire error:', (err as Error)?.message ?? err);
  }
})();

import { calibrateThresholds } from '../services/confidenceCalibrator';
import {
  findDuePostsAndEnqueue,
  enqueueEngagementPolling,
  enqueueIntelligencePolling,
  enqueueScheduledLeadDetection,
  runSignalClustering,
  runSignalIntelligenceEngine,
  runStrategicThemeEngine,
  runCampaignOpportunityEngine,
  runContentOpportunityEngine,
  runNarrativeEngine,
  runCommunityPostEngine,
  runThreadEngine,
  runEngagementCapture,
  runFeedbackIntelligenceEngine,
  runCompanyTrendRelevance,
} from './schedulerService';
import { runOpportunitySlotsScheduler } from '../services/opportunitySlotsScheduler';
import { runAllCompanyAudits } from '../jobs/governanceAuditJob';
import { runAutoOptimizationForEligibleCampaigns } from '../jobs/autoOptimizationJob';
import { runPerformanceIngestion } from '../jobs/performanceIngestionJob';
import { runPerformanceAggregation } from '../jobs/performanceAggregationJob';
import { runCampaignHealthEvaluation } from '../jobs/campaignHealthEvaluationJob';
import { runEngagementSignalScheduler } from '../jobs/engagementSignalScheduler';
import { archiveOldSignals } from '../jobs/engagementSignalArchiveJob';
import { runEngagementOpportunityScanner } from '../jobs/engagementOpportunityScanner';
import { runDailyIntelligence } from '../schedulers/intelligenceScheduler';
import { sweepStaleExecutions } from '../services/queueHealth';
import { runReconciliationPass } from '../services/operationalReconciler';
import { runIntelligenceEventCleanup } from '../jobs/intelligenceEventCleanup';
import { runSettlementExpirySweepJob } from '../jobs/settlementExpirySweepJob';
import { runProspectRetryJob } from '../jobs/prospectRetryJob';
import { runProspectScoreEvaluationJob } from '../jobs/prospectScoreEvaluationJob';
import { runSettlementMetricsRetention, pruneRolledSettlementMetrics } from '../services/billing/payments/settlementMetricsRetention';
import { runWeeklyPricingAnalysis } from '../jobs/weeklyPricingAnalysisJob';
import { runSocialAccountTokenRefreshJob } from '../jobs/socialAccountTokenRefreshJob';
import { runScheduledAnalyticsSync } from '../services/scheduledAnalyticsSync';
import { refreshAnalyticsEnterpriseSnapshot } from '../services/analyticsEnterpriseSnapshotService';
import { runReadinessSnapshotJob } from '../jobs/readinessSnapshotJob';
import { runCommunityAiSchedulerCronStep } from './communityAiSchedulerCronJob';
import { runEntitlementSettlementCronStep } from './entitlementSettlementCronJob';
import { runCsvMappingFirstAnswerPurgeCronStep } from './csvMappingFirstAnswerPurgeCronJob';
import { runHealthSnapshotJob } from '../jobs/healthSnapshotJob';
import { runLifecycleSnapshotJob } from '../jobs/lifecycleSnapshotJob';
import { runLeadThreadRecomputeQueueCleanup } from '../workers/leadThreadRecomputeWorker';
import {
  getLeadThreadRecomputeQueue,
  getConversationMemoryRebuildQueue,
  verifyRedisReadyForBackgroundRuntime,
} from '../queue/bullmqClient';
import { runResponsePerformanceEvaluationWorker } from '../workers/responsePerformanceEvaluationWorker';
import { runReplyIntelligenceAggregationWorker } from '../workers/replyIntelligenceAggregationWorker';
import { runEngagementOpportunityDetectionWorker } from '../workers/engagementOpportunityDetectionWorker';
import { runConversationTriageWorker } from '../workers/conversationTriageWorker';
import { runResponseStrategyLearningWorker } from '../workers/responseStrategyLearningWorker';
import { runEngagementDigestWorker } from '../workers/engagementDigestWorker';
import { runOpportunityLearningWorker } from '../workers/opportunityLearningWorker';
import { runInfluencerLearningWorker } from '../workers/influencerLearningWorker';
import { runInsightLearningWorker } from '../workers/insightLearningWorker';
import { runBuyerIntentLearningWorker } from '../workers/buyerIntentLearningWorker';

const CRON_INTERVAL_MS = (config.CRON_INTERVAL_SECONDS ?? 900) * 1000; // default 15 min
const LEAD_THREAD_QUEUE_CLEANUP_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
// Safety-net enqueue intervals — cron fires a BullMQ drain job periodically as
// a fallback for any rows that the event-driven path missed (e.g. Redis hiccup).
const LEAD_THREAD_RECOMPUTE_SAFETYNET_MS = 5 * 60 * 1000; // 5 minutes
const CONVERSATION_MEMORY_SAFETYNET_MS   = 5 * 60 * 1000; // 5 minutes
const RESPONSE_PERFORMANCE_EVAL_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const REPLY_INTELLIGENCE_AGGREGATION_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const ENGAGEMENT_OPPORTUNITY_DETECTION_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const CONVERSATION_TRIAGE_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes
const RESPONSE_STRATEGY_LEARNING_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const OPPORTUNITY_LEARNING_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const INFLUENCER_LEARNING_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const INSIGHT_LEARNING_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const LIFECYCLE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000; // W6-6: retention sweep (flag-gated no-op by default)
const BUYER_INTENT_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const OPPORTUNITY_SLOTS_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
const GOVERNANCE_AUDIT_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
const AUTO_OPTIMIZATION_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
// CSA-002 — daily Customer Readiness snapshot (activates readiness history).
const READINESS_SNAPSHOT_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
// CSA-003 — daily Customer Health snapshot (canonical health time-series).
const HEALTH_SNAPSHOT_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
// CSA-004 — daily Customer Lifecycle snapshot (canonical lifecycle time-series).
const LIFECYCLE_SNAPSHOT_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
// Reclaim BOLT runs abandoned by a worker crash / queue interruption.
// CronGuard already guarantees single-instance execution → no duplicate
// recovery. Sweep itself is idempotent (only flips started/running→failed).
const STALE_EXECUTION_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes
let lastStaleExecutionSweepRun = 0;
// Lightweight detect-first reconciliation (orphan pending / expired media /
// unresolved deps). Single-instance via CronGuard; no destructive auto-fix.
const RECONCILIATION_INTERVAL_MS = 30 * 60 * 1000; // every 30 minutes
let lastReconciliationRun = 0;
const ENGAGEMENT_POLLING_INTERVAL_MS = 10 * 60 * 1000; // every 10 minutes
const INTELLIGENCE_POLLING_INTERVAL_MS = 2 * 60 * 60 * 1000; // every 2 hours
const SIGNAL_CLUSTERING_INTERVAL_MS = 30 * 60 * 1000; // every 30 minutes
const SIGNAL_INTELLIGENCE_INTERVAL_MS = 60 * 60 * 1000; // every hour
const STRATEGIC_THEME_INTERVAL_MS = 60 * 60 * 1000; // every hour
const CAMPAIGN_OPPORTUNITY_INTERVAL_MS = 60 * 60 * 1000; // every hour
const CONTENT_OPPORTUNITY_INTERVAL_MS = 2 * 60 * 60 * 1000; // every 2 hours
const NARRATIVE_ENGINE_INTERVAL_MS = 4 * 60 * 60 * 1000; // every 4 hours
const COMMUNITY_POST_INTERVAL_MS = 3 * 60 * 60 * 1000; // every 3 hours
const THREAD_ENGINE_INTERVAL_MS = 3 * 60 * 60 * 1000; // every 3 hours
const ENGAGEMENT_CAPTURE_INTERVAL_MS = 30 * 60 * 1000; // every 30 minutes
const FEEDBACK_INTELLIGENCE_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 hours
const COMPANY_TREND_RELEVANCE_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 hours
const PERFORMANCE_INGESTION_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 hours
const PERFORMANCE_AGGREGATION_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
const CAMPAIGN_HEALTH_EVALUATION_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
const DAILY_INTELLIGENCE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 3 AM daily (0 3 * * *)
const INTELLIGENCE_EVENT_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
// Sandbox settlement-expiry sweep — transition stale created/pending checkout
// sessions to `expired`. Deterministic + idempotent (re-entrancy lock + the
// append-only event ledger), so a frequent interval is safe.
const SETTLEMENT_EXPIRY_SWEEP_INTERVAL_MS = 10 * 60 * 1000; // every 10 minutes
// A7 enrichment retry sweep — hand due retry candidates to the existing
// enrichment executor. INERT unless PI_RETRY_SCHEDULER_ENABLED='true' AND a
// tenant allow-list is set: with either absent the job reads nothing and
// returns. The interval is the discovery cadence, not a retry policy — the
// horizon each candidate waits for is the provider's own `Retry-After`.
const PROSPECT_RETRY_INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes
// PI-SCORE-PROVENANCE-001 — score evaluation is a background record, never a
// side-effect of a page view. Hourly: the inputs (ICP ratification, enrichment,
// prospect edits) move on human timescales, and the digest makes an unchanged
// re-run write nothing, so a tighter interval would buy churn rather than
// freshness.
const PROSPECT_SCORE_EVALUATION_INTERVAL_MS = 60 * 60 * 1000; // hourly
// Settlement metrics rollup — compact closed time buckets of the append-only
// operational metrics ledger. Deterministic + idempotent.
const SETTLEMENT_METRICS_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
const WEEKLY_PRICING_ANALYSIS_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // weekly
const ENGAGEMENT_DIGEST_INTERVAL_MS = 24 * 60 * 60 * 1000; // once per day
const ENGAGEMENT_SIGNAL_SCHEDULER_INTERVAL_MS = 15 * 60 * 1000; // every 15 minutes
const ENGAGEMENT_SIGNAL_ARCHIVE_INTERVAL_MS = 24 * 60 * 60 * 1000; // nightly
const ENGAGEMENT_OPPORTUNITY_SCANNER_INTERVAL_MS = 4 * 60 * 60 * 1000; // every 4 hours
// community_ai_platform_tokens no longer stores tokens — only metadata.
// All token refresh runs through SOCIAL_ACCOUNT_TOKEN_REFRESH below.
const SOCIAL_ACCOUNT_TOKEN_REFRESH_INTERVAL_MS = 10 * 60 * 1000;      // every 10 minutes (X tokens expire in 2h)
const GA4_INGESTION_INTERVAL_MS                = 6 * 60 * 60 * 1000;  // every 6 hours
const CONFIDENCE_CALIBRATION_INTERVAL_MS       = 7 * 24 * 60 * 60 * 1000; // weekly
const COMMUNITY_AI_LEASE_REAP_INTERVAL_MS      = 30 * 1000;               // every 30 seconds
const COMMUNITY_AI_METRIC_DLQ_FLUSH_INTERVAL_MS = 60 * 1000;              // every 60 seconds
const COMMUNITY_AI_METRICS_ROLLUP_INTERVAL_MS   = 60 * 60 * 1000;         // hourly
const RECENT_POSTS_COMMENT_INGEST_INTERVAL_MS   = 10 * 60 * 1000;         // every 10 minutes
const RPA_ARTIFACT_PRUNE_INTERVAL_MS            = 6 * 60 * 60 * 1000;     // every 6 hours
const RPA_BACKPRESSURE_OBSERVE_INTERVAL_MS      = 60 * 1000;              // every 60 seconds
/** PO-3 — public advertising acquisition cadence. Daily; see the registration comment. */
const ADS_ACQUISITION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RPA_RETRY_FLUSH_INTERVAL_MS               = 90 * 1000;              // every 90 seconds
const INTELLIGENCE_PATTERN_LEARN_INTERVAL_MS    = 12 * 60 * 1000;         // every 12 minutes

// ── Publish safety-net scheduler ─────────────────────────────────────────────
// Posts are now enqueued with a BullMQ `delay` at the moment they are scheduled
// (see enqueueScheduledPostAt in schedulerService.ts), so this loop is a
// safety net only — it catches posts that were scheduled before this change,
// posts whose BullMQ job was lost due to a Redis flush, or posts rescheduled
// while the cron process was down.
//
// 4-hour cadence is sufficient for the SAFETY NET: a missed post is at most
// 4 hours late, which is an acceptable SLA for the recovery path. W1-2: this
// no longer drives the outer tick (that is CRON_INTERVAL_MS) — it only bounds
// how often the publish safety net fires via shouldRunPublishCycle().
const BASE_TICK_MS          = 4 * 60 * 60 * 1000;  // publish safety-net cadence (docs/log)
const OFF_HOURS_INTERVAL_MS = 4 * 60 * 60 * 1000;  // off-hours floor for the safety net

interface SchedulerPrefs {
  interval_minutes: number;
  timezone: string;
  working_start: number; // 0–23 local hour
  working_end: number;   // 0–23 local hour
}
let _schedulerPrefs: SchedulerPrefs | null = null;
let _prefsCachedAt    = 0;
let _lastPublishCycleRun = 0;

/** Returns the local hour (0-23) in the given IANA timezone. */
function localHour(tz: string): number {
  try {
    return parseInt(
      new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false }).format(new Date()),
      10,
    );
  } catch {
    return new Date().getHours();
  }
}

/**
 * Loads company scheduler prefs from DB, cached for 5 minutes.
 * Falls back to CRON_INTERVAL_MS / UTC 9-18 when no row exists.
 */
async function loadSchedulerPrefs(): Promise<SchedulerPrefs> {
  if (_schedulerPrefs && Date.now() - _prefsCachedAt < 5 * 60 * 1000) return _schedulerPrefs;
  try {
    const { supabase: db } = await import('../db/supabaseClient');
    const { data } = await db
      .from('company_scheduler_prefs')
      .select('interval_minutes, timezone, working_start, working_end')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    _schedulerPrefs = data ?? {
      interval_minutes: Math.round(CRON_INTERVAL_MS / 60_000),
      timezone: 'UTC',
      working_start: 9,
      working_end: 18,
    };
  } catch {
    _schedulerPrefs = {
      interval_minutes: Math.round(CRON_INTERVAL_MS / 60_000),
      timezone: 'UTC',
      working_start: 9,
      working_end: 18,
    };
  }
  _prefsCachedAt = Date.now();
  return _schedulerPrefs!;
}

/**
 * Returns true when the publish cycle should fire.
 * Working hours  → use company's configured interval.
 * Off hours      → use max(configured interval, 6 hours) — runs ~twice per night.
 */
async function shouldRunPublishCycle(): Promise<boolean> {
  const prefs = await loadSchedulerPrefs();
  const h      = localHour(prefs.timezone);
  const inWork = h >= prefs.working_start && h < prefs.working_end;
  const effectiveMs = inWork
    ? prefs.interval_minutes * 60_000
    : Math.max(prefs.interval_minutes * 60_000, OFF_HOURS_INTERVAL_MS);
  return Date.now() - _lastPublishCycleRun >= effectiveMs;
}

let lastOpportunitySlotsRun = 0;
let lastGovernanceAuditRun = 0;
let lastAutoOptimizationRun = 0;
let lastReadinessSnapshotRun = 0; // CSA-002 — daily readiness snapshot
let lastCommunityAiSchedulerRun = 0; // Workstream D — Community AI scheduler (switch COMMUNITY_AI_SCHEDULER_CRON_ENABLED, default OFF)
let lastEntitlementSettlementRun = 0; // ENTITLEMENT (Agent C) — plan-claim settlement sweep (settle-only; ON unless ENTITLEMENT_SETTLEMENT_SWEEP_DISABLED === 'true')
let lastCsvMappingFirstAnswerPurgeRun = 0; // D-1 — daily purge of expired CSV mapping first answers (scope csv_mapping_first_answer only)
let lastHealthSnapshotRun = 0;    // CSA-003 — daily health snapshot
let lastLifecycleSnapshotRun = 0; // CSA-004 — daily lifecycle snapshot
let lastEngagementPollingEnqueue = 0;
let lastIntelligencePollingEnqueue = 0;
let lastSignalClusteringRun = 0;
let lastSignalIntelligenceRun = 0;
let lastStrategicThemeRun = 0;
let lastCampaignOpportunityRun = 0;
let lastContentOpportunityRun = 0;
let lastNarrativeEngineRun = 0;
let lastCommunityPostRun = 0;
let lastThreadEngineRun = 0;
let lastEngagementCaptureRun = 0;
let lastFeedbackIntelligenceRun = 0;
let lastCompanyTrendRelevanceRun = 0;
let lastPerformanceIngestionRun = 0;
let lastPerformanceAggregationRun = 0;
let lastCampaignHealthEvaluationRun = 0;
let lastDailyIntelligenceRun = 0;
let lastIntelligenceEventCleanupRun = 0;
let lastSettlementExpirySweepRun = 0;
let lastProspectRetryRun = 0;
let lastProspectScoreEvaluationRun = 0;
let lastSettlementMetricsRetentionRun = 0;
let lastWeeklyPricingAnalysisRun = 0;
let lastEngagementDigestRun = 0;
let lastEngagementSignalSchedulerRun = 0;
let lastEngagementSignalArchiveRun = 0;
let lastEngagementOpportunityScannerRun = 0;
let lastSocialAccountTokenRefreshRun = 0;
let lastGa4IngestionRun = 0;
let lastLeadThreadQueueCleanupRun = 0;
let lastConfidenceCalibrationRun = 0;
let lastScheduledLeadRunHour = -1;
let lastScheduledLeadRunMs   = 0;   // timestamp for shouldRunCronJob

let cronInterval: NodeJS.Timeout | null = null;
const cronGuard = new CronGuard();

// Shutdown-safe cycle lifecycle (see schedulerCycleGate.ts): no new cycle once
// stopping, no in-process overlap, lock released in a `finally`, and a bounded
// wait for the in-flight cycle on shutdown. The fail-open / fail-closed policy
// for an UNAVAILABLE lock stays in CronGuard (CRON_LOCK_FAIL_CLOSED).
const cycleGate = createCycleGate({
  acquire: () => cronGuard.tryAcquireLock(cronInstr.instanceId),
  release: () => cronGuard.releaseLock(cronInstr.instanceId),
});
/** Set by startCron once its shutdown is defined; stopCron() runs it for a host. */
let registeredShutdown: ((signal: string) => Promise<void>) | null = null;
/** Bound the next shutdown waits for an in-flight cycle (a host passes its drain deadline). */
let cycleStopBoundMs = DEFAULT_CYCLE_STOP_BOUND_MS;
/** Outcome of the in-flight-cycle wait, for the host's shutdown report. */
let lastCycleStop: CycleStopResult | 'not_started' = 'not_started';

// Active worker timers — tracked so they can be cleared on shutdown
const workerTimers: NodeJS.Timeout[] = [];

/**
 * Generic recurring worker scheduler.
 * Runs `fn` immediately, then reschedules with `intervalMs` delay (+ optional jitter).
 * Errors are caught and logged; the worker always reschedules.
 *
 * @param fn        Async worker function. Return value logged when non-zero.
 * @param intervalMs  Base delay between runs.
 * @param label     Log prefix.
 * @param logFields Fields from the result to include in the success log (truthy-checked).
 * @param jitterMs  Optional extra jitter added to each interval (default 0).
 */
// getCronAdminConfig() already 30s-caches, but 19 loops calling it every
// tick (incl. 30s/60s/90s loops) still churns Redis/Supabase at the cache
// boundary. Collapse the per-tick warm to one shared refresh per window.
let _lastCronAdminWarmAt = 0;
const CRON_ADMIN_WARM_THROTTLE_MS = 30_000;
async function warmCronAdminConfig(): Promise<void> {
  const now = Date.now();
  if (now - _lastCronAdminWarmAt < CRON_ADMIN_WARM_THROTTLE_MS) return;
  _lastCronAdminWarmAt = now;
  await getCronAdminConfig().catch(() => { /* non-fatal */ });
}

// ── W6-1 / W6-3 (audit B-13): multi-replica safety for scheduleWorker ────────
// These self-rescheduling timers were safe ONLY because numReplicas=1. Under
// the 'distributed-timer-locks' flag each tick runs inside an F-15 lease
// (`timer:<label>`) so exactly one replica fires it; denied replicas skip
// (scheduling semantics preserved — same cadence, one executor). With locks
// OFF, the 'replica-canary-detector' flag arms a NON-BLOCKING duplicate-
// execution detector: a per-(label, interval-window) SET NX sentinel — a
// second instance in the same window increments replica.duplicate_execution,
// the Wave 6 canary's automatic-rollback trigger. Both flags default off.
const DISTRIBUTED_TIMER_LOCKS_FLAG = defineRolloutFlag({
  key: 'distributed-timer-locks',
  description: 'W6-1: F-15 leases around every scheduleWorker tick (locks-before-replicas)',
});
const REPLICA_CANARY_DETECTOR_FLAG = defineRolloutFlag({
  key: 'replica-canary-detector',
  description: 'W6-3: duplicate-timer-execution detector for the replica canary',
});

async function detectDuplicateTick(label: string, intervalMs: number): Promise<void> {
  try {
    const { getStandaloneRedis } = await import('../../lib/redis/canonicalClient');
    const client = await getStandaloneRedis('cron');
    const windowBucket = Math.floor(Date.now() / Math.max(intervalMs, 1_000));
    const sentinel = `omnivyra:canary:tick:${label}:${windowBucket}`;
    const set = await client.set(sentinel, lockInstanceId(), 'EX', Math.max(2, Math.ceil(intervalMs / 1_000)), 'NX');
    if (set !== 'OK') {
      const holder = await client.get(sentinel);
      if (holder && holder !== lockInstanceId()) {
        recordRawCounter('replica.duplicate_execution', 1, { label });
        console.error('[replica-canary] DUPLICATE timer execution detected — roll replicas back to 1', { label, holder });
      }
    }
  } catch { /* detector is best-effort */ }
}

function scheduleWorker(
  fn: () => Promise<Record<string, number>>,
  intervalMs: number,
  label: string,
  logFields: string[],
  jitterMs = 0
): void {
  // W6-1: lease-guarded execution of the original body (fn + logging intact).
  const guardedFn = async (): Promise<Record<string, number>> => {
    if (resolveRolloutSync(DISTRIBUTED_TIMER_LOCKS_FLAG).mode !== 'off') {
      const ttlSeconds = Math.max(5, Math.min(Math.ceil(intervalMs / 1_000), 600));
      const outcome = await withLease(`timer:${label}`, ttlSeconds, async (lease) => {
        // CERT-FIX P3: consume the fencing token — recorded as a histogram
        // per label, so a NON-MONOTONIC reading (a lower token observed
        // after a higher one) is the stale-holder signal for the canary.
        try {
          if (typeof lease.fencingToken === 'number') {
            recordRawHistogram('cron.timer.fence', lease.fencingToken, { label });
          }
        } catch { /* fail-safe */ }
        return fn();
      });
      return outcome.ran ? (outcome.value ?? {}) : {};
    }
    if (resolveRolloutSync(REPLICA_CANARY_DETECTOR_FLAG).mode !== 'off') {
      void detectDuplicateTick(label, intervalMs);
    }
    return fn();
  };
  const tick = () => {
    // A worker that was mid-run when shutdown cleared the timers must not
    // re-arm itself afterwards.
    if (cycleGate.isStopping()) return;
    const delay = intervalMs + Math.random() * jitterMs;
    const timer = setTimeout(async () => {
      let hadError = false;
      try {
        // BUG#20 fix: warm admin config cache before each tick so shouldRunCronJob()
        // and per-activity overrides read a fresh value, not cold/stale cache.
        await warmCronAdminConfig();
        const result = await guardedFn();
        const hasActivity = logFields.some((f) => (result[f] ?? 0) > 0);
        if (hasActivity) {
          const parts = logFields.map((f) => `${f}=${result[f] ?? 0}`).join(' ');
          console.log(`[${label}] ${parts}`);
        }
      } catch (err: unknown) {
        hadError = true;
        console.warn(`[${label}] worker error`, formatCaughtError(err));
      }
      cronInstr.workerExecuted(label, hadError);
      tick();
    }, delay);
    workerTimers.push(timer);
  };
  tick();
}

/**
 * Start the cron scheduler.
 *
 * `hostOwnsShutdown` (SEC-C6, STEP 3AH-91): set by a host process that runs
 * its own bounded SIGTERM drain (backend/workers/main.ts). The scheduler then
 * stops its timers and clients on SIGTERM/SIGINT but leaves process exit to
 * the host — previously its synchronous process.exit(0) cut the worker's
 * drain (worker.close, BOLT claim release) short on every redeploy. Default
 * (standalone cron.ts, Next.js instrumentation) is unchanged: it exits.
 */
async function startCron(opts: { hostOwnsShutdown?: boolean } = {}) {
  console.log('[cron] starting scheduler loop');
  console.log(`[cron] base tick: ${CRON_INTERVAL_MS / 1000}s | publish safety-net cadence: ${BASE_TICK_MS / 1000}s (working-hours gated)`);

  // Graceful shutdown — defined (and, standalone, registered) BEFORE the first
  // await, so a signal that arrives during boot — including while the boot
  // cycle below is running — is coordinated instead of killing the process
  // mid-cycle. Every boot step re-checks cycleGate.isStopping() before arming
  // anything new. Single-flight: a second signal joins the first.
  let shutdownInFlight: Promise<void> | null = null;
  const shutdown = async (signal: string) => {
    if (shutdownInFlight) return shutdownInFlight;
    shutdownInFlight = (async () => {
      console.log(`\n Received ${signal}. Shutting down cron...`);
      if (cronInterval) {
        clearInterval(cronInterval);
        cronInterval = null;
      }
      // Clear all worker timers registered via scheduleWorker()
      for (const t of workerTimers) clearTimeout(t);
      workerTimers.length = 0;
      // No new cycle from here on; wait (bounded) for the one in flight, which
      // releases its lock in a `finally`. A cycle still running at the bound is
      // reported, not cancelled.
      lastCycleStop = await cycleGate.stop(cycleStopBoundMs);
      // Close Redis clients
      cronGuard.shutdown();
      // 3AH-142: self-deregister from omnivyra:cron:instances BEFORE
      // cronInstr.shutdown(), which nulls the Redis handle this needs. Bounded at
      // 2 s and never throws. When the worker hosts the scheduler it calls this
      // through stopCron() from its own bounded drain; standalone cron owns its
      // own exit.
      await cronInstr.deregister();
      cronInstr.shutdown();
      shutdownAdminRuntimeConfig();
      shutdownIntentExecutionRedis();
      // SEC-C6: a host with its own drain (worker main) exits after draining.
      if (!opts.hostOwnsShutdown) {
        process.exit(0);
      }
    })();
    return shutdownInFlight;
  };
  registeredShutdown = shutdown;

  // A host that owns shutdown (worker main) drives it through stopCron() from
  // its own single SIGTERM handler; registering here as well would run the
  // teardown twice, concurrently with the host's drain.
  if (!opts.hostOwnsShutdown) {
    process.on('SIGINT', () => { void shutdown('SIGINT'); });
    process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  }

  const redisReadyForQueues = await verifyRedisReadyForBackgroundRuntime('cron');

  // ── Restore last-run timestamps from Redis (survives restarts) ─────────────
  const saved = await cronGuard.load();
  if (Object.keys(saved).length > 0) {
    lastOpportunitySlotsRun             = saved.opportunitySlots            ?? 0;
    lastGovernanceAuditRun              = saved.governanceAudit             ?? 0;
    lastAutoOptimizationRun             = saved.autoOptimization            ?? 0;
    lastEngagementPollingEnqueue        = saved.engagementPolling           ?? 0;
    lastIntelligencePollingEnqueue      = saved.intelligencePolling         ?? 0;
    lastSignalClusteringRun             = saved.signalClustering            ?? 0;
    lastSignalIntelligenceRun           = saved.signalIntelligence          ?? 0;
    lastStrategicThemeRun               = saved.strategicTheme              ?? 0;
    lastCampaignOpportunityRun          = saved.campaignOpportunity         ?? 0;
    lastContentOpportunityRun           = saved.contentOpportunity          ?? 0;
    lastNarrativeEngineRun              = saved.narrativeEngine             ?? 0;
    lastCommunityPostRun                = saved.communityPost               ?? 0;
    lastThreadEngineRun                 = saved.threadEngine                ?? 0;
    lastEngagementCaptureRun            = saved.engagementCapture           ?? 0;
    lastFeedbackIntelligenceRun         = saved.feedbackIntelligence        ?? 0;
    lastCompanyTrendRelevanceRun        = saved.companyTrendRelevance       ?? 0;
    lastPerformanceIngestionRun         = saved.performanceIngestion        ?? 0;
    lastPerformanceAggregationRun       = saved.performanceAggregation      ?? 0;
    lastCampaignHealthEvaluationRun     = saved.campaignHealthEvaluation    ?? 0;
    lastDailyIntelligenceRun            = saved.dailyIntelligence           ?? 0;
    lastIntelligenceEventCleanupRun     = saved.intelligenceEventCleanup    ?? 0;
    lastWeeklyPricingAnalysisRun        = saved.weeklyPricingAnalysis       ?? 0;
    lastEngagementDigestRun             = saved.engagementDigest            ?? 0;
    lastEngagementSignalSchedulerRun    = saved.engagementSignalScheduler   ?? 0;
    lastEngagementSignalArchiveRun      = saved.engagementSignalArchive     ?? 0;
    lastEngagementOpportunityScannerRun = saved.engagementOpportunityScanner ?? 0;
    lastSocialAccountTokenRefreshRun    = saved.socialAccountTokenRefresh   ?? 0;
    lastGa4IngestionRun                 = saved.ga4Ingestion                ?? 0;
    lastLeadThreadQueueCleanupRun       = saved.leadThreadQueueCleanup      ?? 0;
    // SEC-C6: was persisted but never restored → re-ran on every deploy.
    lastConfidenceCalibrationRun        = saved.confidenceCalibration       ?? 0;
    console.info('[cron-guard] last-run timestamps restored — tasks will respect their intervals on startup');
  }

  if (cycleGate.isStopping()) {
    console.info('[cron] shutdown began during boot — no startup work, no timers armed');
    return;
  }

  // First execution: run intelligence polling immediately (don't wait 2 hours)
  if (redisReadyForQueues && !lastIntelligencePollingEnqueue) {
    lastIntelligencePollingEnqueue = Date.now();
    try {
      const result = await enqueueIntelligencePolling();
      console.log(`[intelligence] polling jobs enqueued`, { count: result.enqueued });
    } catch (error: unknown) {
      console.error('❌ Intelligence polling enqueue error (startup):', formatCaughtError(error));
    }
  } else if (!redisReadyForQueues) {
    console.warn('[cron] Redis-backed startup queue enqueues skipped because Redis is unavailable.');
  }

  // Run full scheduler cycle immediately on startup
  _lastPublishCycleRun = Date.now();
  await runSchedulerCycle();

  // The boot cycle is the longest window in startCron. A shutdown that began
  // during it has already cleared the (not-yet-armed) timers, so arming them
  // now would leave a live interval behind the host's exit.
  if (cycleGate.isStopping()) {
    console.info('[cron] shutdown began during the boot cycle — timers not armed');
    return;
  }

  // W1-2 (B-01 fix): base tick fires every CRON_INTERVAL_MS (default 15 min,
  // env CRON_INTERVAL_SECONDS) — previously it fired at BASE_TICK_MS (4 h),
  // which floored every sub-4h job interval inside the cycle to 4 h (the
  // inline comment claimed 15 min; code said 4 h). Each tick runs the cycle
  // so per-job shouldRunCronJob gates fire on their declared cadence; the
  // publish safety net keeps its prior working-hours/≥4 h semantics via
  // shouldRunPublishCycle + the includePublishSafetyNet flag.
  cronInterval = setInterval(async () => {
    try {
      const publishDue = await shouldRunPublishCycle();
      if (publishDue) _lastPublishCycleRun = Date.now();
      await runSchedulerCycle({ includePublishSafetyNet: publishDue });
    } catch (error: unknown) {
      console.error('❌ Cron tick error:', formatCaughtError(error));
    }
  }, CRON_INTERVAL_MS);

  // All recurring workers — defined once via scheduleWorker(fn, intervalMs, label, logFields, jitterMs)
  // Safety-net: enqueue a BullMQ drain job every 5 min in case the event-driven
  // path missed any rows (e.g. transient Redis error). The worker process in
  // main.ts does the actual work — cron only fires the trigger.
  if (redisReadyForQueues) {
    // OPS-C: triggerSafetyNetDrain never throws. A trigger the Redis usage
    // guard parks is kept for the overflow replay (coalesced on jobId
    // 'drain'); any other non-accepted outcome is retried by the next tick,
    // because the durable work is the DB rows, not the trigger job.
    scheduleWorker(
      async () => {
        const r = await triggerSafetyNetDrain({
          label: 'leadThreadRecompute-safetynet',
          getQueue: getLeadThreadRecomputeQueue,
          queueName: 'lead-thread-recompute',
          jobName: 'recompute',
        });
        return { retry_next_tick: r.retry_next_tick, failed: r.failed };
      },
      LEAD_THREAD_RECOMPUTE_SAFETYNET_MS, 'leadThreadRecompute-safetynet',
      ['retry_next_tick', 'failed']
    );
    scheduleWorker(
      async () => {
        const r = await triggerSafetyNetDrain({
          label: 'conversationMemory-safetynet',
          getQueue: getConversationMemoryRebuildQueue,
          queueName: 'conversation-memory-rebuild',
          jobName: 'rebuild',
        });
        return { retry_next_tick: r.retry_next_tick, failed: r.failed };
      },
      CONVERSATION_MEMORY_SAFETYNET_MS, 'conversationMemory-safetynet',
      ['retry_next_tick', 'failed']
    );
  } else {
    console.warn('[cron] Redis-backed lead/memory safety-net enqueues skipped because Redis is unavailable.');
  }
  scheduleWorker(
    () => runResponsePerformanceEvaluationWorker() as any,
    RESPONSE_PERFORMANCE_EVAL_INTERVAL_MS, 'responsePerformanceEval',
    ['closed', 'errors']
  );
  scheduleWorker(
    () => runReplyIntelligenceAggregationWorker() as any,
    REPLY_INTELLIGENCE_AGGREGATION_INTERVAL_MS, 'replyIntelligenceAggregation',
    ['processed', 'upserted', 'errors']
  );
  scheduleWorker(
    () => runEngagementOpportunityDetectionWorker() as any,
    ENGAGEMENT_OPPORTUNITY_DETECTION_INTERVAL_MS, 'engagementOpportunityDetection',
    ['processed', 'opportunities', 'errors']
  );
  scheduleWorker(
    () => runConversationTriageWorker() as any,
    CONVERSATION_TRIAGE_INTERVAL_MS, 'conversationTriage',
    ['processed', 'errors']
  );
  scheduleWorker(
    () => runResponseStrategyLearningWorker() as any,
    RESPONSE_STRATEGY_LEARNING_INTERVAL_MS, 'responseStrategyLearning',
    ['processed', 'upserted', 'errors']
  );
  scheduleWorker(
    () => runOpportunityLearningWorker() as any,
    OPPORTUNITY_LEARNING_INTERVAL_MS, 'opportunityLearning',
    ['processed', 'errors']
  );
  scheduleWorker(
    () => runInfluencerLearningWorker() as any,
    INFLUENCER_LEARNING_INTERVAL_MS, 'influencerLearning',
    ['organizations_processed', 'influencers_upserted', 'errors']
  );
  scheduleWorker(
    () => runInsightLearningWorker() as any,
    INSIGHT_LEARNING_INTERVAL_MS, 'insightLearning',
    ['organizations_processed', 'insights_created', 'errors']
  );
  scheduleWorker(
    () => runBuyerIntentLearningWorker() as any,
    BUYER_INTENT_INTERVAL_MS, 'buyerIntentLearning',
    ['organizations_processed', 'accounts_upserted', 'errors']
  );

  // ── Community AI lease reaper (every 30s) ─────────────────────────────────
  // Cleans up dispatch leases that expired before the extension acked, stuck
  // `executing` rows from dead API/RPA workers, and terminal rows still
  // carrying lease metadata. RPC contract: returns a jsonb counter struct.
  scheduleWorker(
    async () => {
      const { supabase: db } = await import('../db/supabaseClient');
      const { data, error } = await db.rpc('reap_community_ai_action_leases');
      if (error) {
        // Surface as an errors counter so scheduleWorker's activity log fires.
        console.warn('[communityAiLeaseReaper] rpc error:', formatCaughtError(error));
        return { errors: 1 };
      }
      const row = (data || {}) as Record<string, number>;
      return {
        reaped_pending:    row.reaped_pending    ?? 0,
        reaped_dispatched: row.reaped_dispatched ?? 0,
        reaped_executing:  row.reaped_executing  ?? 0,
        // R2 (20270315000001): claimed dispatches whose lease expired unreported.
        // Left pending + leased (delivery unknown) for an operator; never failed.
        // Review F-3: a GAUGE (rows open right now, re-counted every tick), not
        // an event count - never sum it across ticks. Resolved per row via
        // POST /api/super-admin/community-ai/resolve-outcome.
        claimed_unknown_open: row.claimed_unknown ?? 0,
        // Review F-3(c): expired server leases on never-handed-out browser rows, released (an event count).
        server_lease_released: row.server_lease_released ?? 0,
        lease_cleared:     row.lease_cleared     ?? 0,
        errors:            0,
      };
    },
    COMMUNITY_AI_LEASE_REAP_INTERVAL_MS, 'communityAiLeaseReaper',
    ['reaped_pending', 'reaped_dispatched', 'reaped_executing', 'claimed_unknown_open', 'server_lease_released', 'lease_cleared', 'errors']
  );

  // ── Community AI metric-event DLQ flush (every 60s) ──────────────────────
  // Retries metric inserts that failed against the primary events table.
  // Alerts (via error log + alert flag) when DLQ depth exceeds threshold.
  scheduleWorker(
    async () => {
      const { flushMetricDlq, getMetricFailureCounters } =
        await import('../services/communityAiActionExecutor');
      const outcome = await flushMetricDlq({ alertThreshold: 500 });
      const counters = getMetricFailureCounters();
      return {
        claimed:              outcome.claimed,
        flushed:              outcome.flushed,
        remaining:            outcome.remaining,
        metric_insert_failed: counters.metric_insert_failed,
        dlq_insert_failed:    counters.dlq_insert_failed,
        alert:                outcome.alert ? 1 : 0,
        errors:               outcome.error ? 1 : 0,
      };
    },
    COMMUNITY_AI_METRIC_DLQ_FLUSH_INTERVAL_MS, 'communityAiMetricDlqFlush',
    ['claimed', 'flushed', 'remaining', 'metric_insert_failed', 'dlq_insert_failed', 'alert', 'errors']
  );

  // ── Recent-post comment ingestion (every 10 minutes) ────────────────────
  // Pulls fresh comments for recently-published posts into the unified
  // engagement store so the inbox + signals layers stay current.
  scheduleWorker(
    async () => {
      const { ingestRecentPublishedPosts } =
        await import('../services/engagementIngestionService');
      try {
        const outcome = await ingestRecentPublishedPosts();
        return {
          processed:      outcome.processed,
          total_ingested: outcome.totalIngested,
          errors:         outcome.errors.length,
        };
      } catch (err: unknown) {
        console.warn('[recentPublishedPostsIngest] exception:', formatCaughtError(err));
        return { processed: 0, total_ingested: 0, errors: 1 };
      }
    },
    RECENT_POSTS_COMMENT_INGEST_INTERVAL_MS, 'recentPublishedPostsIngest',
    ['processed', 'total_ingested', 'errors']
  );

  // ── RPA backpressure observer (every 60s) ────────────────────────────────
  // Enumerates orgs with recent RPA activity and computes per-org
  // READY/DEGRADED/BLOCKED state. One row per org in rpa_queue_state.
  // Per-org state is read by the admission gate so one tenant cannot
  // push others into BLOCKED.
  scheduleWorker(
    async () => {
      const { rpaSchedulerHooks } =
        await import('../services/rpaWorker/rpaWorkerService');
      try {
        const agg = await rpaSchedulerHooks.observeBackpressure();
        return {
          orgs_observed:   agg.observed,
          orgs_blocked:    agg.blocked,
          orgs_degraded:   agg.degraded,
          orgs_ready:      agg.ready,
          errors:          agg.errors,
        };
      } catch (err: unknown) {
        console.warn('[rpaBackpressureObserver] exception:', formatCaughtError(err));
        return { errors: 1 };
      }
    },
    RPA_BACKPRESSURE_OBSERVE_INTERVAL_MS, 'rpaBackpressureObserver',
    ['orgs_observed', 'orgs_blocked', 'orgs_degraded', 'orgs_ready', 'errors']
  );

  // ── Public advertising acquisition (daily) ────────────────────────
  // PO-3. Observes the public Google Ads Transparency Center for companies whose
  // advertising evidence is stale, and persists what it saw. Composition reads
  // that evidence later on the web plane, which has no browser that can navigate.
  //
  // OFF BY DEFAULT. `runAdsAcquisitionCycle` returns `{ enabled: 0 }` unless
  // ADS_TRANSPARENCY_ACQUISITION_ENABLED is set, so registering it here starts
  // nothing: the tick wakes, finds the flag unset, and does no provider work.
  //
  // DAILY, and deliberately not more often. One subject costs ~25 provider page
  // loads and ~4.4 minutes of browser time; at 5 subjects a cycle that is ~125
  // page loads a day. Hourly would be ~3,000 against a third-party surface for a
  // record of ACTIVE ads that does not move at that speed.
  //
  // Sequential by construction: `scheduleWorker` runs one tick at a time and the
  // cycle iterates subjects in series, so there is no parallel browser fan-out.
  scheduleWorker(
    async () => {
      // ONE composition, shared with the authenticated operational trigger on the worker health
      // server (PO-3 F1). The session factory, sink and bounds live in the runner so the manual
      // path cannot drift from this one.
      const { runProductionAdsAcquisitionCycle } =
        await import('../services/ads/adsAcquisitionRunner');
      return runProductionAdsAcquisitionCycle();
    },
    ADS_ACQUISITION_INTERVAL_MS, 'adsTransparencyAcquisition',
    ['enabled', 'subjects', 'observed', 'persisted', 'errors']
  );

  // ── RPA retry queue flush (every 90s) ────────────────────────────────────
  // Fair round-robin: visits each org with a due retry, drains up to
  // `limit_per_org` rows per tick. Successes delete the row; failures
  // bump attempts with exponential backoff (capped 2h); unknown outcomes
  // are parked, never retried. Phase C: rows are executed only after an atomic
  // claim (claim_rpa_retry_queue); an expired claim is parked as outcome-unknown;
  // only the browser worker (isBrowserWorkerRuntime) claims anything.
  // Order inside flushRetries (24C): due-count pre-check -> browser-worker
  // runtime gate -> kill switch -> Chromium probe (failures back off, one log
  // line per real probe) -> per-row approval gate. An empty queue never
  // launches a browser. The skip/probe counters are returned for
  // diagnostics but are NOT log fields, so idle ticks stay silent.
  scheduleWorker(
    async () => {
      const { rpaSchedulerHooks } =
        await import('../services/rpaWorker/rpaWorkerService');
      try {
        const result = await rpaSchedulerHooks.flushRetries({
          limit_per_org: 10,
          max_orgs: 100,
        });
        return {
          orgs_visited:        result.orgs_visited,
          claimed:             result.claimed,
          succeeded:           result.succeeded,
          failed:              result.failed,
          unknown:             result.unknown,
          remaining:           result.remaining,
          errors:              result.errors,
          due:                 result.due,
          skipped_empty:       result.skipped_empty,
          skipped_runtime:     result.skipped_runtime,
          parked_expired:      result.parked_expired,
          skipped_policy:      result.skipped_policy,
          skipped_env:         result.skipped_env,
          env_failure_streak:  result.env_failure_streak,
          env_next_probe_in_s: result.env_next_probe_in_s,
        };
      } catch (err: unknown) {
        console.warn('[rpaRetryQueueFlush] exception:', formatCaughtError(err));
        return { errors: 1 };
      }
    },
    RPA_RETRY_FLUSH_INTERVAL_MS, 'rpaRetryQueueFlush',
    ['orgs_visited', 'claimed', 'succeeded', 'failed', 'unknown', 'remaining', 'errors']
  );

  // ── Intelligence pattern learner (every ~12m) ────────────────────────────
  // Periodic aggregation over community_ai_actions that populates the
  // intelligence_patterns table. Read path is on /api/intelligence/context
  // and stays cheap because the learner pre-computes success_rate,
  // baseline_rate, and uplift_ratio per (org, platform, action, pattern).
  scheduleWorker(
    async () => {
      const { learnAllOrgs } =
        await import('../services/intelligence/patternLearningService');
      try {
        const result = await learnAllOrgs();
        return {
          orgs:              result.orgs,
          patterns_upserted: result.patterns_upserted,
          errors:            result.errors,
        };
      } catch (err: unknown) {
        console.warn('[intelligencePatternLearner] exception:', formatCaughtError(err));
        return { errors: 1 };
      }
    },
    INTELLIGENCE_PATTERN_LEARN_INTERVAL_MS, 'intelligencePatternLearner',
    ['orgs', 'patterns_upserted', 'errors']
  );

  // ── RPA artifact prune (every 6h) ────────────────────────────────────────
  // Deletes rpa_artifacts rows past their retained_until and removes the
  // backing object-storage blobs in the same tick. 7-day retention is
  // enforced in-DB; this worker is the cleanup hand.
  scheduleWorker(
    async () => {
      const { pruneRpaArtifacts } =
        await import('../services/rpaWorker/rpaArtifactStore');
      try {
        const removed = await pruneRpaArtifacts(500);
        return { removed: removed.length, errors: 0 };
      } catch (err: unknown) {
        console.warn('[rpaArtifactPrune] exception:', formatCaughtError(err));
        return { removed: 0, errors: 1 };
      }
    },
    RPA_ARTIFACT_PRUNE_INTERVAL_MS, 'rpaArtifactPrune',
    ['removed', 'errors']
  );

  // ── Community AI metrics rollup (every hour) ─────────────────────────────
  // Rebuilds the daily per-(org, platform, action) counters from the raw
  // metric-events stream so dashboards query a small, stable table.
  scheduleWorker(
    async () => {
      const { refreshMetricsRollup } =
        await import('../services/communityAiActionExecutor');
      const outcome = await refreshMetricsRollup(7);
      return {
        rows_upserted: outcome.rows_upserted,
        errors:        outcome.error ? 1 : 0,
      };
    },
    COMMUNITY_AI_METRICS_ROLLUP_INTERVAL_MS, 'communityAiMetricsRollup',
    ['rows_upserted', 'errors']
  );

  // ── W6-6: data lifecycle sweep (registry-driven retention) ────────────────
  // No-op while the 'data-lifecycle' flag is off (runLifecycleSweep gates
  // internally), so registering unconditionally keeps the timer registry
  // static and the flag flippable without a restart.
  scheduleWorker(
    async () => {
      const { runLifecycleSweep } = await import('../services/dataLifecycle');
      return runLifecycleSweep();
    },
    LIFECYCLE_SWEEP_INTERVAL_MS, 'dataLifecycleSweep',
    ['policies', 'pruned']
  );
  // Graceful shutdown is defined and registered at the top of startCron.
}

/**
 * Stop the scheduler for a host that owns shutdown (backend/workers/main.ts).
 *
 * Runs the same teardown as the scheduler's own signal handler — no new cycle,
 * timers cleared, the in-flight cycle awaited up to `cycleBoundMs`, clients
 * closed, instance deregistered — and never exits the process. Safe before
 * startCron has defined its shutdown (boot still in its first await): the gate
 * is closed so the boot cycle never starts and startCron arms no timers.
 * Idempotent with any concurrent call.
 */
async function stopCron(cycleBoundMs: number): Promise<CycleStopResult | 'not_started'> {
  cycleStopBoundMs = cycleBoundMs;
  if (!registeredShutdown) {
    lastCycleStop = await cycleGate.stop(cycleBoundMs);
    return lastCycleStop;
  }
  await registeredShutdown('host-stop');
  return lastCycleStop;
}

/**
 * Run one scheduler cycle.
 *
 * W1-2 (B-01 fix): the cycle now runs on every base tick (CRON_INTERVAL_MS,
 * default 15 min / env CRON_INTERVAL_SECONDS) so the ~30 shouldRunCronJob-gated
 * jobs inside actually fire at their declared intervals (token refresh 10 min,
 * settlement sweep 10 min, engagement polling 10 min, …). Previously the only
 * caller ticked at the 4-hour publish-safety-net cadence, silently flooring
 * every sub-4h interval to 4 h — X tokens expire in 2 h, so refresh windows
 * were guaranteed to lapse.
 *
 * The publish SAFETY NET (findDuePostsAndEnqueue) keeps its EXACT prior
 * semantics — working-hours interval / ≥4 h off-hours via shouldRunPublishCycle
 * — through the includePublishSafetyNet flag. Default true so direct callers
 * (startup run, exported API, scripts) behave exactly as before.
 */
async function runSchedulerCycle(opts: { includePublishSafetyNet?: boolean } = {}) {
  // ── Distributed lock + shutdown coordination ────────────────────────────────
  // The gate acquires the cross-instance lock, refuses to start once shutdown
  // has begun or while this process already runs a cycle, and releases the
  // lock in a `finally` — a cycle that throws no longer strands it for the TTL.
  // A throw from the body still propagates to the caller, as before.
  const result = await cycleGate.run(() => runSchedulerCycleBody(opts));
  if (result === 'skipped_lock_held') {
    console.warn('[cron] lock held by another instance — skipping cycle');
  }
}

async function runSchedulerCycleBody(opts: { includePublishSafetyNet?: boolean }) {

  // Warm cron admin-config cache so shouldRunCronJob() reads current overrides
  await getCronAdminConfig();
  // Warm intent context: loads company feature flags, active-company state,
  // consumes any pending user-triggered job flags, and flushes savings counters.
  await warmIntentContext();

  const startTime = Date.now();
  // W0-6: with the W1-2 fast tick this line would print every CRON_INTERVAL_MS
  // even when nothing is due. Log it when the publish safety net runs (the
  // meaningful cycle) or when CRON_VERBOSE is on; per-job logs are unchanged.
  if (opts.includePublishSafetyNet !== false
      || /^(1|true|yes|on)$/i.test(String(process.env.CRON_VERBOSE ?? ''))) {
    console.log(`\n🔄 Running scheduler cycle at ${new Date().toISOString()}`);
  }

  // ── Instrumentation: snapshot timestamps before any job runs ───────────────
  cronInstr.cycleStart();
  const _snap = {
    opportunitySlots:             lastOpportunitySlotsRun,
    governanceAudit:              lastGovernanceAuditRun,
    autoOptimization:             lastAutoOptimizationRun,
    engagementPolling:            lastEngagementPollingEnqueue,
    intelligencePolling:          lastIntelligencePollingEnqueue,
    signalClustering:             lastSignalClusteringRun,
    signalIntelligence:           lastSignalIntelligenceRun,
    strategicTheme:               lastStrategicThemeRun,
    campaignOpportunity:          lastCampaignOpportunityRun,
    contentOpportunity:           lastContentOpportunityRun,
    narrativeEngine:              lastNarrativeEngineRun,
    communityPost:                lastCommunityPostRun,
    threadEngine:                 lastThreadEngineRun,
    engagementCapture:            lastEngagementCaptureRun,
    feedbackIntelligence:         lastFeedbackIntelligenceRun,
    companyTrendRelevance:        lastCompanyTrendRelevanceRun,
    performanceIngestion:         lastPerformanceIngestionRun,
    performanceAggregation:       lastPerformanceAggregationRun,
    campaignHealthEvaluation:     lastCampaignHealthEvaluationRun,
    dailyIntelligence:            lastDailyIntelligenceRun,
    intelligenceEventCleanup:     lastIntelligenceEventCleanupRun,
    weeklyPricingAnalysis:        lastWeeklyPricingAnalysisRun,
    engagementDigest:             lastEngagementDigestRun,
    engagementSignalScheduler:    lastEngagementSignalSchedulerRun,
    engagementSignalArchive:      lastEngagementSignalArchiveRun,
    engagementOpportunityScanner: lastEngagementOpportunityScannerRun,
    socialAccountTokenRefresh:    lastSocialAccountTokenRefreshRun,
    ga4Ingestion:                 lastGa4IngestionRun,
    leadThreadQueueCleanup:       lastLeadThreadQueueCleanupRun,
    confidenceCalibration:        lastConfidenceCalibrationRun,
    scheduledLeadHour:            lastScheduledLeadRunHour,
  };

  if (opts.includePublishSafetyNet !== false) {
    try {
      const result = await findDuePostsAndEnqueue();
      const duration = Date.now() - startTime;

      console.log(
        `✅ Scheduler cycle completed in ${duration}ms. ` +
        `Found ${result.found} due posts, ` +
        `created ${result.created} new jobs, ` +
        `skipped ${result.skipped} posts`
      );
    } catch (error: unknown) {
      console.error('❌ Scheduler cycle error:', formatCaughtError(error));
      // Don't throw - continue running on next interval
    }
  }

  // Run opportunity slots task once per day
  if (shouldRunCronJob("opportunitySlots", OPPORTUNITY_SLOTS_INTERVAL_MS, lastOpportunitySlotsRun)) {
    lastOpportunitySlotsRun = Date.now();
    try {
      const opp = await runOpportunitySlotsScheduler();
      console.log(
        `✅ Opportunity slots: reopened ${opp.reopened}, companies ${opp.companiesProcessed}, types ${opp.typesProcessed}` +
        (opp.errors.length ? `; ${opp.errors.length} error(s)` : '')
      );
      if (opp.errors.length) {
        opp.errors.forEach((e) => console.warn('Opportunity slots:', e));
      }
    } catch (error: unknown) {
      console.error('❌ Opportunity slots scheduler error:', formatCaughtError(error));
    }
  }

  // Run governance audit once per day (Stage 28)
  if (shouldRunCronJob("governanceAudit", GOVERNANCE_AUDIT_INTERVAL_MS, lastGovernanceAuditRun)) {
    lastGovernanceAuditRun = Date.now();
    try {
      await runAllCompanyAudits();
      console.log('✅ Governance audit completed');
    } catch (error: unknown) {
      console.error('❌ Governance audit error:', formatCaughtError(error));
    }
  }

  // Run auto-optimization once per day (Stage 37)
  if (shouldRunCronJob("autoOptimization", AUTO_OPTIMIZATION_INTERVAL_MS, lastAutoOptimizationRun)) {
    lastAutoOptimizationRun = Date.now();
    try {
      await runAutoOptimizationForEligibleCampaigns();
    } catch (error: unknown) {
      console.error('❌ Auto-optimization error:', formatCaughtError(error));
    }
  }

  // Workstream D — the Community AI scheduler (runCommunityAiScheduler). OFF unless
  // COMMUNITY_AI_SCHEDULER_CRON_ENABLED is exactly 'true'; then shouldRunCronJob
  // (admin override / usage / interval) and the scheduler's own fail-closed
  // platform-policy tick gate still apply. Its key is in ALWAYS_RUN_JOBS (else
  // the never-written activity gate would keep it from ever firing). Never throws.
  lastCommunityAiSchedulerRun = (await runCommunityAiSchedulerCronStep(lastCommunityAiSchedulerRun, { shouldRun: shouldRunCronJob })).lastRunMs;

  // ENTITLEMENT (Agent C, 2026-11-29) — settle plan claims (usage_meter_claims) whose community_ai_actions row is
  // terminal but whose own settlement was lost. Settle-only (never reserves or sends); inert until 20270315000040 is
  // applied; its key is in ALWAYS_RUN_JOBS. Never throws.
  lastEntitlementSettlementRun = (await runEntitlementSettlementCronStep(lastEntitlementSettlementRun, { shouldRun: shouldRunCronJob })).lastRunMs;

  // D-1 (2026-12-08) — delete CSV mapping first answers older than CSV_MAPPING_FIRST_ANSWER_TTL_DAYS (scope
  // 'csv_mapping_first_answer' of api_idempotency_keys ONLY). Expiry is also enforced at read time. Daily; its key
  // is in ALWAYS_RUN_JOBS. Never throws.
  lastCsvMappingFirstAnswerPurgeRun = (await runCsvMappingFirstAnswerPurgeCronStep(lastCsvMappingFirstAnswerPurgeRun, { shouldRun: shouldRunCronJob })).lastRunMs;

  // CSA-002 — daily Customer Readiness snapshot. Persists ONE snapshot per
  // company per day into customer_readiness_snapshots (idempotent), activating
  // the readiness history the Evolution engine consumes. Reuses the existing
  // readiness + snapshot authorities; single-instance via CronGuard; fail-safe.
  if (shouldRunCronJob("readinessSnapshot", READINESS_SNAPSHOT_INTERVAL_MS, lastReadinessSnapshotRun)) {
    lastReadinessSnapshotRun = Date.now();
    try {
      const snap = await runReadinessSnapshotJob();
      console.log(
        `✅ Readiness snapshot: total ${snap.total}, inserted ${snap.inserted}, skipped ${snap.skipped}` +
        (snap.ok ? '' : ' (FAILED)')
      );
    } catch (error: unknown) {
      console.error('❌ Readiness snapshot error:', formatCaughtError(error));
    }
  }

  // CSA-003 — daily Customer Health snapshot. Persists ONE canonical health
  // snapshot per company per day into customer_health_snapshots (idempotent),
  // building the health time-series from the existing authorities (readiness,
  // evolution, usage, integrations, Platform Ready). Same scheduler / CronGuard;
  // fail-safe.
  if (shouldRunCronJob("healthSnapshot", HEALTH_SNAPSHOT_INTERVAL_MS, lastHealthSnapshotRun)) {
    lastHealthSnapshotRun = Date.now();
    try {
      const snap = await runHealthSnapshotJob();
      console.log(
        `✅ Health snapshot: total ${snap.total}, inserted ${snap.inserted}, skipped ${snap.skipped}` +
        (snap.ok ? '' : ' (FAILED)')
      );
    } catch (error: unknown) {
      console.error('❌ Health snapshot error:', formatCaughtError(error));
    }
  }

  // CSA-004 — daily Customer Lifecycle snapshot. Persists ONE canonical lifecycle
  // snapshot per company per day into customer_lifecycle_snapshots (idempotent),
  // classifying the lifecycle stage + transition from the existing authorities
  // (health, evolution, usage, readiness, Platform Ready). Same scheduler /
  // CronGuard; fail-safe. Runs after the health snapshot so it reuses fresh health.
  if (shouldRunCronJob("lifecycleSnapshot", LIFECYCLE_SNAPSHOT_INTERVAL_MS, lastLifecycleSnapshotRun)) {
    lastLifecycleSnapshotRun = Date.now();
    try {
      const snap = await runLifecycleSnapshotJob();
      console.log(
        `✅ Lifecycle snapshot: total ${snap.total}, inserted ${snap.inserted}, skipped ${snap.skipped}` +
        (snap.ok ? '' : ' (FAILED)')
      );
    } catch (error: unknown) {
      console.error('❌ Lifecycle snapshot error:', formatCaughtError(error));
    }
  }

  // Scheduled lead detection at 07:00 and 18:00 (twice daily)
  // BUG#19 fix: gate behind shouldRunCronJob so Redis usage protection + admin
  // overrides can throttle or disable it like every other job.
  const now = new Date();
  const currentHour = now.getHours();
  const LEAD_DETECTION_INTERVAL_MS = 6 * 3600 * 1000;  // 6 hours between runs
  if (
    (currentHour === 7 || currentHour === 18) &&
    lastScheduledLeadRunHour !== currentHour &&
    shouldRunCronJob('scheduledLeadDetection', LEAD_DETECTION_INTERVAL_MS, lastScheduledLeadRunMs)
  ) {
    lastScheduledLeadRunHour = currentHour;
    lastScheduledLeadRunMs   = Date.now();
    try {
      const result = await enqueueScheduledLeadDetection();
      if (result.enqueued > 0 || result.errors.length > 0) {
        console.log(`[scheduledLeadDetection] enqueued=${result.enqueued} errors=${result.errors.length}`);
        if (result.errors.length > 0) {
          result.errors.slice(0, 3).forEach((e) => console.warn('Scheduled lead:', e));
        }
      }
    } catch (error: unknown) {
      console.error('❌ Scheduled lead detection error:', formatCaughtError(error));
    }
  } else if (currentHour !== 7 && currentHour !== 18) {
    lastScheduledLeadRunHour = -1;
  }

  // Lead thread queue cleanup every 10 minutes (orphan rows)
  if (shouldRunCronJob("leadThreadQueueCleanup", LEAD_THREAD_QUEUE_CLEANUP_INTERVAL_MS, lastLeadThreadQueueCleanupRun)) {
    lastLeadThreadQueueCleanupRun = Date.now();
    try {
      const result = await runLeadThreadRecomputeQueueCleanup();
      if (result.deleted > 0) {
        console.log(`[leadThreadRecompute] cleanup deleted ${result.deleted} orphan queue rows`);
      }
    } catch (err: unknown) {
      console.warn('[leadThreadRecompute] cleanup error', formatCaughtError(err));
    }
  }

  // Reclaim stale/abandoned BOLT executions every 5 minutes (Round-3 item 5).
  // Single-instance via CronGuard; idempotent + schema-desync tolerant;
  // structured-logged inside the sweep. Never throws.
  if (shouldRunCronJob("staleExecutionSweep", STALE_EXECUTION_SWEEP_INTERVAL_MS, lastStaleExecutionSweepRun)) {
    lastStaleExecutionSweepRun = Date.now();
    try {
      await sweepStaleExecutions();
    } catch (error: unknown) {
      console.error('❌ Stale execution sweep error:', formatCaughtError(error));
    }
  }

  // Lightweight reconciliation every 30 minutes (Round-5 item 4).
  // Detection-first; only safe deterministic auto-fix is the flag-gated
  // durable-media refresh. Single-instance via CronGuard; never throws.
  if (shouldRunCronJob("operationalReconciliation", RECONCILIATION_INTERVAL_MS, lastReconciliationRun)) {
    lastReconciliationRun = Date.now();
    try {
      await runReconciliationPass();
    } catch (error: unknown) {
      console.error('❌ Operational reconciliation error:', formatCaughtError(error));
    }
  }

  // Enqueue engagement polling every 10 minutes (ingestion only; no evaluation changes)
  if (shouldRunCronJob("engagementPolling", ENGAGEMENT_POLLING_INTERVAL_MS, lastEngagementPollingEnqueue)) {
    lastEngagementPollingEnqueue = Date.now();
    try {
      await enqueueEngagementPolling();
    } catch (error: unknown) {
      console.error('❌ Engagement polling enqueue error:', formatCaughtError(error));
    }
  }

  // Enqueue intelligence polling every 2 hours (external API → signal store)
  if (shouldRunCronJob("intelligencePolling", INTELLIGENCE_POLLING_INTERVAL_MS, lastIntelligencePollingEnqueue)) {
    lastIntelligencePollingEnqueue = Date.now();
    try {
      const result = await enqueueIntelligencePolling();
      console.log(`[intelligence] polling jobs enqueued`, { count: result.enqueued });
      if (result.enqueued > 0) {
        console.log(`✅ Intelligence polling enqueued: ${result.enqueued} jobs`);
      }
    } catch (error: unknown) {
      console.error('❌ Intelligence polling enqueue error:', formatCaughtError(error));
    }
  }

  // Run signal clustering every 30 minutes (group similar signals into clusters)
  if (shouldRunCronJob("signalClustering", SIGNAL_CLUSTERING_INTERVAL_MS, lastSignalClusteringRun)) {
    lastSignalClusteringRun = Date.now();
    try {
      const result = await runSignalClustering();
      if (!('skipped' in result) && result.signals_processed > 0) {
        console.log(
          `✅ Signal clustering: ${result.signals_processed} signals, ` +
            `${result.clusters_created} created, ${result.clusters_updated} updated`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Signal clustering error:', formatCaughtError(error));
    }
  }

  // Run signal intelligence engine every hour (clusters → actionable intelligence)
  if (shouldRunCronJob("signalIntelligence", SIGNAL_INTELLIGENCE_INTERVAL_MS, lastSignalIntelligenceRun)) {
    lastSignalIntelligenceRun = Date.now();
    try {
      const result = await runSignalIntelligenceEngine();
      if (!('skipped' in result) && result.clusters_processed > 0) {
        console.log(
          `✅ Signal intelligence: ${result.clusters_processed} clusters, ${result.records_upserted} records`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Signal intelligence engine error:', formatCaughtError(error));
    }
  }

  // Run strategic theme engine every hour (intelligence → theme cards)
  if (shouldRunCronJob("strategicTheme", STRATEGIC_THEME_INTERVAL_MS, lastStrategicThemeRun)) {
    lastStrategicThemeRun = Date.now();
    try {
      const result = await runStrategicThemeEngine();
      if (!('skipped' in result) && result.themes_created > 0) {
        console.log(
          `✅ Strategic themes: ${result.themes_created} created, ${result.themes_skipped} skipped`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Strategic theme engine error:', formatCaughtError(error));
    }
  }

  // Run campaign opportunity engine every hour (themes → campaign opportunities)
  if (shouldRunCronJob("campaignOpportunity", CAMPAIGN_OPPORTUNITY_INTERVAL_MS, lastCampaignOpportunityRun)) {
    lastCampaignOpportunityRun = Date.now();
    try {
      const result = await runCampaignOpportunityEngine();
      if (!('skipped' in result) && result.opportunities_created > 0) {
        console.log(
          `✅ Campaign opportunities: ${result.opportunities_created} created (${result.themes_processed} themes)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Campaign opportunity engine error:', formatCaughtError(error));
    }
  }

  // Run content opportunity engine every 2 hours (themes → content_opportunities)
  if (shouldRunCronJob("contentOpportunity", CONTENT_OPPORTUNITY_INTERVAL_MS, lastContentOpportunityRun)) {
    lastContentOpportunityRun = Date.now();
    try {
      const result = await runContentOpportunityEngine();
      if (!('skipped' in result) && result.opportunities_created > 0) {
        console.log(
          `✅ Content opportunities: ${result.opportunities_created} created (${result.themes_processed} themes)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Content opportunity engine error:', formatCaughtError(error));
    }
  }

  // Run narrative engine every 4 hours (content_opportunities → campaign_narratives)
  if (shouldRunCronJob("narrativeEngine", NARRATIVE_ENGINE_INTERVAL_MS, lastNarrativeEngineRun)) {
    lastNarrativeEngineRun = Date.now();
    try {
      const result = await runNarrativeEngine();
      if (!('skipped' in result) && result.narratives_created > 0) {
        console.log(
          `✅ Campaign narratives: ${result.narratives_created} created (${result.opportunities_processed} opportunities)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Narrative engine error:', formatCaughtError(error));
    }
  }

  // Run community post engine every 3 hours (narratives → community_posts)
  if (shouldRunCronJob("communityPost", COMMUNITY_POST_INTERVAL_MS, lastCommunityPostRun)) {
    lastCommunityPostRun = Date.now();
    try {
      const result = await runCommunityPostEngine();
      if (!('skipped' in result) && result.posts_created > 0) {
        console.log(
          `✅ Community posts: ${result.posts_created} created (${result.narratives_processed} narratives)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Community post engine error:', formatCaughtError(error));
    }
  }

  // Run thread engine every 3 hours (community_posts → community_threads)
  if (shouldRunCronJob("threadEngine", THREAD_ENGINE_INTERVAL_MS, lastThreadEngineRun)) {
    lastThreadEngineRun = Date.now();
    try {
      const result = await runThreadEngine();
      if (!('skipped' in result) && result.threads_created > 0) {
        console.log(
          `✅ Community threads: ${result.threads_created} created (${result.posts_processed} posts)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Thread engine error:', formatCaughtError(error));
    }
  }

  // Run engagement capture every 30 minutes (community_posts → engagement_signals)
  if (shouldRunCronJob("engagementCapture", ENGAGEMENT_CAPTURE_INTERVAL_MS, lastEngagementCaptureRun)) {
    lastEngagementCaptureRun = Date.now();
    try {
      const result = await runEngagementCapture();
      if (!('skipped' in result) && result.signals_created > 0) {
        console.log(
          `✅ Engagement capture: ${result.signals_created} signals (${result.posts_processed} posts)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Engagement capture error:', formatCaughtError(error));
    }
  }

  // Run feedback intelligence engine every 6 hours (engagement_signals → feedback_intelligence)
  if (shouldRunCronJob("feedbackIntelligence", FEEDBACK_INTELLIGENCE_INTERVAL_MS, lastFeedbackIntelligenceRun)) {
    lastFeedbackIntelligenceRun = Date.now();
    try {
      const result = await runFeedbackIntelligenceEngine();
      if (!('skipped' in result) && result.decisions_created > 0) {
        console.log(
          `✅ Feedback intelligence: ${result.decisions_created} decisions (${result.signals_analyzed} signals)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Feedback intelligence engine error:', formatCaughtError(error));
    }
  }

  // Run company trend relevance every 6 hours (theme–company scoring)
  if (shouldRunCronJob("companyTrendRelevance", COMPANY_TREND_RELEVANCE_INTERVAL_MS, lastCompanyTrendRelevanceRun)) {
    lastCompanyTrendRelevanceRun = Date.now();
    try {
      const result = await runCompanyTrendRelevance();
      if (result.total_themes_scored > 0) {
        console.log(
          `✅ Company trend relevance: ${result.companies_processed} companies, ${result.total_themes_scored} theme scores`
        );
      }
      if (result.errors.length > 0) {
        result.errors.slice(0, 5).forEach((e) => console.warn('Company trend relevance:', e));
      }
    } catch (error: unknown) {
      console.error('❌ Company trend relevance error:', formatCaughtError(error));
    }
  }

  // Run performance ingestion every 6 hours (content_analytics → campaign_performance_signals)
  if (shouldRunCronJob("performanceIngestion", PERFORMANCE_INGESTION_INTERVAL_MS, lastPerformanceIngestionRun)) {
    lastPerformanceIngestionRun = Date.now();
    try {
      const result = await runPerformanceIngestion();
      if (result.signalsInserted > 0) {
        console.log(
          `✅ Performance ingestion: ${result.signalsInserted} signals, ${result.postsProcessed} posts`
        );
      }
      if (result.errors.length > 0) {
        result.errors.slice(0, 3).forEach((e) => console.warn('Performance ingestion:', e));
      }
    } catch (error: unknown) {
      console.error('❌ Performance ingestion error:', formatCaughtError(error));
    }
  }

  // Run performance aggregation once per day (signals → company aggregates)
  if (shouldRunCronJob("performanceAggregation", PERFORMANCE_AGGREGATION_INTERVAL_MS, lastPerformanceAggregationRun)) {
    lastPerformanceAggregationRun = Date.now();
    try {
      const result = await runPerformanceAggregation();
      if (result.themesUpdated > 0 || result.platformsUpdated > 0 || result.contentTypesUpdated > 0) {
        console.log(
          `✅ Performance aggregation: ${result.companiesProcessed} companies, ` +
            `${result.themesUpdated} themes, ${result.platformsUpdated} platforms, ${result.contentTypesUpdated} content types`
        );
      }
      if (result.errors.length > 0) {
        result.errors.slice(0, 3).forEach((e) => console.warn('Performance aggregation:', e));
      }
    } catch (error: unknown) {
      console.error('❌ Performance aggregation error:', formatCaughtError(error));
    }
  }

  // Run campaign health evaluation once per day (design + execution → suggestions)
  if (shouldRunCronJob("campaignHealthEvaluation", CAMPAIGN_HEALTH_EVALUATION_INTERVAL_MS, lastCampaignHealthEvaluationRun)) {
    lastCampaignHealthEvaluationRun = Date.now();
    try {
      const result = await runCampaignHealthEvaluation();
      if (result.campaigns_evaluated > 0 || result.reports_stored > 0) {
        console.log(
          `✅ Campaign health evaluation: ${result.campaigns_evaluated} evaluated, ${result.reports_stored} reports stored`
        );
      }
      if (result.errors.length > 0) {
        result.errors.slice(0, 3).forEach((e) => console.warn('Campaign health evaluation:', e));
      }
    } catch (error: unknown) {
      console.error('❌ Campaign health evaluation error:', formatCaughtError(error));
    }
  }

  // Run daily intelligence (Campaign Health + Strategic Insights + Opportunity Detection) once per day
  if (shouldRunCronJob("dailyIntelligence", DAILY_INTELLIGENCE_INTERVAL_MS, lastDailyIntelligenceRun)) {
    lastDailyIntelligenceRun = Date.now();
    try {
      const result = await runDailyIntelligence();
      if (result.campaigns_processed > 0) {
        console.log(
          `✅ Daily intelligence: ${result.campaigns_processed} campaigns, ${result.execution_time_ms}ms`
        );
      }
      if (result.errors.length > 0) {
        result.errors.slice(0, 3).forEach((e) => console.warn('Daily intelligence:', e));
      }
    } catch (error: unknown) {
      console.error('❌ Daily intelligence error:', formatCaughtError(error));
    }
  }

  // Run intelligence event cleanup once per day (delete events older than 180 days)
  if (shouldRunCronJob("intelligenceEventCleanup", INTELLIGENCE_EVENT_CLEANUP_INTERVAL_MS, lastIntelligenceEventCleanupRun)) {
    lastIntelligenceEventCleanupRun = Date.now();
    try {
      const result = await runIntelligenceEventCleanup();
      if (result.events_deleted > 0 || result.errors.length > 0) {
        console.log(
          `✅ Intelligence event cleanup: ${result.events_deleted} events deleted (older than ${result.cutoff_timestamp})` +
            (result.errors.length ? `; ${result.errors.length} error(s)` : '')
        );
      }
      if (result.errors.length > 0) {
        result.errors.slice(0, 3).forEach((e) => console.warn('Intelligence event cleanup:', e));
      }
    } catch (error: unknown) {
      console.error('❌ Intelligence event cleanup error:', formatCaughtError(error));
    }
  }

  // Sandbox settlement-expiry sweep — stale created/pending checkout sessions
  // → expired. The job carries its own re-entrancy lock; CronGuard already
  // guarantees single-instance cron execution. Deterministic + idempotent.
  if (shouldRunCronJob("settlementExpirySweep", SETTLEMENT_EXPIRY_SWEEP_INTERVAL_MS, lastSettlementExpirySweepRun)) {
    lastSettlementExpirySweepRun = Date.now();
    try {
      const result = await runSettlementExpirySweepJob();
      if (result.ran && (result.expired > 0 || result.duplicateSuppressed > 0)) {
        console.log(
          `✅ Settlement expiry sweep: ${result.expired} expired, ${result.duplicateSuppressed} duplicate-suppressed (${result.candidates} scanned)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Settlement expiry sweep error:', formatCaughtError(error));
    }
  }

  // A7 enrichment retries. Bounded per tick: one batch per tenant in scope,
  // one candidate at a time, each claimed through the existing attempt lease so
  // two schedulers — or two containers — cannot execute the same work item.
  // The job is flag-dark and never throws.
  if (shouldRunCronJob("prospectEnrichmentRetry", PROSPECT_RETRY_INTERVAL_MS, lastProspectRetryRun)) {
    lastProspectRetryRun = Date.now();
    try {
      const result = await runProspectRetryJob();
      if (result.ran && (result.executed > 0 || result.failures > 0)) {
        console.log(
          `✅ Prospect enrichment retry: ${result.executed} executed of ${result.discovered} due `
          + `across ${result.tenants} tenant(s), ${result.failures} failure(s)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Prospect enrichment retry error:', formatCaughtError(error));
    }
  }

  // PI-SCORE-PROVENANCE-001 — record what the scoring engine produced.
  // Opt-in and tenant-allow-listed inside the job; absent both switches this
  // returns having read nothing. It computes no score of its own: it calls the
  // same `assembleLeadUnderstanding` the API calls, so the persisted score is
  // the same score by construction rather than by agreement.
  if (shouldRunCronJob("prospectScoreEvaluation", PROSPECT_SCORE_EVALUATION_INTERVAL_MS, lastProspectScoreEvaluationRun)) {
    lastProspectScoreEvaluationRun = Date.now();
    try {
      const result = await runProspectScoreEvaluationJob();
      if (result.ran && (result.written > 0 || result.failures > 0)) {
        console.log(
          `✅ Prospect score evaluation: ${result.written} recorded of ${result.evaluated} evaluated `
          + `across ${result.tenants} tenant(s), ${result.duplicates} unchanged, ${result.failures} failure(s)`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Prospect score evaluation error:', formatCaughtError(error));
    }
  }

  // Settlement metrics rollup — compact closed buckets of the append-only
  // settlement_operational_metrics ledger. Deterministic + idempotent (an
  // already-rolled bucket is skipped); the open period is never touched.
  if (shouldRunCronJob("settlementMetricsRetention", SETTLEMENT_METRICS_RETENTION_INTERVAL_MS, lastSettlementMetricsRetentionRun)) {
    lastSettlementMetricsRetentionRun = Date.now();
    try {
      const result = await runSettlementMetricsRetention();
      if (result.rollupRowsWritten > 0) {
        console.log(
          `✅ Settlement metrics retention: ${result.rollupRowsWritten} rollup row(s) across ${result.periodsRolledUp} period(s), ${result.rawRowsCompacted} raw row(s) compacted`
        );
      }
      // Rollup-gated prune — retire raw rows for fully rolled-up periods via
      // the sanctioned RPC. Deterministic + idempotent (a re-run prunes 0).
      const pruned = await pruneRolledSettlementMetrics();
      if (pruned.prunedRows > 0 || pruned.rejectedPartial > 0 || pruned.rejectedCorrupt > 0) {
        console.log(
          `✅ Settlement metrics prune: ${pruned.prunedRows} raw row(s) retired across ${pruned.eligiblePeriods} period(s)` +
          (pruned.rejectedPartial > 0 ? `; ${pruned.rejectedPartial} partial rejected` : '') +
          (pruned.rejectedCorrupt > 0 ? `; ${pruned.rejectedCorrupt} corrupt rejected` : '')
        );
      }
    } catch (error: unknown) {
      console.error('❌ Settlement metrics retention error:', formatCaughtError(error));
    }
  }

  // Weekly pricing analysis — rolls up trailing ISO-week of usage_events +
  // credit_usage_log per org into org_weekly_metrics, emits cost_anomalies
  // for negative-margin / cost-spike / over-limit. Idempotent via upsert.
  if (shouldRunCronJob("weeklyPricingAnalysis", WEEKLY_PRICING_ANALYSIS_INTERVAL_MS, lastWeeklyPricingAnalysisRun)) {
    lastWeeklyPricingAnalysisRun = Date.now();
    try {
      const result = await runWeeklyPricingAnalysis();
      if (result.orgs_processed > 0 || result.errors.length > 0) {
        console.log(
          `✅ Weekly pricing analysis (week ${result.week_start}): orgs=${result.orgs_processed}, rows=${result.rows_written}, neg_margin=${result.negative_margin}, spikes=${result.cost_spikes}, over_limit=${result.over_limit}, intel_rows=${result.intelligence_rows}, deviations=${result.deviations_detected}, queued=${result.adjustments_queued}, leaks=${result.leaks_detected}`
        );
      }
      if (result.errors.length > 0) {
        result.errors.slice(0, 3).forEach((e) => console.warn('Weekly pricing analysis:', e));
      }
    } catch (error: unknown) {
      console.error('❌ Weekly pricing analysis error:', formatCaughtError(error));
    }
  }

  // Run engagement digest once per day (daily summary per organization)
  if (shouldRunCronJob("engagementDigest", ENGAGEMENT_DIGEST_INTERVAL_MS, lastEngagementDigestRun)) {
    lastEngagementDigestRun = Date.now();
    try {
      const result = await runEngagementDigestWorker();
      if (result.processed > 0 || result.errors > 0) {
        console.log(
          `✅ Engagement digest: processed=${result.processed} organizations, errors=${result.errors}`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Engagement digest error:', formatCaughtError(error));
    }
  }

  // Run engagement signal collection every 15 minutes (LinkedIn, Twitter, community)
  if (shouldRunCronJob("engagementSignalScheduler", ENGAGEMENT_SIGNAL_SCHEDULER_INTERVAL_MS, lastEngagementSignalSchedulerRun)) {
    lastEngagementSignalSchedulerRun = Date.now();
    try {
      const result = await runEngagementSignalScheduler();
      if (result.activities_processed > 0 || (result.linkedin_count + result.twitter_count + result.community_count) > 0) {
        console.log(
          `✅ Engagement signal collection: ${result.activities_processed} activities, LI=${result.linkedin_count} TW=${result.twitter_count} CM=${result.community_count}`
        );
      }
      if (result.errors.length > 0) {
        console.warn(`[engagementSignalScheduler] ${result.errors.length} errors`);
      }
    } catch (error: unknown) {
      console.error('❌ Engagement signal scheduler error:', formatCaughtError(error));
    }
  }

  // Run engagement opportunity scanner every 4 hours (signals → opportunity_radar)
  if (shouldRunCronJob("engagementOpportunityScanner", ENGAGEMENT_OPPORTUNITY_SCANNER_INTERVAL_MS, lastEngagementOpportunityScannerRun)) {
    lastEngagementOpportunityScannerRun = Date.now();
    try {
      const scanResult = await runEngagementOpportunityScanner();
      if (scanResult.signals_processed > 0 || scanResult.opportunities_inserted > 0) {
        console.log(
          `✅ Engagement opportunity scanner: ${scanResult.signals_processed} signals, ` +
            `${scanResult.opportunities_inserted} opportunities inserted`
        );
      }
      if (scanResult.processing_errors.length > 0) {
        scanResult.processing_errors.slice(0, 3).forEach((e) => console.warn('[engagementOpportunityScanner]', e));
      }
    } catch (error: unknown) {
      console.error('❌ Engagement opportunity scanner error:', formatCaughtError(error));
    }
  }

  // Run social_accounts token refresh every 10 minutes — refreshes any X
  // (and other) tokens within REFRESH_BUFFER_MS of expiry. Without this,
  // X 2-hour access tokens silently expire between dashboard loads.
  // social_accounts is the single source of truth for tokens since the
  // community_ai_platform_tokens consolidation (it no longer stores tokens).
  if (shouldRunCronJob("socialAccountTokenRefresh", SOCIAL_ACCOUNT_TOKEN_REFRESH_INTERVAL_MS, lastSocialAccountTokenRefreshRun)) {
    lastSocialAccountTokenRefreshRun = Date.now();
    try {
      const result = await runSocialAccountTokenRefreshJob();
      if (result.refreshed > 0 || result.errors > 0) {
        console.log(
          `✅ Social account token refresh: companies=${result.companies} refreshed=${result.refreshed} skipped=${result.skipped} errors=${result.errors}`
        );
      }
    } catch (error: unknown) {
      console.error('❌ Social account token refresh error:', formatCaughtError(error));
    }
  }

  // Run GA4 -> canonical ingestion every 6 hours for all companies with an active GA integration
  if (shouldRunCronJob("ga4Ingestion", GA4_INGESTION_INTERVAL_MS, lastGa4IngestionRun)) {
    lastGa4IngestionRun = Date.now();
    console.log('[ga4Ingestion] starting run for all connected companies');
    try {
      // Dated window (own idempotency key per day) — an undated call reused one key forever and was
      // skipped as a duplicate after the first run.
      const result = await runScheduledAnalyticsSync('ga4');
      console.log(
        `[ga4Ingestion] completed attempted=${result.attempted} imported=${result.succeeded} skipped=${result.skipped} failed=${result.failed}`,
      );
      for (const company of result.companies) {
        const ga4Result = company.sources.find((source) => source.source === 'ga4');
        if (ga4Result?.success || ga4Result?.skipped) {
          console.log(
            `[ga4Ingestion] company=${company.companyId} imported=${ga4Result?.success === true && !ga4Result?.skipped} skipped=${ga4Result?.skipped === true}${ga4Result?.skipped ? ` reason=${String(ga4Result.details?.reason ?? 'unknown')}` : ''}`,
          );
        } else {
          console.error(
            `[ga4Ingestion] company=${company.companyId} failed error=${ga4Result?.error ?? 'unknown_error'}`,
          );
        }
      }
      const refreshedCompanies = result.companies
        .filter((company) => company.sources.some((source) => source.source === 'ga4' && source.success && !source.skipped))
        .slice(0, 10);
      await Promise.all(refreshedCompanies.map((company) =>
        refreshAnalyticsEnterpriseSnapshot(company.companyId).catch((error) => {
          console.warn('[analytics-enterprise-snapshot][cron-refresh-failed]', {
            company_id: company.companyId,
            message: formatCaughtError(error),
          });
        }),
      ));
    } catch (error: unknown) {
      console.error('❌ GA4 ingestion scheduler error:', formatCaughtError(error));
    }
    // Search Console on the same tick: per-company incremental window from its watermark; a company
    // synced within the last 20 h (e.g. by the daily queued job) is skipped.
    try {
      const gsc = await runScheduledAnalyticsSync('gsc');
      console.log(`[gscIngestion] completed attempted=${gsc.attempted} imported=${gsc.succeeded} skipped=${gsc.skipped} failed=${gsc.failed}`);
      for (const company of gsc.companies) {
        const r = company.sources.find((source) => source.source === 'gsc');
        if (r && !r.success) console.error(`[gscIngestion] company=${company.companyId} failed error=${(r.error ?? 'unknown_error').slice(0, 200)}`);
      }
    } catch (error: unknown) {
      console.error('❌ GSC ingestion scheduler error:', formatCaughtError(error));
    }
  }

  // Archive signals older than 180 days (nightly)
  if (shouldRunCronJob("engagementSignalArchive", ENGAGEMENT_SIGNAL_ARCHIVE_INTERVAL_MS, lastEngagementSignalArchiveRun)) {
    lastEngagementSignalArchiveRun = Date.now();
    try {
      const result = await archiveOldSignals();
      if (result.archived > 0) {
        console.log(`✅ Engagement signal archive: ${result.archived} signals archived`);
      }
      if (result.errors.length > 0) {
        console.warn(`[engagementSignalArchive] ${result.errors.join(', ')}`);
      }
    } catch (error: unknown) {
      console.error('❌ Engagement signal archive error:', formatCaughtError(error));
    }
  }

  // Calibrate confidence thresholds weekly (campaign planner edge case #3)
  if (shouldRunCronJob("confidenceCalibration", CONFIDENCE_CALIBRATION_INTERVAL_MS, lastConfidenceCalibrationRun)) {
    lastConfidenceCalibrationRun = Date.now();
    try {
      const thresholds = await calibrateThresholds();
      console.log('[confidenceCalibrator] calibration complete', thresholds);
    } catch (error: unknown) {
      console.error('❌ Confidence calibration error:', formatCaughtError(error));
    }
  }

  // ── Instrumentation: detect which jobs fired by comparing timestamps ────────
  const _after: Record<string, number> = {
    opportunitySlots:             lastOpportunitySlotsRun,
    governanceAudit:              lastGovernanceAuditRun,
    autoOptimization:             lastAutoOptimizationRun,
    engagementPolling:            lastEngagementPollingEnqueue,
    intelligencePolling:          lastIntelligencePollingEnqueue,
    signalClustering:             lastSignalClusteringRun,
    signalIntelligence:           lastSignalIntelligenceRun,
    strategicTheme:               lastStrategicThemeRun,
    campaignOpportunity:          lastCampaignOpportunityRun,
    contentOpportunity:           lastContentOpportunityRun,
    narrativeEngine:              lastNarrativeEngineRun,
    communityPost:                lastCommunityPostRun,
    threadEngine:                 lastThreadEngineRun,
    engagementCapture:            lastEngagementCaptureRun,
    feedbackIntelligence:         lastFeedbackIntelligenceRun,
    companyTrendRelevance:        lastCompanyTrendRelevanceRun,
    performanceIngestion:         lastPerformanceIngestionRun,
    performanceAggregation:       lastPerformanceAggregationRun,
    campaignHealthEvaluation:     lastCampaignHealthEvaluationRun,
    dailyIntelligence:            lastDailyIntelligenceRun,
    intelligenceEventCleanup:     lastIntelligenceEventCleanupRun,
    weeklyPricingAnalysis:        lastWeeklyPricingAnalysisRun,
    engagementDigest:             lastEngagementDigestRun,
    engagementSignalScheduler:    lastEngagementSignalSchedulerRun,
    engagementSignalArchive:      lastEngagementSignalArchiveRun,
    engagementOpportunityScanner: lastEngagementOpportunityScannerRun,
    socialAccountTokenRefresh:    lastSocialAccountTokenRefreshRun,
    ga4Ingestion:                 lastGa4IngestionRun,
    leadThreadQueueCleanup:       lastLeadThreadQueueCleanupRun,
    confidenceCalibration:        lastConfidenceCalibrationRun,
    scheduledLeadHour:            lastScheduledLeadRunHour,
  };
  const _triggered = Object.keys(_after).filter(k => _after[k] !== (_snap as Record<string, number>)[k]);
  cronInstr.cycleEnd(_triggered);

  // ── Persist last-run timestamps to Redis (survives restarts) ───────────────
  void cronGuard.save({
    opportunitySlots:             lastOpportunitySlotsRun,
    governanceAudit:              lastGovernanceAuditRun,
    autoOptimization:             lastAutoOptimizationRun,
    engagementPolling:            lastEngagementPollingEnqueue,
    intelligencePolling:          lastIntelligencePollingEnqueue,
    signalClustering:             lastSignalClusteringRun,
    signalIntelligence:           lastSignalIntelligenceRun,
    strategicTheme:               lastStrategicThemeRun,
    campaignOpportunity:          lastCampaignOpportunityRun,
    contentOpportunity:           lastContentOpportunityRun,
    narrativeEngine:              lastNarrativeEngineRun,
    communityPost:                lastCommunityPostRun,
    threadEngine:                 lastThreadEngineRun,
    engagementCapture:            lastEngagementCaptureRun,
    feedbackIntelligence:         lastFeedbackIntelligenceRun,
    companyTrendRelevance:        lastCompanyTrendRelevanceRun,
    performanceIngestion:         lastPerformanceIngestionRun,
    performanceAggregation:       lastPerformanceAggregationRun,
    campaignHealthEvaluation:     lastCampaignHealthEvaluationRun,
    dailyIntelligence:            lastDailyIntelligenceRun,
    intelligenceEventCleanup:     lastIntelligenceEventCleanupRun,
    weeklyPricingAnalysis:        lastWeeklyPricingAnalysisRun,
    engagementDigest:             lastEngagementDigestRun,
    engagementSignalScheduler:    lastEngagementSignalSchedulerRun,
    engagementSignalArchive:      lastEngagementSignalArchiveRun,
    engagementOpportunityScanner: lastEngagementOpportunityScannerRun,
    socialAccountTokenRefresh:    lastSocialAccountTokenRefreshRun,
    ga4Ingestion:                 lastGa4IngestionRun,
    leadThreadQueueCleanup:       lastLeadThreadQueueCleanupRun,
    confidenceCalibration:        lastConfidenceCalibrationRun,
  });
  // The distributed lock is released by cycleGate.run's `finally`.
}

// Start cron if this file is run directly
if (require.main === module) {
  startCron().catch((err) => {
    console.error('Failed to start cron:', err);
    process.exit(1);
  });
}

export { startCron, runSchedulerCycle, stopCron };
