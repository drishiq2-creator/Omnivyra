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

  async replyToComment(
    threadId: string,
    message: string,
    credentials: PlatformCredentials
  ): Promise<{ success: boolean; error?: string }> {
    return withRateLimit('youtube', async () => {
    try {
      const body = {
        snippet: {
          parentId: threadId,
          textOriginal: message,
        },
      };
      const res = await fetch(
        `${YOUTUBE_API}/comments?part=snippet`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${credentials.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error?.message || 'YouTube reply failed');
      }
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e?.message || 'YouTube reply failed' };
    }
    });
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
   */
  async fetchComments(params: FetchCommentsParams): Promise<unknown> {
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
        data = await youTubeGet('commentThreads', query, params.accessToken, signal, 'comments');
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
