/**
 * YouTube Platform Adapter
 *
 * Implements IPlatformAdapter for YouTube.
 * Uses YouTube Data API v3: https://www.googleapis.com/youtube/v3
 */

import type {
  IPlatformAdapter,
  PublishContentPayload,
  FetchCommentsParams,
  PlatformCredentials,
  PublishResult,
  ConnectionTestResult,
} from './baseAdapter';
import { withRateLimit, fetchJsonWithBearer, COMMENT_FETCH_TIMEOUT_MS } from './baseAdapter';
import { ProviderRequestError, type ProviderFailureKind } from '../engagement/providerRequestError';
import { isYouTubeQuotaRefusal, youtubeReadUnitsFor } from '../youtube/youtubeQuotaLedger';
import { meteredYouTubeRead, requireYouTubeMeterCompany, YouTubeMeterNoTenantError } from '../youtube/youtubeNativeMeter';
import type {
  NativeAccount,
  NativePost,
  RawComment,
  NormalisedEngagementRow,
  PostListOptions,
  CommentListOptions,
} from '../engagement/nativeSources/types';

const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';

/**
 * Bounds on one fetchComments call. Each commentThreads.list / comments.list
 * page costs 1 quota unit (10,000/day by default), and ingestion calls this once
 * per published post per cycle, so the walk is capped rather than exhaustive.
 * Threads come newest first (order=time), so a capped walk keeps the newest.
 */
export const YOUTUBE_COMMENT_LIMITS = {
  /** commentThreads pages (100 threads each) per call. */
  maxThreadPages: 5,
  /** Hard ceiling on provider requests per call. */
  maxRequestsPerCall: 20,
  /** How long a video that answered 403 commentsDisabled is not re-requested (6 h). */
  commentsDisabledBackoffMs: 6 * 60 * 60 * 1000,
  /** Entries kept in EACH in-process backoff / streak map (oldest evicted first). */
  commentsDisabledBackoffMaxEntries: 5000,
  /** Consecutive forbidden / reasonless 403s on one video before it is backed off. */
  forbiddenStreakThreshold: 3,
  /** How long such a video is not re-requested (6 h). */
  forbiddenBackoffMs: 6 * 60 * 60 * 1000,
} as const;

/**
 * Set `key` in an insertion-ordered map, re-inserting it as newest, and evict
 * the oldest entries beyond `maxEntries`, so an in-process map never grows
 * without bound. Exported for tests.
 */
export function setBounded<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * videoId -> time (ms) until which a commentsDisabled video is not re-requested.
 * In-process only: a worker restart forgets it and costs one request per video,
 * which is the pre-YT-01 behaviour. Exported for tests (`.clear()`).
 */
export const youtubeCommentsDisabledBackoff = new Map<string, number>();

/**
 * Per-VIDEO backoff for repeated 403s that are neither a credential reason nor
 * commentsDisabled: reason `forbidden`, or no readable reason (G 12-09 item 3).
 * These are 'provider' (they must not park the channel), so without this the
 * video would cost a quota unit every cycle forever.
 *
 * Keyed by video id ALONE (the adapter never sees the account; a token is not a
 * key). If two tenants ever polled the same video with different accounts, one
 * tenant's 403s would pause the other for up to forbiddenBackoffMs. Engagement
 * polls each company's own posts, so CT accepted this; a per-account backoff is
 * a registered post-launch item. Both maps exported for tests (`.clear()`).
 */
export const youtubeForbiddenStreak = new Map<string, number>();
export const youtubeForbiddenBackoff = new Map<string, number>();

function isForbiddenOrReasonless403(error: unknown): error is ProviderRequestError {
  return error instanceof ProviderRequestError
    && error.status === 403
    && error.kind === 'provider'
    && (error.providerCode === undefined || error.providerCode === 'forbidden');
}

/** Record the outcome of one commentThreads request for the per-video backoffs. */
function recordCommentFetchOutcome(videoId: string, error: unknown): void {
  const limits = YOUTUBE_COMMENT_LIMITS;
  if (error instanceof ProviderRequestError && error.status === 403 && error.providerCode === 'commentsDisabled') {
    setBounded(youtubeCommentsDisabledBackoff, videoId, Date.now() + limits.commentsDisabledBackoffMs, limits.commentsDisabledBackoffMaxEntries);
  }
  // G 12-10 item 6 (CT decision): no provider answer arrived (transport failure,
  // timeout, abort), so it says nothing about the video: the run is untouched.
  if (error !== null && !(error instanceof ProviderRequestError)) return;
  if (!isForbiddenOrReasonless403(error)) {
    // A success or any other PROVIDER answer breaks the run of consecutive 403s.
    youtubeForbiddenStreak.delete(videoId);
    return;
  }
  const streak = (youtubeForbiddenStreak.get(videoId) ?? 0) + 1;
  if (streak < limits.forbiddenStreakThreshold) {
    setBounded(youtubeForbiddenStreak, videoId, streak, limits.commentsDisabledBackoffMaxEntries);
    return;
  }
  youtubeForbiddenStreak.delete(videoId);
  setBounded(youtubeForbiddenBackoff, videoId, Date.now() + limits.forbiddenBackoffMs, limits.commentsDisabledBackoffMaxEntries);
  // Video id + reason only: never the token or the response body.
  console.warn('[youtube] comment fetch backed off after repeated HTTP 403', {
    videoId,
    reason: error.providerCode ?? 'none',
    consecutive: streak,
    backoffMs: limits.forbiddenBackoffMs,
  });
}

/** A typed, non-auth 403 for a video still in a backoff window, or null. */
function backoffError(videoId: string): ProviderRequestError | null {
  const now = Date.now();
  const disabledUntil = youtubeCommentsDisabledBackoff.get(videoId);
  if (disabledUntil !== undefined && now >= disabledUntil) youtubeCommentsDisabledBackoff.delete(videoId);
  const forbiddenUntil = youtubeForbiddenBackoff.get(videoId);
  if (forbiddenUntil !== undefined && now >= forbiddenUntil) youtubeForbiddenBackoff.delete(videoId);
  // The same typed, non-auth answer YouTube gave, without spending a quota unit.
  if (youtubeCommentsDisabledBackoff.has(videoId)) {
    return new ProviderRequestError({
      provider: 'youtube',
      status: 403,
      endpointCategory: 'comments',
      kind: 'provider',
      providerCode: 'commentsDisabled',
      providerMessage: 'Comments are disabled on this video (recent answer; not re-requested until the backoff expires)',
    });
  }
  if (youtubeForbiddenBackoff.has(videoId)) {
    return new ProviderRequestError({
      provider: 'youtube',
      status: 403,
      endpointCategory: 'comments',
      kind: 'provider',
      providerMessage: 'YouTube refused this video\'s comments repeatedly (HTTP 403); not re-requested until the backoff expires',
    });
  }
  return null;
}

/**
 * YouTube error reasons that are NOT a rejected credential, although YouTube
 * sends them as HTTP 403.
 *
 * ProviderRequestError's default maps every 403 to 'auth', and ingestion treats
 * 'auth' as "refresh, retry, then park the account as needs_reauth". YouTube
 * answers 403 `commentsDisabled` for one video whose comments are turned off,
 * 403 `quotaExceeded` when the project's daily quota is spent, and 403
 * `forbidden` for one resource. None is fixed by reconnecting, and a default
 * 'auth' would park the whole channel.
 *
 * So (G 12-09, agreed with CT): a 403 is 'auth' ONLY when a reason names the
 * credential; any other 403, including one with no readable reason, is
 * 'provider'. A 401 stays 'auth'. Reasons are read across all of `errors[]`.
 */
const YOUTUBE_RATE_REASONS = new Set(['quotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded']);
const YOUTUBE_AUTH_403_REASONS = new Set(['insufficientPermissions', 'authError']);

function youTubeFailure(status: number, reasons: string[]): { kind: ProviderFailureKind | undefined; reason: string | undefined } {
  const rate = reasons.find((r) => YOUTUBE_RATE_REASONS.has(r));
  if (rate) return { kind: 'rate_limited', reason: rate };
  if (status === 403) {
    const auth = reasons.find((r) => YOUTUBE_AUTH_403_REASONS.has(r));
    if (auth) return { kind: 'auth', reason: auth };
    // G 12-10 item 5: commentsDisabled ANYWHERE in errors[] decides, so the
    // video takes the commentsDisabled backoff, not the forbidden streak.
    const disabled = reasons.find((r) => r === 'commentsDisabled');
    return { kind: 'provider', reason: disabled ?? reasons[0] };
  }
  return { kind: undefined, reason: reasons[0] }; // classifyStatus default: 401 auth, 404 not_found, 429 rate_limited
}

/**
 * A typed error from a failed YouTube Data API response, carrying the real HTTP
 * status and the deciding `error.errors[].reason` (the matched one, else the
 * first). A plain Error would send ingestion to the legacy fetcher and lose the
 * status, so a 401 would never become needs_reauth.
 */
export async function youTubeProviderError(
  response: { status: number; text: () => Promise<string> },
  endpointCategory: string,
): Promise<ProviderRequestError> {
  const reasons: string[] = [];
  let message: string | undefined;
  try {
    const body = await response.text();
    const parsed = body ? JSON.parse(body) : null;
    const errs = parsed?.error?.errors;
    (Array.isArray(errs) ? errs : []).forEach((e: any) => {
      if (typeof e?.reason === 'string' && e.reason) reasons.push(e.reason.slice(0, 80));
    });
    const m = parsed?.error?.message;
    // Google error messages carry no credential material; cap the length anyway.
    if (typeof m === 'string' && m) message = m.slice(0, 300);
  } catch {
    // Unreadable or non-JSON body: the status alone still classifies the failure.
  }
  const { kind, reason } = youTubeFailure(response.status, reasons);
  return new ProviderRequestError({
    provider: 'youtube',
    status: response.status,
    endpointCategory,
    kind,
    providerCode: reason,
    providerMessage: message,
  });
}

/** One bounded, typed YouTube GET. Every page of one call shares a single abort signal. */
async function youTubeGet(
  path: string,
  query: Record<string, string>,
  accessToken: string,
  signal: AbortSignal,
  endpointCategory: string,
): Promise<any> {
  const u = new URL(`${YOUTUBE_API}/${path}`);
  Object.entries(query).forEach(([k, v]) => u.searchParams.set(k, v));
  const response = await fetch(u.toString(), {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    // Also covers reading the body.
    signal,
  });
  if (!response.ok) throw await youTubeProviderError(response, endpointCategory);
  return response.json();
}

/**
 * The replies YouTube already inlined in each thread (`replies.comments`), as
 * YouTube comment resources: `snippet.parentId` is the top-level comment id and
 * `snippet.videoId` the thread's video (copied from the thread when absent).
 *
 * Replies beyond the inline ones are NOT paged here (G 12-09): each
 * comments.list page costs a quota unit and nothing ingests replies until
 * SOCIAL-3E's hook lands. The threads that have more are listed in
 * `incompleteThreadIds`, so that hook can page exactly those later.
 */
function inlineReplies(threads: any[]): { replies: any[]; incompleteThreadIds: string[] } {
  const replies: any[] = [];
  const incompleteThreadIds: string[] = [];
  const seen = new Set<string>();
  for (const thread of threads) {
    const inline: any[] = Array.isArray(thread?.replies?.comments) ? thread.replies.comments : [];
    inline.forEach((reply) => {
      const id = typeof reply?.id === 'string' ? reply.id : '';
      if (!id || seen.has(id)) return;
      seen.add(id);
      const videoId = reply?.snippet?.videoId ?? thread?.snippet?.videoId ?? null;
      replies.push({ ...reply, snippet: { ...(reply?.snippet ?? {}), parentId: reply?.snippet?.parentId ?? thread?.id, videoId } });
    });
    const total = Number(thread?.snippet?.totalReplyCount ?? 0);
    if (total > inline.length && typeof thread?.id === 'string') incompleteThreadIds.push(thread.id);
  }
  return { replies, incompleteThreadIds };
}

/* ────────────────────────────────────────────────────────────────────────────
 * Native-post engagement: YouTube source functions (package 5b NP-YT).
 *
 * Raw provider reads + the pure normaliser behind nativeSources/youtube.ts,
 * typed against the FROZEN contract (nativeSources/types.ts, SOCIAL-3E,
 * c71f67497: design v2.5 §6 + the pageToken freeze + listChannelComments /
 * listReplies).
 *
 * Rules every function keeps:
 *   - each provider read goes through ONE seam (YouTubeRead). The default is
 *     METERED (5b-pre): meteredYouTubeRead debits the quota ledger under the
 *     account's company before each request. An injected o.read (tests) is
 *     used as given;
 *   - a read with no company (null / blank company_id) is refused with
 *     YT_METER_NO_TENANT before ANY request, injected seam or not (R10);
 *   - a capped read returns exhausted:false + nextPageToken, never a silently
 *     short "complete" answer;
 *   - `since` applies to each row's OWN createdAt (contract); YouTube does not
 *     document whether order=time ranks a thread by its top-level comment or
 *     its latest activity, so a read never stops at the first old thread: it
 *     stops after a page that held NO row in the window (at most one extra page);
 *   - a count YouTube did not send is null, never 0; every time is ISO UTC 'Z';
 *   - failures THROW (contract error table): a provider answer is a typed
 *     ProviderRequestError (quotaExceeded / rateLimitExceeded 403 =>
 *     rate_limited; commentsDisabled / forbidden 403 => provider, per video,
 *     G 12-09); a ledger quota refusal passes through; no answer =>
 *     provider, status 0, 'no_response'.
 * ──────────────────────────────────────────────────────────────────────────── */

/** One YouTube Data API read: resource (e.g. 'commentThreads') + query params. Returns the parsed JSON body. */
export type YouTubeRead = (
  resource: string,
  params: Record<string, string>,
  token: string,
  signal: AbortSignal,
) => Promise<any>;

/**
 * Quota units per page of each read these functions make (documentation: the
 * meter prices each read itself). Derived from the ledger's price table, never
 * hand-written (G F5 on 885616f17).
 */
export const YOUTUBE_NATIVE_READ_UNITS = {
  channels: youtubeReadUnitsFor('channels'),
  playlistItems: youtubeReadUnitsFor('playlistItems'),
  commentThreads: youtubeReadUnitsFor('commentThreads'),
  comments: youtubeReadUnitsFor('comments'),
} as const;

/** The UNMETERED request. Referenced ONLY as the argument of meteredYouTubeRead (pinned by the ledger guard). */
const unmeteredYouTubeRead: YouTubeRead = (resource, params, token, signal) =>
  youTubeGet(resource, params, token, signal, resource === 'channels' || resource === 'playlistItems' ? 'posts' : 'comments');

/**
 * The read seam for ONE native call: refuses a missing company first (R10, before any request, injected seam or
 * not), then the injected read as given, else the metered default under that company.
 */
function readSeamFor(companyId: unknown, o: NativeReadOptions, where: string): YouTubeRead {
  const company = requireYouTubeMeterCompany(companyId, where);
  return o.read ?? meteredYouTubeRead({ companyId: company }, unmeteredYouTubeRead);
}

/** What a RawComment from these functions carries in `resource`: the comment resource and, for a top-level comment, its thread's reply count. */
export type YouTubeRawResource = { comment: any; threadTotalReplyCount: number | null };

type NativeReadOptions = { read?: YouTubeRead; signal?: AbortSignal; timeoutMs?: number };

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const count = (v: unknown): number | null => {
  // YouTube sends counts as numbers in snippets and as strings in statistics.
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : null;
};
const nextToken = (data: any): string | null => str(data?.nextPageToken);
/** An ISO-8601 UTC ('Z') timestamp, or null when absent or unparseable. */
const isoUtc = (v: unknown): string | null => {
  const s = str(v);
  const ms = s ? Date.parse(s) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
/**
 * The signal for ONE read (G F3): a fresh timeout per page, so a long paged
 * read is not cut off by one budget spanning every page. A caller-supplied
 * signal is used as-is for every read: the caller owns that budget.
 */
const signalFor = (o: NativeReadOptions) => o.signal ?? AbortSignal.timeout(o.timeoutMs ?? COMMENT_FETCH_TIMEOUT_MS);
/** true when a row is inside the window: no lower bound, an undated row (cannot be shown outside), or at/after since. */
const inWindow = (createdAt: string | null, sinceMs: number): boolean =>
  !Number.isFinite(sinceMs) || createdAt === null || Date.parse(createdAt) >= sinceMs;

/** A whole number of pages >= 1; anything else THROWS before any read (G F6: never spend a unit on a bad cap). */
function pageCapOf(pageCap: number): number {
  if (typeof pageCap !== 'number' || !Number.isFinite(pageCap) || pageCap < 1) {
    throw new RangeError(`youtube native read: pageCap must be a number >= 1 (got ${String(pageCap)})`);
  }
  return Math.floor(pageCap);
}

/**
 * `since` as epoch ms. null / undefined = no lower bound (NaN) where the
 * contract allows it (comment reads); a value that does not parse THROWS before
 * any read (G F7: never read as "no lower bound").
 */
function sinceMsOf(since: string | null | undefined, required: boolean): number {
  if (since === null || since === undefined) {
    if (required) throw new RangeError('youtube native read: since is required');
    return NaN;
  }
  const ms = typeof since === 'string' && since ? Date.parse(since) : NaN;
  if (!Number.isFinite(ms)) throw new RangeError('youtube native read: since is not a valid ISO time');
  return ms;
}

const categoryOf = (resource: string): 'posts' | 'comments' =>
  resource === 'channels' || resource === 'playlistItems' ? 'posts' : 'comments';

/** A 2xx whose body is not the documented list shape (G F1): a typed provider failure, never "complete, empty". */
function invalidResponse(resource: string, why: string): ProviderRequestError {
  return new ProviderRequestError({
    provider: 'youtube',
    status: 200,
    endpointCategory: categoryOf(resource),
    kind: 'provider',
    providerCode: 'invalid_response',
    providerMessage: `${resource}: ${why}`,
  });
}

/** The page's items; a missing or non-array `items` THROWS invalid_response. A real `items: []` is valid. */
function itemsOf(data: any, resource: string): any[] {
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) throw invalidResponse(resource, 'no items array');
  return data.items;
}

/**
 * A failed read as the contract's typed error. A ProviderRequestError (YouTube
 * answered; quotaExceeded / rateLimitExceeded are already 'rate_limited') and a
 * ledger quota refusal pass through unchanged. Anything else means NO provider
 * answer arrived (network error, timeout, abort, lost response): it becomes a
 * 'provider' failure with status 0, so a caller can never read it as "no
 * comments". Only the error's name is kept (never a URL or token).
 */
function typedReadError(error: unknown, resource: string): unknown {
  if (error instanceof ProviderRequestError || isYouTubeQuotaRefusal(error)) return error;
  // G F3 on 5271b3d73: OUR typed refusals are not a lost provider answer. A missing tenant (the contract maps
  // YT_METER_NO_TENANT to stopped 'tenant') and an unpriceable resource (a code defect) pass through unchanged.
  if (error instanceof YouTubeMeterNoTenantError) return error;
  if (error instanceof Error && error.message.startsWith('YOUTUBE_READ_RESOURCE_UNKNOWN:')) return error;
  const name = typeof (error as any)?.name === 'string' ? String((error as any).name).slice(0, 40) : 'Error';
  return new ProviderRequestError({
    provider: 'youtube',
    status: 0,
    endpointCategory: categoryOf(resource),
    kind: 'provider',
    providerCode: 'no_response',
    providerMessage: `no provider answer (${name})`,
  });
}

async function nativeRead(read: YouTubeRead, resource: string, params: Record<string, string>, token: string, signal: AbortSignal): Promise<any> {
  try {
    return await read(resource, params, token, signal);
  } catch (error) {
    throw typedReadError(error, resource);
  }
}

/** A comment resource as a RawComment (null when it has no id). */
function rawFromComment(
  comment: any,
  fallbackVideoId: string | null,
  parentPlatformId: string | null,
  threadTotalReplyCount: number | null,
  repliesIncomplete: boolean,
): RawComment | null {
  const id = str(comment?.id);
  const s = comment?.snippet ?? {};
  const postId = str(s.videoId) ?? fallbackVideoId;
  if (!id || !postId) return null;
  const resource: YouTubeRawResource = { comment, threadTotalReplyCount };
  return {
    platformCommentId: id,
    platformPostId: postId,
    parentPlatformId: parentPlatformId ?? str(s.parentId),
    createdAt: isoUtc(s.publishedAt),
    authorPlatformId: str(s.authorChannelId?.value),
    ...(repliesIncomplete ? { repliesIncomplete: true } : {}),
    resource,
  };
}

/**
 * The channel's recent uploads, newest first: channels.list (the uploads
 * playlist) then playlistItems.list pages (50 per page). Each page costs 1 unit.
 *
 * Stops when a page holds nothing at or after `since`, at the end of the
 * playlist, or at `pageCap` playlist pages. Only the cap returns
 * exhausted:false. No metrics are read (playlistItems has none), so `metrics`
 * is absent, never zeros. A 2xx without an items array THROWS invalid_response;
 * a channels read with no channel THROWS not_found (account-level stop); a
 * channel with no uploads playlist id THROWS invalid_response (G F1).
 */
export async function listYouTubeRecentUploads(
  acct: NativeAccount,
  token: string,
  o: PostListOptions & NativeReadOptions,
): Promise<{ posts: NativePost[]; exhausted: boolean }> {
  const read = readSeamFor(acct?.company_id, o, 'listYouTubeRecentUploads');
  const sinceMs = sinceMsOf(o.since, true);
  const cap = pageCapOf(o.pageCap);
  const channels = await nativeRead(read, 'channels', { part: 'contentDetails', id: acct.platform_user_id, maxResults: '1' }, token, signalFor(o));
  const channelItems = itemsOf(channels, 'channels');
  if (channelItems.length === 0) {
    throw new ProviderRequestError({
      provider: 'youtube',
      status: 200,
      endpointCategory: 'posts',
      kind: 'not_found',
      providerCode: 'channel_not_found',
      providerMessage: 'channels: no channel for the connected id',
    });
  }
  const uploads = str(channelItems[0]?.contentDetails?.relatedPlaylists?.uploads);
  if (!uploads) throw invalidResponse('channels', 'no uploads playlist id');
  const posts: NativePost[] = [];
  const seen = new Set<string>();
  let pageToken: string | null = null;
  for (let page = 0; page < cap; page += 1) {
    const params: Record<string, string> = { part: 'snippet,contentDetails', playlistId: uploads, maxResults: '50' };
    if (pageToken) params.pageToken = pageToken;
    const data = await nativeRead(read, 'playlistItems', params, token, signalFor(o));
    let anyInWindow = false;
    for (const item of itemsOf(data, 'playlistItems')) {
      const videoId = str(item?.contentDetails?.videoId) ?? str(item?.snippet?.resourceId?.videoId);
      if (!videoId || seen.has(videoId)) continue;
      // videoPublishedAt is when the video went public; snippet.publishedAt is when it joined the playlist.
      const createdAt = isoUtc(item?.contentDetails?.videoPublishedAt) ?? isoUtc(item?.snippet?.publishedAt);
      if (!inWindow(createdAt, sinceMs)) continue;
      anyInWindow = true;
      seen.add(videoId);
      posts.push({ platformPostId: videoId, createdAt, permalink: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` });
    }
    pageToken = nextToken(data);
    if (!pageToken || !anyInWindow) return { posts, exhausted: true };
  }
  return { posts, exhausted: false };
}

type ThreadListing = { rows: RawComment[]; exhausted: boolean; nextPageToken: string | null };

/**
 * Pages commentThreads (order=time, 100 per page, plain text, 1 unit each)
 * for ONE filter: a video (videoId) or the whole channel
 * (allThreadsRelatedToChannelId). Rows: each top-level comment and each reply
 * YouTube inlined, kept when its OWN createdAt is in the window. A top-level
 * comment with more replies than inlined is marked repliesIncomplete (the
 * reply sweep reads the rest). `onRead` sees each read's outcome (the per-video
 * backoffs) with the ORIGINAL error.
 */
async function listCommentThreads(
  companyId: unknown,
  token: string,
  filter: { videoId: string } | { allThreadsRelatedToChannelId: string },
  o: CommentListOptions & NativeReadOptions,
  onRead?: (error: unknown | null) => void,
): Promise<ThreadListing> {
  const read = readSeamFor(companyId, o, 'listCommentThreads');
  const sinceMs = sinceMsOf(o.since, false);
  const cap = pageCapOf(o.pageCap);
  const fallbackVideoId = 'videoId' in filter ? filter.videoId : null;
  const rows: RawComment[] = [];
  const seen = new Set<string>();
  const keep = (r: RawComment | null, evenIfOld = false): boolean => {
    if (!r || seen.has(r.platformCommentId) || (!evenIfOld && !inWindow(r.createdAt, sinceMs))) return false;
    seen.add(r.platformCommentId);
    rows.push(r);
    return true;
  };
  let pageToken: string | null = str(o.pageToken);
  for (let page = 0; page < cap; page += 1) {
    const params: Record<string, string> = { part: 'snippet,replies', ...filter, order: 'time', maxResults: '100', textFormat: 'plainText' };
    if (pageToken) params.pageToken = pageToken;
    let data: any;
    try {
      data = await read('commentThreads', params, token, signalFor(o));
    } catch (error) {
      // The backoffs see the ORIGINAL error: a transport failure says nothing about the video.
      onRead?.(error);
      throw typedReadError(error, 'commentThreads');
    }
    onRead?.(null);
    let anyInWindow = false;
    for (const thread of itemsOf(data, 'commentThreads')) {
      const top = thread?.snippet?.topLevelComment;
      const videoId = str(thread?.snippet?.videoId) ?? str(top?.snippet?.videoId) ?? fallbackVideoId;
      const total = count(thread?.snippet?.totalReplyCount);
      const inline: any[] = Array.isArray(thread?.replies?.comments) ? thread.replies.comments : [];
      const incomplete = total !== null && total > inline.length;
      const parentId = str(top?.id) ?? str(thread?.id);
      const replyRows = inline.map((reply) => rawFromComment(reply, videoId, parentId, null, false));
      // Contract exception (ac84dc601, decided with YT-01): an OLD top-level that is repliesIncomplete is still
      // returned when its thread shows activity in the window (an inlined reply newer than since, or a newer
      // updatedAt), so the reply sweep can reach its un-inlined replies. The writer merge is idempotent.
      const activeInWindow = Number.isFinite(sinceMs) && (
        replyRows.some((r) => r !== null && r.createdAt !== null && Date.parse(r.createdAt) >= sinceMs)
        || (() => { const u = isoUtc(top?.snippet?.updatedAt); return u !== null && Date.parse(u) >= sinceMs; })()
      );
      if (keep(rawFromComment(top, videoId, null, total, incomplete), incomplete && activeInWindow)) anyInWindow = true;
      replyRows.forEach((r) => { if (keep(r)) anyInWindow = true; });
    }
    pageToken = nextToken(data);
    if (!pageToken || !anyInWindow) return { rows, exhausted: true, nextPageToken: null };
  }
  return { rows, exhausted: false, nextPageToken: pageToken };
}

/**
 * Comments on ONE video (the contract's listComments: resume or backfill of a
 * named post). The per-video backoffs (commentsDisabled, repeated 403) apply
 * as in fetchComments: a backed-off video is answered without a read.
 */
export async function listYouTubeVideoComments(
  acct: NativeAccount,
  token: string,
  post: NativePost,
  o: CommentListOptions & NativeReadOptions,
): Promise<ThreadListing> {
  requireYouTubeMeterCompany(acct?.company_id, 'listYouTubeVideoComments'); // R10: before the backoff answer too
  const videoId = post.platformPostId;
  const backedOff = backoffError(videoId);
  if (backedOff) throw backedOff;
  return listCommentThreads(acct.company_id, token, { videoId }, o, (error) => recordCommentFetchOutcome(videoId, error));
}

/**
 * Every comment thread on the channel's videos (the contract's
 * listChannelComments: discovery, 1 unit per 100 threads for the whole
 * channel). Each row's platformPostId is its video id. Posts (community
 * posts) are not returned by YouTube for this filter.
 */
export async function listYouTubeChannelComments(
  acct: NativeAccount,
  token: string,
  o: CommentListOptions & NativeReadOptions,
): Promise<ThreadListing> {
  return listCommentThreads(acct?.company_id, token, { allThreadsRelatedToChannelId: acct?.platform_user_id }, o);
}

/**
 * Every reply to one top-level comment (comments.list?parentId, 100 per page,
 * plain text, 1 unit each): the reply sweep's read (contract listReplies).
 * comments.list has no time order, so there is no early stop: it pages to the
 * end or to `pageCap` (then exhausted:false + nextPageToken). Rows outside
 * `since` (their own createdAt) are left out.
 */
export async function fetchYouTubeCommentReplies(
  companyId: string,
  token: string,
  o: { parentId: string; videoId: string } & CommentListOptions & NativeReadOptions,
): Promise<ThreadListing> {
  const read = readSeamFor(companyId, o, 'fetchYouTubeCommentReplies');
  const sinceMs = sinceMsOf(o.since, false);
  const cap = pageCapOf(o.pageCap);
  const rows: RawComment[] = [];
  const seen = new Set<string>();
  let pageToken: string | null = str(o.pageToken);
  for (let page = 0; page < cap; page += 1) {
    const params: Record<string, string> = { part: 'snippet', parentId: o.parentId, maxResults: '100', textFormat: 'plainText' };
    if (pageToken) params.pageToken = pageToken;
    const data = await nativeRead(read, 'comments', params, token, signalFor(o));
    for (const c of itemsOf(data, 'comments')) {
      // The parent's video, always: the reply belongs to that thread.
      const r = rawFromComment({ ...c, snippet: { ...(c?.snippet ?? {}), videoId: o.videoId } }, o.videoId, o.parentId, null, false);
      if (r && !seen.has(r.platformCommentId) && inWindow(r.createdAt, sinceMs)) { seen.add(r.platformCommentId); rows.push(r); }
    }
    pageToken = nextToken(data);
    if (!pageToken) return { rows, exhausted: true, nextPageToken: null };
  }
  return { rows, exhausted: false, nextPageToken: pageToken };
}

/**
 * PURE: one RawComment as a contract row. The connected channel's own
 * comments and replies (author channel id == the account's channel id) are
 * 'outgoing'; everything else, including an author YouTube did not name, is
 * 'incoming'. Returns null for a resource with no id or no text.
 */
export function normaliseYouTubeComment(acct: NativeAccount, raw: RawComment): NormalisedEngagementRow | null {
  const res = (raw?.resource ?? {}) as Partial<YouTubeRawResource>;
  const comment = res.comment ?? {};
  const s = comment?.snippet ?? {};
  const id = str(raw?.platformCommentId) ?? str(comment?.id);
  if (!id) return null;
  const content = typeof s.textDisplay === 'string' ? s.textDisplay : typeof s.textOriginal === 'string' ? s.textOriginal : null;
  if (content === null) return null;
  const authorId = raw.authorPlatformId ?? str(s.authorChannelId?.value);
  const profileUrl = str(s.authorChannelUrl);
  const handle = profileUrl ? /\/@([^/?#]+)/.exec(profileUrl)?.[1] ?? null : null;
  const isReply = raw.parentPlatformId !== null && raw.parentPlatformId !== undefined;
  return {
    platform_message_id: id,
    platform_parent_id: isReply ? raw.parentPlatformId : null,
    message_type: isReply ? 'reply' : 'comment',
    direction: authorId !== null && authorId === acct.platform_user_id ? 'outgoing' : 'incoming',
    content,
    platform_created_at: isoUtc(raw.createdAt) ?? isoUtc(s.publishedAt),
    author: {
      platform_user_id: authorId,
      username: handle ? safeDecode(handle) : null,
      display_name: str(s.authorDisplayName),
      profile_url: profileUrl,
    },
    like_count: count(s.likeCount),
    reply_count: isReply ? null : (res.threadTotalReplyCount ?? null),
    raw_payload: { youtube_comment_id: id, video_id: raw.platformPostId, parent_id: isReply ? raw.parentPlatformId : null },
  };
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

async function fetchJson(url: string, token: string, params?: Record<string, string>): Promise<any> {
  const u = new URL(url);
  if (params) {
    Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  }
  const response = await fetch(u.toString(), {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });
  const text = await response.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    const msg = data?.error?.message || `YouTube request failed (${response.status})`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return data;
}

export const youtubeAdapter: IPlatformAdapter = {
  platformKey: 'youtube',

  async publishContent(_payload: PublishContentPayload, _credentials: PlatformCredentials): Promise<PublishResult> {
    return withRateLimit('youtube', async () => {
    if (process.env.USE_MOCK_PLATFORMS === 'true') {
      return {
        success: true,
        platform_post_id: `mock_youtube_${Date.now()}`,
        post_url: `https://www.youtube.com/watch?v=${Date.now()}`,
      };
    }
    return {
      success: false,
      error: 'YouTube publish requires channel/video upload flow - use existing platformAdapter',
    };
    });
  },

  /**
   * 5b-pre (CT D3 (i), a deliberate FAIL-CLOSED change to a dead path): this legacy reply has NO production caller
   * (pinned by a repo scan) and was never metered. A YouTube reply is sent ONLY by the community-AI connector
   * (platformConnectors/youtubeConnector.ts), which meters it first. So this refuses before any request.
   */
  async replyToComment(
    _threadId: string,
    _message: string,
    _credentials: PlatformCredentials
  ): Promise<{ success: boolean; error?: string }> {
    return { success: false, error: 'YOUTUBE_REPLY_VIA_CONNECTOR_ONLY' };
  },

  async likeComment(
    _messageId: string,
    _credentials: PlatformCredentials
  ): Promise<{ success: boolean; error?: string }> {
    return { success: false, error: 'YouTube like via API requires commentThreads/replies - not implemented' };
  },

  /**
   * Comments on one video: every top-level thread (paginated, newest first) in
   * `items`, exactly as before, so the existing normaliser is unchanged.
   *
   * Replies come back separately in `replies`, as YouTube comment resources
   * (`snippet.parentId` = top-level comment id, `snippet.videoId` = video). They
   * are deliberately NOT mixed into `items`: until the ingestion hook links a
   * reply to its parent (and leaves out the channel's own replies), a reply
   * would show in the inbox as a new top-level comment.
   *
   * `pagination.truncated` is true when a limit in YOUTUBE_COMMENT_LIMITS
   * stopped the walk, so a capped read is never mistaken for a complete one.
   * Every failure throws a ProviderRequestError with the real status.
   *
   * PL-265: each page is METERED under params.organizationId (the native read seam: one debit BEFORE each request).
   * No company => YouTubeMeterNoTenantError before any debit or request; a ledger refusal => YouTubeQuotaRefusedError
   * and that page is not requested. Neither is a provider answer, so neither touches the 403 backoff.
   */
  async fetchComments(params: FetchCommentsParams): Promise<unknown> {
    const read = readSeamFor(params.organizationId, {}, 'youtubeAdapter.fetchComments');
    const backedOff = backoffError(params.platformPostId);
    if (backedOff) throw backedOff;
    return withRateLimit('youtube', async () => {
    const signal = AbortSignal.timeout(params.timeoutMs ?? COMMENT_FETCH_TIMEOUT_MS);
    const budget = { remaining: YOUTUBE_COMMENT_LIMITS.maxRequestsPerCall };
    const threads: any[] = [];
    let first: any = null;
    let pageToken: string | undefined;
    let pages = 0;
    let truncated = false;
    while (true) {
      if (pages >= YOUTUBE_COMMENT_LIMITS.maxThreadPages || budget.remaining <= 0) { truncated = true; break; }
      budget.remaining -= 1;
      pages += 1;
      const query: Record<string, string> = {
        part: 'snippet,replies',
        videoId: params.platformPostId,
        order: 'time',
        maxResults: '100',
      };
      if (pageToken) query.pageToken = pageToken;
      let data: any;
      try {
        data = await read('commentThreads', query, params.accessToken, signal);
      } catch (error) {
        recordCommentFetchOutcome(params.platformPostId, error);
        throw error;
      }
      recordCommentFetchOutcome(params.platformPostId, null);
      if (first === null) first = data;
      if (Array.isArray(data?.items)) threads.push(...data.items);
      pageToken = typeof data?.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : undefined;
      if (!pageToken) break;
    }
    const { replies, incompleteThreadIds } = inlineReplies(threads);
    const { nextPageToken: _omit, ...meta } = (first && typeof first === 'object') ? first : ({} as any);
    return {
      ...meta,
      items: threads,
      replies,
      // Threads with more replies than YouTube inlined (not paged here; see inlineReplies).
      replies_incomplete_thread_ids: incompleteThreadIds,
      pagination: { thread_pages: pages, truncated },
    };
    });
  },

  async testConnection(credentials: PlatformCredentials): Promise<ConnectionTestResult> {
    return withRateLimit('youtube', async () => {
      try {
        const data = await fetchJson(
          `${YOUTUBE_API}/channels`,
          credentials.access_token,
          { part: 'snippet', mine: 'true' }
        );
        const items = data?.items ?? [];
        if (items.length > 0) {
          return { success: true, message: 'Connection test passed' };
        }
        return { success: true, message: 'Token valid (no channels)' };
      } catch (e: any) {
        return { success: false, error: e?.message || 'Connection test failed' };
      }
    });
  },
};
