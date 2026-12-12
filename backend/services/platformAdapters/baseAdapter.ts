/**
 * Base Platform Adapter Interface
 *
 * Unified interface for platform operations: publishing, engagement, ingestion, and connection testing.
 * Implementations live in platformAdapters/ (linkedinAdapter, twitterAdapter, etc.).
 *
 * Existing flows (backend/adapters/platformAdapter, platformConnectors) remain canonical.
 * These adapters provide a parallel path for ingestion and test-connection.
 *
 * Adapter guidelines:
 * - Call withRateLimit(platformKey) before each platform API request
 * - Call validatePublishPolicy(platformKey, payload) before publishContent
 */

import { checkRateLimit } from '../platformRateLimitService';
import { validatePublishPolicy } from '../../constants/platformPolicies';

export type PublishContentPayload = {
  content: string;
  title?: string;
  hashtags?: string[];
  media_urls?: string[];
  platform_post_id?: string;
  template_name?: string;
};

/**
 * Per-request abort for comment fetches (ms). recentPublishedPostsIngest re-arms only
 * after its body returns and its lease keeps renewing while the body runs, so ONE
 * provider request that never answers would stop comment ingestion for every tenant
 * until a restart. Every comment fetch on that path is aborted after this long; an
 * abort is an ordinary per-post failure.
 */
export const COMMENT_FETCH_TIMEOUT_MS = 15_000;

export type FetchCommentsParams = {
  platformPostId: string;
  accessToken: string;
  /** Override for COMMENT_FETCH_TIMEOUT_MS (tests). */
  timeoutMs?: number;
  /**
   * PL-265: the company the read is charged to (social_accounts.company_id of the post's account). Read by the
   * YouTube adapter only: its comment read is metered under this company, and a read without one is refused before
   * any request (YT_METER_NO_TENANT). Other adapters ignore it.
   */
  organizationId?: string | null;
};

export type PlatformCredentials = {
  access_token: string;
  refresh_token?: string | null;
  expires_at?: string | null;
};

export type PublishResult = {
  success: boolean;
  platform_post_id?: string;
  post_url?: string;
  error?: string;
};

export type ConnectionTestResult = {
  success: boolean;
  message?: string;
  error?: string;
};

export interface IPlatformAdapter {
  readonly platformKey: string;

  /** Publish content. May throw or return error result. */
  publishContent(contentPayload: PublishContentPayload, credentials: PlatformCredentials): Promise<PublishResult>;

  /** Reply to a comment/thread. threadId is platform post or comment URN. */
  replyToComment(threadId: string, message: string, credentials: PlatformCredentials): Promise<{ success: boolean; error?: string }>;

  /** Like a comment or post. messageId is platform comment/post ID. */
  likeComment(messageId: string, credentials: PlatformCredentials): Promise<{ success: boolean; error?: string }>;

  /** Fetch comments for a platform post. Returns raw API response for normalizer. */
  fetchComments(params: FetchCommentsParams): Promise<unknown>;

  /** Test connection with credentials. */
  testConnection(credentials: PlatformCredentials): Promise<ConnectionTestResult>;
}

/**
 * Wrap a platform request with rate limit check.
 * Call at the start of each adapter method that makes platform API calls.
 */
export async function withRateLimit<T>(platformKey: string, fn: () => Promise<T>): Promise<T> {
  checkRateLimit(platformKey);
  return fn();
}

/**
 * Validate publish payload against platform policy. Throws PlatformPolicyError if invalid.
 */
export function enforcePublishPolicy(platformKey: string, payload: PublishContentPayload): void {
  validatePublishPolicy(platformKey, {
    content: payload.content,
    media_urls: payload.media_urls,
    template_name: payload.template_name,
  });
}

export type FetchJsonWithBearerOptions = {
  init?: RequestInit & { headers?: Record<string, string> };
  extraHeaders?: Record<string, string>;
  getErrorMsg?: (data: any, status: number) => string;
  /**
   * Max 429 retries before throwing. Default: 2.
   * Each retry waits for the Retry-After header value (or exponential backoff).
   */
  maxRetries?: number;
};

/**
 * Shared HTTP helper for Bearer-authenticated platform API calls.
 * Handles 429 rate-limit responses: reads Retry-After header and waits before
 * retrying up to maxRetries times (default 2).
 */
export async function fetchJsonWithBearer(
  url: string,
  token: string,
  opts?: FetchJsonWithBearerOptions
): Promise<any> {
  const { init = {}, extraHeaders = {}, getErrorMsg, maxRetries = 2 } = opts ?? {};
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...(init.body ? { 'Content-Type': 'application/json' } : { Accept: 'application/json' }),
    ...(init.headers as Record<string, string> | undefined),
    ...extraHeaders,
  };

  let attempt = 0;
  while (true) {
    // ssrf-ok: url is a fixed platform API host built by subclass adapters
    const response = await fetch(url, { ...init, headers });
    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }

    // ── 429 Rate-limited ──────────────────────────────────────────────────
    if (response.status === 429 && attempt < maxRetries) {
      const retryAfterRaw = response.headers.get('Retry-After')
        ?? response.headers.get('X-RateLimit-Reset-After')
        ?? response.headers.get('x-rate-limit-reset');

      let delayMs: number;
      if (retryAfterRaw) {
        const parsed = Number(retryAfterRaw);
        // Retry-After is seconds (RFC 7231) or an epoch timestamp
        delayMs = parsed > 1_000_000_000
          ? Math.max(0, parsed * 1000 - Date.now())   // epoch
          : parsed * 1000;                              // seconds
      } else {
        // Exponential fallback: 5s, 10s, 20s …
        delayMs = 5000 * Math.pow(2, attempt);
      }

      console.warn(
        `[fetchJsonWithBearer] 429 rate-limited — waiting ${delayMs}ms before retry ${attempt + 1}/${maxRetries}`,
        { url: url.split('?')[0] },
      );
      await new Promise((r) => setTimeout(r, delayMs));
      attempt++;
      continue;
    }

    if (!response.ok) {
      const msg = getErrorMsg
        ? getErrorMsg(data, response.status)
        : data?.message || data?.error || data?.detail || data?.error_message
          || `Request failed (${response.status})`;
      throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }

    return data;
  }
}
