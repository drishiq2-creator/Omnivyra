import { ownedDbTable } from '../db/writeOwner';
/**
 * Publish Now Service
 *
 * Minimal wrapper for immediate publish using the canonical pipeline.
 * Reuses the same logic as publishProcessor → platformAdapter.
 * Used by super-admin publish API and any caller that needs "publish now" without enqueueing.
 *
 * @see docs/CANONICAL-SOCIAL-PLATFORM-OPERATIONS-DESIGN.md
 */

import { supabase } from '../db/supabaseClient';
import {
  getScheduledPost,
  updateScheduledPostOnPublish,
  updateScheduledPostOnFailure,
  markScheduledPostOutcomeUncertain,
  markScheduledPostPlatformCallStarted,
} from '../db/queries';
import { randomUUID } from 'crypto';
import { publishToPlatform } from '../adapters/platformAdapter';
import { categorizeError } from './errorRecoveryService';
import { recordPostAnalytics } from './analyticsService';
import { logActivity } from './activityLogger';
import { checkAndCompleteCampaignIfEligible } from './CampaignCompletionService';
import { validatePlatformContentCompatibility } from './platformContentValidator';
import { validatePublishReadiness } from './publishReadinessValidator';
import { refreshDurableMediaBeforePublish } from './mediaReferenceResolver';
import { resolvePublishMedia } from './creator/creatorPublishResolution';
import { resolvePublishingOrganization } from './creator/publishingOrganizationResolver';
import { logPipelineEvent } from '../../lib/shared/observability';
import { logger } from './logger';
import { CAPABILITY_LOG_EVENTS, type CapabilityLogPayload } from '../../lib/shared/social/capabilityEvents';
import {
  isAttachmentRequiredFormat,
  normalizeCreatorFormat,
} from '../../lib/shared/creatorGovernanceRegistry';
import { validateMediaUpload } from './mediaUploadValidationService';
import { applyTransition, LIFECYCLE_STATES, CreatorLifecycleTransitionError } from '../../lib/shared/creatorLifecycleStateMachine';
import { ownedDbTable as ownedDbTableShared } from '../db/writeOwner';
import { emitCreatorEvent, CREATOR_EVENTS } from './creatorOperationalTelemetryService';
import { recordAuditEntry } from './creatorAuditTrailService';
import { recordPublishFailure } from './creatorQueueReliabilityService';
import { validateCreatorPublishSemanticsLive } from './creatorPublishValidation';
import { publishThread } from './threadRuntime/threadPublishOrchestrator';
import { integrationUseDecisionFor, socialProviderKey } from './tpig/integrationGate';
import {
  classifyPublishAttempt,
  isPreCallClaim,
  isSupersedePreCallClaim,
  hasUncertainOutcome,
  publishClaimCode,
  PRIOR_JOB_CANCEL_FAILED,
  PRIOR_JOB_CANCEL_FAILED_MESSAGE,
  supersedeClaimToken,
  PUBLISH_CALL_STARTED,
  PUBLISH_OUTCOME_UNCERTAIN,
  PUBLISH_OUTCOME_UNCERTAIN_MESSAGE,
  queueCancelLeftJobUndecided,
} from '../queue/publishOutcome';

/**
 * Publish-time re-validation for attachment-required posts. The
 * `uploaded_media_url` on the row could be hours/days old by the time
 * the publish job fires — signed URLs may have expired, CDN entries
 * removed, etc. We re-hit the URL right before the platform adapter so
 * a dead asset surfaces as a structured workspace error rather than a
 * platform-level publish failure.
 *
 * Only runs for attachment-required content types. Autonomous rows
 * (image / banner / infographic / carousel / pdf / slider) skip this
 * check — their media was just rendered by Omnivyra and is trusted.
 */
async function revalidateAttachmentMediaBeforePublish(input: {
  scheduledPostId: string;
  contentType: string;
  mediaUrls: string[] | null | undefined;
}): Promise<{ ok: true } | { ok: false; reason: string; errors: string[] }> {
  const normalized = normalizeCreatorFormat(input.contentType);
  if (!isAttachmentRequiredFormat(normalized)) return { ok: true };
  const firstUrl = Array.isArray(input.mediaUrls) && input.mediaUrls.length > 0 ? String(input.mediaUrls[0] || '').trim() : '';
  if (!firstUrl) {
    return { ok: false, reason: 'No uploaded media URL recorded on the scheduled post.', errors: ['missing_media_url'] };
  }
  const validation = await validateMediaUpload({
    mediaUrl: firstUrl,
    contentType: normalized,
    skipLiveness: false,
  });
  if (validation.valid === true) return { ok: true };
  const failureErrors: string[] = Array.isArray((validation as { errors?: unknown }).errors)
    ? ((validation as { errors: string[] }).errors)
    : [];
  return {
    ok: false,
    reason: failureErrors.join(' | ') || 'Media validation failed at publish time.',
    errors: failureErrors,
  };
}

/**
 * Roll back the daily_content_plans row to `upload_failed` when
 * publish-time re-validation rejects the media. The row's
 * `scheduled_post_id` linkage is preserved on the lifecycle history so
 * the audit trail remains continuous. Best-effort — failure to write
 * doesn't block the platform error response below.
 */
async function markAttachmentRowPublishFailed(input: {
  scheduledPostId: string;
  reason: string;
  validationErrors: string[];
}): Promise<void> {
  try {
    // ── Preferred: direct FK lookup via daily_content_plans.scheduled_post_id ──
    // The migration at supabase/migrations/20260656_creator_attachment_scheduled_post_fk.sql
    // adds this column + backfill + index. Use it when available; fall
    // back to the legacy heuristic scan if the column doesn't exist (so
    // pre-migration environments still get rollback coverage).
    let target: any = null;
    try {
      // best-effort: plan rollback lookup; an unreadable FK read falls back to the heuristic scan below
      const { data: fkRow, error: fkError } = await supabase
        .from('daily_content_plans')
        .select('id, content')
        .eq('scheduled_post_id', input.scheduledPostId)
        .maybeSingle();
      if (fkError) console.warn('[publishNow] plan rollback FK lookup failed; using the heuristic scan', { scheduled_post_id: input.scheduledPostId, error: fkError.message });
      if (fkRow) target = fkRow;
    } catch {
      /* fall through to heuristic */
    }

    if (!target) {
      // best-effort: plan rollback heuristic; an unreadable scan leaves the plan row as it is (no publish decision depends on it)
      const { data: rows, error: scanError } = await supabase
        .from('daily_content_plans')
        .select('id, content')
        .eq('content_status', 'scheduled')
        .limit(50);
      if (scanError) console.warn('[publishNow] plan rollback scan failed; plan row not rolled back', { scheduled_post_id: input.scheduledPostId, error: scanError.message });
      const rowsArr = Array.isArray(rows) ? rows : [];
      target = rowsArr.find((r: any) => {
        const c = typeof r.content === 'string'
          ? (() => { try { return JSON.parse(r.content); } catch { return {}; } })()
          : (r.content && typeof r.content === 'object' ? r.content : {});
        return c?.scheduled_post_id === input.scheduledPostId;
      });
    }

    if (!target) return;
    const parsed = (() => {
      const c = (target as any).content;
      if (typeof c === 'string') {
        try { return JSON.parse(c); } catch { return {}; }
      }
      return c && typeof c === 'object' ? c : {};
    })() as Record<string, unknown>;
    const transition = applyTransition(parsed, LIFECYCLE_STATES.UPLOAD_FAILED, {
      contentPatch: {
        publish_validation_error: input.reason,
        publish_validation_errors: input.validationErrors,
        publish_validation_failed_at: new Date().toISOString(),
      },
      reason: 'publish_validation_failed',
    });
    await ownedDbTableShared('daily_content_plans')
      .update({
        content: JSON.stringify(transition.content),
        content_status: transition.contentStatus,
        failure_reason: input.reason,
        failure_type: 'transient',
        updated_at: new Date().toISOString(),
      })
      .eq('id', (target as any).id);
  } catch (error) {
    if (error instanceof CreatorLifecycleTransitionError) {
      console.warn('[publishNow] publish-revalidation rollback skipped (invalid transition)', {
        scheduled_post_id: input.scheduledPostId,
        message: error.message,
      });
      return;
    }
    console.warn('[publishNow] publish-revalidation rollback failed', {
      scheduled_post_id: input.scheduledPostId,
      message: (error as Error)?.message,
    });
  }
}

export type PublishNowInput = {
  scheduled_post_id: string;
  social_account_id: string;
  user_id: string;
  /** Identifies which surface invoked publishNow (api, queue, scheduler,
   *  super-admin). Emitted in observability logs; never reaches the platform. */
  publish_source?: string;
  /**
   * An explicit, user-initiated publish-now SUPERSEDES any queued publish job
   * for this post (coordinator ruling 2026-11-18, option A). Set ONLY by the
   * manual route (pages/api/social/publish.ts). Never by the cron safety net
   * or any worker path: a worker that cancelled its post's jobs would cancel
   * itself. See `supersedeQueuedPublishJobs`.
   */
  supersede_queued_jobs?: boolean;
};

export type PublishNowResult = {
  status: 'PUBLISHED' | 'FAILED';
  /**
   * Set ONLY when the post's status is owned by someone else and a caller
   * must NOT write any status for this result:
   *   - another execution holds the post-level claim. The holder writes the
   *     terminal status; writing 'failed' here would flip its live
   *     'publishing' row (making it claimable and republishable mid-flight) or
   *     overwrite its 'published'.
   *   - a thread run stopped at a node whose outcome is uncertain or in
   *     flight. The orchestrator recorded each node's state itself.
   *   - the claim was refused for any other reason (see `refusal`).
   */
  suppressed?: true;
  /**
   * Why the post-level claim was refused (set with `suppressed`). Distinguishes
   * "another operation owns the post" ('held_by_another_execution',
   * 'call_in_flight') from "this post is unsafe to publish until reconciled"
   * ('outcome_uncertain') and "not a publishable status" ('not_claimable').
   */
  refusal?: PublishClaimRefusalReason;
  external_post_id?: string;
  post_url?: string;
  published_at?: string;
  message?: string;
  /**
   * Set (with `suppressed`) when the publish was REFUSED BEFORE any platform
   * call because the post's queued job could not be retired:
   * PUBLISH_NOW_PRIOR_JOB_CANCEL_FAILED. `post_fenced` says whether the row
   * was moved out of every publisher's reach ('cancelled').
   */
  code?: typeof PUBLISH_NOW_PRIOR_JOB_CANCEL_FAILED | 'TPIG_AGREEMENT_REQUIRED' | 'TPIG_AGREEMENT_UNREADABLE';
  post_fenced?: boolean;
  timestamp: string;
};

/** publishNow refused: the post's queued publish job could not be retired. */
export const PUBLISH_NOW_PRIOR_JOB_CANCEL_FAILED = PRIOR_JOB_CANCEL_FAILED;

// ─────────────────────────────────────────────────────────────────────────────
// POST-LEVEL PUBLISH CLAIM — the durable idempotency boundary
// ─────────────────────────────────────────────────────────────────────────────
//
// SHARED, NOT DUPLICATED. Both publish surfaces call the SAME two helpers:
//   • the queue worker  — backend/queue/jobProcessors/publishProcessor.ts
//   • the direct path   — `publishNow` below, which serves BOTH the cron
//     safety net (pages/api/cron/process-scheduled-posts.ts, which writes NO
//     queue_jobs row at all) and the manual publish route
//     (pages/api/social/publish.ts).
// They live here, in the service layer, because publishProcessor already
// imports from this module (`refreshScheduledPostMediaFromRefs`); putting them
// the other way round would close an import cycle.
//
// IDENTITY: `scheduled_posts.id`. Not a new identifier — the scheduled post row
// IS the thing that must be published at most once. It is a UUID primary key,
// so it can never collide across companies (property: no cross-tenant
// collision), and it is the identity every publish surface already agrees on.
//
// Why not the BullMQ job id: it identifies a DELIVERY, not the work. Two jobs
// for one post carry two ids and therefore never collide. And the cron path
// has no job id at all.
//
// Why not `scheduled_posts.idempotency_key`: that column is already owned by
// the SCHEDULER (backend/services/boltScheduleBlockProcessor writes the
// deterministic (campaign, week, day, platform, content_type, sequence) hash
// from makeScheduledPostIdempotencyKey, guarded by
// `scheduled_posts_idempotency_key_unique`). It is a row-CREATION key, not an
// execution key; overloading it would collide with the scheduler's use.
//
// WHERE THE BOUNDARY LIVES: Postgres. The claim is a conditional UPDATE whose
// WHERE clause names the column it is about to change:
//
//     UPDATE scheduled_posts SET status='publishing'
//      WHERE id = $1 AND status = $observed
//
// Under READ COMMITTED, two concurrent executions serialise on the row; the
// loser re-evaluates its predicate against the winner's committed version,
// sees status='publishing', and matches zero rows. The DATABASE picks the
// winner — no advisory lock (`try_scheduled_post_lock` is a SESSION-scoped
// `pg_try_advisory_lock` bound to a pooled PostgREST connection, so it is not
// a durable boundary), and no process-local map (these paths run in more than
// one runtime: Railway worker, Vercel cron, Vercel API).
//
// This reuses the mechanism the thread runtime already proved: see
// `transitionRowStatus` in backend/services/threadRuntime/threadPublishOrchestrator.ts
// and the 'publishing' state contract in lib/thread/threadPublishStates.ts —
// "Set BEFORE calling the platform adapter. Cron's status='scheduled' filter
// ignores it (no double-execution)." Claiming therefore ALSO removes the row
// from the cron safety net's `.eq('status','scheduled')` scan while a publish
// is in flight, which is what closes the cron-vs-cron overlap on a publish
// that outlives one cron tick.
//
// NO MIGRATION IS REQUIRED: `scheduled_posts.status` already accepts
// 'publishing' (chk_status, supabase/migrations/20260808_thread_publish_states.sql)
// and is already written with that value in production by the thread
// orchestrator.

/**
 * How long a 'publishing' row is presumed to belong to a live execution.
 * Deliberately the same 5 minutes as publishProcessor's queue_jobs
 * replay-suppression window, and for the same reason: longer than any healthy
 * publish, short enough that a hard-killed worker cannot strand a post forever.
 */
export const PUBLISH_CLAIM_STALE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Statuses a fresh publish attempt may claim FROM.
 *
 *  scheduled — the normal path (the release seam sets this).
 *  failed    — a previous attempt failed. This MUST stay claimable or the
 *              claim would convert every retryable failure into a permanent
 *              block. It mirrors RELEASABLE_POST_STATUSES in
 *              lib/campaign/publishAuthorization, which documents the same
 *              requirement for the authorization gate.
 *
 * 'draft' is deliberately ABSENT, and that does not regress the manual
 * "publish now" button: pages/api/social/publish.ts already applies the shared
 * publish-authorization predicate from lib/campaign/publishAuthorization,
 * whose RELEASABLE_POST_STATUSES is {scheduled, publishing, failed} — a draft
 * is rejected 409 there, before publishNow is ever called. The claim's
 * claimable set is a SUBSET of that gate's (it drops only 'publishing', which
 * is precisely the contended state this boundary exists to refuse), so the
 * claim can never reject a manual publish that the authorization gate would
 * otherwise have let through uncontended.
 *
 * NOTE: this module deliberately does NOT import or evaluate that predicate —
 * authorization stays at the route/worker layer (see the source gate in
 * backend/tests/integration/social_publish_authorization.test.ts). The claim is
 * a concurrency boundary, not an authorization decision.
 */
const CLAIMABLE_FROM_STATUSES: ReadonlySet<string> = new Set(['scheduled', 'failed']);

/**
 * Why a claim was refused. The first two mean ANOTHER OPERATION OWNS the post
 * right now (it holds a claim, or it started a platform call): the caller
 * stops and writes nothing. 'outcome_uncertain' means THE POST ITSELF IS
 * UNSAFE to publish — a previous attempt may have published it — until a
 * person reconciles it. 'not_claimable': the status is not one a publish may
 * start from (published / cancelled / draft / blocked / unknown).
 */
export type PublishClaimRefusalReason =
  | 'held_by_another_execution'
  | 'call_in_flight'
  | 'already_published'
  | 'outcome_uncertain'
  | 'not_claimable';

/**
 * Deliberately ONE shape rather than a discriminated union: this repo compiles
 * with `"strict": false`, under which a `claimed: true | false` literal
 * discriminant does not narrow, so a union here fails typecheck at every
 * consumer.
 *
 * `fromStatus`, `fromErrorCode` and `token` are set iff `claimed`; `reason`
 * is set iff `!claimed`.
 */
export interface PublishClaimResult {
  claimed: boolean;
  /** The status this execution claimed FROM. Null when the claim was refused. */
  fromStatus: string | null;
  /** The error_code the row carried before the claim (restored on release). */
  fromErrorCode: string | null;
  /**
   * The claim's fencing token, stored as `PUBLISH_CLAIMED:<token>`. The holder
   * passes it to the pre-call marker write and to the release; once another
   * execution or the sweeper replaces it, neither can land.
   */
  token: string | null;
  /** Why the claim was refused. Null when it was granted. */
  reason: PublishClaimRefusalReason | null;
}

const claimGranted = (fromStatus: string, fromErrorCode: string | null, token: string): PublishClaimResult =>
  ({ claimed: true, fromStatus, fromErrorCode, token, reason: null });

const claimRefused = (reason: PublishClaimRefusalReason): PublishClaimResult =>
  ({ claimed: false, fromStatus: null, fromErrorCode: null, token: null, reason });

/**
 * Take the post-level publish claim. Returns `claimed:false` when the caller
 * must NOT call the platform; `reason` says why.
 *
 * `snapshotStatus` / `snapshotErrorCode` / `snapshotUpdatedAt` come from the
 * row the caller already read; they select WHICH conditional update to issue
 * and are part of its predicate. They never decide the outcome — the
 * affected-row count does.
 *
 * Claimable:
 *   scheduled / failed — unless failed with an uncertain outcome
 *       (PUBLISH_OUTCOME_UNCERTAIN / PUBLISH_CALL_STARTED): refused
 *       'outcome_uncertain' until a person reconciles it. The predicate pins
 *       the error_code read, so a row that became uncertain since is not taken.
 *   publishing — ONLY a pre-call claim (PUBLISH_CLAIMED:<token>, no platform
 *       call started) that has looked dead for PUBLISH_CLAIM_STALE_WINDOW_MS.
 *       The window is a liveness heuristic, never the safety argument: the
 *       safety is the fence. The takeover replaces the token, so the previous
 *       holder's marker write (which requires its own token) can no longer land
 *       and it can never start a call. A 'publishing' row whose call STARTED
 *       (PUBLISH_CALL_STARTED) is never taken over, however old — the call may
 *       still be in flight; the sweeper labels it uncertain. Nor is a legacy
 *       'publishing' row with no token: nothing shows its call did not start.
 */
export async function claimScheduledPostForPublish(input: {
  scheduledPostId: string;
  snapshotStatus: string | null | undefined;
  snapshotUpdatedAt: string | null | undefined;
  snapshotErrorCode: string | null | undefined;
  /**
   * The caller will supersede the post's queued jobs (publishNow
   * `supersede_queued_jobs`): the claim token carries
   * PUBLISH_SUPERSEDE_CLAIM_MARK, so the claim itself records that a supersede
   * is in progress (see backend/queue/publishOutcome.ts).
   */
  supersede?: boolean;
}): Promise<PublishClaimResult> {
  const { scheduledPostId } = input;
  const status = String(input.snapshotStatus ?? '').trim().toLowerCase();
  const errorCode = input.snapshotErrorCode ?? null;
  const staleBefore = Date.now() - PUBLISH_CLAIM_STALE_WINDOW_MS;
  const token = input.supersede === true ? supersedeClaimToken(randomUUID()) : randomUUID();

  let query = ownedDbTable('scheduled_posts')
    .update({ status: 'publishing', error_code: publishClaimCode(token), updated_at: new Date().toISOString() })
    .eq('id', scheduledPostId);

  if (CLAIMABLE_FROM_STATUSES.has(status)) {
    if (hasUncertainOutcome({ status, error_code: errorCode })) {
      return claimRefused('outcome_uncertain');
    }
    query = query.eq('status', status);
    query = errorCode === null ? query.is('error_code', null) : query.eq('error_code', errorCode);
  } else if (status === 'publishing') {
    if (errorCode === PUBLISH_CALL_STARTED) return claimRefused('call_in_flight');
    if (!isPreCallClaim({ status, error_code: errorCode })) return claimRefused('held_by_another_execution');
    // A SUPERSEDE-marked pre-call claim is never taken over, however old: its
    // post's queued job may be alive (the cancel, and the fence that would
    // have retired the row, may both have failed), and the job that would take
    // it over is exactly that job. It stays held until the stuck-publishing
    // sweeper fences it to 'cancelled' / PRIOR_JOB_CANCEL_FAILED.
    if (isSupersedePreCallClaim({ status, error_code: errorCode })) {
      return claimRefused('held_by_another_execution');
    }
    // A pre-call claim: refuse while it looks live (heuristic only).
    const heldSince = input.snapshotUpdatedAt ? new Date(input.snapshotUpdatedAt).getTime() : NaN;
    if (!Number.isFinite(heldSince) || heldSince > staleBefore) {
      return claimRefused('held_by_another_execution');
    }
    // Fenced takeover: the predicate pins the old token, so exactly one
    // taker (or the sweeper, or the holder's own marker write) wins.
    query = query
      .eq('status', 'publishing')
      .eq('error_code', errorCode as string)
      .lt('updated_at', new Date(staleBefore).toISOString());
  } else {
    return claimRefused('not_claimable');
  }

  const { data, error } = await query.select('id');
  if (error) {
    throw new Error(`Failed to claim scheduled post ${scheduledPostId} for publish: ${error.message}`);
  }
  if (Array.isArray(data) && data.length > 0) {
    return claimGranted(status, status === 'publishing' ? null : errorCode, token);
  }

  // Lost the race. Re-read to report the reason accurately.
  try {
    const current = await getScheduledPost(scheduledPostId);
    if (current?.platform_post_id) return claimRefused('already_published');
    const currentRow = current as { status?: string | null; error_code?: string | null } | null;
    if (currentRow && hasUncertainOutcome(currentRow)) return claimRefused('outcome_uncertain');
    if (currentRow?.error_code === PUBLISH_CALL_STARTED) return claimRefused('call_in_flight');
  } catch {
    /* fall through — the claim was still refused either way */
  }
  return claimRefused('held_by_another_execution');
}

/**
 * Give the claim back, restoring the status (and error_code) this execution
 * claimed FROM.
 *
 * Used only on the unexpected-throw path BEFORE any platform call started.
 * Restoring (rather than forcing 'failed') means an unhandled error leaves the
 * row exactly as it was before the claim, so the claim can never remove a post
 * from a retry surface it was already on.
 *
 * Compare-and-set on 'publishing' AND this execution's own claim token: a
 * no-op whenever a terminal write already happened, the call started
 * (PUBLISH_CALL_STARTED — never released: the outcome is unknown), or another
 * execution / the sweeper replaced the claim.
 */
export async function releaseScheduledPostPublishClaim(
  scheduledPostId: string,
  restoreStatus: string,
  claim: { token: string; restoreErrorCode: string | null },
): Promise<'released' | 'not_held'> {
  const { data, error } = await ownedDbTable('scheduled_posts')
    .update({ status: restoreStatus, error_code: claim.restoreErrorCode, updated_at: new Date().toISOString() })
    .eq('id', scheduledPostId)
    .eq('status', 'publishing')
    .eq('error_code', publishClaimCode(claim.token))
    .select('id');
  if (error) {
    console.warn('[publishClaim] release failed (non-fatal):', error.message);
    return 'not_held';
  }
  return Array.isArray(data) && data.length > 0 ? 'released' : 'not_held';
}

/**
 * Publish a scheduled post immediately using the canonical path (platformAdapter).
 * Behaves like a queue job executed synchronously: idempotency, same success/failure updates.
 */
/**
 * Re-resolve a scheduled post's creator asset refs through the canonical publishing
 * resolution path (`resolvePublishMedia`) and, on genuine success, REFRESH the row's
 * `media_urls` snapshot so the adapter (which reads the row) and any retry use the
 * CURRENT rendering payload rather than the schedule-time snapshot. This is the single
 * async-worker resolution entry; both `publishNow` (cron + publish-now) and the BullMQ
 * `processPublishJob` call it. No-op / fallback when refs are unavailable or unresolved
 * (no behaviour regression). Fail-open — never blocks publish on a refresh error. The
 * shared path owns telemetry (`creator_publish_ref_resolution`); none is emitted here.
 */
export async function refreshScheduledPostMediaFromRefs(input: {
  scheduledPostId: string;
  userId: string;
  post?: Record<string, unknown> | null;
}): Promise<void> {
  try {
    const post = (input.post ?? (await getScheduledPost(input.scheduledPostId))) as Record<string, unknown> | null;
    if (!post) return;
    // Canonical organization identity — never userId-as-companyId. Resolved from the
    // connected account / campaign so the server asset resolver receives the real org.
    const organizationId = await resolvePublishingOrganization({
      socialAccountId: (post.social_account_id as string | null) ?? null,
      campaignId: (post.campaign_id as string | null) ?? null,
      scheduledPostId: input.scheduledPostId,
    });
    // 7c (CI-181 review): this refresh is FAIL-OPEN, and that is correct ONLY because the resolver is NOT the tenant
    // gate on this path - /api/social/publish authorizes the caller, and the cron path takes its tenant from the joined
    // social_accounts. If the resolver is ever made the tenant gate here, an unreadable or absent org must fail CLOSED,
    // as it does in publishProcessor. And never resolve media under an empty-string company: a '' tenant key is a
    // silent cross-tenant join waiting for a careless .eq(). With no organization there is nothing to refresh, so the
    // post keeps the media snapshot it already has.
    if (!organizationId) return;
    const { mediaUrls, resolvedCount } = await resolvePublishMedia({
      companyId: organizationId,
      userId: input.userId,
      platform: String(post.platform ?? ''),
      creatorAttachments: post.creator_attachment_metadata,
      legacyMediaUrls: post.media_urls,
    });
    if (resolvedCount > 0 && mediaUrls.length) {
      const current = Array.isArray(post.media_urls) ? (post.media_urls as unknown[]).map(String) : [];
      const changed = current.length !== mediaUrls.length || mediaUrls.some((u, i) => u !== current[i]);
      if (changed) {
        // best-effort: a media snapshot refresh; the caller's in-memory row (below) is what this publish uses
        // Unpinned, and not a CLASS-2 D5 instance (05): it writes neither status nor error_code, so it
        // cannot erase a claim fence or a PUBLISH_CALL_STARTED marker; on a taken-over row it only
        // replaces media URLs with freshly refreshed ones. Its error is read.
        const { error: mediaError } = await ownedDbTable('scheduled_posts').update({ media_urls: mediaUrls }).eq('id', input.scheduledPostId);
        if (mediaError) console.warn('[publishNow] media_urls snapshot not persisted', { scheduled_post_id: input.scheduledPostId, error: mediaError.message });
      }
      post.media_urls = mediaUrls; // keep the in-memory row consistent for the caller
    }
  } catch {
    /* fail-open — snapshot refresh must never block a publish */
  }
}

/**
 * Retire every queued publish job of a post that a manual publish-now is about
 * to publish, REUSING the cancel the tenant retry uses for the same purpose
 * (cancelScheduledPostQueueEntry + queueCancelLeftJobUndecided; Closure-014C,
 * pages/api/scheduler/retry.ts). Called only while this execution holds the
 * post-level claim (`PUBLISH_CLAIMED:<token>`, status 'publishing'), and only
 * before any platform call. Returns null when the publish may proceed.
 *
 * FAIL SAFE. When the cancel cannot show that every job is retired (a
 * queue_jobs database error, a processing job whose platform call started, or
 * the helper throwing), a job that can publish may survive, so:
 *   - the platform is NOT called (the caller returns this refusal);
 *   - the claim is NOT given back. Releasing it would return the row to
 *     'scheduled'/'failed', which the surviving job claims and publishes —
 *     after the user was told it was not posted. Instead the row moves,
 *     compare-and-set on this execution's own claim, to 'cancelled', which no
 *     publisher claims (claimScheduledPostForPublish: not_claimable; the
 *     route/worker publish-authorization gate: not releasable) and the cron
 *     never selects.
 *   - if even that write fails, the row keeps this execution's pre-call
 *     claim, which is SUPERSEDE-marked (PUBLISH_CLAIMED:SUPERSEDE:<uuid>,
 *     written by the claim itself). A marked claim is refused as held however
 *     old (no stale takeover), and the stuck-publishing sweeper fences it to
 *     the same 'cancelled' / PRIOR_JOB_CANCEL_FAILED, never to a claimable
 *     'failed'. The surviving job therefore completes without publishing
 *     whenever it is delivered.
 * A BullMQ-only removal error does NOT refuse: the database row is already
 * 'cancelled', and the worker obeys that.
 */
async function supersedeQueuedPublishJobs(
  scheduledPostId: string,
  claimToken: string,
): Promise<Omit<PublishNowResult, 'timestamp'> | null> {
  let detail: string;
  try {
    const { cancelScheduledPostQueueEntry } = await import('../scheduler/schedulerPostQueueControl');
    const cancel = await cancelScheduledPostQueueEntry(scheduledPostId, { reason: 'superseded_by_publish_now' });
    const callStarted = cancel.call_started_not_cancelled ?? [];
    if (!queueCancelLeftJobUndecided(cancel) && callStarted.length === 0) return null;
    detail = callStarted.length > 0
      ? `a queued job has already started its platform call (${callStarted.join(', ')})`
      : cancel.errors.filter((e) => e.startsWith('queue_jobs')).join('; ');
  } catch (error) {
    detail = `cancel threw: ${error instanceof Error ? error.message : String(error)}`;
  }

  // FENCE, NEVER RELEASE. The claim is NOT given back here, even though no
  // platform call happened: releasing would restore 'scheduled'/'failed',
  // both claimable, and hand the row to the queued job whose cancel we could
  // not confirm — it would publish a post this request reports as not posted.
  // 'cancelled' is the only state no publisher claims. If this write fails
  // too, the claim we already hold is SUPERSEDE-marked, so neither a stale
  // takeover nor the stuck-publishing sweeper can make the row claimable
  // again: the sweeper writes this same fence.
  let fenced = false;
  try {
    const { data, error } = await ownedDbTable('scheduled_posts')
      .update({
        status: 'cancelled',
        error_code: PUBLISH_NOW_PRIOR_JOB_CANCEL_FAILED,
        error_message: PRIOR_JOB_CANCEL_FAILED_MESSAGE,
        updated_at: new Date().toISOString(),
      })
      .eq('id', scheduledPostId)
      .eq('status', 'publishing')
      .eq('error_code', publishClaimCode(claimToken))
      .select('id');
    fenced = !error && Array.isArray(data) && data.length > 0;
  } catch {
    fenced = false;
  }
  logger.warn('publishNow.prior_job_cancel_failed', {
    surface: 'publishNow',
    scheduledPostId,
    detail,
    postFenced: fenced,
  });
  return {
    status: 'FAILED',
    // The reason only: the client words it ("Not posted: <reason>. ...").
    message: 'its queued publish job could not be cancelled',
    suppressed: true,
    code: PUBLISH_NOW_PRIOR_JOB_CANCEL_FAILED,
    post_fenced: fenced,
  };
}

export async function publishNow(input: PublishNowInput): Promise<PublishNowResult> {
  const { scheduled_post_id, social_account_id, user_id } = input;
  const timestamp = new Date().toISOString();

  const scheduledPost = await getScheduledPost(scheduled_post_id);
  if (!scheduledPost) {
    return {
      status: 'FAILED',
      message: `Scheduled post ${scheduled_post_id} not found`,
      timestamp,
    };
  }

  // TPIG (Phase B, WS-C) USE gate - THE central gate for the post's owning company (resolved server-side from the
  // connected account, the same resolver the queue worker uses; never caller-supplied) and its platform
  // (platform -> social:<platform>). Mode 'off' (default): returns before the company is even resolved - no read of any
  // kind, behaviour unchanged. 'enforce' + closed decision: NO claim, NO provider call; the post is marked failed with
  // the TPIG code (a CAS on the status this run read, so another execution's claim is never overwritten; a row that
  // already carries a platform post id is never rewritten) and the result is `suppressed` so callers write nothing.
  const tpigRefusal = async (): Promise<PublishNowResult | null> => {
    const use = await integrationUseDecisionFor({
      providerKey: socialProviderKey(scheduledPost.platform),
      resolveOrganizationId: () => resolvePublishingOrganization({
        socialAccountId: social_account_id || scheduledPost.social_account_id || null,
      }),
    });
    if (use.use === true) return null;
    const message = `Publish blocked: integration agreement not in force (${use.reason})`;
    // N-1: the refusal may mark ONLY a plain, untouched 'scheduled' row (no error_code: no claim fence, no
    // PUBLISH_CALL_STARTED marker, no uncertain/cancel code) - the CAS repeats BOTH conditions at write time. Any other
    // row (publishing/in-flight, cancelled fence, uncertain or already-failed) is left byte-identical: the refusal is
    // only returned, so a live worker's marker can never be overwritten into a claimable 'failed'.
    if (scheduledPost.status === 'scheduled' && !(scheduledPost as { error_code?: string | null }).error_code && !scheduledPost.platform_post_id) {
      try {
        await ownedDbTable('scheduled_posts')
          .update({ status: 'failed', error_message: message, error_code: use.code, updated_at: new Date().toISOString() })
          .eq('id', scheduled_post_id)
          .eq('status', 'scheduled')
          .is('error_code', null)
          .is('platform_post_id', null)
          .select('id');
      } catch { /* the refusal stands whether or not the mark landed */ }
    }
    logger.warn('publishNow.tpig_refused', { surface: 'publishNow', publishSource: input.publish_source ?? 'unknown', scheduledPostId: scheduled_post_id, reason: use.reason });
    return { status: 'FAILED', message, timestamp, suppressed: true, code: use.code };
  };

  // Phase 1B.2.2 — thread orchestrator delegation.
  // If this row is the root of a multi-row thread (is_thread_start=TRUE),
  // hand off to the thread publish orchestrator instead of running the
  // single-row pipeline below. The orchestrator walks parent → children in
  // thread_position order, publishes each, manages per-node state
  // transitions, and handles native reply-chain (Twitter) or sequential
  // standalone (LinkedIn/IG/FB/other). For single-row posts (the vast
  // majority), this branch is skipped and the existing single-row path runs.
  //
  // G12 — IMPORTANT: this check runs BEFORE the platform_post_id short-circuit
  // below. For threads, the root having a platform_post_id only means the
  // ROOT was published — there may still be unpublished children. The
  // orchestrator's per-node idempotency safely skips already-published nodes
  // and continues with unpublished ones (the resume-from-failed path).
  if (scheduledPost.is_thread_start === true) {
    const refusedThread = await tpigRefusal();
    if (refusedThread) return refusedThread;
    const threadResult = await publishThread({
      root_scheduled_post_id: scheduled_post_id,
      social_account_id,
      user_id,
    });
    return {
      status: threadResult.status,
      external_post_id: undefined,
      post_url: undefined,
      published_at: threadResult.status === 'PUBLISHED' ? threadResult.timestamp : undefined,
      message: threadResult.message,
      timestamp: threadResult.timestamp,
      // Stopped at a node whose outcome is unknown or in flight: the
      // orchestrator recorded the per-node state, and a caller's status write
      // on the root would only overwrite it.
      ...(threadResult.uncertain ? { suppressed: true as const } : {}),
    };
  }

  // Single-row idempotency: if the row has already been published once and
  // is not a thread root, the platform_post_id alone tells us we're done.
  if (scheduledPost.platform_post_id) {
    return {
      status: 'PUBLISHED',
      external_post_id: scheduledPost.platform_post_id,
      post_url: scheduledPost.post_url,
      published_at: scheduledPost.published_at,
      timestamp,
    };
  }

  // A thread CHILD is only ever published by its thread's orchestrator: as a
  // reply to its predecessor, under the root's claim protocol, once. Published
  // on its own it would go out out of order (not as a reply), outside the
  // thread's node bookkeeping — and the thread run would publish it again.
  if ((scheduledPost as { parent_post_id?: string | null }).parent_post_id) {
    logger.warn('publishNow.thread_child_refused', {
      surface: 'publishNow',
      publishSource: input.publish_source ?? 'unknown',
      scheduledPostId: scheduled_post_id,
    });
    return {
      status: 'FAILED',
      message: 'Publish refused: this post is part of a thread and is published only with its thread (publish or resume the thread root).',
      timestamp,
      suppressed: true,
      refusal: 'not_claimable',
    };
  }

  // TPIG use gate (see tpigRefusal above): after the idempotent already-published answer, BEFORE the claim.
  const refusedSingle = await tpigRefusal();
  if (refusedSingle) return refusedSingle;

  // ── POST-LEVEL PUBLISH CLAIM ───────────────────────────────────────────
  //
  // The short-circuit above is a READ-then-ACT on `platform_post_id`: two
  // executions that both observe it null both fall through and both publish.
  // Nothing above this line is a mutual-exclusion boundary, and this path has
  // NO queue_jobs row to lean on — the cron safety net
  // (pages/api/cron/process-scheduled-posts.ts) calls publishNow directly, so
  // publishProcessor's job-level checks never see it.
  //
  // TWO real races this closes:
  //   1. cron × queue — the scheduler enqueues a publish job AND the cron
  //      safety net picks the same due row up; two runtimes, one post.
  //   2. cron × cron — cron's runJob idempotencyKey is minute-bucketed
  //      (`cron:process-scheduled-posts:<post>:<minuteBucket>`), so a publish
  //      that outlives one tick is re-selected next minute (the row is still
  //      `status='scheduled'`, `platform_post_id` still null) under a BRAND
  //      NEW key that collapses nothing. Taking the claim moves the row to
  //      'publishing', which the cron SELECT's `.eq('status','scheduled')`
  //      filter excludes — so tick N+1 no longer sees it at all.
  //
  // Thread roots never reach here: the delegation block above returns first,
  // and the orchestrator runs its own per-node claim (`transitionRowStatus`).
  // Pre-claiming a root would make its `assertCanTransition('publishing',
  // 'publishing')` throw.
  const claim = await claimScheduledPostForPublish({
    scheduledPostId:   scheduled_post_id,
    snapshotStatus:    (scheduledPost as { status?: string | null }).status ?? null,
    snapshotUpdatedAt: (scheduledPost as { updated_at?: string | null }).updated_at ?? null,
    snapshotErrorCode: (scheduledPost as { error_code?: string | null }).error_code ?? null,
    // The marker must travel with the FIRST write: a superseding publish-now
    // records it in the claim itself, before it touches the queue.
    supersede: input.supersede_queued_jobs === true,
  });

  if (!claim.claimed) {
    if (claim.reason === 'already_published') {
      // Another execution completed while we were reading. Report the SAME
      // idempotent success the platform_post_id short-circuit above would
      // have reported, re-read so the id we hand back is the real one.
      const settled = await getScheduledPost(scheduled_post_id);
      return {
        status: 'PUBLISHED',
        external_post_id: settled?.platform_post_id ?? undefined,
        post_url: settled?.post_url ?? undefined,
        published_at: settled?.published_at ?? undefined,
        message: 'Already published (post-level claim: another execution completed it)',
        timestamp,
      };
    }
    // Refused. Do NOT call the platform. FAILED (not PUBLISHED) because
    // reporting a publish that did not happen here would let a caller stamp
    // `published`/`published_at` onto a row with no platform_post_id. In
    // every case the row's state belongs to someone else — the holder, or the
    // uncertain record awaiting reconciliation — so `suppressed` tells the
    // caller to write no status; `refusal` says which case it is.
    const refusal = claim.reason ?? 'held_by_another_execution';
    const message =
      refusal === 'outcome_uncertain'
        ? 'Publish refused: the previous attempt may already have published this post. ' +
          'Check the platform and reconcile the outcome before publishing again.'
        : refusal === 'not_claimable'
          ? `Publish refused: a post in status '${String((scheduledPost as { status?: string | null }).status ?? 'unknown')}' cannot be published.`
          : refusal === 'call_in_flight'
            ? 'Duplicate publish suppressed (another execution has started the platform call)'
            : 'Duplicate publish suppressed (post-level claim held by another execution)';
    logger.warn('publishNow.duplicate_suppressed', {
      surface: 'publishNow',
      publishSource: input.publish_source ?? 'unknown',
      scheduledPostId: scheduled_post_id,
      reason: refusal,
    });
    return { status: 'FAILED', message, timestamp, suppressed: true, refusal };
  }

  // ── PUBLISH-NOW SUPERSEDES THE QUEUE (manual route only) ─────────────
  // "Post Now" stages the row with a delayed queue job (+2 min) and then
  // publishes it here. Left alone, that job is delivered later and claims the
  // row — 'failed' stays claimable on purpose — so a post the user was told
  // had FAILED is published anyway, and a second Post Now duplicates it.
  // Retired here: after this execution holds the post (no publisher can take
  // it meanwhile) and before anything else, including the platform call.
  if (input.supersede_queued_jobs === true) {
    const superseded = await supersedeQueuedPublishJobs(scheduled_post_id, claim.token as string);
    if (superseded) return { ...superseded, timestamp };
  }

  const attempt: SingleRowAttempt = {
    platformCallInFlight: false,
    claimToken: claim.token as string,
  };
  try {
    return await runSingleRowPublish(input, scheduledPost, timestamp, attempt);
  } catch (error) {
    // A throw while the platform call's outcome was unsaved (the adapter threw,
    // or the success/failure write failed): the post may be live. Restoring
    // the claimed-from status would put a 'scheduled' row back in front of the
    // cron — an automatic duplicate. Record the uncertainty instead.
    if (attempt.platformCallInFlight) {
      try {
        await markScheduledPostOutcomeUncertain(
          scheduled_post_id,
          `${PUBLISH_OUTCOME_UNCERTAIN_MESSAGE} (${error instanceof Error ? error.message : String(error)})`,
        );
      } catch (markError) {
        console.error(
          '[publishNow] uncertain-outcome write failed; the row stays publishing for the sweeper:',
          markError instanceof Error ? markError.message : String(markError),
        );
      }
      throw error;
    }
    // Unexpected throw BEFORE the platform call. CAS-restore the exact status
    // claimed from, so the row is left exactly as retryable as it was before
    // the claim — never more blocked. A no-op when a terminal status was
    // already written.
    try {
      await releaseScheduledPostPublishClaim(scheduled_post_id, claim.fromStatus as string, {
        token: attempt.claimToken,
        restoreErrorCode: claim.fromErrorCode,
      });
    } catch (releaseError) {
      console.warn(
        '[publishNow] publish-claim release threw (non-fatal):',
        releaseError instanceof Error ? releaseError.message : String(releaseError),
      );
    }
    throw error;
  }
}

/**
 * The single-row publish pipeline. Extracted verbatim from `publishNow` so the
 * post-level claim can wrap the WHOLE of it (validation, media refresh, the
 * platform call and the terminal write) in one try/catch without re-indenting
 * the pipeline. Runs ONLY while this execution holds the claim; every exit
 * from here either writes a terminal status ('published' / 'failed') — which
 * releases the claim by definition — or throws, which the caller CAS-restores.
 */
/**
 * `platformCallInFlight`: the platform call has started and its outcome is not
 * yet saved. `claimToken`: this execution's claim fence (PUBLISH_CLAIMED:<token>).
 */
type SingleRowAttempt = { platformCallInFlight: boolean; claimToken: string };

async function runSingleRowPublish(
  input: PublishNowInput,
  scheduledPost: Awaited<ReturnType<typeof getScheduledPost>>,
  timestamp: string,
  attempt: SingleRowAttempt,
): Promise<PublishNowResult> {
  const { scheduled_post_id, social_account_id, user_id } = input;

  // CLASS-2 D5: a PRE-CALL failure is written only while THIS execution still holds its claim
  // (status publishing AND error_code PUBLISH_CLAIMED:<its token>). These checks can be slow
  // (media liveness, refresh): if the claim was taken over meanwhile, the new holder may already
  // have written PUBLISH_CALL_STARTED and be calling the platform - a blind `failed` + claimable
  // code here erased that marker, and the next cron / queue / Publish now published AGAIN.
  // Lost claim -> nothing written, the caller is told this run was superseded.
  const failBeforeCall = async (message: string, code: string): Promise<PublishNowResult | null> => {
    const write = await updateScheduledPostOnFailure(scheduled_post_id, message, 'publishing', code, publishClaimCode(attempt.claimToken));
    if (write.applied) return null;
    logger.warn('publishNow.claim_lost_before_call', { surface: 'publishNow', scheduledPostId: scheduled_post_id, code });
    return {
      status: 'FAILED',
      message: 'Publish stopped before the platform call: another execution holds this post now, and its state was not overwritten.',
      timestamp,
      suppressed: true,
      refusal: 'held_by_another_execution',
    };
  };

  // Re-resolve creator asset refs and refresh the media snapshot BEFORE any media
  // is consumed (validation + adapter), so late/cron publishes upload the current
  // rendering payload — not the schedule-time snapshot. No-op/fallback when refs
  // are unavailable. Mutates scheduledPost.media_urls in place.
  await refreshScheduledPostMediaFromRefs({ scheduledPostId: scheduled_post_id, userId: user_id, post: scheduledPost as unknown as Record<string, unknown> });

  // Authoritative capability validation. Runs BEFORE adapter selection, account
  // resolution, or any media upload — so queue workers, scheduled jobs, and
  // super-admin/API callers all reject incompatible publishes at the same
  // chokepoint. The API layer also validates; this is the lower-shared layer
  // that guarantees coverage regardless of entry point.
  const compatibility = validatePlatformContentCompatibility({
    platform: scheduledPost.platform,
    contentSignals: { contentType: scheduledPost.content_type },
    payload: {
      hasText: !!(scheduledPost.content && scheduledPost.content.trim().length > 0),
      mediaUrls: scheduledPost.media_urls ?? [],
    },
  });
  if (compatibility.ok === false) {
    const failure = compatibility;
    const eventName = failure.code === 'CAPABILITY_UNRESOLVED'
      ? CAPABILITY_LOG_EVENTS.UNRESOLVED
      : CAPABILITY_LOG_EVENTS.REJECTED;
    const payload: CapabilityLogPayload = {
      surface: 'publishNow',
      publishSource: input.publish_source ?? 'unknown',
      platform: failure.platform ?? scheduledPost.platform,
      resolvedCapability: failure.capability,
      contentType: scheduledPost.content_type,
      code: failure.code,
      scheduledPostId: scheduled_post_id,
    };
    logger.warn(eventName, payload);
    const message = failure.message;
    // Code and message in ONE write (updateScheduledPostOnFailure throws on error): the separate
    // error_code write was unread, so a failure there left a code-less failed row (unread-error census).
    const lostCapability = await failBeforeCall(message, failure.code);
    if (lostCapability) return lostCapability;
    return {
      status: 'FAILED',
      message,
      timestamp,
    };
  }

  // ── Publish-time re-validation for attachment-required posts ──────────
  // For video / reel / short / podcast scheduled posts, re-validate the
  // `media_urls[0]` URL right before the platform adapter so an expired
  // signed URL or removed CDN object surfaces as a structured workspace
  // error rather than a platform publish failure. Autonomous rows are
  // exempt (their media is just-rendered).
  const creatorPublishValidation = await validateCreatorPublishSemanticsLive({
    platform: scheduledPost.platform,
    contentType: scheduledPost.content_type,
    text: scheduledPost.content,
    mediaUrls: scheduledPost.media_urls ?? [],
    creatorAttachmentMetadata: scheduledPost.creator_attachment_metadata,
    scheduledPostId: scheduled_post_id,
  });
  if (creatorPublishValidation.ok === false) {
    const message = `Creator attachment publish validation failed: ${creatorPublishValidation.errors.join(', ')}`;
    emitCreatorEvent({
      event: CREATOR_EVENTS.PUBLISH_VALIDATION_FAILED,
      severity: 'critical',
      scheduledPostId: scheduled_post_id,
      campaignId: scheduledPost.campaign_id,
      creatorFormat: String(scheduledPost.content_type ?? ''),
      metadata: {
        errors: creatorPublishValidation.errors,
        warnings: creatorPublishValidation.warnings,
        source: input.publish_source ?? 'unknown',
      },
    });
    // Code and message in ONE write (updateScheduledPostOnFailure throws on error): the separate
    // error_code write was unread, so a failure there left a code-less failed row (unread-error census).
    const lostAttachment = await failBeforeCall(message, 'CREATOR_ATTACHMENT_PUBLISH_VALIDATION_FAILED');
    if (lostAttachment) return lostAttachment;
    return {
      status: 'FAILED',
      message,
      timestamp,
    };
  }

  const reval = await revalidateAttachmentMediaBeforePublish({
    scheduledPostId: scheduled_post_id,
    contentType: String(scheduledPost.content_type || ''),
    mediaUrls: scheduledPost.media_urls ?? [],
  });
  if (!reval.ok) {
    const failure = reval as { ok: false; reason: string; errors: string[] };
    emitCreatorEvent({
      event: CREATOR_EVENTS.PUBLISH_VALIDATION_FAILED,
      severity: 'critical',
      scheduledPostId: scheduled_post_id,
      campaignId: scheduledPost.campaign_id,
      creatorFormat: String(scheduledPost.content_type ?? ''),
      metadata: { reason: failure.reason, errors: failure.errors, source: input.publish_source ?? 'unknown' },
    });
    void recordPublishFailure({
      scheduledPostId: scheduled_post_id,
      errorCode: 'PUBLISH_MEDIA_REVALIDATION_FAILED',
      errorMessage: failure.reason,
      attemptCount: 1,
    });
    logger.warn('publishNow.attachment_revalidation_failed', {
      surface: 'publishNow',
      publishSource: input.publish_source ?? 'unknown',
      scheduledPostId: scheduled_post_id,
      reason: failure.reason,
      errors: failure.errors,
    });
    // Code and message in ONE write (updateScheduledPostOnFailure throws on error): the separate
    // error_code write was unread, so a failure there left a code-less failed row (unread-error census).
    const lostMedia = await failBeforeCall(failure.reason, 'PUBLISH_MEDIA_REVALIDATION_FAILED');
    if (lostMedia) return lostMedia;
    await markAttachmentRowPublishFailed({
      scheduledPostId: scheduled_post_id,
      reason: failure.reason,
      validationErrors: failure.errors,
    });
    return {
      status: 'FAILED',
      message: failure.reason,
      timestamp,
    };
  }

  // Centralized publish-readiness gate (Round-4 item 1) — IDENTICAL
  // validator to the manual /api/social/publish path (reuse, not
  // duplicate logic). Mode-gated via PUBLISH_GUARD_MODE. Runs after the
  // attachment-media revalidation, before the adapter. Idempotency
  // unaffected (publishNow's platform_post_id short-circuit already ran).
  const schedReadiness = validatePublishReadiness({
    platform: String(scheduledPost.platform || ''),
    contentSignals: { contentType: String(scheduledPost.content_type || '') },
    hasText: !!(scheduledPost.content && String(scheduledPost.content).trim().length > 0),
    mediaUrls: scheduledPost.media_urls ?? [],
    content: typeof scheduledPost.content === 'string' ? scheduledPost.content : '',
    skipSchedulingReadiness: true,
  });
  if (schedReadiness.ok === false) {
    logPipelineEvent('publish.scheduled_validation', 'warn', {
      scheduled_post_id, platform: scheduledPost.platform,
      code: schedReadiness.code, surface: input.publish_source ?? 'scheduled',
    }, { dedupeKey: `${scheduledPost.platform}|${schedReadiness.code}` });
    void recordPublishFailure({
      scheduledPostId: scheduled_post_id,
      errorCode: schedReadiness.code,
      errorMessage: schedReadiness.message,
      attemptCount: 1,
    });
    // Code and message in ONE write (updateScheduledPostOnFailure throws on error): the separate
    // error_code write was unread, so a failure there left a code-less failed row (unread-error census).
    const lostReadiness = await failBeforeCall(schedReadiness.message, schedReadiness.code);
    if (lostReadiness) return lostReadiness;
    return { status: 'FAILED', message: schedReadiness.message, timestamp };
  }
  if (schedReadiness.warnings.length > 0) {
    logPipelineEvent('publish.scheduled_validation', 'info', {
      scheduled_post_id, platform: scheduledPost.platform,
      warnings: schedReadiness.warnings.map((w) => w.code),
    }, { dedupeKey: `${scheduledPost.platform}|warn` });
  }

  emitCreatorEvent({
    event: CREATOR_EVENTS.PUBLISH_VALIDATION_PASSED,
    scheduledPostId: scheduled_post_id,
    campaignId: scheduledPost.campaign_id,
    creatorFormat: String(scheduledPost.content_type ?? ''),
    metadata: { source: input.publish_source ?? 'unknown' },
  });

  // Durable media refresh (Round-5 item 3). No-op unless DURABLE_MEDIA_REFS
  // is on AND the row has media_storage_refs; fail-open (never regresses
  // legacy media_urls). Mints fresh signed URLs in place so the adapter
  // publishes non-expired media without any adapter change.
  await refreshDurableMediaBeforePublish(scheduled_post_id);

  // Record — compare-and-set from THIS execution's own claim token,
  // immediately before the call — that the platform call is starting. The
  // queue worker and the sweeper read it: a row carrying it is never taken
  // over and, if it is left behind, becomes PUBLISH_OUTCOME_UNCERTAIN. Zero
  // rows means the claim was taken over or swept while this execution was
  // preparing: it no longer owns the post and must not call the platform or
  // write any status. A write error throws (the claim is then released).
  const callRecorded = await markScheduledPostPlatformCallStarted(scheduled_post_id, attempt.claimToken);
  if (!callRecorded) {
    logger.warn('publishNow.duplicate_suppressed', {
      surface: 'publishNow',
      publishSource: input.publish_source ?? 'unknown',
      scheduledPostId: scheduled_post_id,
      reason: 'claim_superseded_before_call',
    });
    return {
      status: 'FAILED',
      message: 'Duplicate publish suppressed (this execution\'s claim was superseded before the platform call)',
      timestamp,
      suppressed: true,
      refusal: 'held_by_another_execution',
    };
  }
  attempt.platformCallInFlight = true;
  const result = await publishToPlatform(scheduled_post_id, social_account_id);

  if (result.success && result.platform_post_id) {
    await updateScheduledPostOnPublish(
      scheduled_post_id,
      result.platform_post_id,
      result.post_url || '',
      result.published_at
    );
    attempt.platformCallInFlight = false;
    // P3-1 — advance the variant experiment tracker for any variant
    // that ships with this scheduled_post. Best-effort; failures
    // never block publish.
    try {
      const { resolveStrategyAttributionForScheduledPost } = await import('./creator/strategyAttributionResolver');
      const { notifyExperimentAssetPublished } = await import('./creator/variantExperimentLifecycle');
      const attribution = await resolveStrategyAttributionForScheduledPost(scheduled_post_id);
      if (attribution?.variantId && attribution.companyId) {
        notifyExperimentAssetPublished({
          companyId: attribution.companyId,
          variantId: attribution.variantId,
          scheduledPostId: scheduled_post_id,
        });
      }
    } catch (err) {
      console.warn('[publishNowService] experiment publish-notify failed (non-fatal):', err instanceof Error ? err.message : String(err));
    }
    emitCreatorEvent({
      event: CREATOR_EVENTS.ATTACHMENT_PUBLISH_SUCCESS,
      scheduledPostId: scheduled_post_id,
      campaignId: scheduledPost.campaign_id,
      creatorFormat: String(scheduledPost.content_type ?? ''),
      metadata: { platform_post_id: result.platform_post_id, platform: scheduledPost.platform },
    });
    recordAuditEntry({
      action: 'publish_succeeded',
      actorUserId: user_id,
      actorKind: 'worker',
      source: 'worker',
      scheduledPostId: scheduled_post_id,
      campaignId: scheduledPost.campaign_id,
      newState: { platform_post_id: result.platform_post_id, post_url: result.post_url ?? null },
    });

    try {
      await recordPostAnalytics(
        scheduled_post_id,
        user_id,
        scheduledPost.platform,
        { views: 0, likes: 0, shares: 0, comments: 0 },
        {}
      );
    } catch (e: any) {
      console.warn('publishNow: recordPostAnalytics failed', e?.message);
    }

    try {
      await logActivity(user_id, 'post_published', 'post', scheduled_post_id, {
        campaign_id: scheduledPost.campaign_id,
        platform: scheduledPost.platform,
        platform_post_id: result.platform_post_id,
      });
    } catch (e: any) {
      console.warn('publishNow: logActivity failed', e?.message);
    }

    if (scheduledPost.campaign_id) {
      void checkAndCompleteCampaignIfEligible(scheduledPost.campaign_id).catch(() => {});
    }

    return {
      status: 'PUBLISHED',
      external_post_id: result.platform_post_id,
      post_url: result.post_url,
      published_at: result.published_at?.toISOString(),
      timestamp,
    };
  }

  const categorized = categorizeError(
    scheduledPost.platform,
    result.error || { message: 'Unknown error' }
  );
  // Use the raw message (actual error) so callers can surface it; fall back to user_message
  const categorizedDetail = categorized.message && categorized.message !== 'Unknown error'
    ? categorized.message
    : categorized.user_message;
  // A failure that does not PROVE the platform created nothing (5xx, network
  // loss, timeout, an escaped throw, a success with no id) is recorded as an
  // uncertain outcome, not as an ordinary failure: the post may be live, and
  // the queue worker and thread orchestrator refuse to publish it again until
  // a person reconciles it (backend/queue/publishOutcome.ts).
  const uncertain = classifyPublishAttempt(result) !== 'not_created';
  const platformError = uncertain ? { ...categorized, code: PUBLISH_OUTCOME_UNCERTAIN } : categorized;
  const errorDetail = uncertain
    ? `${PUBLISH_OUTCOME_UNCERTAIN_MESSAGE} Adapter said: ${categorizedDetail}`
    : categorizedDetail;

  // Code and message already land in this one write (it throws on error); the separate, unread
  // mirror of the same two columns is removed (unread-error census).
  // Unpinned BY DESIGN (05, CLASS-2): this is the platform's own answer after OUR call started, and
  // at this moment the row is either publishing + PUBLISH_CALL_STARTED (refused `call_in_flight` by
  // the claim) or failed + PUBLISH_OUTCOME_UNCERTAIN, the sweeper's relabel (refused
  // `outcome_uncertain`). Neither is claimable, so no other execution can hold it. If either code is
  // ever made claimable, this write becomes a D5 instance and must be pinned.
  await updateScheduledPostOnFailure(scheduled_post_id, errorDetail, undefined, platformError.code);
  attempt.platformCallInFlight = false;

  emitCreatorEvent({
    event: CREATOR_EVENTS.ATTACHMENT_PUBLISH_FAILURE,
    severity: 'critical',
    scheduledPostId: scheduled_post_id,
    campaignId: scheduledPost.campaign_id,
    creatorFormat: String(scheduledPost.content_type ?? ''),
    metadata: { error_code: platformError.code, error_message: errorDetail, platform: scheduledPost.platform },
  });
  void recordPublishFailure({
    scheduledPostId: scheduled_post_id,
    errorCode: platformError.code,
    errorMessage: errorDetail,
    attemptCount: 1,
  });
  recordAuditEntry({
    action: 'publish_failed',
    actorUserId: user_id,
    actorKind: 'worker',
    source: 'worker',
    scheduledPostId: scheduled_post_id,
    campaignId: scheduledPost.campaign_id,
    metadata: { error_code: platformError.code, error_message: errorDetail },
  });

  return {
    status: 'FAILED',
    message: errorDetail,
    timestamp,
  };
}
