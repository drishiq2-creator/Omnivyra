import { ownedDbTable } from '../db/writeOwner';
import { integrationUseDecisionFor, socialProviderKey } from './tpig/integrationGate';
import { resolvePublishingOrganization } from './creator/publishingOrganizationResolver';
import { isYouTubeQuotaRefusal } from './youtube/youtubeQuotaLedger';
/**
 * Engagement Ingestion Service
 *
 * Canonical service for fetching platform engagement (comments) and persisting
 * into post_comments. Uses the same credential system as publishing (tokenStore / social_accounts).
 * No Community AI, no scoring, no auto-actions — ingestion only.
 *
 * Fetches comments via platformAdapters when available; falls back to legacy direct fetchers.
 *
 * @see docs/CANONICAL-SOCIAL-PLATFORM-OPERATIONS-DESIGN.md
 */

import { supabase } from '../db/supabaseClient';
import { getScheduledPost } from '../db/queries';
import { getToken, isTokenExpiringSoon } from '../auth/tokenStore';
import { refreshPlatformToken } from '../auth/tokenRefresh';
import { resolveCampaignCompanyId } from './campaignAccessService';
import { syncFromPostComments } from './engagementNormalizationService';
import { knownCount } from './engagement/knownCount';
import { getPlatformAdapter } from './platformAdapters';
import { COMMENT_FETCH_TIMEOUT_MS } from './platformAdapters/baseAdapter';
import { getPlatformCategory } from './platformRegistryService';
import {
  providerErrorFromResponse,
  isProviderRequestError,
  isAuthFailure,
  ProviderRequestError,
} from './engagement/providerRequestError';
import { buildXConversationSearchUrl } from './engagement/xReplyQuery';
import {
  summarizeIngestionCycle,
  ingestionCycleLogPayload,
  updateProviderStreaks,
  providerFailingCycles,
  type IngestionCycleSummary,
  type IngestOutcome,
} from './engagement/ingestionHealth';
import { markSocialAccountNeedsReauth } from '../auth/tokenStore';
import { OAUTH_REFRESH_TIMEOUT_MS, isRefreshTimeoutText } from '../auth/oauthRefreshTimeout';

/**
 * How far back scheduled ingestion looks for posts to poll. See the rationale
 * at the query site in `ingestRecentPublishedPosts`.
 */
export const INGEST_WINDOW_DAYS = 30;

export type IngestCommentRow = {
  scheduled_post_id: string;
  platform_comment_id: string;
  platform: string;
  author_name: string;
  author_username?: string | null;
  author_profile_url?: string | null;
  author_avatar_url?: string | null;
  content: string;
  platform_created_at?: string | null;
  /** NP-3 G F1: null = the platform gave no number (unknown); never invented as 0. */
  like_count?: number | null;
  reply_count?: number | null;
};

// ---- Platform fetch (extracted from pages/api/social/comments.ts) ----

async function fetchLinkedInComments(accessToken: string, platformPostId: string): Promise<any> {
  const response = await fetch(
    `https://api.linkedin.com/v2/socialActions/${encodeURIComponent(platformPostId)}/comments`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        // Required by LinkedIn's v2 Rest.li endpoints; was missing here too.
        'X-Restli-Protocol-Version': '2.0.0',
      },
      // Also covers reading the body; see COMMENT_FETCH_TIMEOUT_MS.
      signal: AbortSignal.timeout(COMMENT_FETCH_TIMEOUT_MS),
    }
  );
  if (!response.ok) {
    throw await providerErrorFromResponse(response, { provider: 'linkedin', endpointCategory: 'comments' });
  }
  return response.json();
}

/**
 * Replies to an X post, via conversation search.
 *
 * NOT `/2/tweets/{id}/replies` — that endpoint does not exist, and the 404 it
 * returned was previously misread as a credential problem. See `xReplyQuery.ts`
 * for the 7-day recent-search limitation this inherits.
 */
async function fetchTwitterComments(accessToken: string, platformPostId: string): Promise<any> {
  const response = await fetch(buildXConversationSearchUrl('https://api.twitter.com/2', platformPostId), {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
    // Also covers reading the body; see COMMENT_FETCH_TIMEOUT_MS.
    signal: AbortSignal.timeout(COMMENT_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw await providerErrorFromResponse(response, { provider: 'x', endpointCategory: 'replies' });
  }
  return response.json();
}

async function fetchFacebookComments(accessToken: string, platformPostId: string): Promise<any> {
  const response = await fetch(
    `https://graph.facebook.com/v22.0/${platformPostId}/comments`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      // Also covers reading the body; see COMMENT_FETCH_TIMEOUT_MS.
      signal: AbortSignal.timeout(COMMENT_FETCH_TIMEOUT_MS),
    }
  );
  if (!response.ok) {
    // G-16: typed, so an invalid token (Graph 400 + code 190/102) is an AUTH failure.
    throw await providerErrorFromResponse(response, { provider: 'facebook', endpointCategory: 'comments' });
  }
  return response.json();
}

async function fetchInstagramComments(accessToken: string, platformPostId: string): Promise<any> {
  const response = await fetch(
    `https://graph.facebook.com/v22.0/${platformPostId}/comments`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      // Also covers reading the body; see COMMENT_FETCH_TIMEOUT_MS.
      signal: AbortSignal.timeout(COMMENT_FETCH_TIMEOUT_MS),
    }
  );
  if (!response.ok) {
    // G-16: typed, so an invalid token (Graph 400 + code 190/102) is an AUTH failure.
    throw await providerErrorFromResponse(response, { provider: 'instagram', endpointCategory: 'comments' });
  }
  return response.json();
}

function fetchCommentsFromPlatform(
  platform: string,
  platformPostId: string,
  accessToken: string
): Promise<any> {
  const p = platform.toLowerCase().trim();
  if (p === 'linkedin') return fetchLinkedInComments(accessToken, platformPostId);
  if (p === 'twitter' || p === 'x') return fetchTwitterComments(accessToken, platformPostId);
  if (p === 'facebook') return fetchFacebookComments(accessToken, platformPostId);
  if (p === 'instagram') return fetchInstagramComments(accessToken, platformPostId);
  throw new Error(`Unsupported platform for comment fetch: ${platform}`);
}

/** PL-265: a YouTube read refused for want of a company (by name + code, so a second module copy still matches). */
function isYouTubeMeterNoTenant(e: unknown): boolean {
  const x = e as { name?: unknown; code?: unknown } | null;
  return !!x && x.name === 'YouTubeMeterNoTenantError' && x.code === 'YT_METER_NO_TENANT';
}

/** PL-265 (3E N1): an unreadable company - by name + code like the other matchers, never `instanceof` (a suite whose
 * resolver mock omits the class, or a second module copy, must still get 'tenant_unreadable', not a TypeError). */
function isPublishingOrgReadError(e: unknown): boolean {
  const x = e as { name?: unknown; code?: unknown } | null;
  return !!x && x.name === 'PublishingOrgReadError' && x.code === 'PUBLISHING_ORG_READ_FAILED';
}

/**
 * A fetch that did not answer in time. AbortSignal.timeout rejects with a DOMException
 * named 'TimeoutError' (an explicit abort is 'AbortError').
 */
function isRequestTimeout(e: unknown): boolean {
  const name = String((e as { name?: unknown } | null)?.name ?? '');
  return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * Fetch comments via platform adapter when available; fall back to the legacy
 * direct fetchers ONLY when the adapter could not attempt the call.
 *
 * The fallback exists to cover platforms with no adapter — not to retry a
 * request the provider already answered. Previously any adapter throw fell
 * through to the legacy fetcher, which re-issued the SAME request with the SAME
 * token: an expired credential therefore produced two guaranteed-failing
 * provider calls per post per cycle (observed as 88 provider errors for 44
 * attempts). A provider that has already said 401 or 404 will say it again.
 *
 * PL-265: `organizationId` is the company a YouTube read is metered under (null/undefined for other platforms; the
 * YouTube adapter refuses a read without one). A meter refusal is rethrown: the request was deliberately NOT made, and
 * the legacy fetcher must never be tried in its place (it would be an unmetered read).
 */
async function fetchCommentsWithAdapterFallback(
  platform: string,
  platformPostId: string,
  accessToken: string,
  organizationId?: string | null,
): Promise<any> {
  const adapter = getPlatformAdapter(platform);
  if (adapter) {
    try {
      return await adapter.fetchComments({ platformPostId, accessToken, organizationId });
    } catch (e: any) {
      // A real provider response — the request was made and answered. Retrying
      // it through the legacy path would only duplicate the failure.
      if (isProviderRequestError(e)) throw e;
      // PL-265: the YouTube meter refused (quota) or there is no company to meter under: nothing was sent.
      if (isYouTubeQuotaRefusal(e) || isYouTubeMeterNoTenant(e)) throw e;
      // A request that TIMED OUT was made and not answered; re-issuing it through the
      // legacy fetcher doubled the wait (2 x the request timeout per post).
      if (isRequestTimeout(e)) throw e;
      // Adapter could not attempt the call (unsupported operation, adapter
      // defect). The legacy fetcher is a genuine alternative here.
      console.warn('[engagementIngestion] adapter could not attempt fetch, using legacy path', {
        platform,
        reason: e?.message ?? 'unknown',
      });
    }
  }
  return fetchCommentsFromPlatform(platform, platformPostId, accessToken);
}

// ---- Normalize raw API response to IngestCommentRow[] ----

function normalizeLinkedInComments(
  scheduledPostId: string,
  platform: string,
  raw: any
): IngestCommentRow[] {
  const elements = raw?.elements ?? raw?.data ?? [];
  if (!Array.isArray(elements)) return [];
  return elements.map((c: any) => {
    const id = c.id ?? c.comment ?? c.$URN ?? String(c.actor?.split?.(':').pop() ?? '');
    const commentId = typeof id === 'string' ? id.replace(/^urn:li:comment:/i, '') : String(id);
    const message = c.message?.text ?? c.commentary ?? c.message ?? c.text ?? '';
    const author = c.actor?.name ?? c.creator?.name ?? 'Unknown';
    const createdAt = c.created?.time ?? c.createdAt ?? c.created_at ?? null;
    return {
      scheduled_post_id: scheduledPostId,
      platform_comment_id: commentId || `li_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      platform,
      author_name: typeof author === 'string' ? author.slice(0, 255) : 'Unknown',
      author_username: c.actor?.username ?? null,
      author_profile_url: c.actor?.profileUrl ?? null,
      author_avatar_url: null,
      content: typeof message === 'string' ? message : JSON.stringify(message) || '',
      platform_created_at: createdAt ? new Date(createdAt).toISOString() : null,
      like_count: knownCount(c.likesSummary?.totalLikes),
      reply_count: knownCount(c.commentsSummary?.totalFirstLevelComments),
    };
  }).filter((r: IngestCommentRow) => r.platform_comment_id && r.content !== undefined);
}

function normalizeTwitterComments(
  scheduledPostId: string,
  platform: string,
  raw: any
): IngestCommentRow[] {
  const data = raw?.data ?? [];
  if (!Array.isArray(data)) return [];
  return data.map((c: any) => {
    const id = c.id ?? '';
    const text = c.text ?? c.message ?? '';
    const author = c.author_id ?? c.username ?? 'Unknown';
    const createdAt = c.created_at ?? null;
    return {
      scheduled_post_id: scheduledPostId,
      platform_comment_id: String(id),
      platform,
      author_name: typeof author === 'string' ? author.slice(0, 255) : 'Unknown',
      author_username: c.username ?? author ?? null,
      author_profile_url: null,
      author_avatar_url: null,
      content: typeof text === 'string' ? text : JSON.stringify(text) || '',
      platform_created_at: createdAt ? new Date(createdAt).toISOString() : null,
      // NP-3 G F1: was a hard-coded 0; X returns public_metrics when asked, otherwise the counts are unknown.
      like_count: knownCount(c.public_metrics?.like_count),
      reply_count: knownCount(c.public_metrics?.reply_count),
    };
  }).filter((r: IngestCommentRow) => r.platform_comment_id && r.content !== undefined);
}

/**
 * Facebook Graph API comment shape:
 *   { data: [{ id, message, from: { id, name, username, profile_url }, created_time, like_count, comment_count }] }
 *
 * Facebook's `from` block includes both display name and username. `like_count`
 * and `comment_count` are the documented fields.
 */
function normalizeFacebookComments(
  scheduledPostId: string,
  platform: string,
  raw: any
): IngestCommentRow[] {
  const data = raw?.data ?? [];
  if (!Array.isArray(data)) return [];
  return data.map((c: any) => {
    const id = c.id ?? '';
    const message = c.message ?? c.text ?? '';
    const from = c.from ?? {};
    const name = from.name ?? 'Unknown';
    const createdAt = c.created_time ?? c.created_at ?? null;
    return {
      scheduled_post_id: scheduledPostId,
      platform_comment_id: String(id),
      platform,
      author_name: typeof name === 'string' ? name.slice(0, 255) : 'Unknown',
      author_username: from.username ?? null,
      author_profile_url: from.profile_url ?? null,
      author_avatar_url: null,
      content: typeof message === 'string' ? message : JSON.stringify(message) || '',
      platform_created_at: createdAt ? new Date(createdAt).toISOString() : null,
      like_count: knownCount(c.like_count),
      reply_count: knownCount(c.comment_count),
    };
  }).filter((r: IngestCommentRow) => r.platform_comment_id && r.content !== undefined);
}

/**
 * Instagram Graph API comment shape (differs from Facebook):
 *   { data: [{ id, text, username, timestamp, like_count, replies: { data: [...] } }] }
 *
 * Notes:
 *   - Instagram uses `text` (not `message`).
 *   - `username` is top-level, not nested in a `from` block.
 *   - `timestamp` instead of `created_time`.
 *   - Replies are a nested `replies.data[]`, not a scalar `comment_count`.
 */
function normalizeInstagramComments(
  scheduledPostId: string,
  platform: string,
  raw: any
): IngestCommentRow[] {
  const data = raw?.data ?? [];
  if (!Array.isArray(data)) return [];
  return data.map((c: any) => {
    const id = c.id ?? '';
    const text = c.text ?? c.message ?? '';
    const username = typeof c.username === 'string' ? c.username : null;
    const createdAt = c.timestamp ?? c.created_time ?? null;
    const replyCount = Array.isArray(c?.replies?.data)
      ? c.replies.data.length
      : knownCount(c.reply_count);
    return {
      scheduled_post_id: scheduledPostId,
      platform_comment_id: String(id),
      platform,
      author_name: username ?? 'Unknown',
      author_username: username,
      author_profile_url: username ? `https://www.instagram.com/${username}` : null,
      author_avatar_url: null,
      content: typeof text === 'string' ? text : JSON.stringify(text) || '',
      platform_created_at: createdAt ? new Date(createdAt).toISOString() : null,
      like_count: knownCount(c.like_count),
      reply_count: replyCount,
    };
  }).filter((r: IngestCommentRow) => r.platform_comment_id && r.content !== undefined);
}

function normalizeYouTubeComments(
  scheduledPostId: string,
  platform: string,
  raw: any
): IngestCommentRow[] {
  const items = raw?.items ?? [];
  if (!Array.isArray(items)) return [];
  return items.map((item: any) => {
    const snippet = item?.snippet?.topLevelComment?.snippet ?? item?.snippet ?? {};
    const id = item?.id ?? snippet?.id ?? '';
    const text = snippet?.textDisplay ?? snippet?.textOriginal ?? snippet?.authorDisplayName ?? '';
    const author = snippet?.authorDisplayName ?? 'Unknown';
    const createdAt = snippet?.publishedAt ?? snippet?.updatedAt ?? null;
    return {
      scheduled_post_id: scheduledPostId,
      platform_comment_id: String(id),
      platform,
      author_name: typeof author === 'string' ? author.slice(0, 255) : 'Unknown',
      author_username: snippet?.authorChannelId?.value ?? null,
      author_profile_url: null,
      author_avatar_url: snippet?.authorProfileImageUrl ?? null,
      content: typeof text === 'string' ? text : JSON.stringify(text) || '',
      platform_created_at: createdAt ? new Date(createdAt).toISOString() : null,
      like_count: knownCount(snippet?.likeCount),
      // totalReplyCount lives on the commentThread's own snippet (item.snippet), not on topLevelComment.snippet:
      // the old read always found nothing there and wrote 0.
      reply_count: knownCount(item?.snippet?.totalReplyCount ?? snippet?.totalReplyCount),
    };
  }).filter((r: IngestCommentRow) => r.platform_comment_id && r.content !== undefined);
}

function normalizeRedditComments(
  scheduledPostId: string,
  platform: string,
  raw: any
): IngestCommentRow[] {
  const arr = Array.isArray(raw) ? raw : [];
  const commentsArray = arr.length > 1 ? arr[1] : arr[0] ?? [];
  const children = commentsArray?.data?.children ?? commentsArray ?? [];
  if (!Array.isArray(children)) return [];
  return children
    .map((child: any) => {
      const d = child?.data ?? child;
      if (!d || d.kind === 'more') return null;
      const id = d.id ?? '';
      const body = d.body ?? d.selftext ?? '';
      const author = d.author ?? 'Unknown';
      const createdAt = d.created ? new Date(d.created * 1000).toISOString() : null;
      return {
        scheduled_post_id: scheduledPostId,
        platform_comment_id: String(id),
        platform,
        author_name: typeof author === 'string' ? author.slice(0, 255) : 'Unknown',
        author_username: author ?? null,
        author_profile_url: null,
        author_avatar_url: null,
        content: typeof body === 'string' ? body : JSON.stringify(body) || '',
        platform_created_at: createdAt,
        like_count: knownCount(d.ups),
        // Reddit answers "" for a comment with no replies (a real 0); a loaded listing is counted; anything else is unknown.
        reply_count: d.replies === '' ? 0 : Array.isArray(d.replies?.data?.children) ? d.replies.data.children.length : null,
      };
    })
    .filter((r: IngestCommentRow | null): r is IngestCommentRow => r !== null && r.platform_comment_id && r.content !== undefined);
}

function normalizeCommentsForPlatform(
  scheduledPostId: string,
  platform: string,
  raw: any
): IngestCommentRow[] {
  const p = platform.toLowerCase().trim();
  if (p === 'linkedin') return normalizeLinkedInComments(scheduledPostId, platform, raw);
  if (p === 'twitter' || p === 'x') return normalizeTwitterComments(scheduledPostId, platform, raw);
  if (p === 'facebook') return normalizeFacebookComments(scheduledPostId, platform, raw);
  if (p === 'instagram') return normalizeInstagramComments(scheduledPostId, platform, raw);
  if (p === 'youtube') return normalizeYouTubeComments(scheduledPostId, platform, raw);
  if (p === 'reddit') return normalizeRedditComments(scheduledPostId, platform, raw);
  return [];
}

// ---- Persist (upsert to avoid duplicates) ----

function toDbRow(row: IngestCommentRow): Record<string, unknown> {
  return {
    scheduled_post_id: row.scheduled_post_id,
    platform_comment_id: row.platform_comment_id,
    platform: row.platform,
    author_name: row.author_name,
    author_username: row.author_username ?? null,
    author_profile_url: row.author_profile_url ?? null,
    author_avatar_url: row.author_avatar_url ?? null,
    content: row.content,
    platform_created_at: row.platform_created_at ?? null,
    like_count: row.like_count ?? 0,
    reply_count: row.reply_count ?? 0,
    updated_at: new Date().toISOString(),
  };
}

async function persistComments(rows: IngestCommentRow[]): Promise<void> {
  if (rows.length === 0) return;
  const dbRows = rows.map(toDbRow);
  const { error } = await ownedDbTable('post_comments')
    .upsert(dbRows, {
      onConflict: 'scheduled_post_id,platform_comment_id',
      ignoreDuplicates: false,
    });
  if (error) {
    throw new Error(`Failed to persist comments: ${error.message}`);
  }

  // ── Strategy Analytics runtime activation (additive + best-effort) ──
  // Mirror each persisted comment as a 'comment' strategy event so the
  // strategy aggregator + leaderboards reflect comment activity. All
  // failures swallowed — the canonical persist above already succeeded
  // and analytics must never block ingestion (PHASE 6).
  try {
    const { recordCommentStrategyEvents } =
      await import('./creator/strategyAnalyticsRuntime');
    // Group comments by scheduled_post_id (rare to have >1 post per
    // batch but handle it correctly).
    const countByPost = new Map<string, number>();
    for (const row of rows) {
      const key = row.scheduled_post_id;
      if (!key) continue;
      countByPost.set(key, (countByPost.get(key) ?? 0) + 1);
    }
    await Promise.all(
      Array.from(countByPost.entries()).map(([scheduledPostId, commentCount]) =>
        recordCommentStrategyEvents({ scheduledPostId, commentCount }),
      ),
    );
  } catch (err: unknown) {
    console.warn(
      '[engagementIngestion] strategy analytics recording failed (non-fatal):',
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * The outcome of asking "which company owns this ingested engagement?".
 *
 * Three states, because two of them were previously indistinguishable and the
 * collapse was the defect:
 *
 *   resolved      — an owning company is known.
 *   unowned       — every authority answered, and none of them claims the post.
 *   lookup_failed — an authority could not answer. This is NOT evidence of
 *                   anything; it is the absence of evidence.
 *
 * `unowned` and `lookup_failed` both used to arrive as `organizationId = null`,
 * so a transient database error was silently reported as "this engagement
 * belongs to nobody".
 *
 * This is the split `backend/security/TenantGuard.ts` already makes, and the
 * naming follows it: its `TENANT_LOOKUP_ERROR` is documented as "transient DB
 * error reading membership/org — retryable, NOT a denial", and is kept distinct
 * from `NOT_A_MEMBER` for exactly this reason. `engagementPollingProcessor`
 * applies the same rule to this very table family: a query error throws rather
 * than proceeding, while a post whose account resolves no company is counted
 * into an explicit orphan bucket and skipped.
 */
export type IngestTenantResolution =
  | { state: 'resolved'; organizationId: string }
  | { state: 'unowned' }
  | { state: 'refused'; reason: IngestAttributionRefusal; candidateCount: number }
  | { state: 'lookup_failed'; reason: string };

/**
 * FIX-1 (owner 2026-11-27): why a post whose authorities DID answer was still
 * not attributed.
 *
 *   campaign_account_company_mismatch - the campaign and the connected account
 *                                       name different companies;
 *   multiple_author_companies         - no campaign/account company, and the post
 *                                       author holds ACTIVE roles in 2+ companies;
 *   social_account_not_found          - the post names a social account whose row
 *                                       does not exist;
 *   malformed_company_id              - a company id that is not a non-empty string.
 *
 * Every one is a fail-closed skip of the unified sync (post_comments are still
 * kept, exactly as for lookup_failed).
 */
export type IngestAttributionRefusal =
  | 'campaign_account_company_mismatch'
  | 'multiple_author_companies'
  | 'social_account_not_found'
  | 'malformed_company_id';

/** Why the unified sync was skipped for a post whose comments WERE persisted. */
export type IngestAttributionSkipReason = IngestAttributionRefusal | 'unowned' | 'lookup_failed';

/** absent (null/undefined) | a usable id | malformed (anything else). */
function readCompanyId(value: unknown): { kind: 'absent' } | { kind: 'id'; id: string } | { kind: 'malformed' } {
  if (value === null || value === undefined) return { kind: 'absent' };
  if (typeof value === 'string' && value.trim() !== '') return { kind: 'id', id: value };
  return { kind: 'malformed' };
}

/**
 * Resolve the owning company for an ingested post.
 *
 * This is a cron path: the source of truth is the post's own bindings - its
 * campaign and its connected social account - never a logged-in user.
 *
 *   Candidates: the campaign company (via the canonical `resolveCampaignCompanyId`
 *   seam, B4.1) and the account company (`social_accounts.company_id` of
 *   `post.social_account_id`).
 *     both present and different -> refused (mismatch);
 *     both present and equal      -> resolved;
 *     exactly one present         -> resolved with it.
 *   Neither present -> the post author's ACTIVE company roles, and only when they
 *   name exactly ONE company. Two or more -> refused; none -> unowned.
 *
 * FIX-1 (owner 2026-11-27): the role fallback used `.limit(1).maybeSingle()`,
 * which picked an ARBITRARY company for an author in several companies, and the
 * campaign answer short-circuited without ever consulting the connected account.
 *
 * A read error is lookup_failed (absence of evidence). A post that names a social
 * account whose row is missing is refused, never treated as "no company".
 *
 * Known residual (out of scope here): `resolveCampaignCompanyId` swallows its
 * own query error and returns null, so a `campaign_versions` read failure still
 * arrives as "campaign has no owner": with an account company present the post
 * resolves to the account's company; without one it falls through to the role
 * lookup. Closing that requires changing that seam's signature, which is shared
 * with 13 authorization callers.
 */
// Exported for the native-post skip rule (design §3): one tenant rule, never a copy.
export async function resolveIngestTenant(post: {
  campaign_id?: string | null;
  social_account_id?: string | null;
  user_id?: string | null;
}): Promise<IngestTenantResolution> {
  // B4.1 — campaign → company goes through THE seam, not a local copy of it.
  // This resolved the latest `campaign_versions.company_id` inline, which is
  // byte-for-byte what `resolveCampaignCompanyId` does (same table, filter,
  // ordering, limit and null handling) while also selecting eight columns
  // nobody here reads. Two copies of one rule is how the X reply endpoint
  // stayed wrong in two places for months.
  let campaignCompanyId: string | null = null;
  if (post.campaign_id) {
    const c = readCompanyId(await resolveCampaignCompanyId(post.campaign_id));
    if (c.kind === 'malformed') return { state: 'refused', reason: 'malformed_company_id', candidateCount: 0 };
    if (c.kind === 'id') campaignCompanyId = c.id;
  }

  let accountCompanyId: string | null = null;
  if (post.social_account_id) {
    const { data: account, error } = await ownedDbTable('social_accounts')
      .select('company_id')
      .eq('id', post.social_account_id)
      .maybeSingle();
    if (error) {
      return { state: 'lookup_failed', reason: error.message ?? 'social_accounts lookup failed' };
    }
    if (!account) return { state: 'refused', reason: 'social_account_not_found', candidateCount: 0 };
    const a = readCompanyId((account as { company_id?: unknown }).company_id);
    if (a.kind === 'malformed') return { state: 'refused', reason: 'malformed_company_id', candidateCount: 0 };
    // absent = a legacy account row with company_id NULL (the column is nullable
    // for legacy rows): not a candidate, not a refusal.
    if (a.kind === 'id') accountCompanyId = a.id;
  }

  if (campaignCompanyId && accountCompanyId) {
    return campaignCompanyId === accountCompanyId
      ? { state: 'resolved', organizationId: campaignCompanyId }
      : { state: 'refused', reason: 'campaign_account_company_mismatch', candidateCount: 2 };
  }
  if (campaignCompanyId || accountCompanyId) {
    return { state: 'resolved', organizationId: (campaignCompanyId ?? accountCompanyId) as string };
  }

  if (post.user_id) {
    // Two rows are enough to tell "exactly one" from "more than one": active
    // roles are UNIQUE per (user_id, company_id)
    // (idx_user_company_roles_user_company_active), and ids are de-duplicated
    // below regardless.
    const { data: roles, error } = await ownedDbTable('user_company_roles')
      .select('company_id')
      .eq('user_id', post.user_id)
      .eq('status', 'active')
      .limit(2);
    // Previously destructured as `{ data: role }` — the error was dropped on
    // the floor and the empty `data` that accompanies it was read as "this
    // user belongs to no company".
    if (error) {
      return {
        state: 'lookup_failed',
        reason: error.message ?? 'user_company_roles lookup failed',
      };
    }
    const companies = new Set<string>();
    for (const row of (Array.isArray(roles) ? roles : []) as Array<{ company_id?: unknown }>) {
      const r = readCompanyId(row?.company_id);
      if (r.kind === 'malformed') return { state: 'refused', reason: 'malformed_company_id', candidateCount: 0 };
      if (r.kind === 'id') companies.add(r.id);
    }
    if (companies.size > 1) {
      return { state: 'refused', reason: 'multiple_author_companies', candidateCount: companies.size };
    }
    if (companies.size === 1) {
      return { state: 'resolved', organizationId: [...companies][0] };
    }
  }

  return { state: 'unowned' };
}

/**
 * Sync ingested comments to the unified engagement model (engagement_messages, etc.).
 * Non-blocking: failures are logged but do not affect the main ingestion flow.
 */
async function syncToUnifiedEngagement(
  rows: IngestCommentRow[],
  context: { platform_post_id: string; organization_id: string | null; platform: string; scheduled_post_id: string }
): Promise<void> {
  if (rows.length === 0) return;
  try {
    const { syncFromPostComments } = await import('./engagementNormalizationService');
    const syncRows = rows.map((r) => ({
      platform_comment_id: r.platform_comment_id,
      platform: r.platform,
      author_name: r.author_name,
      author_username: r.author_username ?? null,
      author_profile_url: r.author_profile_url ?? null,
      author_avatar_url: r.author_avatar_url ?? null,
      content: r.content,
      platform_created_at: r.platform_created_at ?? null,
      // NP-3 G F1: unknown stays null (was ?? 0, which erased a stored count on every scheduled poll).
      like_count: r.like_count ?? null,
      reply_count: r.reply_count ?? null,
    }));
    const result = await syncFromPostComments(syncRows, context);
    if (result.errors > 0) {
      console.warn('[engagementIngestion] unified sync had errors', { synced: result.synced, errors: result.errors });
    }
  } catch (e: any) {
    console.warn('[engagementIngestion] unified sync failed', e?.message);
  }
}

// ---- Public API ----

/**
 * Why an ingest attempt failed, as a value rather than a prose message.
 *
 * `needs_reauth` is the one an operator must act on: the connection has been
 * parked and will stay parked until the user reconnects.
 */
export type IngestFailureKind =
  | 'config'          // no credential on the account at all
  | 'needs_reauth'    // credential proven dead; account parked for reconnection
  | 'refresh_failed'  // refresh failed before the request; nothing was sent
  | 'auth'            // provider rejected the credential
  | 'not_found'       // endpoint/resource absent — no credential will fix this
  | 'refresh_deferred' // D2: the cycle's refresh budget was spent; refresh tried next cycle
  | 'timeout'         // D2b: the provider did not answer within the request timeout
  | 'integration_refused' // TPIG: the tenant's integration agreement refused this use (nothing read or sent)
  | 'integration_unreadable' // TPIG: the agreement could not be READ (a read failure, not a refusal; retry)
  | 'not_published'   // the post has no platform_post_id yet (nothing to read)
  | 'quota'           // PL-265: the YouTube quota ledger refused the read (over a limit / the day exhausted); nothing sent
  | 'quota_unknown'   // PL-265: the ledger could not be read, so the read was refused (fail closed; retry)
  | 'tenant'          // PL-265: the YouTube account has no company to meter the read under (YT_METER_NO_TENANT); nothing sent
  | 'tenant_unreadable' // PL-265: the account's company could not be READ (a read failure, not "no company"; retry)
  | 'provider';       // any other provider or persistence failure

export type IngestCommentsResult = {
  success: boolean;
  ingested: number;
  error?: string;
  failure?: IngestFailureKind;
  /**
   * FIX-1: set only on success when comments were persisted to post_comments
   * but the unified sync was skipped because no single owning company was
   * established. Absent when attribution resolved (or nothing was ingested).
   */
  attribution_skipped?: IngestAttributionSkipReason;
};

/**
 * D2 — per-cycle refresh TIME budget (decided by virality-e9).
 *
 * Since a refresh timeout no longer consumes the reauth ceiling (option B), an account
 * whose provider always times out is refreshed on every cycle, each attempt costing up
 * to OAUTH_REFRESH_TIMEOUT_MS. The ingest timer therefore gets a budget of total
 * refresh-attempt time per cycle (INGEST_REFRESH_BUDGET_MS, default 120 s). It is
 * checked BEFORE a refresh starts; once spent, the remaining refreshes in the cycle are
 * DEFERRED: not attempted, nothing recorded (no retry count, no ceiling, no parking),
 * logged as 'refresh_deferred', and attempted on the next cycle.
 *
 * Each refresh reserves `reserveMs` (default: one request timeout) when it starts and is
 * charged its actual duration when it ends, so concurrent refreshes see each other's
 * reservations. Overshoot is bounded by the refreshes already in flight when the budget
 * runs out (scheduler concurrency x one refresh, a Facebook refresh being up to two
 * requests).
 */
export type RefreshBudget = { remainingMs: number; reserveMs: number; deferred: number; backedOff: number };
export const DEFAULT_INGEST_REFRESH_BUDGET_MS = 120_000;

/**
 * INGEST_REFRESH_BUDGET_MS as a POSITIVE integer. 0, a negative or a non-numeric value
 * falls back to the default and is logged (Orchestration review): a budget of 0 would
 * defer every refresh in this timer forever, so one mistyped env var must not be able to
 * stop token refresh for comment ingestion silently. Unset = the default, no log.
 */
export function ingestRefreshBudgetMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.INGEST_REFRESH_BUDGET_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_INGEST_REFRESH_BUDGET_MS;
  const n = Number(raw.trim());
  if (Number.isInteger(n) && n >= 1) return n;
  console.warn('[engagementIngestion] INGEST_REFRESH_BUDGET_MS is not a positive integer; using the default',
    { value: raw.slice(0, 32), default_ms: DEFAULT_INGEST_REFRESH_BUDGET_MS });
  return DEFAULT_INGEST_REFRESH_BUDGET_MS;
}

export function createRefreshBudget(
  totalMs: number = ingestRefreshBudgetMs(),
  reserveMs: number = OAUTH_REFRESH_TIMEOUT_MS,
): RefreshBudget {
  return { remainingMs: totalMs, reserveMs, deferred: 0, backedOff: 0 };
}

/**
 * D2b — per-account backoff after a refresh TIMEOUT (virality-e9).
 *
 * A timeout does not consume the reauth ceiling (D2 option B), so without this an
 * always-timing-out provider is retried on every cycle, each time spending budget other
 * accounts could use. After a refresh that ended as a timeout - read back from the
 * persisted last_refresh_error, which since D2 is exactly REFRESH_TIMEOUT_ERROR for a
 * structural timeout on every platform including X - the account's refresh is skipped
 * for INGEST_REFRESH_TIMEOUT_BACKOFF_MS (default 30 min). Skipped = deferred: not
 * attempted, nothing recorded. Applies only where a budget is passed (the ingest timer
 * and the polling job); process-local, so a restart simply retries sooner.
 */
export const DEFAULT_REFRESH_TIMEOUT_BACKOFF_MS = 30 * 60 * 1000;

export function refreshTimeoutBackoffMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.INGEST_REFRESH_TIMEOUT_BACKOFF_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_REFRESH_TIMEOUT_BACKOFF_MS;
  const n = Number(raw.trim());
  if (Number.isInteger(n) && n >= 1) return n;
  console.warn('[engagementIngestion] INGEST_REFRESH_TIMEOUT_BACKOFF_MS is not a positive integer; using the default',
    { value: raw.slice(0, 32), default_ms: DEFAULT_REFRESH_TIMEOUT_BACKOFF_MS });
  return DEFAULT_REFRESH_TIMEOUT_BACKOFF_MS;
}

const refreshBackoffUntil = new Map<string, number>();

/** Test seam: clear the process-local backoff. */
export function __resetRefreshBackoff(): void {
  refreshBackoffUntil.clear();
}

/** Did this account's last refresh end as a timeout? An unreadable row says no (no backoff). */
async function lastRefreshTimedOut(socialAccountId: string): Promise<boolean> {
  try {
    const { data, error } = await ownedDbTable('social_accounts')
      .select('last_refresh_error')
      .eq('id', socialAccountId)
      .maybeSingle();
    if (error) return false;
    return isRefreshTimeoutText((data as { last_refresh_error?: string | null } | null)?.last_refresh_error ?? null);
  } catch {
    return false;
  }
}

/** True for a refresh that could not decide anything about the credential (round 3 N2 / round 2 B-1). */
function isRefreshStateUnknown(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'RefreshStateUnknownError' || name === 'PlatformOAuthConfigUnreadableError';
}

/** refreshPlatformToken, within the cycle budget when there is one (no budget = unchanged). */
async function refreshWithinBudget(
  budget: RefreshBudget | undefined,
  platform: string,
  socialAccountId: string,
  token: Awaited<ReturnType<typeof getToken>>,
): Promise<{ deferred: true } | { deferred: false; token: Awaited<ReturnType<typeof refreshPlatformToken>> }> {
  if (!budget) {
    try {
      return { deferred: false, token: await refreshPlatformToken(platform, socialAccountId, token as any) };
    } catch (err) {
      if (isRefreshStateUnknown(err)) {
        console.warn('[engagementIngestion] refresh_deferred: refresh state unknown', { platform, error: (err as Error).name });
        return { deferred: true };
      }
      throw err;
    }
  }
  const until = refreshBackoffUntil.get(socialAccountId);
  if (until !== undefined && Date.now() < until) {
    budget.backedOff += 1;
    console.warn('[engagementIngestion] refresh_deferred: account in timeout backoff', { platform });
    return { deferred: true };
  }
  if (budget.remainingMs <= 0) {
    budget.deferred += 1;
    console.warn('[engagementIngestion] refresh_deferred: cycle refresh budget spent', { platform });
    return { deferred: true };
  }
  budget.remainingMs -= budget.reserveMs;
  const started = Date.now();
  let refreshed: Awaited<ReturnType<typeof refreshPlatformToken>> = null;
  try {
    refreshed = await refreshPlatformToken(platform, socialAccountId, token as any);
  } catch (err) {
    // G pass (a) round 3 N2 (+ round 2 B-1): the refresh state is UNKNOWN (unreadable OAuth config, or an X refresh that
    // proves nothing). Not a rejection: deferred to the next cycle, never parked.
    if (isRefreshStateUnknown(err)) {
      console.warn('[engagementIngestion] refresh_deferred: refresh state unknown', { platform, error: (err as Error).name });
      return { deferred: true };
    }
    throw err;
  } finally {
    budget.remainingMs += budget.reserveMs - (Date.now() - started);
  }
  if (refreshed?.access_token) {
    refreshBackoffUntil.delete(socialAccountId);
  } else if (await lastRefreshTimedOut(socialAccountId)) {
    refreshBackoffUntil.set(socialAccountId, Date.now() + refreshTimeoutBackoffMs());
  }
  return { deferred: false, token: refreshed };
}

/**
 * Per-provider streaks of fully failed cycles (D2b). Process-local: the cycle runs
 * in one process at a time under its lease. A restart, or the lease (and so the timer)
 * moving to another replica, resets the count: the FAILING alert is then delayed by at
 * most N cycles, and is never raised falsely.
 */
const providerFailureStreaks = new Map<string, number>();

/**
 * Ingest comments for a single scheduled post.
 * Loads post, resolves token (tokenStore / social_accounts), fetches from platform, normalizes, upserts into post_comments.
 */
export async function ingestComments(
  scheduled_post_id: string,
  opts: { refreshBudget?: RefreshBudget } = {},
): Promise<IngestCommentsResult> {
  const post = await getScheduledPost(scheduled_post_id);
  if (!post) {
    return { success: false, ingested: 0, error: 'Scheduled post not found' };
  }
  const platformPostId = post.platform_post_id;
  if (!platformPostId) {
    return { success: false, ingested: 0, error: 'Post not yet published (no platform_post_id)', failure: 'not_published' };
  }
  // TPIG (Phase B, WS-C) USE gate, UNCONDITIONAL for every caller (polling processor, scheduler batch, LinkedIn
  // workspace, /api/social/comments): the company is derived server-side from the post's OWN social account
  // (resolvePublishingOrganization - social_accounts.company_id), never from the caller. An unresolvable or unreadable
  // company fails closed in 'enforce'. Mode 'off' (default) returns before the gate resolves the company (the gate adds
  // no read; PL-265 below still resolves it once for a YOUTUBE post, for the quota meter).
  // A refusal skips this post with the reason in `error` (no token read, no provider call, nothing written).
  const tpigUse = await integrationUseDecisionFor({
    providerKey: socialProviderKey(post.platform),
    resolveOrganizationId: () => resolvePublishingOrganization({ socialAccountId: post.social_account_id || null }),
  });
  if (tpigUse.use === false) {
    // G (b)(c) round 3 NB-1: an UNREADABLE agreement is not a refusal (carry the code).
    return { success: false, ingested: 0, error: tpigUse.reason, failure: tpigUse.code === 'TPIG_AGREEMENT_UNREADABLE' ? 'integration_unreadable' : 'integration_refused' };
  }
  // PL-265: a YouTube comment read is metered under the company of the post's OWN account (the same resolver as the
  // TPIG gate above). Resolved for YouTube ONLY. An unreadable company stops here (retry, nothing read); a missing one
  // (null) is passed on and refused by the adapter's meter before any request ('tenant').
  let youtubeCompanyId: string | null = null;
  if (post.platform.toLowerCase().trim() === 'youtube') {
    try {
      youtubeCompanyId = await resolvePublishingOrganization({ socialAccountId: post.social_account_id || null });
    } catch (e: unknown) {
      if (!isPublishingOrgReadError(e)) throw e;
      return { success: false, ingested: 0, error: (e as Error).message, failure: 'tenant_unreadable' };
    }
  }
  let token = await getToken(post.social_account_id);
  if (!token?.access_token) {
    return { success: false, ingested: 0, error: 'No access token for social account', failure: 'config' };
  }
  // Parked for reconnection — the credential is known dead. Re-attempting it
  // every 10 minutes is what produced an unbounded failure loop before.
  if (token.is_active === false) {
    return {
      success: false,
      ingested: 0,
      error: 'Social account requires reconnection',
      failure: 'needs_reauth',
    };
  }
  if (isTokenExpiringSoon(token, 5)) {
    const proactive = await refreshWithinBudget(opts.refreshBudget, post.platform, post.social_account_id, token);
    // `in`, not the discriminant: this repo compiles with strict:false, where
    // narrowing on `deferred` does not reach the union's members (TS2339).
    const refreshedToken = 'token' in proactive ? proactive.token : null;
    if (proactive.deferred) {
      // D2: the refresh is deferred to the next cycle; the fetch still runs with the
      // existing token (expiring soon is not expired). If the provider rejects it, the
      // auth-failure path below is deferred the same way.
    } else if (refreshedToken?.access_token) {
      token = refreshedToken;
    } else {
      // Previously this fell through and called the provider with the stale
      // token — a guaranteed 401 reported as a fetch failure. Stop here and say
      // what actually happened. Not parked: a refresh can fail transiently.
      console.warn('[engagementIngestion] proactive token refresh failed', {
        scheduled_post_id,
        platform: post.platform,
      });
      return {
        success: false,
        ingested: 0,
        error: 'Token refresh failed before request; not retrying with stale credential',
        failure: 'refresh_failed',
      };
    }
  }
  try {
    let raw: any;
    try {
      raw = await fetchCommentsWithAdapterFallback(post.platform, platformPostId, token.access_token, youtubeCompanyId);
    } catch (firstErr: any) {
      if (!isAuthFailure(firstErr)) throw firstErr;
      // The provider rejected the credential. Refresh ONCE and retry ONCE —
      // never a loop, and never a second attempt on the same token.
      const onAuth = await refreshWithinBudget(opts.refreshBudget, post.platform, post.social_account_id, token);
      if (onAuth.deferred) {
        // D2: not attempted, so nothing is recorded and nothing is parked; next cycle.
        return {
          success: false,
          ingested: 0,
          error: 'Token refresh deferred: the cycle refresh budget is spent',
          failure: 'refresh_deferred',
        };
      }
      const refreshedToken = 'token' in onAuth ? onAuth.token : null;
      if (!refreshedToken?.access_token) {
        await markSocialAccountNeedsReauth(
          post.social_account_id,
          `${post.platform} rejected credential and refresh failed`,
        );
        return {
          success: false,
          ingested: 0,
          error: 'Authentication failed and token refresh failed; reconnection required',
          failure: 'needs_reauth',
        };
      }
      token = refreshedToken;
      try {
        raw = await fetchCommentsWithAdapterFallback(post.platform, platformPostId, token.access_token, youtubeCompanyId);
      } catch (retryErr: any) {
        if (isAuthFailure(retryErr)) {
          // Refreshed credential still rejected — this is unrecoverable.
          await markSocialAccountNeedsReauth(
            post.social_account_id,
            `${post.platform} rejected refreshed credential`,
          );
          return {
            success: false,
            ingested: 0,
            error: 'Authentication failed after token refresh; reconnection required',
            failure: 'needs_reauth',
          };
        }
        throw retryErr;
      }
    }
    const rows = normalizeCommentsForPlatform(scheduled_post_id, post.platform, raw);
    await persistComments(rows);
    const ingested = rows.length;
    console.info('[engagementIngestion] ingestComments completed', {
      scheduled_post_id,
      platform: post.platform,
      platform_post_id: platformPostId,
      ingested,
    });
    let attributionSkipped: IngestAttributionSkipReason | null = null;
    if (ingested > 0) {
      const tenant = await resolveIngestTenant(post);
      if (tenant.state !== 'resolved') {
        attributionSkipped = tenant.state === 'refused' ? tenant.reason : tenant.state;
      }
      if (tenant.state === 'lookup_failed') {
        // Fail closed: attribute nothing rather than attribute to nobody.
        //
        // Writing these rows with organization_id = null is not a recoverable
        // approximation, it is permanent. `resolveThread` keys on
        // (platform, platform_thread_id, organization_id) and matches null with
        // `IS NULL`, so an orphan thread is created and then REUSED by every
        // later failing cycle — while the next SUCCESSFUL cycle, resolving a
        // real company, matches nothing and creates a second, correctly-scoped
        // thread beside it. The messages written during the failure are then
        // stranded in the orphan for good: no tenant-scoped reader selects them
        // (every engagement read filters `.eq('organization_id', ...)`) and no
        // engagement worker selects them (every one filters
        // `.not('organization_id','is',null)`).
        //
        // post_comments already holds the canonical rows, and they are keyed by
        // scheduled_post_id rather than by tenant, so nothing is lost by
        // declining: the next cycle re-reads the same comments and syncs them
        // once the lookup answers.
        console.error('[engagementIngestion] tenant attribution failed; unified sync skipped', {
          reason_code: 'lookup_failed',
          scheduled_post_id,
          platform: post.platform,
          reason: tenant.reason,
        });
      } else if (tenant.state === 'refused') {
        // FIX-1 (owner 2026-11-27): the authorities answered but do not name ONE
        // company (or the account binding is missing/malformed). Picking one
        // would attribute another tenant's engagement; skip exactly like
        // lookup_failed. Ids/counts only — no names, no comment text.
        console.error('[engagementIngestion] tenant attribution refused; unified sync skipped', {
          reason_code: tenant.reason,
          scheduled_post_id,
          platform: post.platform,
          candidate_count: tenant.candidateCount,
        });
      } else if (tenant.state === 'unowned') {
        // Not an error — the post genuinely has no owning company, and
        // inventing one would be worse. Said out loud because it is the
        // condition `backend/scripts/engagementPhase1Validation.js` flags
        // after the fact as "ORGANIZATION_ID NOT POPULATED".
        //
        // FIX-1 (owner 2026-11-27): no longer synced with organization_id null.
        // That write created the tenant-less orphan thread described above; the
        // post_comments rows are kept and a later cycle syncs them once an
        // owner is bound.
        console.warn('[engagementIngestion] ingested engagement has no owning company; unified sync skipped', {
          reason_code: 'unowned',
          scheduled_post_id,
          platform: post.platform,
          candidate_count: 0,
        });
      } else {
        syncToUnifiedEngagement(rows, {
          platform_post_id: platformPostId,
          organization_id: tenant.organizationId,
          platform: post.platform,
          scheduled_post_id,
        }).catch((syncErr: unknown) => {
          // Was `.catch(() => {})`. syncToUnifiedEngagement already handles its
          // own failures, so this only fires if that handling itself throws —
          // in which case discarding it silently is how it would stay unknown.
          console.warn(
            '[engagementIngestion] unified sync rejected',
            syncErr instanceof Error ? syncErr.message : String(syncErr),
          );
        });
      }
      try {
        const { evaluatePostEngagement } = await import('./engagementEvaluationService');
        await evaluatePostEngagement(scheduled_post_id);
      } catch (evalErr: any) {
        console.warn('[engagementIngestion] evaluation trigger failed', evalErr?.message);
      }
    }
    return attributionSkipped
      ? { success: true, ingested, attribution_skipped: attributionSkipped }
      : { success: true, ingested };
  } catch (e: any) {
    // Structured, redacted diagnosis. `statusText` alone made a permanent wrong
    // endpoint ("Not Found") and an expired token ("Unauthorized") look like the
    // same class of problem; the failure kind and provider code separate them.
    const providerDetail = isProviderRequestError(e) ? e.toLogPayload() : {};
    console.warn('[engagementIngestion] ingestComments failed', {
      scheduled_post_id,
      platform: post.platform,
      platform_post_id: platformPostId,
      error: e?.message ?? 'Failed to fetch or persist comments',
      ...providerDetail,
    });
    return {
      success: false,
      ingested: 0,
      error: e?.message ?? 'Failed to fetch or persist comments',
      // PL-265: a meter refusal is not a provider failure (nothing was sent): its own kind, never 'provider'.
      failure: isYouTubeQuotaRefusal(e)
        ? (e.reason === 'quota_unknown' ? 'quota_unknown' : 'quota')
        : isYouTubeMeterNoTenant(e)
          ? 'tenant'
          : isRequestTimeout(e)
        ? 'timeout'
        : isProviderRequestError(e)
          ? (e.kind === 'not_found' ? 'not_found' : e.kind === 'auth' ? 'auth' : 'provider')
          : 'provider',
    };
  }
}

/**
 * Find recently published posts (status = 'published', platform_post_id not null)
 * and ingest comments for each. No scheduler wiring — call this from a job or cron.
 */
export async function ingestRecentPublishedPosts(): Promise<{
  processed: number;
  totalIngested: number;
  errors: { scheduled_post_id: string; error: string }[];
  /**
   * Operator-facing breakdown of the cycle. Additive — existing callers read
   * the three fields above and are unaffected.
   */
  summary: IngestionCycleSummary;
}> {
  // The function is named "recent" and documented as "recently published", but
  // had no date filter — so every 10-minute tick reprocessed the entire lifetime
  // population of published posts, and the failure volume grew with post count.
  //
  // 30 days is chosen from the ingestion semantics, not to quieten logs: late
  // engagement on social posts is real and worth collecting for weeks, while X
  // recent search cannot see replies older than 7 days at all, and LinkedIn
  // comment activity on a month-old post is negligible. 30 days comfortably
  // covers both providers' useful range with headroom.
  const windowStart = new Date(Date.now() - INGEST_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  // `platform` rides along purely for attribution: it lets the cycle summary
  // say WHICH provider is failing without asking ingestComments to carry it
  // back through eight return sites.
  const { data: posts, error } = await ownedDbTable('scheduled_posts')
    .select('id, platform')
    .eq('status', 'published')
    .not('platform_post_id', 'is', null)
    .gte('published_at', windowStart);

  if (error) {
    throw new Error(`Failed to query published posts: ${error.message}`);
  }
  const list = posts ?? [];
  let totalIngested = 0;
  const errors: { scheduled_post_id: string; error: string }[] = [];
  // HARDEN-004: per-post ingestion is independent (network-bound platform
  // fetch + idempotent upserts) — bounded concurrency replaces the strictly
  // sequential loop. Results are aggregated in input order, so totals and the
  // errors array are identical to the sequential run.
  const { mapWithConcurrency, getSchedulerConcurrency } = await import('../scheduler/schedulerBatching');
  const refreshBudget = createRefreshBudget();
  const results = await mapWithConcurrency(list, getSchedulerConcurrency(), (p) => ingestComments(p.id, { refreshBudget }));
  const outcomes: IngestOutcome[] = [];
  // FIX-1: posts whose comments were kept but not synced to the unified model,
  // by reason code. A success, so the health summary does not count it.
  const attributionSkipped: Partial<Record<IngestAttributionSkipReason, number>> = {};
  for (let i = 0; i < results.length; i++) {
    const slot = results[i];
    const result: IngestCommentsResult = (slot.ok && slot.value !== undefined)
      ? slot.value
      // A thrown item has no typed reason of its own; 'provider' is the
      // catch-all, and it is still attributed to the right platform.
      : { success: false, ingested: 0, error: slot.error?.message ?? 'unknown error', failure: 'provider' };
    outcomes.push({
      platform: (list[i] as { platform?: string | null }).platform ?? null,
      success: result.success,
      failure: result.failure ?? null,
    });
    if (result.attribution_skipped) {
      attributionSkipped[result.attribution_skipped] = (attributionSkipped[result.attribution_skipped] ?? 0) + 1;
    }
    if (result.success) {
      totalIngested += result.ingested;
    } else if (result.error) {
      errors.push({ scheduled_post_id: list[i].id, error: result.error });
    }
  }

  // ONE line an operator can act on. Three aggregate numbers could not say
  // which provider was failing or why, which is why weeks of total failure
  // went unnoticed. Counts and typed reasons only — no ids, no URLs, no
  // provider bodies — so it is safe wherever logs are shipped.
  const summary = summarizeIngestionCycle(outcomes, totalIngested);
  // D2b: one provider failing every post for N consecutive cycles is reported at
  // ERROR even when the cycle overall is only degraded, so log alerting catches it.
  summary.failingProviders = updateProviderStreaks(providerFailureStreaks, outcomes, providerFailingCycles());
  for (const f of summary.failingProviders) {
    console.error('[engagementIngestion] provider FAILING', {
      provider: f.provider,
      consecutive_cycles: f.consecutiveCycles,
      attempted: f.attempted,
      by_failure_kind: f.byFailureKind,
    });
  }
  const payload = {
    ...ingestionCycleLogPayload(summary),
    refresh_deferred: refreshBudget.deferred,
    refresh_backed_off: refreshBudget.backedOff,
    ...(Object.keys(attributionSkipped).length > 0 ? { attribution_skipped: attributionSkipped } : {}),
  };
  if (summary.actionable) {
    // Eligible work existed and NOTHING succeeded. This is the only state
    // worth escalating; an idle cycle never reaches here.
    console.error('[engagementIngestion] ingestion cycle FAILING', payload);
  } else {
    console.info('[engagementIngestion] ingestRecentPublishedPosts completed', payload);
  }

  return {
    processed: list.length,
    totalIngested,
    errors,
    summary,
  };
}

export type IngestCommunityResult = {
  success: boolean;
  ingested: number;
  error?: string;
};

/**
 * Ingest messages from a community platform channel.
 * When platform_category = community: uses adapter.fetchComments() and syncs to engagement_messages.
 */
export async function ingestCommunityChannel(
  platformKey: string,
  channelId: string,
  accessToken: string,
  organizationId: string | null
): Promise<IngestCommunityResult> {
  const category = await getPlatformCategory(platformKey);
  if (category !== 'community') {
    return { success: false, ingested: 0, error: `Platform ${platformKey} is not a community platform` };
  }
  const adapter = getPlatformAdapter(platformKey);
  if (!adapter) {
    return { success: false, ingested: 0, error: `No adapter for platform ${platformKey}` };
  }
  try {
    const raw = await adapter.fetchComments({ platformPostId: channelId, accessToken });
    const rows = Array.isArray(raw) ? raw : [];
    const communityRows = rows.filter(
      (r: any) => r?.thread_id != null && r?.message_id != null && r?.platform != null
    );
    if (communityRows.length === 0) {
      return { success: true, ingested: 0 };
    }
    const { syncFromCommunityMessages } = await import('./engagementNormalizationService');
    const result = await syncFromCommunityMessages(communityRows, {
      platform: platformKey,
      organization_id: organizationId,
      channel_id: channelId,
    });
    return { success: true, ingested: result.synced };
  } catch (e: any) {
    return {
      success: false,
      ingested: 0,
      error: e?.message ?? 'Failed to ingest community channel',
    };
  }
}

/**
 * Return comments from DB for a scheduled post (after ingestion).
 */
/**
 * Stored comments for a post. THROWS on a read failure (PL-219, G pass b round 2 item 4): it answered [] and the
 * route reported 200 success with no comments.
 */
export class CommentsReadError extends Error {
  constructor() { super('post_comments read failed'); this.name = 'CommentsReadError'; }
}
export async function getCommentsForScheduledPost(scheduled_post_id: string): Promise<any[]> {
  const { data, error } = await ownedDbTable('post_comments')
    .select('*')
    .eq('scheduled_post_id', scheduled_post_id)
    .order('platform_created_at', { ascending: true });
  if (error) throw new CommentsReadError();
  return data ?? [];
}
