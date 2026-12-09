/**
 * Platform Adapter
 * 
 * Main adapter that routes publish requests to platform-specific implementations.
 * Handles token retrieval, refresh, and error handling.
 * 
 * Platform-specific adapters:
 * - LinkedIn: backend/adapters/linkedinAdapter.ts ✅
 * - X (Twitter): backend/adapters/xAdapter.ts ✅
 * - Instagram: backend/adapters/instagramAdapter.ts ✅
 * - Facebook: backend/adapters/facebookAdapter.ts ✅
 * - YouTube: backend/adapters/youtubeAdapter.ts ✅
 * - TikTok: backend/adapters/tiktokAdapter.ts ✅
 * - Spotify: backend/adapters/spotifyAdapter.ts ✅
 * - Star Maker: backend/adapters/starmakerAdapter.ts (API not available)
 * - Suno: backend/adapters/sunoAdapter.ts (API not available)
 * - Pinterest: backend/adapters/pinterestAdapter.ts ✅
 */

import { supabase } from '../db/supabaseClient';
import { getToken, isTokenExpiringSoon, markSocialAccountNeedsReauth } from '../auth/tokenStore';
import { refreshPlatformToken, refreshTwitterTokenIfNeeded } from '../auth/tokenRefresh';
import { getScheduledPost, getSocialAccount } from '../db/queries';
import { resolveCertFakePublisher } from './certFakePublisher';
import { publishToLinkedIn } from './linkedinAdapter';
import { publishToX } from './xAdapter';
import { publishToInstagram } from './instagramAdapter';
import { publishToFacebook } from './facebookAdapter';
import { publishToYouTube } from './youtubeAdapter';
import { publishToTikTok } from './tiktokAdapter';
import { publishToSpotify } from './spotifyAdapter';
import { publishToStarMaker } from './starmakerAdapter';
import { publishToSuno } from './sunoAdapter';
import { publishToPinterest } from './pinterestAdapter';
import { validatePlatformContentCompatibility } from '../services/platformContentValidator';
import { getPlatformCapability } from '../../lib/shared/social/platformCapabilities';
import { logger } from '../services/logger';
import { CAPABILITY_LOG_EVENTS, type CapabilityLogPayload } from '../../lib/shared/social/capabilityEvents';
import type { PublishResult } from './platformAdapterTypes';
export type { PublishResult } from './platformAdapterTypes';
import { PlatformOAuthConfigUnreadableError } from '../services/platformOauthConfigService';

/** The account's refresh state is unknown (not a rejection): publish defers, never parks (G pass a round 2 NB-3). */
class PublishTemporarilyUnavailableError extends Error {
  constructor(platform: string) {
    super(`${platform} credentials temporarily unavailable`);
    this.name = 'PublishTemporarilyUnavailableError';
  }
}

const GENERIC_POST_TYPES = new Set(['post', 'feed_post']);
const VIDEO_URL = /\.(mp4|mov|avi|webm)(\?|#|$)/i;

/** Formats no adapter can publish natively (G-04). */
const UNPUBLISHABLE_FORMATS: Record<string, string> = {
  story: 'Stories cannot be published automatically yet; it would have gone out as a permanent post. Change the format to an image, video or text post.',
  poll: 'Polls cannot be published automatically yet; it would have gone out as plain text without its options. Change the format to a text post.',
};

export function unpublishableFormatRefusal(contentType: unknown): PublishResult | null {
  const t = String(contentType ?? '').trim().toLowerCase();
  const message = UNPUBLISHABLE_FORMATS[t];
  if (!message) return null;
  return {
    success: false,
    error: { code: 'FORMAT_NOT_PUBLISHABLE', message, retryable: false, delivery: 'not_sent' },
  };
}

/**
 * PUB-RDY-1 (2026-12-08): BOLT / structured plans store an Instagram image post as
 * content_type 'feed_post' (or 'post'), which maps to the 'text' capability, and
 * Instagram cannot publish text, so every such post was refused before sending.
 * ONLY when the platform does not support text-only posts, the type is a generic
 * post, and there is exactly ONE media file, the capability is taken from that file
 * (video by extension, otherwise image). Every row that passed before is unchanged;
 * only rows that were refused for this reason can now pass.
 */
export function publishContentTypeFor(platform: unknown, contentType: unknown, mediaUrls: unknown): string | null | undefined {
  const raw = contentType as string | null | undefined;
  const t = String(contentType ?? '').trim().toLowerCase();
  if (!GENERIC_POST_TYPES.has(t)) return raw;
  const media = Array.isArray(mediaUrls) ? mediaUrls.filter((u) => typeof u === 'string' && u.trim() !== '') : [];
  if (media.length !== 1) return raw;
  const cfg = getPlatformCapability(String(platform ?? ''));
  if (!cfg || cfg.supportedContent.includes('text')) return raw;
  return VIDEO_URL.test(media[0] as string) ? 'video' : 'image';
}

/**
 * Publish a scheduled post to its platform
 *
 * Flow:
 * 1. Fetch scheduled_post and social_account from DB
 * 2. Decrypt and retrieve OAuth token
 * 3. Refresh token if expired/expiring soon
 * 4. Call platform-specific adapter
 * 5. On success: update scheduled_posts with platform_post_id and status='published'
 * 6. On failure: update status and return error for retry logic
 *
 * @param scheduledPostId - UUID of scheduled_posts record
 * @param socialAccountId - UUID of social_accounts record
 * @param options - Optional publish hints. Phase 1B.2.2 adds
 *                  `replyToPlatformPostId`: when set, instructs platforms with
 *                  native reply chains (Twitter/X via in_reply_to_tweet_id) to
 *                  thread the post as a reply to the given platform_post_id.
 *                  Adapters without native reply chains (LinkedIn / Instagram /
 *                  Facebook / others) ignore this option and publish standalone.
 */
export type PublishToPlatformOptions = {
  replyToPlatformPostId?: string;
};

export async function publishToPlatform(
  scheduledPostId: string,
  socialAccountId: string,
  options?: PublishToPlatformOptions
): Promise<PublishResult> {
  console.log(`🚀 Publishing post ${scheduledPostId} via account ${socialAccountId}`);

  // Set immediately before control passes to a platform adapter. A throw that
  // lands in the catch below before then provably sent nothing; one after it
  // may have escaped an adapter after its create-post request went out.
  let dispatched = false;
  try {
    // Step 1: Fetch scheduled post
    const scheduledPost = await getScheduledPost(scheduledPostId);
    if (!scheduledPost) {
      throw new Error(`Scheduled post ${scheduledPostId} not found`);
    }

    // Step 1.5: Authoritative capability validation (Round-2 Phase 2). This
    // is the lowest-shared layer — every publish path (queue worker,
    // publishNow, API, scheduled jobs) routes through publishToPlatform, so
    // wiring the check here guarantees no caller can bypass it.
    // G-04 (2026-12-08): no adapter publishes a STORY or a POLL. The capability map
    // turned a story into a permanent feed post / Reel and a poll into a plain text
    // post (its options dropped), silently. Refused explicitly, before anything is sent.
    const formatRefusal = unpublishableFormatRefusal(scheduledPost.content_type);
    if (formatRefusal) return formatRefusal;

    const compatibility = validatePlatformContentCompatibility({
      platform: scheduledPost.platform,
      contentSignals: { contentType: publishContentTypeFor(scheduledPost.platform, scheduledPost.content_type, scheduledPost.media_urls) },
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
        surface: 'publishToPlatform',
        publishSource: 'adapter',
        platform: failure.platform ?? scheduledPost.platform,
        resolvedCapability: failure.capability,
        contentType: scheduledPost.content_type,
        code: failure.code,
        scheduledPostId,
      };
      logger.warn(eventName, payload);
      return {
        success: false,
        error: {
          code: failure.code,
          message: failure.message,
          retryable: false,
          delivery: 'not_sent',
        },
      };
    }

    // Closure-014 (G): certification-only fake provider. Consulted BEFORE the
    // social account, token read/decrypt and OAuth refresh, so while it is
    // active no real adapter or refresh can run. Inert unless
    // CERT_FAKE_PUBLISHER=1; throws (→ 'not_sent' below) if that flag is set in
    // an environment that is not provably certification-only.
    const certFake = resolveCertFakePublisher();
    if (certFake) {
      dispatched = true;
      return await certFake.publish(scheduledPost);
    }

    // Step 2: Fetch social account
    const socialAccount = await getSocialAccount(socialAccountId);
    if (!socialAccount) {
      throw new Error(
        `Social account not found (id: ${socialAccountId}). ` +
        `Please reconnect your account in Settings → Social Accounts.`
      );
    }

    // Step 3: Get and validate token
    let token = await getToken(socialAccountId);
    if (!token) {
      throw new Error(
        `Your ${socialAccount.platform} account token is missing or could not be decrypted. ` +
        `Please reconnect your ${socialAccount.platform} account in Settings → Social Accounts.`
      );
    }

    const platform = socialAccount.platform.toLowerCase();

    // Step 4: Refresh token if needed
    if (platform === 'x' || platform === 'twitter') {
      const refreshResult = await refreshTwitterTokenIfNeeded({
        account_id: socialAccountId,
        access_token: token.access_token,
        refresh_token: token.refresh_token ?? null,
        token_expires_at: token.expires_at ?? null,
      });

      // G pass (a) round 2 NB-3: a refresh_failed that proves nothing about the credential (in-lock re-read failed,
      // rotated-token storage unverified) is NOT parked: the post fails as temporarily unavailable and retries.
      if (refreshResult.status === 'refresh_failed' && refreshResult.parkable === false) {
        throw new PublishTemporarilyUnavailableError(socialAccount.platform);
      }
      if (refreshResult.status === 'requires_reconnect' || refreshResult.status === 'refresh_failed') {
        // The credential is proven unrecoverable: refresh was attempted and the
        // provider refused. Park the connection so the rest of the product stops
        // treating it as healthy — see the note at the sibling site below.
        await markSocialAccountNeedsReauth(
          socialAccountId,
          `${socialAccount.platform} publish: refresh ${refreshResult.status}`,
        );
        throw new Error(
          `Your ${socialAccount.platform} session has expired. ` +
          `Please reconnect your account in Settings â†’ Social Accounts.`
        );
      }

      if (refreshResult.access_token) {
        token = {
          ...token,
          access_token: refreshResult.access_token,
          refresh_token: refreshResult.refresh_token ?? token.refresh_token,
          expires_at: refreshResult.token_expires_at ?? token.expires_at,
        };
      }
    } else if (isTokenExpiringSoon(token, 5)) {
      console.log(`🔄 Token expiring soon, refreshing...`);
      const refreshedToken = await refreshPlatformToken(socialAccount.platform, socialAccountId, token);
      if (!refreshedToken) {
        // Refresh was ATTEMPTED and could not produce a credential — either the
        // provider rejected it or no refresh token exists (LinkedIn issues a
        // 60-day access token and no refresh token unless the app is approved
        // for programmatic refresh). Either way this connection cannot publish
        // again until a human reconnects it.
        //
        // Park it, exactly as ingestion does on the same evidence. Without this
        // `is_active` stays true, so platform health keeps reporting the account
        // as connected, every later campaign keeps allocating slots to it, and
        // each one fails the same way — the failure being visible only inside an
        // individual post's error_message. Reusing the existing primitive means
        // the UI already renders it as "Not connected" and a reconnect clears it.
        //
        // Platform-agnostic on purpose: this is the shared publish path for every
        // registered platform, not a LinkedIn branch.
        await markSocialAccountNeedsReauth(
          socialAccountId,
          `${socialAccount.platform} publish: token refresh unavailable`,
        );
        throw new Error(
          `Your ${socialAccount.platform} session has expired. ` +
          `Please reconnect your account in Settings → Social Accounts.`
        );
      }
      token = refreshedToken;
    }

    // Step 5: Route to platform-specific adapter
    let result: PublishResult;

    dispatched = true;
    switch (platform) {
      case 'linkedin':
        result = await publishToLinkedIn(scheduledPost, socialAccount, token);
        break;
      case 'twitter':
      case 'x':
        result = await publishToX(scheduledPost, socialAccount, token, {
          replyToPlatformPostId: options?.replyToPlatformPostId,
        });
        break;
      case 'instagram':
        result = await publishToInstagram(scheduledPost, socialAccount, token);
        break;
      case 'facebook':
        result = await publishToFacebook(scheduledPost, socialAccount, token);
        break;
      case 'youtube':
        result = await publishToYouTube(scheduledPost, socialAccount, token);
        break;
      case 'tiktok':
        result = await publishToTikTok(scheduledPost, socialAccount, token);
        break;
      case 'spotify':
        result = await publishToSpotify(scheduledPost, socialAccount, token);
        break;
      case 'starmaker':
      case 'star_maker':
        result = await publishToStarMaker(scheduledPost, socialAccount, token);
        break;
      case 'suno':
        result = await publishToSuno(scheduledPost, socialAccount, token);
        break;
      case 'pinterest':
        result = await publishToPinterest(scheduledPost, socialAccount, token);
        break;
      default:
        // G-08 (2026-12-08): no adapter exists for this platform (e.g. reddit, threads), so
        // NOTHING was sent. Throwing here after `dispatched = true` reported it as an
        // ambiguous outcome and parked the post as "outcome uncertain". It is a definite,
        // non-retryable refusal with not_sent evidence.
        dispatched = false;
        return {
          success: false,
          error: {
            code: 'PLATFORM_PUBLISH_UNSUPPORTED',
            message: `Publishing to ${platform} is not supported.`,
            retryable: false,
            delivery: 'not_sent',
          },
        };
    }

    return result;
  } catch (error: any) {
    // G pass (a) round 2 B-1: the app's OAuth config could not be read (or the refresh state is unknown). Nothing
    // was sent and the account was NOT parked: an honest, retryable "temporarily unavailable", never "session expired".
    // Round 3 N3: only while nothing was dispatched (these errors are raised before the adapter call; the guard makes
    // that explicit so a later throw can never be mislabelled not_sent).
    if (!dispatched && (error instanceof PlatformOAuthConfigUnreadableError || error instanceof PublishTemporarilyUnavailableError)) {
      console.error('❌ Publish deferred: credentials temporarily unavailable', error.name);
      return {
        success: false,
        error: {
          code: 'CREDENTIALS_TEMPORARILY_UNAVAILABLE',
          message: 'Publishing is temporarily unavailable: the connection could not be checked right now. Nothing was sent; it will be retried.',
          retryable: true,
          delivery: 'not_sent' as const,
        },
      };
    }
    console.error(`❌ Publish error:`, error.message);
    return {
      success: false,
      error: {
        code: 'PUBLISH_ERROR',
        message: error.message,
        retryable: true, // Most errors are retryable
        ...(dispatched ? {} : { delivery: 'not_sent' as const }),
      },
    };
  }
}

// Token refresh is now handled by refreshPlatformToken() from '../auth/tokenRefresh'
