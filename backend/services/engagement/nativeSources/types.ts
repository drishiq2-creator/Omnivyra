/**
 * Native-post engagement: THE source contract (design v2.5 §6, G-passed v2.4 + the CT-approved pageToken freeze of
 * 2026-12-10). SOCIAL-3E owns this file. Platform owners build ONE source file each against it
 * (nativeSources/facebook.ts, instagram.ts, youtube.ts, threads.ts) and send SOCIAL-3E a one-line registration hunk
 * for nativeSources/index.ts. A change to this file is a change request to SOCIAL-3E, never a local edit.
 *
 * What a source IS: provider reads + a PURE normaliser. What a source is NOT (each is a rule, pinned in 4a):
 *   - it never reads a token (the orchestrator decides TPIG `integrationUseDecision` first, then hands the token in);
 *   - it never touches the database (no supabase / ownedDbTable / ownedDbRpc import), never writes threads, messages,
 *     cursors or leads - the orchestrator is the ONE ingestion path (resolveThread + mergeMessage);
 *   - it never imports engagementEvaluationService / auto-execute (owner: auto-rules never act on native posts);
 *   - YouTube: it never builds a youtube/v3 URL; every call goes through youtubeQuotaLedger's typed request builders;
 *   - it reads no env switch and registers no job.
 */
import type { CanonicalPlatform } from '../../../constants/platforms';

/** The connected account the orchestrator runs (one social_accounts row, company-bound, active). */
export type NativeAccount = {
  id: string;
  company_id: string;
  platform: CanonicalPlatform;
  platform_user_id: string;
  /** Facebook: the selected Page id (a run without one stops as 'facebook_page_not_selected'). Others: null. */
  linked_page_id: string | null;
  granted_scopes: string[] | null;
};

export type NativePost = {
  /** EXACTLY the scheduled_posts.platform_post_id format, so the skip rule can match a post Omnivyra published. */
  platformPostId: string;
  createdAt: string | null;
  permalink: string | null;
  metrics?: { likes?: number; comments?: number; reactions?: Record<string, number> };
};

export type RawComment = {
  platformCommentId: string;
  /** The post (or, for a mention, the mentioning item) this row belongs to; it becomes the thread key. */
  platformPostId: string;
  parentPlatformId: string | null;
  createdAt: string | null;
  authorPlatformId: string | null;
  /** The provider resource as read; only normalise() looks inside it. */
  resource: unknown;
};

/**
 * One engagement row, provider-neutral.
 * - direction (design §2 G2, "is_own"): 'outgoing' when the author IS the connected account (YouTube
 *   authorChannelId == the channel; Facebook from.id == linked_page_id; Instagram from.id == the IG user id; Threads
 *   the author's user id == platform_user_id), otherwise 'incoming'. Outgoing rows never become lead signals.
 * - like_count / reply_count: null = the provider did not say (never 0 for "unknown": an unknown count must not
 *   overwrite a known one).
 * - raw_payload: provider facts worth keeping (ids, permalink); the orchestrator adds ingest_path.
 */
export type NormalisedEngagementRow = {
  platform_message_id: string;
  platform_parent_id: string | null;
  message_type: 'comment' | 'reply' | 'mention';
  direction: 'incoming' | 'outgoing';
  content: string;
  platform_created_at: string | null;
  author: { platform_user_id: string | null; username: string | null; display_name: string | null; profile_url: string | null };
  like_count: number | null;
  reply_count: number | null;
  raw_payload: Record<string, unknown>;
};

/**
 * Paging (design §6 N2 + the 2026-12-10 pageToken freeze). Pages are newest-first.
 * - pageCap: the most provider pages this call may read.
 * - exhausted: true only when the read reached the END (nothing older left within `since`); false at a cap / stop.
 * - pageToken (comments): resume from this provider page; null or absent = start from `since`.
 * - nextPageToken: the page to resume from when exhausted is false; null / absent = the provider has no stable token
 *   (the orchestrator then re-reads from `since` next run).
 */
export type PostListOptions = { since: string; pageCap: number };
export type CommentListOptions = { since: string | null; pageCap: number; pageToken?: string | null };

export interface NativeEngagementSource {
  platform: CanonicalPlatform;
  listRecentPosts(acct: NativeAccount, token: string, o: PostListOptions): Promise<{ posts: NativePost[]; exhausted: boolean }>;
  listComments(
    acct: NativeAccount,
    token: string,
    post: NativePost,
    o: CommentListOptions,
  ): Promise<{ rows: RawComment[]; exhausted: boolean; nextPageToken?: string | null }>;
  listMentions?(
    acct: NativeAccount,
    token: string,
    o: CommentListOptions,
  ): Promise<{ rows: RawComment[]; exhausted: boolean; nextPageToken?: string | null }>;
  /** PURE (no I/O). null = not an engagement row (deleted, hidden, unsupported kind). Mentions use raw.platformPostId as the thread. */
  normalise(acct: NativeAccount, raw: RawComment): NormalisedEngagementRow | null;
}
// Errors: a source THROWS ProviderRequestError (backend/services/engagement/providerRequestError.ts) with kind
// auth | rate_limited | provider | not_found, or YouTubeQuotaExceededError for the YouTube ledger. It never returns
// an empty list for a failed read.

export type NativeRunStopped =
  | null | 'quota' | 'quota_unknown' | 'auth' | 'tpig' | 'rate_limited' | 'provider' | 'facebook_page_not_selected' | 'tenant';

export type NativeRunResult = {
  account_id: string;
  company_id: string;
  platform: string;
  posts_listed: number;
  posts_skipped_scheduled: number;
  posts_skip_unknown: number;
  comments_read: number;
  written: number;
  write_errors: number;
  /** any listing that ended exhausted:false at a cap */
  partial: boolean;
  stopped: NativeRunStopped;
};

// ---------------------------------------------------------------------------------------------------------------
// 4a split (CT 2026-12-10): two pure modules built by peers against these signatures; the orchestrator, cursor, job
// and switches stay with SOCIAL-3E.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Per-account backoff (design §5) - YT-01 builds backend/services/engagement/nativeBackoff.ts exporting
 * `createNativeBackoff(store: NativeBackoffStore): NativeBackoff`. Distributed: one Redis key per account,
 * NATIVE_BACKOFF_KEY(accountId), with a TTL. Schedule:
 *   - 'rate_limited': 15 min, doubling per consecutive strike, capped at 4 h;
 *   - 'provider' (5xx): 15 min;
 *   - 'auth': until the account is reconnected (no TTL expiry; check() clears it when the account's connectedAt is
 *     newer than the strike).
 * A store that cannot be read answers 'unknown'; the orchestrator does NOT run that account (fail closed) and reports
 * it. record() returns the new state; clear() runs after a successful account run.
 */
export const NATIVE_BACKOFF_RATE_START_SECONDS = 15 * 60;
export const NATIVE_BACKOFF_RATE_MAX_SECONDS = 4 * 60 * 60;
export const NATIVE_BACKOFF_PROVIDER_SECONDS = 15 * 60;
export const NATIVE_BACKOFF_KEY = (accountId: string) => `native:backoff:${accountId}`;

export type NativeBackoffReason = 'rate_limited' | 'provider' | 'auth';
export type NativeBackoffState = {
  reason: NativeBackoffReason;
  /** ISO time the backoff ends; null for 'auth' (until reconnect). */
  until: string | null;
  /** consecutive strikes of this reason (drives the rate_limited doubling) */
  strikes: number;
  /** ISO time of the strike that set this state */
  at: string;
};
/** The minimal store the helper needs (the orchestrator passes a Redis-backed one; tests pass a fake). */
export interface NativeBackoffStore {
  get(key: string): Promise<string | null>;
  /** ttlSeconds null = no expiry */
  set(key: string, value: string, ttlSeconds: number | null): Promise<void>;
  del(key: string): Promise<void>;
}
export interface NativeBackoff {
  /** null = may run; a state = backed off; 'unknown' = the store failed (do not run). */
  check(accountId: string, now: Date, connectedAt: string | null): Promise<NativeBackoffState | null | 'unknown'>;
  record(accountId: string, reason: NativeBackoffReason, now: Date): Promise<NativeBackoffState>;
  clear(accountId: string): Promise<void>;
}

/**
 * Skip rule (design §3) - TH-01 builds backend/services/engagement/nativeSkipRule.ts exporting
 * `lookupScheduledSkip: NativeSkipLookup`. A native post is skipped ONLY when the scheduled path itself ingests it
 * for that org: a scheduled_posts row with the SAME predicate as ingestRecentPublishedPosts (status 'published',
 * platform_post_id not null, published_at within INGEST_WINDOW_DAYS - import the constant, never copy it) on that
 * platform with that platform_post_id, whose tenant by resolveIngestTenant (engagementIngestionService, exported for
 * this; one function, no copy) is { state: 'resolved', organizationId } equal to the org. A post refused by the
 * scheduled path for a company mismatch is NOT skipped. A failed read (or resolveIngestTenant 'lookup_failed')
 * answers 'unknown' for the affected posts: the native path does not read them this run (posts_skip_unknown).
 * Read-only: no writes. Every requested id gets an answer.
 */
export type ScheduledSkipDecision = 'skip_scheduled' | 'read_native' | 'unknown';
export type NativeSkipLookup = (input: {
  organizationId: string;
  platform: CanonicalPlatform;
  platformPostIds: string[];
  now: Date;
}) => Promise<Map<string, ScheduledSkipDecision>>;
