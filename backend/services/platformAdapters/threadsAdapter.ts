/**
 * Threads (Meta) Platform Adapter — TH-01 / HP-3.
 *
 * Threads API: graph.threads.net/v1.0 (graph.threads.com serves the same API).
 * Facts below are from developers.facebook.com/documentation/threads (read 2026-12-09):
 *   - every endpoint needs `threads_basic`; publishing needs `threads_content_publish`;
 *     replying (reply_to_id) needs `threads_manage_replies`; reading replies is scoped
 *     `threads_read_replies` (requested by the connect flow; checked here).
 *   - Threads tokens come ONLY from the Threads authorization window
 *     (threads.com/oauth/authorize). A Facebook/Instagram token or scope never
 *     authorises a Threads operation: every operation below checks the account's
 *     granted_scopes for the threads_* scope it needs and refuses otherwise.
 *   - publish is two steps: POST /me/threads (container) -> POST /me/threads_publish.
 *     An unpublished container never becomes a post and expires after 24h.
 *     Re-publishing the same creation_id returns the existing post id.
 *   - text limit 500 characters, emojis counted as their UTF-8 byte length;
 *     more than 5 links fails (THREADS_API__LINK_LIMIT_EXCEEDED).
 *   - limits per profile: 250 posts / 1,000 replies per rolling 24h.
 *
 * OUTCOME CONTRACT (publishToThreads, used by the publish dispatcher seam):
 *   - success only with a created post id from the provider;
 *   - `delivery: 'not_sent'` when the threads_publish request was never sent
 *     (pre-checks, scope, container creation or media processing failed);
 *   - a readable 4xx answer to threads_publish -> THREADS_PUBLISH_REJECTED_* (definite
 *     in fact; proposed for NO_POST_CREATED_CODES via CT, uncertain until then);
 *   - transport / 408 / 5xx / 2xx-without-id on threads_publish -> one reconciliation
 *     (container status; if PUBLISHED, the idempotent re-publish returns the id),
 *     else THREADS_PUBLISH_OUTCOME_UNKNOWN (never resent).
 */

import type {
  IPlatformAdapter,
  PublishContentPayload,
  FetchCommentsParams,
  PlatformCredentials,
  PublishResult as AdapterPublishResult,
  ConnectionTestResult,
} from './baseAdapter';
import { withRateLimit, COMMENT_FETCH_TIMEOUT_MS } from './baseAdapter';
import type { PublishResult } from '../../adapters/platformAdapterTypes';
import { normaliseStoredScopes } from '../../auth/oauthScopePersistence';
import { providerErrorFromResponse, ProviderRequestError } from '../engagement/providerRequestError';
import { THREADS_REPLY_FIELDS } from '../engagement/threadsCommentNormaliser';

export const THREADS_API = 'https://graph.threads.net/v1.0';

export const THREADS_SCOPES = {
  basic: 'threads_basic',
  publish: 'threads_content_publish',
  readReplies: 'threads_read_replies',
  manageReplies: 'threads_manage_replies',
} as const;

export const THREADS_SCOPES_FOR = {
  publish: [THREADS_SCOPES.basic, THREADS_SCOPES.publish],
  reply: [THREADS_SCOPES.basic, THREADS_SCOPES.publish, THREADS_SCOPES.manageReplies],
  readReplies: [THREADS_SCOPES.basic, THREADS_SCOPES.readReplies],
} as const;

export const THREADS_TEXT_LIMIT = 500;
export const THREADS_LINK_LIMIT = 5;
/** Docs: carousels take up to 20 items; carousel publishing is not built, so more than one item is refused. */
export const THREADS_MAX_SINGLE_MEDIA = 1;
/** Pages of replies fetched per post per ingest (50 each). */
export const THREADS_REPLY_MAX_PAGES = 4;

/** The granted threads_* scopes missing for an operation ([] = authorised). Unknown/absent scopes = all missing. */
export function missingThreadsScopes(grantedScopes: unknown, needed: readonly string[]): string[] {
  const granted = new Set(normaliseStoredScopes(grantedScopes));
  return needed.filter((s) => !granted.has(s));
}

const EMOJI_GRAPHEME = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

/**
 * Length as Threads counts it: one per character, except that an emoji counts as
 * its UTF-8 byte length (docs, posts page). Grapheme segmentation keeps a
 * multi-code-point emoji together.
 */
export function threadsTextLength(text: string): number {
  const Segmenter = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
  const graphemes = Segmenter ? Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment) : Array.from(text);
  let n = 0;
  for (const g of graphemes) n += EMOJI_GRAPHEME.test(g) ? Buffer.byteLength(g, 'utf8') : 1;
  return n;
}

export function countLinks(text: string): number {
  return (text.match(/\bhttps?:\/\/[^\s]+/gi) ?? []).length;
}

const isVideoUrl = (url: string) => /\.(mp4|mov)(\?|#|$)/i.test(url);

type MetaError = { code?: number; error_subcode?: number; message?: string; type?: string; is_transient?: boolean };

/**
 * Meta error-body codes: 190 = invalid token; 10 / 200-299 = permission; 4/17/32/613 = rate limits;
 * 1 (unknown) / 2 (service temporarily unavailable) or `is_transient: true` = a transient server-side
 * failure, which is AMBIGUOUS (CT G NB-1): after threads_publish it cannot prove nothing was posted.
 */
function classifyMeta(status: number, err: MetaError | undefined): 'unauthorized' | 'permission' | 'rate_limit' | 'validation' | 'ambiguous' {
  const code = typeof err?.code === 'number' ? err.code : null;
  if (status === 401 || code === 190) return 'unauthorized';
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613) return 'rate_limit';
  if (status === 403 || code === 10 || (code !== null && code >= 200 && code <= 299)) return 'permission';
  if (status === 408 || status >= 500) return 'ambiguous';
  if (code === 1 || code === 2 || err?.is_transient === true) return 'ambiguous';
  return 'validation';
}

type CallResult =
  | { kind: 'ok'; status: number; body: any }
  | { kind: 'http'; status: number; body: any }
  | { kind: 'transport'; message: string };

async function threadsCall(url: string, init: RequestInit, timeoutMs?: number): Promise<CallResult> {
  let response: Response;
  try {
    // ssrf-ok: fixed Threads API host
    response = await fetch(url, timeoutMs ? { ...init, signal: AbortSignal.timeout(timeoutMs) } : init);
  } catch (e: any) {
    return { kind: 'transport', message: String(e?.message ?? e).slice(0, 200) };
  }
  let text = '';
  try {
    text = await response.text();
  } catch (e: any) {
    return { kind: 'transport', message: `body unreadable (${response.status})` };
  }
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return response.ok ? { kind: 'ok', status: response.status, body } : { kind: 'http', status: response.status, body };
}

const postForm = (path: string, token: string, params: Record<string, string>) =>
  threadsCall(`${THREADS_API}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });

const getJson = (path: string, token: string, timeoutMs?: number) =>
  threadsCall(`${THREADS_API}/${path}`, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }, timeoutMs);

const idFrom = (body: any): string | null =>
  body && typeof body.id === 'string' && body.id.trim() ? body.id.trim() : body && typeof body.id === 'number' ? String(body.id) : null;

const metaMessage = (body: any, fallback: string) =>
  (typeof body?.error?.message === 'string' && body.error.message ? body.error.message : fallback).slice(0, 300);

const notSent = (code: string, message: string, retryable: boolean): PublishResult => ({
  success: false,
  error: { code, message, retryable, delivery: 'not_sent' },
});

export type ThreadsPublishInput = {
  text: string;
  mediaUrls?: string[];
  /** Reply target (a post or reply id). Present = a reply, which needs threads_manage_replies. */
  replyToId?: string | null;
};

export type ThreadsPublishOptions = {
  sleep?: (ms: number) => Promise<void>;
  mediaPollIntervalMs?: number;
  mediaPollMaxAttempts?: number;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Pre-send validation shared by posts and replies. Returns a not_sent failure, or null when OK. */
export function validateThreadsPublishInput(input: ThreadsPublishInput): PublishResult | null {
  const text = typeof input.text === 'string' ? input.text : '';
  const media = (input.mediaUrls ?? []).filter((u) => typeof u === 'string' && u.trim());
  if (!text.trim() && media.length === 0) return notSent('THREADS_EMPTY_POST', 'Nothing to publish: no text and no media', false);
  const len = threadsTextLength(text);
  if (len > THREADS_TEXT_LIMIT) {
    return notSent('THREADS_TEXT_TOO_LONG', `Text is ${len} of ${THREADS_TEXT_LIMIT} allowed characters (emojis count as UTF-8 bytes); shorten it, it is never truncated`, false);
  }
  if (countLinks(text) > THREADS_LINK_LIMIT) {
    return notSent('THREADS_TOO_MANY_LINKS', `Threads rejects posts with more than ${THREADS_LINK_LIMIT} links`, false);
  }
  if (media.length > THREADS_MAX_SINGLE_MEDIA) {
    return notSent('MEDIA_WOULD_BE_STRIPPED', `Threads carousel publishing is not supported yet; ${media.length} media items would be cut to one`, false);
  }
  return null;
}

/**
 * Core two-step publish (post or reply). Caller has already checked scopes.
 * Never truncates, never reports success without a provider-created id.
 */
export async function publishThreadsCore(input: ThreadsPublishInput, token: string, opts: ThreadsPublishOptions = {}): Promise<PublishResult> {
  const invalid = validateThreadsPublishInput(input);
  if (invalid) return invalid;
  const sleep = opts.sleep ?? defaultSleep;
  const pollEvery = opts.mediaPollIntervalMs ?? 5_000;
  const pollMax = opts.mediaPollMaxAttempts ?? 12;

  const mediaUrl = (input.mediaUrls ?? []).find((u) => typeof u === 'string' && u.trim()) ?? null;
  const container: Record<string, string> = {};
  if (input.text) container.text = input.text;
  if (mediaUrl && isVideoUrl(mediaUrl)) {
    container.media_type = 'VIDEO';
    container.video_url = mediaUrl;
  } else if (mediaUrl) {
    container.media_type = 'IMAGE';
    container.image_url = mediaUrl;
  } else {
    container.media_type = 'TEXT';
  }
  if (input.replyToId) container.reply_to_id = input.replyToId;

  // Step 1: container. Any failure here: threads_publish was never sent, nothing was posted.
  const created = await postForm('me/threads', token, container);
  if (created.kind !== 'ok') {
    if (created.kind === 'transport') return notSent('THREADS_CONTAINER_FAILED', `Container request failed: ${created.message}`, true);
    const cls = classifyMeta(created.status, created.body?.error);
    const msg = metaMessage(created.body, `Container creation failed (${created.status})`);
    if (cls === 'unauthorized') return notSent('THREADS_UNAUTHORIZED', msg, false);
    if (cls === 'permission') return notSent('THREADS_PERMISSION_DENIED', msg, false);
    if (cls === 'rate_limit') return notSent('THREADS_RATE_LIMIT', msg, true);
    if (cls === 'ambiguous') return notSent('THREADS_CONTAINER_FAILED', msg, true);
    return notSent('THREADS_VALIDATION_ERROR', msg, false);
  }
  const containerId = idFrom(created.body);
  if (!containerId) return notSent('THREADS_CONTAINER_FAILED', 'Container response carried no id', true);

  // Step 2: media must finish processing before publish (docs: poll status; do not publish early).
  if (mediaUrl) {
    let ready = false;
    for (let attempt = 0; attempt < pollMax && !ready; attempt++) {
      await sleep(pollEvery);
      const st = await getJson(`${encodeURIComponent(containerId)}?fields=status,error_message`, token);
      if (st.kind !== 'ok') continue; // a failed status read is not a verdict; keep polling within budget
      const status = st.body?.status;
      if (status === 'FINISHED') ready = true;
      else if (status === 'ERROR') {
        return notSent('THREADS_MEDIA_PROCESSING_FAILED', `Media processing failed: ${String(st.body?.error_message ?? 'UNKNOWN').slice(0, 100)}`, false);
      } else if (status === 'EXPIRED') {
        return notSent('THREADS_CONTAINER_EXPIRED', 'Container expired before publish', true);
      }
    }
    if (!ready) return notSent('THREADS_MEDIA_PROCESSING_TIMEOUT', 'Media was not ready in time; nothing was published', true);
  }

  // Step 3: publish. From here a failure may hide a created post.
  const published = await postForm('me/threads_publish', token, { creation_id: containerId });
  if (published.kind === 'ok') {
    const id = idFrom(published.body);
    if (id) return { success: true, platform_post_id: id, post_url: await permalinkOf(id, token), published_at: new Date() };
  } else if (published.kind === 'http' && classifyMeta(published.status, published.body?.error) !== 'ambiguous') {
    const cls = classifyMeta(published.status, published.body?.error);
    const msg = metaMessage(published.body, `Publish rejected (${published.status})`);
    const code = cls === 'unauthorized' ? 'THREADS_PUBLISH_REJECTED_UNAUTHORIZED'
      : cls === 'permission' ? 'THREADS_PUBLISH_REJECTED_PERMISSION'
      : cls === 'rate_limit' ? 'THREADS_PUBLISH_REJECTED_RATE_LIMIT'
      : 'THREADS_PUBLISH_REJECTED_VALIDATION';
    return { success: false, error: { code, message: msg, retryable: cls === 'rate_limit' } };
  }

  // Ambiguous (transport / 408 / 5xx / 2xx without id): reconcile once through the container.
  const st = await getJson(`${encodeURIComponent(containerId)}?fields=status`, token);
  if (st.kind === 'ok' && st.body?.status === 'PUBLISHED') {
    // Docs: re-publishing the same creation_id returns the existing post id (no second post).
    const again = await postForm('me/threads_publish', token, { creation_id: containerId });
    const id = again.kind === 'ok' ? idFrom(again.body) : null;
    if (id) return { success: true, platform_post_id: id, post_url: await permalinkOf(id, token), published_at: new Date() };
  }
  return {
    success: false,
    error: {
      code: 'THREADS_PUBLISH_OUTCOME_UNKNOWN',
      message: `threads_publish outcome unknown (container ${containerId}); not resent — check the profile before retrying`,
      retryable: false,
    },
  };
}

/** The provider permalink, or null. Never a URL built from the id (Threads permalinks use a shortcode, not the id). */
async function permalinkOf(id: string, token: string): Promise<string | undefined> {
  const r = await getJson(`${encodeURIComponent(id)}?fields=permalink`, token, 10_000);
  const link = r.kind === 'ok' ? r.body?.permalink : null;
  return typeof link === 'string' && /^https:\/\/(www\.)?threads\.(net|com)\//.test(link) ? link : undefined;
}

type ThreadsAccountLike = { granted_scopes?: unknown };
type ScheduledPostLike = { content?: string | null; media_urls?: string[] | null };

/**
 * Publish-dispatcher entry (seam: backend/adapters/platformAdapter.ts `case 'threads'`,
 * landed by SOCIAL-3E). Same signature as publishToInstagram/publishToPinterest.
 */
export async function publishToThreads(
  post: ScheduledPostLike,
  account: ThreadsAccountLike,
  token: { access_token: string },
  opts?: ThreadsPublishOptions,
): Promise<PublishResult> {
  const missing = missingThreadsScopes(account?.granted_scopes, THREADS_SCOPES_FOR.publish);
  if (missing.length) {
    return notSent('THREADS_SCOPE_MISSING', `Threads account lacks granted scope(s): ${missing.join(', ')}; reconnect Threads`, false);
  }
  if (!token?.access_token) return notSent('THREADS_NO_TOKEN', 'No Threads token stored', false);
  return publishThreadsCore({ text: post?.content ?? '', mediaUrls: post?.media_urls ?? [] }, token.access_token, opts);
}

/**
 * Read one post's replies (top-level, paginated). Throws ProviderRequestError on a
 * provider answer (so a 401 reaches needs_reauth); never swallows a failure as "no replies".
 */
export async function fetchThreadsReplies(params: FetchCommentsParams & { maxPages?: number }): Promise<{ data: unknown[] }> {
  const timeout = params.timeoutMs ?? COMMENT_FETCH_TIMEOUT_MS;
  const maxPages = params.maxPages ?? THREADS_REPLY_MAX_PAGES;
  const data: unknown[] = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const q = new URLSearchParams({ fields: THREADS_REPLY_FIELDS.join(','), limit: '50' });
    if (after) q.set('after', after);
    const url = `${THREADS_API}/${encodeURIComponent(params.platformPostId)}/replies?${q}`;
    let response: Response;
    try {
      // ssrf-ok: fixed Threads API host
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${params.accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e: unknown) {
      // A timeout keeps its own error (ingestion treats it as "asked, not answered").
      const name = String((e as { name?: unknown } | null)?.name ?? '');
      if (name === 'TimeoutError' || name === 'AbortError') throw e;
      // CT G NB-10: any other network failure is a provider-request failure, never "the adapter
      // could not try", so ingestion does not fall through to the legacy fetcher. Status 0 = no
      // HTTP answer; the raw message is not carried (it can name the URL).
      throw new ProviderRequestError({ provider: 'threads', status: 0, endpointCategory: 'replies', kind: 'provider', providerMessage: 'network error (no HTTP response)' });
    }
    if (!response.ok) throw await providerErrorFromResponse(response, { provider: 'threads', endpointCategory: 'replies' });
    const body: any = await response.json().catch(() => null);
    if (!body || !Array.isArray(body.data)) {
      throw new ProviderRequestError({ provider: 'threads', status: response.status, endpointCategory: 'replies', kind: 'provider', providerMessage: 'unreadable replies body' });
    }
    data.push(...body.data);
    const next = body?.paging?.next ? body?.paging?.cursors?.after : null;
    if (typeof next !== 'string' || !next) break;
    after = next;
  }
  return { data };
}

/**
 * The legacy string shape keeps the outcome class readable (CT G NB-7): the error always
 * starts with the code, and an unknown outcome is never flattened into a plain failure. A
 * caller that only reads `success` sees false either way; one that parses the code can tell
 * THREADS_PUBLISH_OUTCOME_UNKNOWN (do not retry) from a refusal.
 */
export function threadsLegacyError(r: PublishResult): string {
  const code = r.error?.code ?? 'THREADS_PUBLISH_FAILED';
  const unknownOutcome = !r.success && code === 'THREADS_PUBLISH_OUTCOME_UNKNOWN';
  return `${code}: ${unknownOutcome ? 'outcome unknown, do not retry; ' : ''}${r.error?.message ?? ''}`.trim();
}

/** Legacy shapes plus an explicit `outcome_unknown` flag (a structural extension of the base types). */
export type ThreadsLegacyPublishResult = AdapterPublishResult & { outcome_unknown?: true };
export type ThreadsLegacyReplyResult = { success: boolean; error?: string; outcome_unknown?: true };

const isUnknownOutcome = (r: PublishResult) => !r.success && r.error?.code === 'THREADS_PUBLISH_OUTCOME_UNKNOWN';

const toLegacy = (r: PublishResult): ThreadsLegacyPublishResult =>
  r.success
    ? { success: true, platform_post_id: r.platform_post_id, post_url: r.post_url }
    : { success: false, error: threadsLegacyError(r), ...(isUnknownOutcome(r) ? { outcome_unknown: true as const } : {}) };

const toLegacyReply = (r: PublishResult): ThreadsLegacyReplyResult =>
  r.success
    ? { success: true }
    : { success: false, error: threadsLegacyError(r), ...(isUnknownOutcome(r) ? { outcome_unknown: true as const } : {}) };

export const threadsAdapter: IPlatformAdapter = {
  platformKey: 'threads',

  /**
   * Parallel-path publish (IPlatformAdapter). Credentials carry no scopes on this path,
   * so it does not check them; the dispatcher path (publishToThreads) does.
   */
  async publishContent(payload: PublishContentPayload, credentials: PlatformCredentials): Promise<AdapterPublishResult> {
    return withRateLimit('threads', async () => {
      if (process.env.USE_MOCK_PLATFORMS === 'true') {
        return { success: true, platform_post_id: `mock_threads_${Date.now()}` };
      }
      return toLegacy(await publishThreadsCore({ text: payload.content, mediaUrls: payload.media_urls }, credentials.access_token));
    });
  },

  async replyToComment(threadId: string, message: string, credentials: PlatformCredentials): Promise<{ success: boolean; error?: string }> {
    return withRateLimit('threads', async () => {
      const r = await publishThreadsCore({ text: message, replyToId: threadId }, credentials.access_token);
      return toLegacyReply(r);
    });
  },

  async likeComment(): Promise<{ success: boolean; error?: string }> {
    // The Threads API has no like endpoint (reply-management docs: hide/unhide, reply approvals, reply_control only).
    return { success: false, error: 'THREADS_LIKE_NOT_SUPPORTED' };
  },

  async fetchComments(params: FetchCommentsParams): Promise<unknown> {
    return withRateLimit('threads', () => fetchThreadsReplies(params));
  },

  async testConnection(credentials: PlatformCredentials): Promise<ConnectionTestResult> {
    return withRateLimit('threads', async () => {
      const me = await getJson('me?fields=id,username', credentials.access_token, 10_000);
      if (me.kind === 'ok' && idFrom(me.body)) {
        return { success: true, message: `Connected as @${me.body.username ?? me.body.id}` };
      }
      if (me.kind === 'http') {
        const cls = classifyMeta(me.status, me.body?.error);
        return { success: false, error: cls === 'unauthorized' ? 'THREADS_UNAUTHORIZED' : metaMessage(me.body, `Token validation failed (${me.status})`) };
      }
      return { success: false, error: me.kind === 'transport' ? `Connection test failed: ${me.message}` : 'Token validation failed' };
    });
  },
};
