/**
 * Facebook Adapter
 * 
 * Publishes posts to Facebook Pages using the Facebook Graph API.
 * 
 * API Documentation: https://developers.facebook.com/docs/graph-api/reference/page/feed
 * 
 * Required OAuth Scopes:
 * - pages_manage_posts
 * - pages_read_engagement
 * - pages_show_list
 * 
 * To obtain credentials:
 * 1. Create Facebook app at https://developers.facebook.com/apps/
 * 2. Add "Facebook Login" product
 * 3. Get Page Access Token with pages_manage_posts permission
 * 4. Get Page ID (from Page Settings > About)
 * 
 * Environment Variables:
 * - FACEBOOK_APP_ID
 * - FACEBOOK_APP_SECRET
 * - USE_MOCK_PLATFORMS=true (for testing)
 */

import axios from 'axios';
import { isMetaAuthErrorBody } from '../auth/metaLongLivedToken';
import type { PublishResult } from './platformAdapterTypes';
// Reuse the EXISTING pipeline error vocabulary (P3-A); no new media codes.
import { PipelineErrorCode } from '../../lib/shared/pipelineErrorCodes';
import { formatContentForPlatform } from '../utils/contentFormatter';
import { config } from '@/config';

/** Single Graph version for this adapter — see metaGraphApiVersionConsistency.test.ts. */
const GRAPH_BASE = 'https://graph.facebook.com/v22.0';

interface ScheduledPost {
  id: string;
  platform: string;
  content: string;
  title?: string;
  hashtags?: string[];
  media_urls?: string[];
  scheduled_for: string;
}

interface SocialAccount {
  id: string;
  platform: string;
  /**
   * The Facebook USER id for every row the OAuth callback writes
   * (`profile.id` from `GET /me`). It is NOT a Page id and must never be used
   * as one. Rows written by the `meta_oauth_apply` database function carry a
   * Page id here instead, which is why the live-lookup fallback below still
   * exists — but it is never assumed.
   */
  platform_user_id: string;
  username?: string;
  /** Persisted Page target — `social_accounts.linked_page_id`. */
  linked_page_id?: string | null;
  /**
   * `social_accounts.page_access_token`: the encrypted Page token, stored by
   * the OAuth callback in the same write as `linked_page_id`. This adapter
   * never decrypts it — its presence is the proof that the Page token for
   * THIS connection was obtained and stored, and the decrypted value reaches
   * the adapter as `token.access_token` via `getToken()`. A `linked_page_id`
   * without it is an unverified Page id and is refused.
   */
  page_access_token?: string | null;
}

interface Token {
  access_token: string;
  token_type?: string;
}

interface FacebookPage {
  id?: unknown;
  name?: unknown;
  access_token?: unknown;
}

type PageTarget =
  | { ok: true; pageId: string; pageAccessToken: string; pageName: string | null }
  | { ok: false; error: NonNullable<PublishResult['error']> };

/**
 * Resolve the Page, and the PAGE access token, to publish with.
 *
 * WHY THIS IS NEEDED
 * ------------------
 * Publishing to `/{page-id}/feed` requires a Page access token. This adapter
 * used `token.access_token` — the token stored by the Facebook OAuth callback,
 * which is a USER token — and used `account.platform_user_id` as the Page id,
 * although the callback stores `profile.id` from `GET /me`, i.e. the Facebook
 * USER id (pages/api/auth/facebook/callback.ts). So every publish addressed a
 * user node with a user token, which Graph has not accepted for feed
 * publishing since publish_actions was withdrawn.
 *
 * The correct flow already exists in this repo and is what the OAuth scopes are
 * requested for: `pages_show_list` + `pages_manage_posts` (see
 * pages/api/auth/facebook/index.ts, whose comment names /me/accounts), and
 * metaDerivedAccountsService already reads pages — with their per-Page
 * `access_token` — from `GET /v22.0/me/accounts?fields=id,name,access_token`.
 * The same call and the same field set are used here; nothing new is invented.
 *
 * Selection is by EXACT id match, and no match is an explicit failure. Guessing
 * a Page for the operator would publish to a destination nobody chose, which is
 * precisely the silent-wrong-target outcome this adapter must not have.
 *
 * HTTP failures are deliberately allowed to throw: the caller's existing error
 * ladder already classifies 401 / 403 / 429 / 400 from Graph, and duplicating
 * that here would let the two drift apart.
 *
 * TWO SOURCES, IN ORDER, AND ONLY ONE OF THEM DECIDES
 * ---------------------------------------------------
 * 1. THE PERSISTED TARGET (`linked_page_id` + `page_access_token`). This is the
 *    source of truth for every connection made since the OAuth callback started
 *    resolving Pages. It is tenant-safe by construction: both values were
 *    written onto THIS row, in one write, from the `/me/accounts` response of
 *    THIS connection's own user token. A Page id that merely exists somewhere
 *    else — another company, another connection — can never satisfy it, because
 *    the Page token that must accompany it was never stored here.
 *
 * 2. THE LIVE LOOKUP, only when no Page is persisted. It covers rows written by
 *    the `meta_oauth_apply` database function, whose facebook rows carry the
 *    PAGE id in `platform_user_id` and no `linked_page_id`. It is equally
 *    tenant-safe: the Page list is whatever THIS connection's own token
 *    returns, so another tenant's Page is simply not in it.
 *
 * In neither path can a USER id become a Page id: the persisted path refuses a
 * `linked_page_id` equal to the row's own `platform_user_id`, and the live path
 * requires an exact match inside a Pages list, which a user node is not a
 * member of.
 */
async function resolvePageTarget(
  account: SocialAccount,
  token: Token,
): Promise<PageTarget> {
  const storedUserId = String(account.platform_user_id ?? '').trim();
  const persistedPageId = String(account.linked_page_id ?? '').trim();

  if (persistedPageId) {
    // NEVER CONFLATE. If the stored "Page" is the same node as the stored
    // account identity, something wrote a user id into the Page column and the
    // only safe answer is to refuse — publishing at a user node is exactly the
    // defect this adapter exists to stop.
    if (persistedPageId === storedUserId) {
      return {
        ok: false,
        error: {
          code: 'FACEBOOK_NO_PAGE_TARGET',
          message:
            `This Facebook connection has "${persistedPageId}" stored as its Page, but that is the same id as the ` +
            `connection's own Facebook account — a Facebook user is not a Page and cannot be published to. ` +
            `Reconnect the Facebook account so a real Page target is stored. Nothing was published.`,
          retryable: false,
        },
      };
    }

    const hasStoredPageCredential = String(account.page_access_token ?? '').trim().length > 0;
    const pageAccessToken = String(token.access_token ?? '').trim();
    if (!hasStoredPageCredential || !pageAccessToken) {
      return {
        ok: false,
        error: {
          code: 'FACEBOOK_NO_PAGE_TOKEN',
          message:
            `This Facebook connection names Page "${persistedPageId}" but has no Page access token stored for it, ` +
            `so the Page cannot be published to. A Page id on its own is not authorisation. Reconnect the Facebook ` +
            `account, approving pages_show_list and pages_manage_posts. Nothing was published.`,
          retryable: false,
        },
      };
    }

    return {
      ok: true,
      pageId: persistedPageId,
      pageAccessToken,
      pageName: null,
    };
  }

  const response = await axios.get(`${GRAPH_BASE}/me/accounts`, {
    params: {
      fields: 'id,name,access_token',
      access_token: token.access_token,
    },
  });

  const pages: FacebookPage[] = Array.isArray(response.data?.data) ? response.data.data : [];
  const storedId = storedUserId;
  const match = pages.find((page) => String(page.id ?? '') === storedId && storedId.length > 0);

  const describePages = () =>
    pages.length === 0
      ? 'this login administers no Facebook Pages'
      : `available Pages: ${pages.map((p) => `${String(p.name ?? 'unnamed')} (${String(p.id ?? '?')})`).join(', ')}`;

  if (!match && pages.length > 1) {
    // Several Pages, none of them bound to this connection. Picking one would
    // publish to a destination nobody selected, so the publish stops here and
    // says what has to happen instead.
    return {
      ok: false,
      error: {
        code: 'FACEBOOK_PAGE_SELECTION_REQUIRED',
        message:
          `This Facebook connection has no Page target stored, and the login administers ${pages.length} Pages — ` +
          `${describePages()}. A Page is NOT chosen automatically, because that would publish to a destination ` +
          `nobody selected. Reconnect the Facebook account and bind the Page you want to publish to. ` +
          `Nothing was published.`,
        retryable: false,
      },
    };
  }

  if (!match) {
    return {
      ok: false,
      error: {
        code: 'FACEBOOK_NO_PAGE_TARGET',
        message:
          `This Facebook connection is stored against "${storedId || '(none)'}", which is not one of the Pages ` +
          `this login can publish to — ${describePages()}. Facebook only allows publishing to a Page, using that ` +
          `Page's own access token. Reconnect the Facebook account, granting pages_show_list and ` +
          `pages_manage_posts, and select the Page you want to publish to. Nothing was published.`,
        retryable: false,
      },
    };
  }

  const pageAccessToken = typeof match.access_token === 'string' ? match.access_token.trim() : '';
  if (!pageAccessToken) {
    return {
      ok: false,
      error: {
        code: 'FACEBOOK_NO_PAGE_TOKEN',
        message:
          `Facebook returned Page "${String(match.name ?? storedId)}" without a Page access token, which means ` +
          `the connection is missing the pages_manage_posts / pages_show_list grant. Reconnect the Facebook ` +
          `account and approve those permissions. Nothing was published.`,
        retryable: false,
      },
    };
  }

  return {
    ok: true,
    pageId: storedId,
    pageAccessToken,
    pageName: typeof match.name === 'string' ? match.name : null,
  };
}

/**
 * Does this URL look like an image / a video?
 *
 * Terminated with `(\?|#|$)` rather than `$`, matching the established pattern
 * in backend/adapters/xMedia.ts. The previous `$`-anchored form matched nothing
 * on a signed or cache-busted URL (`…/a.jpg?token=…`), which is the normal shape
 * of media URLs here — and an unmatched URL fell through BOTH branches, so the
 * media was dropped and the post went out as text with success reported.
 */
const IMAGE_URL = /\.(jpg|jpeg|png|gif|webp)(\?|#|$)/i;
const VIDEO_URL = /\.(mp4|mov|avi|webm)(\?|#|$)/i;

/**
 * Upload photo to Facebook Page
 * Returns attachment ID that can be used in post
 */
async function uploadPhotoToFacebook(
  imageUrl: string,
  caption: string,
  pageId: string,
  token: Token
): Promise<string> {
  // Facebook Graph API allows posting photos directly with URL
  // But if we need to upload from local file, use /photos endpoint with multipart/form-data
  // For now, we'll use the feed endpoint with 'link' parameter or 'attached_media' for photos
  
  // If image URL is provided, we can use it directly in the feed post
  // Facebook will automatically fetch and display the image
  return imageUrl; // Return URL for use in post
}

/**
 * Upload video to Facebook Page
 * 
 * Facebook video upload requires:
 * 1. Initiate upload session
 * 2. Upload video in chunks (for large files)
 * 3. Wait for processing
 * 4. Create post with video
 */
async function uploadVideoToFacebook(
  videoUrl: string,
  description: string,
  pageId: string,
  token: Token
): Promise<string> {
  // For video URLs, Facebook can fetch and process them
  // For direct video upload, use /videos endpoint with multipart/form-data
  // For now, we'll use the video URL directly in the post
  return videoUrl;
}

/**
 * Publish post to Facebook Page
 */
export async function publishToFacebook(
  post: ScheduledPost,
  account: SocialAccount,
  token: Token
): Promise<PublishResult> {
  // Use mock mode if enabled
  if (config.USE_MOCK_PLATFORMS === true) {
    console.log('🧪 MOCK MODE: Simulating Facebook post');
    return {
      success: true,
      platform_post_id: `mock_facebook_${Date.now()}`,
      // Even the mock URL names the PAGE when one is bound — a mock that prints
      // a user node teaches the wrong model of where posts go.
      post_url: `https://www.facebook.com/${account.linked_page_id || account.platform_user_id}/posts/${Date.now()}`,
      published_at: new Date(),
    };
  }

  try {
    // Resolve the Page + its own access token BEFORE building anything. A
    // connection with no Page target cannot publish at all, and must say so
    // rather than posting at a user node with a user token.
    const target = await resolvePageTarget(account, token);
    if (target.ok === false) {
      console.warn('[facebook] no publishable Page target:', target.error.code);
      return { success: false, error: target.error };
    }

    const pageId = target.pageId;
    const apiUrl = `${GRAPH_BASE}/${pageId}/feed`;

    // Format content automatically for Facebook
    const formatted = formatContentForPlatform(post.content, 'facebook', {
      hashtags: post.hashtags,
      mediaUrls: post.media_urls,
    });

    // Log warnings
    if (formatted.warnings.length > 0) {
      console.warn('⚠️ Facebook content formatting warnings:', formatted.warnings);
    }

    // Build post message
    let message = formatted.text;

    // Add hashtags inline (Facebook supports them)
    if (formatted.hashtags.length > 0) {
      message += ' ' + formatted.hashtags.join(' ');
    }

    // Build payload. The PAGE token is what authorises a Page feed write —
    // the stored user token cannot.
    const payload: any = {
      message: message,
      access_token: target.pageAccessToken,
    };

    // Handle media.
    //
    // MEDIA PATH CLASSIFICATION (round-2 review). Each path below is labelled
    // with what it actually does, because "it published" and "it published what
    // was asked for" are different claims:
    //
    //   several media items  -> CORRECTLY UNSUPPORTED. Fails explicitly; a feed
    //       write can carry one attachment here, and dropping the rest silently
    //       is the defect this replaced.
    //   unrecognised media   -> CORRECTLY UNSUPPORTED. Fails explicitly rather
    //       than publishing text only.
    //   single image (link)  -> REQUIRES PRODUCT DECISION. Graph renders a feed
    //       post with `link` as a LINK SHARE, not a photo post. The photo form
    //       is POST /{page-id}/photos (plus `attached_media` for several), which
    //       has NO precedent anywhere in this repo — no call site, no fixture,
    //       no response shape to pattern-match. Writing one here would be an
    //       invented endpoint shipped unverified, so the divergence is recorded
    //       instead of guessed at. The post is published and the image is
    //       referenced; the ARTIFACT TYPE is not what a "photo post" implies.
    //   single video         -> CORRECTLY UNSUPPORTED (owner decision, 2026-09-18).
    //       Refused explicitly. This branch used to set `source` on the /feed
    //       write; `source` is not a parameter of that edge (video publishing is
    //       POST /{page-id}/videos), so Graph could accept the write, ignore the
    //       unknown parameter and publish the message alone — a text-only
    //       publish reported as success, the exact P3-A failure, and the one
    //       shape of it no test could catch because the call "worked". The owner
    //       chose explicit refusal over leaving it documented or awaiting a
    //       live-Graph experiment. /{page-id}/videos is still NOT implemented:
    //       it has no precedent anywhere in this repo. See the video branch.
    //
    // P3-A invariant: a post that asked for media must never be reported as a
    // successful text-only publication. Two ways that used to happen here, both
    // ending in `success: true` with the media gone and only the message sent:
    //
    //   1. the URL did not match the `$`-anchored extension tests (any signed
    //      or cache-busted media URL), so NEITHER branch attached anything;
    //   2. the post carried several media items, of which only the first was
    //      ever attached.
    //
    // Both are now truthful failures, using the SAME MEDIA_WOULD_BE_STRIPPED
    // code LinkedIn and X already return. Not retryable: neither an unsupported
    // file type nor a multi-item post becomes publishable by trying again.
    const requestedMedia = Array.isArray(post.media_urls)
      ? post.media_urls.filter((u) => typeof u === 'string' && u.trim().length > 0)
      : [];

    if (requestedMedia.length > 0) {
      const firstMedia = requestedMedia[0];
      const isVideo = VIDEO_URL.test(firstMedia);
      const isImage = IMAGE_URL.test(firstMedia);

      if (requestedMedia.length > 1) {
        return {
          success: false,
          error: {
            code: PipelineErrorCode.MEDIA_WOULD_BE_STRIPPED,
            message:
              `This post has ${requestedMedia.length} attached media items, but this Facebook adapter can attach ` +
              `only one to a feed post, so publishing would have dropped ${requestedMedia.length - 1} of them. ` +
              `Nothing was published. Split it into separate posts, or reduce it to a single media item.`,
            retryable: false,
          },
        };
      }

      if (isImage) {
        // For images, use 'link' parameter or 'attached_media'
        // Facebook will fetch and display the image
        payload.link = firstMedia;
        // Alternatively, use attached_media for uploaded photos:
        // payload.attached_media = [{ media_fbid: photoId }];
      } else if (isVideo) {
        // OWNER DECISION, 2026-09-18: refuse video rather than attempt it.
        //
        // This used to set `payload.source` on the /feed write. `source` is not
        // a parameter of the feed edge — Facebook video publishing is
        // POST /{page-id}/videos — so Graph could accept the write, ignore the
        // unknown parameter and publish the MESSAGE ALONE, returning a post id.
        // That is a text-only publication reported as success with the video
        // gone: the exact P3-A failure this adapter must not produce, and the
        // one shape of it that no test could catch, because the call "worked".
        //
        // The owner chose an explicit refusal over both leaving it documented
        // and waiting for a live-Graph experiment. /{page-id}/videos is NOT
        // implemented here: it has no call site, fixture or response shape
        // anywhere in this repo, and shipping an invented endpoint unverified
        // would be a worse defect than the missing feature.
        //
        // The video is still RECOGNISED as a video (that is why this branch
        // exists rather than falling through to the unrecognised-media case):
        // the operator is told the feature is missing, not that their file is
        // unreadable or their Page is wrong.
        return {
          success: false,
          error: {
            code: PipelineErrorCode.MEDIA_WOULD_BE_STRIPPED,
            message:
              `This post attaches a video, but Facebook video publishing is not implemented here. A video cannot ` +
              `be attached to a Page feed post — Facebook requires POST /{page-id}/videos, a separate upload ` +
              `endpoint this adapter does not call — so publishing would have sent the TEXT ONLY and dropped the ` +
              `video while reporting success. Nothing was published. Your Facebook connection, Page and token are ` +
              `fine; the video upload path is the missing piece. Publish this as an image or text post, or post ` +
              `the video natively on Facebook.`,
            retryable: false,
          },
        };
      } else {
        return {
          success: false,
          error: {
            code: PipelineErrorCode.MEDIA_WOULD_BE_STRIPPED,
            message:
              `This post has an attached media item that Facebook publishing does not recognise as an image ` +
              `(jpg/jpeg/png/gif/webp) or a video (mp4/mov/avi/webm), so publishing would have sent TEXT ONLY. ` +
              `Nothing was published.`,
            retryable: false,
          },
        };
      }
    }

    // Add link if present (but no media)
    if (formatted.links.length > 0 && (!post.media_urls || post.media_urls.length === 0)) {
      payload.link = formatted.links[0];
    }

    // Make API call
    const response = await axios.post(apiUrl, null, {
      params: payload,
    });

    // Extract post ID from response
    // Response format: { "id": "{page-id}_{post-id}" }
    const postId = response.data.id;
    const postIdPart = postId.split('_').pop();
    const postUrl = `https://www.facebook.com/${pageId}/posts/${postIdPart}`;

    console.log(`✅ Facebook post published: ${postUrl}`);

    return {
      success: true,
      platform_post_id: postId,
      post_url: postUrl,
      published_at: new Date(),
    };
  } catch (error: any) {
    console.error('Facebook API error:', error.response?.data || error.message);

    // Handle specific Facebook Graph API errors
    if (error.response?.status === 401) {
      return {
        success: false,
        error: {
          code: 'FACEBOOK_UNAUTHORIZED',
          message: 'Token expired or invalid. Please reconnect Facebook account.',
          retryable: false,
        },
      };
    }

    if (error.response?.status === 403) {
      const errorData = error.response?.data?.error || {};
      return {
        success: false,
        error: {
          code: 'FACEBOOK_PERMISSION_DENIED',
          message: `Permission denied: ${errorData.message || 'Insufficient permissions'}. Check that you have pages_manage_posts permission.`,
          retryable: false,
        },
      };
    }

    if (error.response?.status === 429) {
      return {
        success: false,
        error: {
          code: 'FACEBOOK_RATE_LIMIT',
          message: 'Rate limit exceeded. Please try again later.',
          retryable: true,
        },
      };
    }

    // G-16: Graph reports an invalid / expired / revoked token as HTTP 400 with
    // error.code 190 (or 102). It was reported as "Invalid post content", which
    // sent the user to edit a post when the connection was the problem.
    if (isMetaAuthErrorBody(error.response?.data)) {
      return {
        success: false,
        error: {
          code: 'FACEBOOK_UNAUTHORIZED',
          message: 'Facebook no longer accepts this connection (token invalid, expired or revoked). Please reconnect your Facebook account.',
          retryable: false,
        },
      };
    }

    // Handle validation errors
    if (error.response?.status === 400) {
      const errorData = error.response?.data?.error || {};
      return {
        success: false,
        error: {
          code: 'FACEBOOK_VALIDATION_ERROR',
          message: errorData.message || 'Invalid post content',
          retryable: false,
        },
      };
    }

    return {
      success: false,
      error: {
        code: 'FACEBOOK_API_ERROR',
        message: error.response?.data?.error?.message || error.message,
        retryable: true,
      },
    };
  }
}
