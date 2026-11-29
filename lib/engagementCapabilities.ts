/**
 * Engagement capability map — single source of truth for which
 * (platform, action) pairs are trustworthy for end-user engagement sends.
 *
 * Shared between the Next.js API routes and the React UI: the server uses
 * this to reject unsupported actions at the boundary; the client uses it to
 * hide tabs and disable send buttons without a round-trip.
 *
 * An entry is "verified" only when ALL of the following hold:
 *   1. An adapter / connector exists and returns a platform-native id on success.
 *   2. Credential acquisition is wired (OAuth + tokenStore refresh).
 *   3. The action is supported for the account types we admit (see account_type).
 *   4. A real execution path exists — executeAction() → connector.executeAction → platform API.
 *   5. The result contract is trustworthy — connectors surface platform errors
 *      and do not fabricate success.
 *
 * Everything not explicitly listed here is UNSUPPORTED and must be rejected.
 * No simulated / manual-mode fallbacks for user-initiated sends.
 *
 * FIVE DIMENSIONS (E2, owner rule 2026-11-29). Every entry declares, separately,
 *   provider_capability      — what the provider's public API documents;
 *   application_approval     — whether Omnivyra's provider app holds the
 *                              product / access tier / review the call needs;
 *   tenant_permission        — whether the tenant's connection can carry it
 *                              (scopes we request, the connected account);
 *   connector_implementation — whether Omnivyra has the code path;
 *   runtime_availability     — whether that path is live for dispatch.
 * A legitimate provider capability is NEVER erased because Omnivyra lacks an
 * implementation: it stays declared, and the failing dimension says why the
 * entry is disabled. `status` / `executable` / `reason` are DERIVED from the
 * dimensions by `declareCapability`, so the two can never disagree. Every
 * existing consumer keeps reading `status` and `reason` exactly as before.
 * Provider evidence: EXT01-C-PROVIDER-CAPABILITY-MATRIX.md (2026-11-28).
 */

/**
 * CAPABILITY_MAP_VERSION is a checksum-style string that must match the
 * extension's own extension/shared/capabilityMap.js. When they diverge,
 * the backend refuses to hand the extension commands and the extension
 * refuses to dispatch — a drift between client and server trust surfaces
 * is itself a trust bug.
 *
 * Bump whenever ENGAGEMENT_CAPABILITY_MATRIX changes. The extension copy
 * MUST be bumped in the same PR.
 *
 * DELIBERATELY NOT BUMPED by FIX-3 (owner 2026-11-27), which narrowed four
 * entries to unsupported (instagram.like; facebook/instagram/twitter dm).
 * The extension copy lives in a separate repository outside that fix's
 * scope, and a server-only bump would make /api/extension/commands answer
 * 409 CAPABILITY_VERSION_MISMATCH to every installed extension (stopping
 * LinkedIn DM too). Hand-out is decided server-side from the live matrix, so
 * the narrowing takes effect without the bump. FOLLOW-UP: bump this and the
 * extension's capabilityMap.js together in one coordinated change
 * (coordination record SOCIAL-ENGAGEMENT-SALESNAV-COORDINATION.md §6).
 *
 * DELIBERATELY NOT BUMPED by E2 (2026-11-29) for the same reason. E2 keeps
 * every key and every status/mode except twitter.reply (api_verified →
 * unsupported, a narrowing; the extension refuses X anyway) and ADDS fields
 * (dimensions, executable, blocked_by, target_requirement). The extension
 * loader reads only `row[action].status` / `.reason`, so additive fields do
 * not move its contract. Same FOLLOW-UP as above.
 */
export const CAPABILITY_MAP_VERSION = '2026-04-29.1';

export type EngagementActionKey = 'reply' | 'like' | 'dm' | 'post_create';

export type AccountType = 'any' | 'business' | 'creator';

// ── Five-dimension model ─────────────────────────────────────────────────────

export const CAPABILITY_DIMENSIONS = [
  'provider_capability',
  'application_approval',
  'tenant_permission',
  'connector_implementation',
  'runtime_availability',
] as const;

export type CapabilityDimension = (typeof CAPABILITY_DIMENSIONS)[number];

/**
 *   available     — true for this entry.
 *   verified      — application_approval ONLY: the provider approval this
 *                   operation needs is proven by recorded evidence (an approved
 *                   app review, a granted product, or successful production use
 *                   that proves the scope works). Requires `evidence`.
 *   not_required  — application_approval ONLY: the operation makes no provider
 *                   API call that needs app approval (e.g. browser-extension DM).
 *   runtime_check — runtime_availability ONLY: decided per request by the live
 *                   provider / runtime. It supplements, and never replaces,
 *                   application or tenant authorisation (owner D-E2-1).
 *   restricted    — allowed only under a condition Omnivyra cannot check yet.
 *   unavailable   — known false.
 *   unknown       — not established from evidence.
 * Anything not listed as non-blocking for its dimension BLOCKS (fail closed).
 */
export type CapabilityDimensionState =
  | 'available'
  | 'verified'
  | 'not_required'
  | 'runtime_check'
  | 'restricted'
  | 'unavailable'
  | 'unknown';

export type CapabilityDimensionStatus = {
  state: CapabilityDimensionState;
  /** Explanation. Required in practice for every blocking state. */
  reason?: string;
  /** Evidence reference; REQUIRED for application_approval 'verified'. */
  evidence?: string;
};

export type CapabilityDimensions = Record<CapabilityDimension, CapabilityDimensionStatus>;

/**
 * Owner decision D-E2-1 (2026-11-29): unknown app approval is not approval, and
 * a runtime provider check does not stand in for application or tenant
 * authorisation. So each dimension has its own non-blocking set, and
 * `runtime_check` is accepted only for runtime_availability.
 */
const NON_BLOCKING_BY_DIMENSION: Record<CapabilityDimension, ReadonlySet<string>> = {
  provider_capability: new Set(['available']),
  application_approval: new Set(['verified', 'not_required']),
  tenant_permission: new Set(['available']),
  connector_implementation: new Set(['available']),
  runtime_availability: new Set(['available', 'runtime_check']),
};

function dimensionBlocks(d: CapabilityDimension, status: CapabilityDimensionStatus | undefined): boolean {
  if (!status || !NON_BLOCKING_BY_DIMENSION[d].has(String(status.state))) return true;
  // A 'verified' approval without an evidence reference is not verified.
  if (status.state === 'verified' && !(typeof status.evidence === 'string' && status.evidence.trim())) return true;
  return false;
}

/** Dimensions that disable an entry, in declaration order (fail closed). */
export function blockingDimensions(dimensions: CapabilityDimensions): CapabilityDimension[] {
  return CAPABILITY_DIMENSIONS.filter((d) => dimensionBlocks(d, dimensions?.[d]));
}

/** Machine-readable refusal code per blocking dimension. */
export const CAPABILITY_REASON_CODES: Record<CapabilityDimension, string> = {
  provider_capability: 'PROVIDER_CAPABILITY_BLOCKED',
  application_approval: 'APP_APPROVAL_UNVERIFIED',
  tenant_permission: 'TENANT_PERMISSION_MISSING',
  connector_implementation: 'CONNECTOR_NOT_IMPLEMENTED',
  runtime_availability: 'RUNTIME_UNAVAILABLE',
};

/** Which blocking dimension explains a refusal first: the most fundamental
 *  (the provider cannot do it, Omnivyra has no code) before approval. */
const REASON_PRIORITY: readonly CapabilityDimension[] = [
  'provider_capability',
  'connector_implementation',
  'runtime_availability',
  'tenant_permission',
  'application_approval',
];

/** The blocking dimension that explains a refusal, or null when executable. */
export function primaryBlockingDimension(dimensions: CapabilityDimensions): CapabilityDimension | null {
  const blocked = new Set(blockingDimensions(dimensions));
  return REASON_PRIORITY.find((d) => blocked.has(d)) ?? null;
}

/** X self-serve rule: a reply is accepted only when the original post's author
 *  summoned the replying account (EXT01-C §4, [X-MT]). */
export type TargetRequirement = {
  requirement: 'author_mentioned_or_quoted_account';
  /** Omnivyra has no per-message eligibility check yet, so it is always unknown
   *  and the entry is refused. */
  eligibility: 'unknown';
};

export type EngagementCapability = {
  status: 'api_verified' | 'unsupported';
  /**
   * Dispatch channel for user-initiated sends:
   *   'api'     — platform REST/Graph API (default for comment + like).
   *   'browser' — dispatched to the Chrome extension's browser runtime.
   *               Used for actions that do not have a first-party API
   *               path yet but have a verified extension handler
   *               (currently: LinkedIn DM only — FIX-3, owner 2026-11-27:
   *               Messenger / Instagram Direct / X DM are unsupported because
   *               extension 1.5.1 refuses every non-LinkedIn platform and no
   *               official-API DM path is implemented).
   */
  mode?: 'api' | 'browser';
  /** For platforms where an action is only supported on certain account tiers
   *  (e.g. Instagram business accounts for comment reply via Graph API). */
  account_type?: AccountType;
  /** Human-readable reason shown to the user if UNSUPPORTED. */
  reason?: string;
  /** Derived: true iff no dimension blocks. Equivalent to status === 'api_verified'. */
  executable?: boolean;
  /** The five dimensions this entry was derived from (always set on declared entries). */
  dimensions?: CapabilityDimensions;
  /** Derived: the blocking dimensions, [] when executable. */
  blocked_by?: CapabilityDimension[];
  /** Set when the provider permits the action only for some targets. */
  target_requirement?: TargetRequirement;
  /** Derived: CAPABILITY_REASON_CODES of the primary blocking dimension. */
  reason_code?: string;
};

/** A registry entry: the dimensions and derived fields are always present. */
export type DeclaredEngagementCapability = EngagementCapability &
  Required<Pick<EngagementCapability, 'executable' | 'dimensions' | 'blocked_by'>>;

export type CapabilitySpec = {
  dimensions: CapabilityDimensions;
  /** Dispatch route, applied only when the entry is executable. */
  mode?: 'api' | 'browser';
  account_type?: AccountType;
  /** User-facing refusal text; defaults to the first blocking dimension's reason. */
  reason?: string;
  target_requirement?: TargetRequirement;
};

/**
 * Derive status / executable / reason from the five dimensions. An executable
 * entry carries its route (mode, account_type) and no reason; a disabled entry
 * carries a reason and NO route, so no caller can read a dispatch path out of it.
 */
export function declareCapability(spec: CapabilitySpec): DeclaredEngagementCapability {
  const blocked = blockingDimensions(spec.dimensions);
  const base = {
    dimensions: spec.dimensions,
    blocked_by: blocked,
    ...(spec.target_requirement ? { target_requirement: spec.target_requirement } : {}),
  };
  if (blocked.length === 0) {
    if (!spec.mode) throw new Error('declareCapability: an executable entry must declare a mode');
    return {
      status: 'api_verified',
      mode: spec.mode,
      ...(spec.account_type ? { account_type: spec.account_type } : {}),
      executable: true,
      ...base,
    };
  }
  const primary = primaryBlockingDimension(spec.dimensions)!;
  const reason = spec.reason ?? spec.dimensions[primary]?.reason;
  if (!reason) throw new Error('declareCapability: a disabled entry must carry a reason');
  return { status: 'unsupported', reason, reason_code: CAPABILITY_REASON_CODES[primary], executable: false, ...base };
}

// Shared dimension values (wording kept in one place).
const AVAILABLE: CapabilityDimensionStatus = { state: 'available' };
const TENANT_AT_SEND: CapabilityDimensionStatus = {
  state: 'available',
  reason: 'The scope is requested at connect (EXT01-B §3); the tenant\'s connected account and token are also checked at send time.',
};

/** Approval not recorded anywhere (EXT01-B §7). Owner D-E2-1: blocks. */
const approvalUnverified = (what: string): CapabilityDimensionStatus => ({
  state: 'unknown',
  reason: `App approval not verified — ${what}: no approval, granted product or successful production use is recorded for this operation (EXT01-B §7; D-E2-1 evidence 2026-11-29), so it is disabled until it is verified.`,
});

/**
 * Per-platform DEFAULT application approval for API operations: unverified.
 * EXT01-B §7 found no recorded app mode, review status, access tier or
 * approved product for any platform; operations proven by production use are
 * verified per entry via APPROVAL_VERIFIED (D-E2-1 evidence, 2026-11-29).
 */
export const APP_APPROVAL: Record<EngagementPlatform, CapabilityDimensionStatus> = {
  // Platform defaults: unverified. Operations proven by production use override
  // this per entry with APPROVAL_VERIFIED (below).
  linkedin: approvalUnverified('LinkedIn ("Share on LinkedIn", w_member_social)'),
  facebook: approvalUnverified('Facebook (Meta App Review / Advanced Access for pages_manage_engagement and pages_manage_posts, and Business Verification)'),
  instagram: approvalUnverified('Instagram (Meta App Review: instagram_manage_comments, instagram_content_publish)'),
  twitter: approvalUnverified('X (paid / pay-per-use X API tier)'),
  youtube: approvalUnverified('YouTube (Google OAuth verification of youtube.force-ssl / youtube.upload)'),
  reddit: approvalUnverified('Reddit (Data API agreement for commercial use)'),
  tiktok: approvalUnverified('TikTok (Content Posting API approval / audit)'),
  pinterest: approvalUnverified('Pinterest (Standard access)'),
};
const APPROVAL_NOT_REQUIRED = (why: string): CapabilityDimensionStatus => ({ state: 'not_required', reason: why });

/**
 * D-E2-1 evidence (owner-approved read-only production aggregates, recorded
 * 2026-11-29). A successful provider call in production proves the app had
 * the access that operation needs at that date. Only the operations listed in
 * the evidence file are verified; no expiry is applied (owner decision pending).
 */
export const APPROVAL_EVIDENCE_FILE =
  'C:/omnivyra-archive/programme-20261103/completion-20261108/final-20261108/master-parallel-20261128/D-E2-1-APP-APPROVAL-EVIDENCE-20261129.md';

function approvalVerifiedBy(row: string, proof: string, lastSuccess: string): CapabilityDimensionStatus {
  return {
    state: 'verified',
    evidence: `${APPROVAL_EVIDENCE_FILE} row "${row}"`,
    reason: `Verified by successful production use: ${proof}, last success ${lastSuccess} (recorded 2026-11-29).`,
  };
}

/** Operation-level approval evidence. Anything not listed stays unverified. */
export const APPROVAL_VERIFIED = {
  // Approval is a product / scope state, not a per-media one: the "Share on
  // LinkedIn" product (w_member_social) is proven by text publishes and covers
  // every LinkedIn publish content type. Other dimensions still apply per type.
  linkedin_share_product: {
    state: 'verified',
    evidence: `${APPROVAL_EVIDENCE_FILE} rows "linkedin | publish post" and "linkedin | publish article"`,
    reason:
      'Verified at product level ("Share on LinkedIn" / w_member_social) by successful production use: 7 posts with platform_post_id, 2 accounts, last success 2026-10-18; 3 articles, last success 2026-06-07 (recorded 2026-11-29). Proven by text publishes; approval is product-level, not per media type.',
  },
  linkedin_reply: approvalVerifiedBy('linkedin | engagement reply', '5 executed API replies, 1 org', '2026-04-27'),
  linkedin_like: approvalVerifiedBy('linkedin | engagement like', '1 executed API like, 1 org', '2026-04-25'),
  x_publish_tweet: approvalVerifiedBy('twitter/x | publish tweet', '1 tweet with platform_post_id, 1 account', '2026-06-03'),
  x_publish_thread: approvalVerifiedBy('twitter/x | publish thread', '2 threads with platform_post_id, 1 account', '2026-05-25'),
} as const satisfies Record<string, CapabilityDimensionStatus>;
const NOT_IMPLEMENTED: CapabilityDimensionStatus = { state: 'unavailable', reason: 'Not implemented in Omnivyra.' };
const NO_DISPATCH: CapabilityDimensionStatus = { state: 'unavailable', reason: 'No dispatch path exists.' };

function dims(
  approval: CapabilityDimensionStatus,
  provider: CapabilityDimensionStatus,
  over: Partial<Omit<CapabilityDimensions, 'provider_capability'>> = {},
): CapabilityDimensions {
  return {
    provider_capability: provider,
    application_approval: over.application_approval ?? approval,
    tenant_permission: over.tenant_permission ?? TENANT_AT_SEND,
    connector_implementation: over.connector_implementation ?? AVAILABLE,
    runtime_availability: over.runtime_availability ?? AVAILABLE,
  };
}

/** Provider documents it; Omnivyra has neither the code nor a dispatch path. */
function dimsNotImplemented(
  approval: CapabilityDimensionStatus,
  provider: CapabilityDimensionStatus,
  over: Partial<Omit<CapabilityDimensions, 'provider_capability'>> = {},
): CapabilityDimensions {
  return dims(approval, provider, { connector_implementation: NOT_IMPLEMENTED, runtime_availability: NO_DISPATCH, ...over });
}

const providerDocumented = (reason: string): CapabilityDimensionStatus => ({ state: 'available', reason });
const providerUnavailable = (reason: string): CapabilityDimensionStatus => ({ state: 'unavailable', reason });
const providerUnknown = (reason: string): CapabilityDimensionStatus => ({ state: 'unknown', reason });

const EXTENSION_REFUSES = (platform: string): CapabilityDimensionStatus => ({
  state: 'unavailable',
  reason: `The browser extension refuses ${platform} (extension 1.5.1 supports LinkedIn only).`,
});
const TIKTOK_DOCS_UNREACHABLE = providerUnknown(
  'TikTok documentation could not be fetched (EXT01-C §6); no TikTok capability is graded.',
);

const PLATFORM_ALIASES: Record<string, string> = {
  x: 'twitter',
  'twitter/x': 'twitter',
  li: 'linkedin',
  fb: 'facebook',
  ig: 'instagram',
  tw: 'twitter',
  meta: 'facebook',
};

export function normalizePlatformSlug(platform: string | null | undefined): string {
  const key = String(platform ?? '').trim().toLowerCase();
  return PLATFORM_ALIASES[key] ?? key;
}

export const ENGAGEMENT_PLATFORMS = [
  'linkedin',
  'facebook',
  'instagram',
  'twitter',
  'youtube',
  'reddit',
  'tiktok',
  'pinterest',
] as const;

export type EngagementPlatform = (typeof ENGAGEMENT_PLATFORMS)[number];

/** Defensively explicit — every (platform, action) pair is listed, including
 *  the unsupported ones, so the map is auditable at a glance. */
export const ENGAGEMENT_CAPABILITY_SPECS: Record<
  EngagementPlatform,
  Record<EngagementActionKey, CapabilitySpec>
> = {
  linkedin: {
    reply: {
      mode: 'api', account_type: 'any',
      dimensions: dims(
        APP_APPROVAL.linkedin,
        providerDocumented('w_member_social: "Post, comment and like posts" on behalf of a member (EXT01-C §3).'),
        { application_approval: APPROVAL_VERIFIED.linkedin_reply },
      ),
    },
    like: {
      mode: 'api', account_type: 'any',
      dimensions: dims(
        APP_APPROVAL.linkedin,
        providerDocumented('w_member_social covers likes for the member (EXT01-C §3).'),
        { application_approval: APPROVAL_VERIFIED.linkedin_like },
      ),
    },
    // DM via the Chrome extension's browser runtime — handler exists with
    // a post-condition (composer-clear + message-echo). mode:'browser' so
    // /api/extension/commands dispatches it via the extension rather than
    // a direct API call.
    dm: {
      mode: 'browser', account_type: 'any',
      dimensions: dims(APP_APPROVAL.linkedin,
        providerDocumented('Sent by the browser extension on linkedin.com, not by a provider API (the Messages API is partner-only, EXT01-C §3).'),
        { application_approval: APPROVAL_NOT_REQUIRED('No provider API call is made: the DM is sent by the browser extension on linkedin.com.') },
      ),
    },
    post_create: {
      mode: 'api', account_type: 'any',
      // Verified at product level by published posts / articles.
      dimensions: dims(
        APP_APPROVAL.linkedin,
        providerDocumented('POST /rest/posts with w_member_social (EXT01-C §3).'),
        { application_approval: APPROVAL_VERIFIED.linkedin_share_product },
      ),
    },
  },
  facebook: {
    reply: {
      mode: 'api', account_type: 'business',
      dimensions: dims(APP_APPROVAL.facebook, providerDocumented('POST /{comment-id}/comments with pages_manage_engagement (EXT01-C §1).')),
    },
    like: {
      mode: 'api', account_type: 'business',
      dimensions: dims(APP_APPROVAL.facebook, providerDocumented('POST /{comment-id}/likes with pages_manage_engagement (EXT01-C §1).')),
    },
    // FIX-3 (owner 2026-11-27): was api_verified/browser, but the extension
    // refuses non-LinkedIn platforms and there is no Messenger Platform API
    // path (no pages_messaging scope). No browser/RPA fallback.
    dm: {
      reason: 'Facebook Messenger DM send is not supported: there is no verified Messenger API path and the browser extension does not support Facebook.',
      dimensions: dimsNotImplemented(APP_APPROVAL.facebook,
        { state: 'restricted', reason: 'Messenger Platform: the person must start the conversation; 24-hour window; App Review (EXT01-C §1).' },
        {
          tenant_permission: { state: 'unavailable', reason: 'pages_messaging is not requested at connect.' },
          runtime_availability: EXTENSION_REFUSES('Facebook'),
        },
      ),
    },
    post_create: {
      mode: 'api', account_type: 'business',
      dimensions: dims(APP_APPROVAL.facebook, providerDocumented('POST /{page_id}/feed with pages_manage_posts (EXT01-C §1).')),
    },
  },
  instagram: {
    reply: {
      mode: 'api', account_type: 'business',
      dimensions: dims(APP_APPROVAL.instagram, providerDocumented('POST /{ig-comment-id}/replies with instagram_manage_comments; top-level comments only (EXT01-C §2).')),
    },
    // FIX-3 (owner 2026-11-27): the Instagram Graph API has no like endpoint
    // (IG Media exposes only like_count), so a like can never succeed.
    like: {
      reason: 'Instagram like is not supported: the Instagram Graph API has no endpoint to like a comment and exposes only a read-only like_count.',
      dimensions: dimsNotImplemented(APP_APPROVAL.instagram,
        providerUnavailable('IG Comment: "no endpoint to like or unlike a comment"; read-only like_count (EXT01-C §2).'),
      ),
    },
    // FIX-3 (owner 2026-11-27): was api_verified/browser, but the extension
    // refuses non-LinkedIn platforms and there is no Instagram Messaging API
    // path (no instagram_manage_messages scope). No browser/RPA fallback.
    dm: {
      reason: 'Instagram Direct DM send is not supported: there is no verified Instagram Messaging API path and the browser extension does not support Instagram.',
      dimensions: dimsNotImplemented(APP_APPROVAL.instagram,
        { state: 'restricted', reason: 'Instagram Messaging: the person must message first; 24-hour window; Advanced Access (EXT01-C §2).' },
        {
          tenant_permission: { state: 'unavailable', reason: 'instagram_manage_messages is not requested at connect.' },
          runtime_availability: EXTENSION_REFUSES('Instagram'),
        },
      ),
    },
    post_create: {
      mode: 'api', account_type: 'business',
      dimensions: dims(APP_APPROVAL.instagram, providerDocumented('POST /{IG_ID}/media then /media_publish (EXT01-C §2).')),
    },
  },
  twitter: {
    // E2 (owner 2026-11-29): was api_verified/any. The provider capability is
    // KEPT but declared restricted: for self-serve access X accepts a reply only
    // when the original author summoned the replying account (@mention or quote).
    // Omnivyra has no per-message eligibility check yet (ingestion now retains
    // in_reply_to_user_id in raw_payload.x for one), so eligibility is unknown
    // and every X reply is refused, fail closed. The executor-level guard is the
    // SN line's (BLOCKED-ON-SN-LINE), not this entry's.
    reply: {
      reason:
        'X reply is refused: X only allows a reply when the post\'s author mentioned or quoted your connected account, and Omnivyra cannot yet check that for this message.',
      target_requirement: { requirement: 'author_mentioned_or_quoted_account', eligibility: 'unknown' },
      dimensions: dims(APP_APPROVAL.twitter, {
        state: 'restricted',
        reason:
          'Self-serve X API: "Replies are only permitted if the original post\'s author has explicitly summoned the replying account" — mentioned or quoted it (EXT01-C §4, X-MT).',
      }),
    },
    like: {
      mode: 'api', account_type: 'any',
      dimensions: dims(APP_APPROVAL.twitter, providerDocumented('POST /2/users/:id/likes with like.write (EXT01-C §4).')),
    },
    // FIX-3 (owner 2026-11-27): was api_verified/browser, but the extension
    // refuses non-LinkedIn platforms and there is no X DM API path (no dm.*
    // scopes). No browser/RPA fallback.
    dm: {
      reason: 'X (Twitter) DM send is not supported: there is no verified X DM API path and the browser extension does not support X.',
      dimensions: dimsNotImplemented(APP_APPROVAL.twitter,
        providerDocumented('POST /2/dm_conversations/... with dm.write; explicit consent required for automated DMs (EXT01-C §4).'),
        {
          tenant_permission: { state: 'unavailable', reason: 'dm.read / dm.write are not requested at connect.' },
          runtime_availability: EXTENSION_REFUSES('X'),
        },
      ),
    },
    post_create: {
      mode: 'api', account_type: 'any',
      // Verified by published tweets / threads (text). X media upload is a
      // separate endpoint whose access is not evidenced: the content registry
      // keeps X image / video unverified.
      dimensions: dims(
        APP_APPROVAL.twitter,
        providerDocumented('POST /2/tweets (EXT01-C §4).'),
        { application_approval: APPROVAL_VERIFIED.x_publish_tweet },
      ),
    },
  },
  youtube: {
    reply: {
      mode: 'api', account_type: 'any',
      dimensions: dims(APP_APPROVAL.youtube, providerDocumented('comments.insert with youtube.force-ssl (EXT01-C §5).')),
    },
    like: {
      reason: 'YouTube like on comments is not supported: the YouTube Data API comments resource has no like or rate method.',
      dimensions: dimsNotImplemented(APP_APPROVAL.youtube,
        providerUnavailable('The comments resource has list, insert, update, delete and setModerationStatus only (EXT01-C §5).'),
      ),
    },
    dm: {
      reason: 'YouTube DM is not supported: the YouTube Data API has no messaging resource.',
      dimensions: dimsNotImplemented(APP_APPROVAL.youtube, providerUnavailable('No messaging resource in the Data API resource index (EXT01-C §5).')),
    },
    post_create: {
      mode: 'api', account_type: 'any',
      dimensions: dims(APP_APPROVAL.youtube, providerDocumented('videos.insert (EXT01-C §5).')),
    },
  },
  reddit: {
    reply: {
      mode: 'api', account_type: 'any',
      dimensions: dims(APP_APPROVAL.reddit, providerDocumented('POST /api/comment with the submit scope; commercial use needs a Data API agreement (EXT01-C §8).')),
    },
    like: {
      mode: 'api', account_type: 'any',
      dimensions: dims(APP_APPROVAL.reddit, providerDocumented('POST /api/vote with the vote scope (EXT01-C §8).')),
    },
    dm: {
      reason: 'Reddit DM send is not supported: Omnivyra has no Reddit messaging path and does not request the privatemessages scope.',
      dimensions: dimsNotImplemented(APP_APPROVAL.reddit,
        providerDocumented('POST /api/compose with the privatemessages scope (EXT01-C §8).'),
        { tenant_permission: { state: 'unavailable', reason: 'privatemessages is not requested at connect.' } },
      ),
    },
    post_create: {
      reason: 'Reddit publishing is not implemented: Omnivyra has no Reddit submit adapter (and commercial use needs a Reddit Data API agreement).',
      dimensions: dimsNotImplemented(APP_APPROVAL.reddit,
        providerDocumented('POST /api/submit with the submit scope (EXT01-C §8).'),
        {
          // D-E2-1: approval is APP_APPROVAL.reddit (unverified, same as reply /
          // like); the missing adapter and dispatch path also disable it.
          connector_implementation: { state: 'unavailable', reason: 'No Reddit submit adapter exists.' },
          runtime_availability: { state: 'unavailable', reason: 'backend/adapters/platformAdapter.ts has no Reddit publish case.' },
        },
      ),
    },
  },
  // TikTok and Pinterest have real publish adapters but no engagement-inbox
  // actions today. They appear only in VERIFIED_PUBLISH_PLATFORMS, not in
  // VERIFIED_ENGAGEMENT_PLATFORMS (the inbox tabs list).
  tiktok: {
    reply: {
      reason: 'TikTok comment reply is not supported: Omnivyra has no TikTok reply path, and the TikTok API documentation could not be verified.',
      dimensions: dimsNotImplemented(APP_APPROVAL.tiktok, TIKTOK_DOCS_UNREACHABLE),
    },
    like: {
      reason: 'TikTok like is not supported: Omnivyra has no TikTok like path, and the TikTok API documentation could not be verified.',
      dimensions: dimsNotImplemented(APP_APPROVAL.tiktok, TIKTOK_DOCS_UNREACHABLE),
    },
    dm: {
      reason: 'TikTok DM is not supported: Omnivyra has no TikTok messaging path, and the TikTok API documentation could not be verified.',
      dimensions: dimsNotImplemented(APP_APPROVAL.tiktok, TIKTOK_DOCS_UNREACHABLE),
    },
    // TikTok publish stays api_verified on the direct publish adapter path
    // (backend/adapters/tiktokAdapter). Browser runtime post_create was
    // downgraded to unsupported separately in extension/shared/capabilityMap.js.
    post_create: {
      mode: 'api', account_type: 'any',
      dimensions: dims(APP_APPROVAL.tiktok, {
        state: 'available',
        reason: 'Rests on the implemented tiktokAdapter (Content Posting API); the provider docs could not be fetched in EXT01-C §6, so this is not doc-verified.',
      }),
    },
  },
  pinterest: {
    reply: {
      reason: 'Pinterest comment reply is not supported: the Pinterest API v5 has no comment write endpoints.',
      dimensions: dimsNotImplemented(APP_APPROVAL.pinterest, providerUnavailable('No comment paths in the Pinterest OpenAPI spec 5.32.0 (EXT01-C §7).')),
    },
    like: {
      reason: 'Pinterest like is not supported: the Pinterest API v5 has no comment write endpoints.',
      dimensions: dimsNotImplemented(APP_APPROVAL.pinterest, providerUnavailable('No comment or reaction write paths in the Pinterest OpenAPI spec 5.32.0 (EXT01-C §7).')),
    },
    dm: {
      reason: 'Pinterest DM is not supported: the Pinterest API v5 has no messaging endpoints.',
      dimensions: dimsNotImplemented(APP_APPROVAL.pinterest, providerUnavailable('No messaging or conversation paths in the Pinterest OpenAPI spec 5.32.0 (EXT01-C §7).')),
    },
    post_create: {
      mode: 'api', account_type: 'any',
      dimensions: dims(APP_APPROVAL.pinterest, providerDocumented('POST /v5/pins (EXT01-C §7).')),
    },
  },
};

/** Derive a matrix from specs (every entry through declareCapability). */
export function buildEngagementCapabilityMatrix(
  specs: Record<EngagementPlatform, Record<EngagementActionKey, CapabilitySpec>>,
): Record<EngagementPlatform, Record<EngagementActionKey, DeclaredEngagementCapability>> {
  const out = {} as Record<EngagementPlatform, Record<EngagementActionKey, DeclaredEngagementCapability>>;
  for (const platform of ENGAGEMENT_PLATFORMS) {
    const row = specs[platform];
    out[platform] = {
      reply: declareCapability(row.reply),
      like: declareCapability(row.like),
      dm: declareCapability(row.dm),
      post_create: declareCapability(row.post_create),
    };
  }
  return out;
}

/** The live matrix, derived from ENGAGEMENT_CAPABILITY_SPECS. */
export const ENGAGEMENT_CAPABILITY_MATRIX: Record<
  EngagementPlatform,
  Record<EngagementActionKey, DeclaredEngagementCapability>
> = buildEngagementCapabilityMatrix(ENGAGEMENT_CAPABILITY_SPECS);

/**
 * Comment moderation (hide) — DECLARED, not an action. Kept OUTSIDE
 * ENGAGEMENT_CAPABILITY_MATRIX on purpose: adding a 'hide' key would change the
 * Record<EngagementActionKey, …> shape served to the extension by
 * /api/extension/capabilities and force a coordinated CAPABILITY_MAP_VERSION
 * bump. There is no hide route, connector branch or UI button today; every
 * entry is disabled, with the dimension that says why.
 */
export const ENGAGEMENT_MODERATION_DECLARATIONS: Record<
  EngagementPlatform,
  { hide: DeclaredEngagementCapability }
> = {
  linkedin: {
    hide: declareCapability({
      reason: 'Hiding a comment is not possible on LinkedIn: the Comments API has no hide method (Get, Batch Get, Create, Edit, Delete only).',
      dimensions: dimsNotImplemented(APP_APPROVAL.linkedin, providerUnavailable('Comments API methods: Get, Batch Get, Create, Edit, Delete; no hide (EXT01-C §3).')),
    }),
  },
  facebook: {
    hide: declareCapability({
      reason: 'Hiding a Facebook comment is supported by the provider API but not implemented in Omnivyra.',
      dimensions: dimsNotImplemented(APP_APPROVAL.facebook, providerDocumented('POST /{comment_id} is_hidden=true, Page comments only (EXT01-C §1).')),
    }),
  },
  instagram: {
    hide: declareCapability({
      reason: 'Hiding an Instagram comment is supported by the provider API but not implemented in Omnivyra.',
      dimensions: dimsNotImplemented(APP_APPROVAL.instagram, providerDocumented('POST /{ig-comment-id}?hide=true by the media owner (EXT01-C §2).')),
    }),
  },
  twitter: {
    hide: declareCapability({
      reason: 'Hiding an X reply is supported by the provider API but not implemented in Omnivyra (it would need the tweet.moderate.write scope, which is not requested).',
      dimensions: dimsNotImplemented(APP_APPROVAL.twitter,
        providerDocumented('PUT /2/tweets/:id/hidden with tweet.moderate.write, replies to own posts only (EXT01-C §4).'),
        { tenant_permission: { state: 'unavailable', reason: 'tweet.moderate.write is not requested at connect.' } },
      ),
    }),
  },
  youtube: {
    hide: declareCapability({
      reason: 'Hiding a YouTube comment is supported by the provider API but not implemented in Omnivyra.',
      dimensions: dimsNotImplemented(APP_APPROVAL.youtube, providerDocumented('comments.setModerationStatus (heldForReview / rejected) by the channel owner (EXT01-C §5).')),
    }),
  },
  reddit: {
    hide: declareCapability({
      reason: 'Removing a Reddit comment is possible only for subreddit moderators and is not implemented in Omnivyra.',
      dimensions: dimsNotImplemented(APP_APPROVAL.reddit, { state: 'restricted', reason: 'POST /api/remove (modposts scope) is a moderator action (EXT01-C §8).' }),
    }),
  },
  tiktok: {
    hide: declareCapability({
      reason: 'Hiding a TikTok comment is not implemented in Omnivyra, and the TikTok API documentation could not be verified.',
      dimensions: dimsNotImplemented(APP_APPROVAL.tiktok, TIKTOK_DOCS_UNREACHABLE),
    }),
  },
  pinterest: {
    hide: declareCapability({
      reason: 'Hiding a comment is not possible on Pinterest: the Pinterest API v5 has no comment endpoints.',
      dimensions: dimsNotImplemented(APP_APPROVAL.pinterest, providerUnavailable('No comment paths in the Pinterest OpenAPI spec 5.32.0 (EXT01-C §7).')),
    }),
  },
};

/** Moderation lookup (hide). Unknown platform -> unsupported (fail closed).
 *  Presentation only: no route performs a moderation action today. */
export function resolveModerationCapability(
  platform: string | null | undefined,
  action: 'hide',
): EngagementCapability {
  const normalized = normalizePlatformSlug(platform) as EngagementPlatform;
  return ENGAGEMENT_MODERATION_DECLARATIONS[normalized]?.[action] ?? {
    status: 'unsupported',
    executable: false,
    reason: `Hiding comments is not supported on "${platform}".`,
  };
}

const INBOX_ACTION_KEYS: EngagementActionKey[] = ['reply', 'like', 'dm'];

export interface EngagementCapabilityLookup {
  matrix: Record<EngagementPlatform, Record<EngagementActionKey, DeclaredEngagementCapability>>;
  resolveEngagementCapability(platform: string | null | undefined, action: EngagementActionKey): EngagementCapability;
  /** Platforms that have at least one verified inbox-surface action (reply / like / dm). */
  VERIFIED_ENGAGEMENT_PLATFORMS: readonly string[];
  /** Platforms that have a verified post_create path. */
  VERIFIED_PUBLISH_PLATFORMS: readonly string[];
  isEngagementPlatformVerified(platform: string | null | undefined): boolean;
  isPublishPlatformVerified(platform: string | null | undefined): boolean;
}

/**
 * Lookups over one matrix. The module exports the lookup over the live
 * matrix; tests may build one over a fixture matrix derived from the same
 * specs, so the shape and the lookups cannot drift.
 */
export function createEngagementCapabilityLookup(
  matrix: Record<EngagementPlatform, Record<EngagementActionKey, DeclaredEngagementCapability>>,
): EngagementCapabilityLookup {
  function resolveEngagementCapability(
    platform: string | null | undefined,
    action: EngagementActionKey,
  ): EngagementCapability {
    const normalized = normalizePlatformSlug(platform) as EngagementPlatform;
    const row = matrix[normalized];
    if (!row) {
      return {
        status: 'unsupported',
        executable: false,
        reason: `Platform "${platform}" is not a verified engagement surface.`,
      };
    }
    return row[action] ?? {
      status: 'unsupported',
      executable: false,
      reason: `Action "${action}" is not supported on ${normalized}.`,
    };
  }
  const VERIFIED_ENGAGEMENT_PLATFORMS: readonly string[] = ENGAGEMENT_PLATFORMS.filter((platform) =>
    INBOX_ACTION_KEYS.some((action) => matrix[platform][action].status === 'api_verified'),
  );
  const VERIFIED_PUBLISH_PLATFORMS: readonly string[] = ENGAGEMENT_PLATFORMS.filter(
    (platform) => matrix[platform].post_create.status === 'api_verified',
  );
  return {
    matrix,
    resolveEngagementCapability,
    VERIFIED_ENGAGEMENT_PLATFORMS,
    VERIFIED_PUBLISH_PLATFORMS,
    isEngagementPlatformVerified: (platform) => VERIFIED_ENGAGEMENT_PLATFORMS.includes(normalizePlatformSlug(platform)),
    isPublishPlatformVerified: (platform) => VERIFIED_PUBLISH_PLATFORMS.includes(normalizePlatformSlug(platform)),
  };
}

const LIVE_ENGAGEMENT_LOOKUP = createEngagementCapabilityLookup(ENGAGEMENT_CAPABILITY_MATRIX);

export const resolveEngagementCapability = LIVE_ENGAGEMENT_LOOKUP.resolveEngagementCapability;
/** Platforms that have at least one verified inbox-surface action
 *  (reply / like / dm). Used for capability gating; connected platform
 *  visibility is handled by company integrations. */
export const VERIFIED_ENGAGEMENT_PLATFORMS: readonly string[] = LIVE_ENGAGEMENT_LOOKUP.VERIFIED_ENGAGEMENT_PLATFORMS;
/** Platforms that have a verified post_create path. Used to gate the publish
 *  route so a publish-only platform remains available even when it is not an
 *  inbox-surface platform. */
export const VERIFIED_PUBLISH_PLATFORMS: readonly string[] = LIVE_ENGAGEMENT_LOOKUP.VERIFIED_PUBLISH_PLATFORMS;
export const isEngagementPlatformVerified = LIVE_ENGAGEMENT_LOOKUP.isEngagementPlatformVerified;
export const isPublishPlatformVerified = LIVE_ENGAGEMENT_LOOKUP.isPublishPlatformVerified;
