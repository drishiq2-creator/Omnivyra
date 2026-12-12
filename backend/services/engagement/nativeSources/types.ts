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
import type { ProviderFailureKind } from '../providerRequestError';
import type { YouTubeQuotaRefusal } from '../../youtube/youtubeQuotaLedger';

/**
 * The platforms a native source may serve (CT decision 2026-12-10, option b): the canonical list plus 'threads', which
 * is NOT in CANONICAL_PLATFORMS (constants/platforms.ts stays unchanged, so no UI list changes). Used ONLY by the
 * native-source contract and registry.
 */
export type NativePlatform = CanonicalPlatform | 'threads';

/** The connected account the orchestrator runs (one social_accounts row, company-bound, active). */
export type NativeAccount = {
  id: string;
  company_id: string;
  platform: NativePlatform;
  platform_user_id: string;
  /** Facebook: the selected Page id (a run without one stops as 'facebook_page_not_selected'). Others: null. */
  linked_page_id: string | null;
  granted_scopes: string[] | null;
};

export type NativePost = {
  /**
   * EXACTLY the scheduled_posts.platform_post_id format, so the skip rule can match a post Omnivyra published (G F5).
   * What the publish paths store today:
   *   - Facebook: the Graph feed id `{pageId}_{postId}` (adapters/facebookAdapter.ts:502-510, response.data.id);
   *   - Instagram: the published media id (adapters/instagramAdapter.ts:459, published.id);
   *   - YouTube: the video id (adapters/youtubeAdapter.ts, the uploaded / existing video id);
   *   - Threads: none yet (TH-01 states it with its publish path).
   * A future Facebook /photos publish must store the photo's post_id (`{pageId}_{postId}`), not the photo id, or the
   * skip rule cannot match it.
   */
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
  /** ISO 8601 UTC with 'Z' (G F4: normalise provider formats such as Facebook's '+0000'). */
  createdAt: string | null;
  authorPlatformId: string | null;
  /**
   * YouTube (G F3): true when the provider inlined only part of this top-level comment's replies
   * (totalReplyCount > inlined); the orchestrator schedules it for listReplies (the NB5 reply sweep).
   */
  repliesIncomplete?: boolean;
  /** The provider resource as read; only normalise() looks inside it. */
  resource: unknown;
};

/**
 * One engagement row, provider-neutral.
 * - direction (design §2 G2, "is_own"): 'outgoing' when the author IS the connected account (YouTube
 *   authorChannelId == the channel; Facebook from.id == linked_page_id; Instagram from.id == the IG user id), otherwise
 *   'incoming'. Threads (CT 2026-12-10): reply objects carry no author user id, only a username, and the provider
 *   states ownership itself - is_reply_owned_by_me decides 'outgoing' / 'incoming', and RawComment.authorPlatformId
 *   may be null. Outgoing rows never become lead signals.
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
 * - since (G F4): ISO 8601 UTC with 'Z' (e.g. '2026-12-10T08:00:00.000Z'). since: null = no lower bound: read to the
 *   end or to pageCap (a first backfill of a post). since: null is for COMMENT / REPLY reads only (YT-01 + CT,
 *   2026-12-11): listRecentPosts always gets the lookback window, and a null, empty or unparseable since there throws
 *   RangeError before any read. Every timestamp a source RETURNS is ISO UTC 'Z' too.
 * - The since-cutoff applies to each row's OWN createdAt (a reply is kept when the REPLY is newer than since, even on
 *   an old comment). listComments returns top-level comments AND the replies the provider returns in the same read
 *   (Facebook filter=stream; Instagram via each comment's replies edge; YouTube inlined replies). A provider that
 *   orders by top-level thread (YouTube) stops on the thread order it documents; replies that order cannot surface
 *   are the reply sweep's job (listReplies), never silently dropped.
 * - YouTube channel-wide read (decided with YT-01, 2026-12-10; Google's docs do not say whether order=time ranks a
 *   thread by its top-level comment or its latest activity): keep each row whose own createdAt >= since, and stop
 *   paging only after a page that held NO row in the window (at most one extra page). ONE exception to the own-time
 *   rule: an OLD top-level row is still returned when it is repliesIncomplete AND its thread shows activity inside the
 *   window (an inlined reply newer than since, or a newer updatedAt), so the sweep can reach its un-inlined replies.
 *   The writer merge is idempotent, so re-returning that row changes nothing.
 * - pageCap: the most provider pages this call may read.
 * - exhausted: true only when the read reached the END (nothing older left within `since`); false at a cap / stop.
 * - pageToken (comments): resume from this provider page; null or absent = start from `since`.
 * - nextPageToken: the page to resume from when exhausted is false; null / absent = the provider has no stable token
 *   (the orchestrator then re-reads from `since` next run).
 * - Posts have NO cursor (G F8, accepted): listRecentPosts reads the whole lookback window every run.
 */
export type PostListOptions = { since: string; pageCap: number };
export type CommentListOptions = { since: string | null; pageCap: number; pageToken?: string | null };

export interface NativeEngagementSource {
  platform: NativePlatform;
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
  /**
   * G F3 (decided with YT-01, 2026-12-10): CHANNEL-WIDE discovery, for a provider that can list every comment on the
   * account in one paged read (YouTube commentThreads allThreadsRelatedToChannelId, order=time: 1 unit per page for
   * the whole channel, instead of >=1 page per video per run). When present, the orchestrator uses it for discovery
   * and calls listComments only to resume or backfill a post it names. Each row's platformPostId is the post the
   * comment is on (YouTube snippet.videoId). The channel-level cursor belongs to the ACCOUNT and is kept by the
   * orchestrator (4a), never by the source. YT-01 confirms the filter against the current commentThreads.list
   * reference before building it.
   */
  listChannelComments?(
    acct: NativeAccount,
    token: string,
    o: CommentListOptions,
  ): Promise<{ rows: RawComment[]; exhausted: boolean; nextPageToken?: string | null }>;
  /**
   * The NB5 reply sweep for a provider that inlines only part of a thread's replies (YouTube comments.list?parentId,
   * 1 unit per page). The orchestrator chooses the parents (rows marked repliesIncomplete, oldest-checked first,
   * capped per run). Rows keep the parent's platformPostId.
   */
  listReplies?(
    acct: NativeAccount,
    token: string,
    parent: { platformCommentId: string; platformPostId: string },
    o: CommentListOptions,
  ): Promise<{ rows: RawComment[]; exhausted: boolean; nextPageToken?: string | null }>;
  /** PURE (no I/O). null = not an engagement row (deleted, hidden, unsupported kind). Mentions use raw.platformPostId as the thread. */
  normalise(acct: NativeAccount, raw: RawComment): NormalisedEngagementRow | null;
}

/**
 * ERRORS (G F1 + F2). A source never returns an empty list for a read it could not complete: it THROWS.
 *   - ProviderRequestError (backend/services/engagement/providerRequestError.ts), with the kind decided IN THE SOURCE
 *     before throwing, per this table. Do not rely on the shared classifyStatus for 403/400: it maps 403 -> 'auth'
 *     (providerRequestError.ts:47), which would put a rate-limited account into backoff until reconnect.
 *   - YouTubeQuotaRefusedError (backend/services/youtube/youtubeQuotaLedger.ts:38) from the YouTube ledger, passed
 *     through unchanged; the orchestrator maps its reason with YOUTUBE_QUOTA_REASON_TO_STOPPED.
 *   - YouTubeMeterNoTenantError (backend/services/youtube/youtubeNativeMeter.ts, code YT_METER_NO_TENANT): the account
 *     has no company to meter the read against; passed through unchanged, never as 'no_response'; the orchestrator
 *     maps its code with NATIVE_SOURCE_REFUSAL_CODE_TO_STOPPED (G F3 on 5271b3d73).
 *   - YOUTUBE_READ_RESOURCE_UNKNOWN (youtubeReadUnitsFor: an unpriceable resource): a code defect, passed through
 *     unchanged, never as 'no_response' (it is not a lost provider answer).
 */
export const NATIVE_SOURCE_ERROR_TABLE: ReadonlyArray<{ when: string; kind: ProviderFailureKind; stopped: NativeRunStopped | 'skip_post' }> = [
  { when: '401; or a provider AUTH reason, decided by the reason / code and not the status: YouTube 403 insufficientPermissions / authError; Meta OAuthException code 190 / 102 / 10 / 200-299 whatever the HTTP status (400 or 403) - isMetaGraphAuthError in backend/services/meta/metaGraphErrorCodes.ts', kind: 'auth', stopped: 'auth' },
  { when: 'a 403 that is neither auth nor rate on ONE post\'s read (YouTube commentsDisabled / forbidden / no reason; the per-video rule live in youTubeFailure, G 12-09): skip that post, the account run continues', kind: 'provider', stopped: 'skip_post' },
  { when: 'a 403 that is neither auth nor rate on the ACCOUNT-level read (posts / channel listing)', kind: 'provider', stopped: 'provider' },
  { when: 'provider rate-limit codes: Google 403 reason rateLimitExceeded / userRateLimitExceeded / quotaExceeded / dailyLimitExceeded; Meta: META_GRAPH_RATE_LIMIT_CODES (backend/services/meta/metaGraphErrorCodes.ts, the documented codes) 4, 17, 32, 341, 613, 80000, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80009, 80014 on 400 or 403 - use isMetaGraphRateLimit', kind: 'rate_limited', stopped: 'rate_limited' },
  { when: '429', kind: 'rate_limited', stopped: 'rate_limited' },
  { when: '5xx', kind: 'provider', stopped: 'provider' },
  { when: '404, or Meta 400 + code 100 + subcode 33 (object does not exist / not visible; isMetaGraphNotFound), on ONE post (deleted / hidden): skip that post, the account run continues', kind: 'not_found', stopped: 'skip_post' },
  { when: '404, or Meta 400 + code 100 + subcode 33 (isMetaGraphNotFound), on the account-level read (posts / channel): stop the account. A Meta code 100 WITHOUT subcode 33 is an invalid parameter, not not-found', kind: 'not_found', stopped: 'provider' },
  { when: 'no answer: network error, timeout, abort, lost response -> status 0, providerCode no_response', kind: 'provider', stopped: 'provider' },
];

/** G F1: YouTubeQuotaRefusedError.reason -> the run's stopped value. */
export const YOUTUBE_QUOTA_REASON_TO_STOPPED: Readonly<Record<YouTubeQuotaRefusal, NativeRunStopped>> = {
  quota: 'quota',
  quota_exhausted: 'quota',
  quota_unknown: 'quota_unknown',
};

/** G F3 on 5271b3d73: a typed source refusal's code -> the run's stopped value. */
export const NATIVE_SOURCE_REFUSAL_CODE_TO_STOPPED: Readonly<Record<'YT_METER_NO_TENANT', NativeRunStopped>> = {
  YT_METER_NO_TENANT: 'tenant',
};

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
 * Known residual (G F9): resolveIngestTenant's campaign step (resolveCampaignCompanyId) swallows its own read error and
 * returns null, so a campaign_versions read failure arrives as "campaign has no owner" rather than lookup_failed (the
 * post then resolves by its account's company, or falls to the role lookup). The skip rule inherits that; it does not
 * re-implement or work around it.
 * Read-only: no writes. Every requested id gets an answer.
 */
export type ScheduledSkipDecision = 'skip_scheduled' | 'read_native' | 'unknown';
export type NativeSkipLookup = (input: {
  organizationId: string;
  platform: NativePlatform;
  platformPostIds: string[];
  now: Date;
}) => Promise<Map<string, ScheduledSkipDecision>>;
