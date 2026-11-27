import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import { withIdempotency } from '../../../backend/middleware/withIdempotency';
import { NextApiRequest, NextApiResponse } from 'next';
import { getSupabaseUserFromRequest } from '../../../backend/services/supabaseAuthService';
import { isSuperAdmin } from '../../../backend/services/rbacService';
import { getScheduledPost } from '../../../backend/db/queries';
import { updatePostPublishStatus } from '../../../backend/db/scheduledPostsStore';
import { publishNow } from '../../../backend/services/publishNowService';
import { authorizePostPublish } from '../../../lib/campaign/publishAuthorization';
import { supabase } from '../../../backend/db/supabaseClient';
import { resolvePostSocialAccount } from '../../../backend/services/postSocialAccountResolver';
import { resolveEngagementCapability } from '../../../backend/services/engagementCapabilityMap';
import { logAuditEvent } from '../../../backend/services/auditLoggingService';
import {
  validatePublishReadiness,
  assertMediaAccessible,
} from '../../../backend/services/publishReadinessValidator';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { user, error: authError } = await getSupabaseUserFromRequest(req);
  if (authError || !user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { post_id, dry_run } = req.body || {};
  if (!post_id) {
    return res.status(400).json({ error: 'post_id is required' });
  }

  try {
    const post = await getScheduledPost(post_id);
    if (!post) {
      return res.status(404).json({ error: 'Scheduled post not found' });
    }

    // ── WSF-ORD-006 — ownership FIRST, before any side effect ───────────────
    //
    // This check (post owner OR super-admin) used to sit below the capability,
    // readiness and media-accessibility gates. Everything above it was
    // therefore reachable by ANY authenticated user for ANY post id:
    //
    //   - three rejection paths called logAuditEvent, inserting audit rows
    //     stamped companyId: post.user_id — i.e. a non-owner could write audit
    //     rows attributed to the post's owner (auditLoggingService.ts:117);
    //   - assertMediaAccessible issued outbound safeFetch probes against
    //     another tenant's media URLs (publishReadinessValidator.ts:311),
    //     turning the route into a request-forwarding primitive driven by data
    //     the caller does not own;
    //   - the 400 bodies disclosed the post's platform and rejection reason.
    //
    // Nothing above needs the ownership answer, so the check simply moves up.
    // The R6-B authorization below still runs AFTER ownership, exactly as its
    // own comment requires.
    const superAdmin = await isSuperAdmin(user.id);
    if (!superAdmin && post.user_id !== user.id) {
      return res.status(403).json({ error: 'Forbidden: you do not own this post' });
    }
    // WSF-ORD-006 — the publish attempt, and ONLY the publish attempt, is
    // what may mark this post FAILED. Its failure handler used to be the
    // handler-wide catch{}, which also covered the scheduled-post lookup and
    // the ownership check above it — so an exception raised before ownership
    // was settled could stamp status=FAILED onto a post the caller does not
    // own, keyed by nothing but the request body. Scoping the handler to the
    // region below the ownership check makes that structurally impossible
    // while preserving the behaviour for every error that can occur inside
    // it (the 500 body is unchanged).
    try {
      // NB: creator asset re-resolution + media-snapshot refresh now happens inside
      // publishNow() (the shared async-worker path), so it covers this sync publish-now
      // call AND the cron/queue workers from one place — no duplication here.

      const capability = resolveEngagementCapability(post.platform, 'post_create');
      if (capability.status !== 'api_verified') {
        void logAuditEvent({
          operation: 'INSERT',
          table: 'social_publish_rejected',
          companyId: post.user_id ?? 'unknown',
          userId: user.id,
          success: false,
          errorMessage: capability.reason ?? 'Unsupported action',
          metadata: {
            platform: post.platform,
            action: 'post_create',
            code: 'ACTION_NOT_SUPPORTED',
            post_id,
          },
        }).catch(() => {});
        return res.status(400).json({
          error: capability.reason ?? `Publishing is not supported on ${post.platform}.`,
          code: 'ACTION_NOT_SUPPORTED',
          platform: post.platform,
          action: 'post_create',
        });
      }

      // Hard validation: platform × content-capability compatibility. Runs
      // before account resolution so we never trigger a refresh / DB write on
      // a publish that will be rejected (e.g. Instagram + text-only post).
      // Centralized publish-readiness gate (Round-3 item 1+7). Composes the
      // registry validator + adapter-reality enforcement (LinkedIn/X media
      // strip, Threads no-path, TikTok finalize guard) + canonical state —
      // no duplicate validation logic. Mode-gated via PUBLISH_GUARD_MODE.
      // skipSchedulingReadiness: this is a manual publish-now, so we gate on
      // capability/adapter-reality/media, not on canonical scheduling state.
      const readiness = validatePublishReadiness({
        platform: post.platform,
        contentSignals: { contentType: post.content_type },
        hasText: !!(post.content && post.content.trim().length > 0),
        mediaUrls: post.media_urls ?? [],
        skipSchedulingReadiness: true,
      });
      if (readiness.ok === false) {
        void logAuditEvent({
          operation: 'INSERT',
          table: 'social_publish_rejected',
          companyId: post.user_id ?? 'unknown',
          userId: user.id,
          success: false,
          errorMessage: readiness.message,
          metadata: {
            platform: (readiness.context?.platform as string) ?? post.platform,
            code: readiness.code,
            post_id,
          },
        }).catch(() => {});
        // Preserve the existing 400 response shape (error/code/platform);
        // `capability` retained for back-compat when present in context.
        return res.status(400).json({
          error: readiness.message,
          code: readiness.code,
          platform: (readiness.context?.platform as string) ?? post.platform,
          capability: (readiness.context?.capability as string) ?? null,
        });
      }
      // Non-fatal warnings (e.g. TIKTOK_FINALIZE_UNCONFIRMED) surfaced
      // separately — already throttle-logged inside the validator.
      const publishWarnings = readiness.warnings.map((w) => ({ code: w.code, message: w.message }));

      // Asset accessibility — catch expired signed URLs before the adapter
      // (flag-gated; default on). Best-effort; only a confirmed dead asset blocks.
      if (
        String(process.env.PUBLISH_MEDIA_ACCESSIBILITY_CHECK ?? '1') !== '0' &&
        Array.isArray(post.media_urls) && post.media_urls.length > 0
      ) {
        const dead = await assertMediaAccessible(post.media_urls);
        if (dead) {
          void logAuditEvent({
            operation: 'INSERT', table: 'social_publish_rejected',
            companyId: post.user_id ?? 'unknown', userId: user.id, success: false,
            errorMessage: dead.message,
            metadata: { code: dead.code, post_id, platform: post.platform },
          }).catch(() => {});
          return res.status(400).json({ error: dead.message, code: dead.code, platform: post.platform });
        }
      }

      // ── R6-B — publish authorization, converged with the scheduled path ─────
      //
      // Ownership (above) answers "is this your post". This answers "may this
      // post be published at all" — the question the canonical queue path has
      // always asked and this route never did. Before R6-B it validated
      // capability and media but read neither `status` nor `campaign_id`, so a
      // campaign post could be published straight past the release decision the
      // CMO made in the planner (P1/B1).
      //
      // The predicate is REUSED, not reproduced: authorizePostPublish already
      // encodes the campaign-linked vs standalone split — a post with no
      // campaign_id skips the campaign gate by design, so standalone publishing
      // keeps working (PromotionWorkspace and the multi-platform scheduler both
      // stage `status='scheduled'`, `campaign_id=null` rows, which stay
      // authorized). `failed` remains releasable so manual retry still works.
      //
      // ORDER: after ownership, so a non-owner still gets the plain 403 and
      // learns nothing about campaign or release state; and before the
      // social-account patch below, so a denied request performs no write.
      //
      // Idempotency precedes authorization, exactly as it does in
      // publishProcessor (its Step-2 platform_post_id short-circuit runs before
      // Step-3 authorization): an already-published single-row post keeps its
      // existing idempotent 200 rather than being re-judged by a release gate it
      // has legitimately moved past. Thread roots are excluded from that skip —
      // publishNow's own short-circuit exempts them too, because a published
      // root may still have unpublished children.
      const alreadyPublishedSingleRow =
        typeof post.platform_post_id === 'string' &&
        post.platform_post_id.trim().length > 0 &&
        post.is_thread_start !== true;

      if (!alreadyPublishedSingleRow) {
        // Same lookup semantics as publishProcessor.ts: a missing or unreadable
        // campaign leaves the status null ⇒ not active ⇒ denied. Fail closed.
        let campaignStatus: string | null = null;
        if (post.campaign_id) {
          const { data: campaignRow, error: campaignError } = await supabase
            .from('campaigns')
            .select('status')
            .eq('id', post.campaign_id)
            .single();
          campaignStatus =
            campaignError || !campaignRow ? null : ((campaignRow as { status?: string }).status ?? null);
        }

        const authorization = authorizePostPublish({
          campaign_id: post.campaign_id,
          campaign_status: campaignStatus,
          post_status: (post as { status?: string | null }).status ?? null,
          // Handled by the short-circuit above; passing it here would
          // double-report the same condition (mirrors publishProcessor).
          platform_post_id: null,
          is_thread_start: post.is_thread_start === true,
          has_content: Boolean(post.content && String(post.content).trim().length > 0),
        });

        if (!authorization.authorized) {
          void logAuditEvent({
            operation: 'INSERT',
            table: 'social_publish_rejected',
            companyId: post.user_id ?? 'unknown',
            userId: user.id,
            success: false,
            errorMessage: authorization.reason,
            metadata: {
              platform: post.platform,
              code: authorization.code,
              post_id,
              campaign_id: post.campaign_id ?? null,
            },
          }).catch(() => {});
          return res.status(409).json({
            error: authorization.reason,
            code: authorization.code,
          });
        }
      }

      // Resolve social_account_id when the post carries none. CROSS-TENANT FIX (BLOCKING): this used to take
      // "the user's active account for the platform" in ANY company, so company A's post could be published
      // through company B's account. The shared resolver takes it from the post's CAMPAIGN company only (a
      // standalone post: only when the user's matching accounts are all in one company).
      let socialAccountId: string | null = post.social_account_id || null;
      if (!socialAccountId) {
        const platformNorm = post.platform === 'x' ? 'twitter' : post.platform;
        const resolved = await resolvePostSocialAccount({
          userId: post.user_id,
          platforms: [post.platform, platformNorm],
          campaignId: post.campaign_id ?? null,
        });
        if (!resolved.ok) {
          return res.status(resolved.retryable ? 503 : 422).json({ error: resolved.message, code: resolved.code });
        }
        socialAccountId = resolved.socialAccountId;
      }

      // Patch the post row with the resolved account so publishNow and future jobs use it
      if (!post.social_account_id) {
        // publishNow and later jobs read the account from the row: publishing with it unpersisted would
        // fail later for the wrong reason. Refused here instead (unread-error census).
        const { error: patchError } = await supabase
          .from('scheduled_posts')
          .update({ social_account_id: socialAccountId })
          .eq('id', post.id);
        if (patchError) {
          console.error('[social/publish] resolved account not saved to the post; not publishing', { post_id: post.id, error: patchError.message });
          return res.status(500).json({ error: 'Could not prepare the post for publishing. Please try again.' });
        }
      }

      if (dry_run) {
        return res.status(200).json({
          status: 'DRY_RUN',
          platform: post.platform,
          social_account_id: socialAccountId,
          payload_preview: {
            platform: post.platform,
            content: post.content?.slice(0, 200),
            scheduled_time: post.scheduled_for,
          },
          timestamp: new Date().toISOString(),
        });
      }

      // An explicit publish-now SUPERSEDES the post's queued publish job
      // (ruling 2026-11-18): "Post Now" stages its row with a delayed job, and
      // a job left behind would publish a post this request reports as failed,
      // or duplicate it. publishNow retires it after taking the post-level
      // claim and before the platform call; this route is the only caller
      // that asks (never the cron or the queue worker).
      const result = await publishNow({
        scheduled_post_id: post.id,
        social_account_id: socialAccountId,
        user_id: post.user_id,
        supersede_queued_jobs: true,
      });

      // A suppressed result means the post's status belongs to someone else —
      // another execution holds the publish claim, or the post's uncertain
      // outcome awaits reconciliation: writing 'failed' would overwrite a live
      // 'publishing' row, a 'published' one, or the uncertain record, so
      // nothing is written.
      if (!result.suppressed) {
        // CLASS-2 D8: a mirror of what publishNow wrote, so it lands only on that status - once
        // `failed` the post is claimable and another execution may hold it already. D5 + D8 are only
        // correct TOGETHER (05): a superseded publishNow writes nothing and is skipped here
        // (`suppressed`); the pin also stops this mirror making the write D5 refused.
        const mirrored = await updatePostPublishStatus({
          post_id: post.id,
          status: result.status,
          external_post_id: result.external_post_id,
          last_error: result.status === 'PUBLISHED' ? undefined : result.message,
          expectedFromStatus: result.status.toLowerCase(),
        });
        if (!mirrored) console.warn('[social/publish] status mirror not written: another execution owns the post now', { post_id: post.id, status: result.status });
      }

      // The queued job could not be retired, so nothing was published (and the
      // row was taken out of every publisher's reach). Not a 200: the client
      // must show it as not posted.
      // (A literal, not the imported constant: suites that stub publishNowService
      // with only `publishNow` would otherwise compare against undefined.)
      // TPIG (Phase B, WS-C): publishNow refused before any claim or provider call because the provider agreement is
      // not in force (enforce mode only). The central route answer: 403 REQUIRED / 503 UNREADABLE.
      if (result.code === 'TPIG_AGREEMENT_REQUIRED' || result.code === 'TPIG_AGREEMENT_UNREADABLE') {
        const unreadable = result.code === 'TPIG_AGREEMENT_UNREADABLE';
        return res.status(unreadable ? 503 : 403).json({
          error: unreadable ? 'INTEGRATION_AGREEMENT_UNREADABLE' : 'INTEGRATION_AGREEMENT_REQUIRED',
          status: result.status,
          message: result.message,
          platform: post.platform,
          timestamp: result.timestamp,
        });
      }

      if (result.code === 'PRIOR_JOB_CANCEL_FAILED') {
        return res.status(503).json({
          status: result.status,
          code: result.code,
          error: result.message,
          message: result.message,
          platform: post.platform,
          post_fenced: result.post_fenced === true,
          retryable: true,
          timestamp: result.timestamp,
        });
      }

      // The post itself is unsafe to publish until reconciled — distinct from
      // "another operation holds it" (which stays a 200 FAILED, as before).
      if (result.refusal === 'outcome_uncertain') {
        return res.status(409).json({
          status: result.status,
          code: 'PUBLISH_OUTCOME_UNCERTAIN',
          requires: 'reconciliation',
          platform: post.platform,
          message: result.message,
          timestamp: result.timestamp,
        });
      }

      return res.status(200).json({
        ...(result.refusal ? { refusal: result.refusal } : {}),
        status: result.status,
        platform: post.platform,
        external_post_id: result.external_post_id,
        post_url: result.post_url,
        message: result.message,
        timestamp: result.timestamp,
        // additive — non-fatal publish-readiness warnings (back-compat safe)
        ...(publishWarnings.length > 0 ? { warnings: publishWarnings } : {}),
      });
    } catch (error: any) {
      console.error('[publish] error:', error);
      try {
        // Only over the status this request READ (publishNow restores it when nothing was sent):
        // an uncertain outcome, or another execution's claim, is not this request's to overwrite.
        await updatePostPublishStatus({
          post_id,
          status: 'FAILED',
          last_error: error?.message || 'Publish failed',
          ...(post.status ? { expectedFromStatus: String(post.status) } : {}),
        }).then((moved) => {
          if (!moved) console.warn('[social/publish] failure not written: the post is no longer in the status this request read', { post_id });
        });
      } catch (_) {}
      return res.status(500).json({
        error: error?.message || 'Failed to publish scheduled post',
      });
    }
  } catch (error: any) {
    // Only the scheduled-post lookup and the ownership check can reach here,
    // and at that point the caller is not yet known to own `post_id` — so this
    // handler reports the failure and writes nothing.
    console.error('[publish] error:', error);
    return res.status(500).json({ error: error?.message || 'Failed to publish scheduled post' });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(withIdempotency(handler, { scope: 'social-publish' }), { route: '/api/social/publish' });
