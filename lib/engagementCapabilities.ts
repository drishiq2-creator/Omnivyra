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
 *   available     — verified true for this entry.
 *   runtime_check — not decidable statically; enforced per request (the
 *                   tenant's token / connected account at send time, or the
 *                   provider's own refusal for an app tier Omnivyra does not
 *                   record). Not blocking at the registry level.
 *   restricted    — allowed only under a condition Omnivyra cannot check yet.
 *                   BLOCKING (fail closed) until a check exists.
 *   unavailable   — known false.                                  BLOCKING.
 *   unknown       — not established from evidence.                BLOCKING.
 */
export type CapabilityDimensionState =
  | 'available'
  | 'runtime_check'
  | 'restricted'
  | 'unavailable'
  | 'unknown';

export type CapabilityDimensionStatus = {
  state: CapabilityDimensionState;
  /** Evidence / explanation. Required in practice for every blocking state. */
  reason?: string;
};

export type CapabilityDimensions = Record<CapabilityDimension, CapabilityDimensionStatus>;

const NON_BLOCKING_STATES: ReadonlySet<string> = new Set(['available', 'runtime_check']);

/** Dimensions that disable an entry, in declaration order. Any state other than
 *  available / runtime_check (including an unrecognised one) blocks: fail closed. */
export function blockingDimensions(dimensions: CapabilityDimensions): CapabilityDimension[] {
  return CAPABILITY_DIMENSIONS.filter((d) => !NON_BLOCKING_STATES.has(String(dimensions?.[d]?.state)));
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
};

/** A registry entry: the dimensions and derived fields are always present. */
export type DeclaredEngagementCapability = EngagementCapability &
  Required<Pick<EngagementCapability, 'executable' | 'dimensions' | 'blocked_by'>>;

type CapabilitySpec = {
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
  const reason = spec.reason ?? spec.dimensions[blocked[0]].reason;
  if (!reason) throw new Error('declareCapability: a disabled entry must carry a reason');
  return { status: 'unsupported', reason, executable: false, ...base };
}

// Shared dimension values (wording kept in one place).
const AVAILABLE: CapabilityDimensionStatus = { state: 'available' };
const APP_NOT_RECORDED: CapabilityDimensionStatus = {
  state: 'runtime_check',
  reason:
    'App review / access tier is not recorded in Omnivyra (EXT01-B §7); the provider enforces it when the call is made.',
};
const TENANT_AT_SEND: CapabilityDimensionStatus = {
  state: 'runtime_check',
  reason: 'Checked at send time: the tenant needs a connected account with a valid token.',
};
const NOT_IMPLEMENTED: CapabilityDimensionStatus = { state: 'unavailable', reason: 'Not implemented in Omnivyra.' };
const NO_DISPATCH: CapabilityDimensionStatus = { state: 'unavailable', reason: 'No dispatch path exists.' };

function dims(
  provider: CapabilityDimensionStatus,
  over: Partial<Omit<CapabilityDimensions, 'provider_capability'>> = {},
): CapabilityDimensions {
  return {
    provider_capability: provider,
    application_approval: over.application_approval ?? APP_NOT_RECORDED,
    tenant_permission: over.tenant_permission ?? TENANT_AT_SEND,
    connector_implementation: over.connector_implementation ?? AVAILABLE,
    runtime_availability: over.runtime_availability ?? AVAILABLE,
  };
}

/** Provider documents it; Omnivyra has neither the code nor a dispatch path. */
function dimsNotImplemented(
  provider: CapabilityDimensionStatus,
  over: Partial<Omit<CapabilityDimensions, 'provider_capability'>> = {},
): CapabilityDimensions {
  return dims(provider, { connector_implementation: NOT_IMPLEMENTED, runtime_availability: NO_DISPATCH, ...over });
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
export const ENGAGEMENT_CAPABILITY_MATRIX: Record<
  EngagementPlatform,
  Record<EngagementActionKey, DeclaredEngagementCapability>
> = {
  linkedin: {
    reply: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('w_member_social: "Post, comment and like posts" on behalf of a member (EXT01-C §3).')),
    }),
    like: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('w_member_social covers likes for the member (EXT01-C §3).')),
    }),
    // DM via the Chrome extension's browser runtime — handler exists with
    // a post-condition (composer-clear + message-echo). mode:'browser' so
    // /api/extension/commands dispatches it via the extension rather than
    // a direct API call.
    dm: declareCapability({
      mode: 'browser', account_type: 'any',
      dimensions: dims(
        providerDocumented('Sent by the browser extension on linkedin.com, not by a provider API (the Messages API is partner-only, EXT01-C §3).'),
        { application_approval: { state: 'available', reason: 'No provider API call is made on this path.' } },
      ),
    }),
    post_create: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('POST /rest/posts with w_member_social (EXT01-C §3).')),
    }),
  },
  facebook: {
    reply: declareCapability({
      mode: 'api', account_type: 'business',
      dimensions: dims(providerDocumented('POST /{comment-id}/comments with pages_manage_engagement (EXT01-C §1).')),
    }),
    like: declareCapability({
      mode: 'api', account_type: 'business',
      dimensions: dims(providerDocumented('POST /{comment-id}/likes with pages_manage_engagement (EXT01-C §1).')),
    }),
    // FIX-3 (owner 2026-11-27): was api_verified/browser, but the extension
    // refuses non-LinkedIn platforms and there is no Messenger Platform API
    // path (no pages_messaging scope). No browser/RPA fallback.
    dm: declareCapability({
      reason: 'Facebook Messenger DM send is not supported: there is no verified Messenger API path and the browser extension does not support Facebook.',
      dimensions: dimsNotImplemented(
        { state: 'restricted', reason: 'Messenger Platform: the person must start the conversation; 24-hour window; App Review (EXT01-C §1).' },
        {
          tenant_permission: { state: 'unavailable', reason: 'pages_messaging is not requested at connect.' },
          runtime_availability: EXTENSION_REFUSES('Facebook'),
        },
      ),
    }),
    post_create: declareCapability({
      mode: 'api', account_type: 'business',
      dimensions: dims(providerDocumented('POST /{page_id}/feed with pages_manage_posts (EXT01-C §1).')),
    }),
  },
  instagram: {
    reply: declareCapability({
      mode: 'api', account_type: 'business',
      dimensions: dims(providerDocumented('POST /{ig-comment-id}/replies with instagram_manage_comments; top-level comments only (EXT01-C §2).')),
    }),
    // FIX-3 (owner 2026-11-27): the Instagram Graph API has no like endpoint
    // (IG Media exposes only like_count), so a like can never succeed.
    like: declareCapability({
      reason: 'Instagram like is not supported: the Instagram Graph API has no endpoint to like a comment and exposes only a read-only like_count.',
      dimensions: dimsNotImplemented(
        providerUnavailable('IG Comment: "no endpoint to like or unlike a comment"; read-only like_count (EXT01-C §2).'),
      ),
    }),
    // FIX-3 (owner 2026-11-27): was api_verified/browser, but the extension
    // refuses non-LinkedIn platforms and there is no Instagram Messaging API
    // path (no instagram_manage_messages scope). No browser/RPA fallback.
    dm: declareCapability({
      reason: 'Instagram Direct DM send is not supported: there is no verified Instagram Messaging API path and the browser extension does not support Instagram.',
      dimensions: dimsNotImplemented(
        { state: 'restricted', reason: 'Instagram Messaging: the person must message first; 24-hour window; Advanced Access (EXT01-C §2).' },
        {
          tenant_permission: { state: 'unavailable', reason: 'instagram_manage_messages is not requested at connect.' },
          runtime_availability: EXTENSION_REFUSES('Instagram'),
        },
      ),
    }),
    post_create: declareCapability({
      mode: 'api', account_type: 'business',
      dimensions: dims(providerDocumented('POST /{IG_ID}/media then /media_publish (EXT01-C §2).')),
    }),
  },
  twitter: {
    // E2 (owner 2026-11-29): was api_verified/any. The provider capability is
    // KEPT but declared restricted: for self-serve access X accepts a reply only
    // when the original author summoned the replying account (@mention or quote).
    // Omnivyra has no per-message eligibility check yet (ingestion now retains
    // in_reply_to_user_id in raw_payload.x for one), so eligibility is unknown
    // and every X reply is refused, fail closed. The executor-level guard is the
    // SN line's (BLOCKED-ON-SN-LINE), not this entry's.
    reply: declareCapability({
      reason:
        'X reply is refused: X only allows a reply when the post\'s author mentioned or quoted your connected account, and Omnivyra cannot yet check that for this message.',
      target_requirement: { requirement: 'author_mentioned_or_quoted_account', eligibility: 'unknown' },
      dimensions: dims({
        state: 'restricted',
        reason:
          'Self-serve X API: "Replies are only permitted if the original post\'s author has explicitly summoned the replying account" — mentioned or quoted it (EXT01-C §4, X-MT).',
      }),
    }),
    like: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('POST /2/users/:id/likes with like.write (EXT01-C §4).')),
    }),
    // FIX-3 (owner 2026-11-27): was api_verified/browser, but the extension
    // refuses non-LinkedIn platforms and there is no X DM API path (no dm.*
    // scopes). No browser/RPA fallback.
    dm: declareCapability({
      reason: 'X (Twitter) DM send is not supported: there is no verified X DM API path and the browser extension does not support X.',
      dimensions: dimsNotImplemented(
        providerDocumented('POST /2/dm_conversations/... with dm.write; explicit consent required for automated DMs (EXT01-C §4).'),
        {
          tenant_permission: { state: 'unavailable', reason: 'dm.read / dm.write are not requested at connect.' },
          runtime_availability: EXTENSION_REFUSES('X'),
        },
      ),
    }),
    post_create: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('POST /2/tweets (EXT01-C §4).')),
    }),
  },
  youtube: {
    reply: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('comments.insert with youtube.force-ssl (EXT01-C §5).')),
    }),
    like: declareCapability({
      reason: 'YouTube like on comments is not supported: the YouTube Data API comments resource has no like or rate method.',
      dimensions: dimsNotImplemented(
        providerUnavailable('The comments resource has list, insert, update, delete and setModerationStatus only (EXT01-C §5).'),
      ),
    }),
    dm: declareCapability({
      reason: 'YouTube DM is not supported: the YouTube Data API has no messaging resource.',
      dimensions: dimsNotImplemented(providerUnavailable('No messaging resource in the Data API resource index (EXT01-C §5).')),
    }),
    post_create: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('videos.insert (EXT01-C §5).')),
    }),
  },
  reddit: {
    reply: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('POST /api/comment with the submit scope; commercial use needs a Data API agreement (EXT01-C §8).')),
    }),
    like: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('POST /api/vote with the vote scope (EXT01-C §8).')),
    }),
    dm: declareCapability({
      reason: 'Reddit DM send is not supported: Omnivyra has no Reddit messaging path and does not request the privatemessages scope.',
      dimensions: dimsNotImplemented(
        providerDocumented('POST /api/compose with the privatemessages scope (EXT01-C §8).'),
        { tenant_permission: { state: 'unavailable', reason: 'privatemessages is not requested at connect.' } },
      ),
    }),
    post_create: declareCapability({
      reason: 'Reddit publishing is not implemented: Omnivyra has no Reddit submit adapter (and commercial use needs a Reddit Data API agreement).',
      dimensions: dimsNotImplemented(
        providerDocumented('POST /api/submit with the submit scope (EXT01-C §8).'),
        {
          // Owner decision (2026-11-29): runtime_check, same as reply / like; the
          // missing adapter and dispatch path are what disable post_create.
          connector_implementation: { state: 'unavailable', reason: 'No Reddit submit adapter exists.' },
          runtime_availability: { state: 'unavailable', reason: 'backend/adapters/platformAdapter.ts has no Reddit publish case.' },
        },
      ),
    }),
  },
  // TikTok and Pinterest have real publish adapters but no engagement-inbox
  // actions today. They appear only in VERIFIED_PUBLISH_PLATFORMS, not in
  // VERIFIED_ENGAGEMENT_PLATFORMS (the inbox tabs list).
  tiktok: {
    reply: declareCapability({
      reason: 'TikTok comment reply is not supported: Omnivyra has no TikTok reply path, and the TikTok API documentation could not be verified.',
      dimensions: dimsNotImplemented(TIKTOK_DOCS_UNREACHABLE),
    }),
    like: declareCapability({
      reason: 'TikTok like is not supported: Omnivyra has no TikTok like path, and the TikTok API documentation could not be verified.',
      dimensions: dimsNotImplemented(TIKTOK_DOCS_UNREACHABLE),
    }),
    dm: declareCapability({
      reason: 'TikTok DM is not supported: Omnivyra has no TikTok messaging path, and the TikTok API documentation could not be verified.',
      dimensions: dimsNotImplemented(TIKTOK_DOCS_UNREACHABLE),
    }),
    // TikTok publish stays api_verified on the direct publish adapter path
    // (backend/adapters/tiktokAdapter). Browser runtime post_create was
    // downgraded to unsupported separately in extension/shared/capabilityMap.js.
    post_create: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims({
        state: 'available',
        reason: 'Rests on the implemented tiktokAdapter (Content Posting API); the provider docs could not be fetched in EXT01-C §6, so this is not doc-verified.',
      }),
    }),
  },
  pinterest: {
    reply: declareCapability({
      reason: 'Pinterest comment reply is not supported: the Pinterest API v5 has no comment write endpoints.',
      dimensions: dimsNotImplemented(providerUnavailable('No comment paths in the Pinterest OpenAPI spec 5.32.0 (EXT01-C §7).')),
    }),
    like: declareCapability({
      reason: 'Pinterest like is not supported: the Pinterest API v5 has no comment write endpoints.',
      dimensions: dimsNotImplemented(providerUnavailable('No comment or reaction write paths in the Pinterest OpenAPI spec 5.32.0 (EXT01-C §7).')),
    }),
    dm: declareCapability({
      reason: 'Pinterest DM is not supported: the Pinterest API v5 has no messaging endpoints.',
      dimensions: dimsNotImplemented(providerUnavailable('No messaging or conversation paths in the Pinterest OpenAPI spec 5.32.0 (EXT01-C §7).')),
    }),
    post_create: declareCapability({
      mode: 'api', account_type: 'any',
      dimensions: dims(providerDocumented('POST /v5/pins (EXT01-C §7).')),
    }),
  },
};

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
      dimensions: dimsNotImplemented(providerUnavailable('Comments API methods: Get, Batch Get, Create, Edit, Delete; no hide (EXT01-C §3).')),
    }),
  },
  facebook: {
    hide: declareCapability({
      reason: 'Hiding a Facebook comment is supported by the provider API but not implemented in Omnivyra.',
      dimensions: dimsNotImplemented(providerDocumented('POST /{comment_id} is_hidden=true, Page comments only (EXT01-C §1).')),
    }),
  },
  instagram: {
    hide: declareCapability({
      reason: 'Hiding an Instagram comment is supported by the provider API but not implemented in Omnivyra.',
      dimensions: dimsNotImplemented(providerDocumented('POST /{ig-comment-id}?hide=true by the media owner (EXT01-C §2).')),
    }),
  },
  twitter: {
    hide: declareCapability({
      reason: 'Hiding an X reply is supported by the provider API but not implemented in Omnivyra (it would need the tweet.moderate.write scope, which is not requested).',
      dimensions: dimsNotImplemented(
        providerDocumented('PUT /2/tweets/:id/hidden with tweet.moderate.write, replies to own posts only (EXT01-C §4).'),
        { tenant_permission: { state: 'unavailable', reason: 'tweet.moderate.write is not requested at connect.' } },
      ),
    }),
  },
  youtube: {
    hide: declareCapability({
      reason: 'Hiding a YouTube comment is supported by the provider API but not implemented in Omnivyra.',
      dimensions: dimsNotImplemented(providerDocumented('comments.setModerationStatus (heldForReview / rejected) by the channel owner (EXT01-C §5).')),
    }),
  },
  reddit: {
    hide: declareCapability({
      reason: 'Removing a Reddit comment is possible only for subreddit moderators and is not implemented in Omnivyra.',
      dimensions: dimsNotImplemented({ state: 'restricted', reason: 'POST /api/remove (modposts scope) is a moderator action (EXT01-C §8).' }),
    }),
  },
  tiktok: {
    hide: declareCapability({
      reason: 'Hiding a TikTok comment is not implemented in Omnivyra, and the TikTok API documentation could not be verified.',
      dimensions: dimsNotImplemented(TIKTOK_DOCS_UNREACHABLE),
    }),
  },
  pinterest: {
    hide: declareCapability({
      reason: 'Hiding a comment is not possible on Pinterest: the Pinterest API v5 has no comment endpoints.',
      dimensions: dimsNotImplemented(providerUnavailable('No comment paths in the Pinterest OpenAPI spec 5.32.0 (EXT01-C §7).')),
    }),
  },
};

export function resolveEngagementCapability(
  platform: string | null | undefined,
  action: EngagementActionKey,
): EngagementCapability {
  const normalized = normalizePlatformSlug(platform) as EngagementPlatform;
  const row = ENGAGEMENT_CAPABILITY_MATRIX[normalized];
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

const INBOX_ACTION_KEYS: EngagementActionKey[] = ['reply', 'like', 'dm'];

/** Platforms that have at least one verified inbox-surface action
 *  (reply / like / dm). Used for capability gating; connected platform
 *  visibility is handled by company integrations. */
export const VERIFIED_ENGAGEMENT_PLATFORMS: readonly string[] = ENGAGEMENT_PLATFORMS.filter(
  (platform) =>
    INBOX_ACTION_KEYS.some(
      (action) => ENGAGEMENT_CAPABILITY_MATRIX[platform][action].status === 'api_verified',
    ),
);

/** Platforms that have a verified post_create path. Used to gate the publish
 *  route so TikTok/Pinterest publishing remains available even though they
 *  are not inbox-surface platforms. */
export const VERIFIED_PUBLISH_PLATFORMS: readonly string[] = ENGAGEMENT_PLATFORMS.filter(
  (platform) => ENGAGEMENT_CAPABILITY_MATRIX[platform].post_create.status === 'api_verified',
);

export function isEngagementPlatformVerified(platform: string | null | undefined): boolean {
  const normalized = normalizePlatformSlug(platform);
  return VERIFIED_ENGAGEMENT_PLATFORMS.includes(normalized);
}

export function isPublishPlatformVerified(platform: string | null | undefined): boolean {
  const normalized = normalizePlatformSlug(platform);
  return VERIFIED_PUBLISH_PLATFORMS.includes(normalized);
}
