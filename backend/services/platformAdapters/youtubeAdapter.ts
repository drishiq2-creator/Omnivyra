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
  /** comments.list pages (100 replies each) per thread whose replies were cut short. */
  maxReplyPagesPerThread: 2,
  /** Hard ceiling on provider requests per call, across threads and replies. */
  maxRequestsPerCall: 20,
} as const;

/**
 * YouTube error reasons that are NOT a rejected credential, although YouTube
 * sends them as HTTP 403.
 *
 * ProviderRequestError's default maps every 403 to 'auth', and ingestion treats
 * 'auth' as "refresh, retry, then park the account as needs_reauth". YouTube
 * answers 403 `commentsDisabled` for one video whose comments are turned off,
 * and 403 `quotaExceeded` when the project's daily quota is spent. Neither is
 * fixed by reconnecting, and a default 'auth' would park the whole channel.
 */
const YOUTUBE_RATE_REASONS = new Set(['quotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded']);
const YOUTUBE_NON_AUTH_403_REASONS = new Set(['commentsDisabled']);

function youTubeFailureKind(status: number, reason: string | undefined): ProviderFailureKind | undefined {
  if (reason && YOUTUBE_RATE_REASONS.has(reason)) return 'rate_limited';
  if (status === 403 && reason && YOUTUBE_NON_AUTH_403_REASONS.has(reason)) return 'provider';
  return undefined; // classifyStatus default: 401/403 auth, 404 not_found, 429 rate_limited
}

/**
 * A typed error from a failed YouTube Data API response, carrying the real HTTP
 * status and the first `error.errors[].reason`. A plain Error would send
 * ingestion to the legacy fetcher and lose the status, so a 401 would never
 * become needs_reauth.
 */
export async function youTubeProviderError(
  response: { status: number; text: () => Promise<string> },
  endpointCategory: string,
): Promise<ProviderRequestError> {
  let reason: string | undefined;
  let message: string | undefined;
  try {
    const body = await response.text();
    const parsed = body ? JSON.parse(body) : null;
    const r = parsed?.error?.errors?.[0]?.reason;
    if (typeof r === 'string' && r) reason = r.slice(0, 80);
    const m = parsed?.error?.message;
    // Google error messages carry no credential material; cap the length anyway.
    if (typeof m === 'string' && m) message = m.slice(0, 300);
  } catch {
    // Unreadable or non-JSON body: the status alone still classifies the failure.
  }
  return new ProviderRequestError({
    provider: 'youtube',
    status: response.status,
    endpointCategory,
    kind: youTubeFailureKind(response.status, reason),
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
 * Read every reply of the threads whose inline `replies` were cut short.
 *
 * commentThreads.list returns at most a few replies inline (`replies.comments`),
 * while `snippet.totalReplyCount` gives the true count. The rest are only
 * available from comments.list?parentId=<thread id>. Replies are returned as
 * YouTube comment resources: `snippet.parentId` is the top-level comment id, and
 * `snippet.videoId` is the thread's video (copied from the thread when absent).
 */
async function collectReplies(
  threads: any[],
  accessToken: string,
  signal: AbortSignal,
  budget: { remaining: number },
): Promise<{ replies: any[]; truncated: boolean }> {
  const replies: any[] = [];
  const seen = new Set<string>();
  let truncated = false;
  const push = (reply: any, thread: any) => {
    const id = typeof reply?.id === 'string' ? reply.id : '';
    if (!id || seen.has(id)) return;
    seen.add(id);
    const videoId = reply?.snippet?.videoId ?? thread?.snippet?.videoId ?? null;
    replies.push({ ...reply, snippet: { ...(reply?.snippet ?? {}), parentId: reply?.snippet?.parentId ?? thread?.id, videoId } });
  };
  for (const thread of threads) {
    const inline: any[] = Array.isArray(thread?.replies?.comments) ? thread.replies.comments : [];
    inline.forEach((r) => push(r, thread));
    const total = Number(thread?.snippet?.totalReplyCount ?? 0);
    if (!(total > inline.length) || typeof thread?.id !== 'string') continue;
    let pageToken: string | undefined;
    for (let page = 0; page < YOUTUBE_COMMENT_LIMITS.maxReplyPagesPerThread; page += 1) {
      if (budget.remaining <= 0) { truncated = true; break; }
      budget.remaining -= 1;
      const query: Record<string, string> = { part: 'snippet', parentId: thread.id, maxResults: '100', textFormat: 'plainText' };
      if (pageToken) query.pageToken = pageToken;
      const data = await youTubeGet('comments', query, accessToken, signal, 'replies');
      (Array.isArray(data?.items) ? data.items : []).forEach((r: any) => push(r, thread));
      pageToken = typeof data?.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : undefined;
      if (!pageToken) break;
      if (page === YOUTUBE_COMMENT_LIMITS.maxReplyPagesPerThread - 1) truncated = true;
    }
  }
  return { replies, truncated };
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
      const data = await youTubeGet('commentThreads', query, params.accessToken, signal, 'comments');
      if (first === null) first = data;
      if (Array.isArray(data?.items)) threads.push(...data.items);
      pageToken = typeof data?.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : undefined;
      if (!pageToken) break;
    }
    const { replies, truncated: repliesTruncated } = await collectReplies(threads, params.accessToken, signal, budget);
    const { nextPageToken: _omit, ...meta } = (first && typeof first === 'object') ? first : ({} as any);
    return {
      ...meta,
      items: threads,
      replies,
      pagination: { thread_pages: pages, truncated: truncated || repliesTruncated },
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
