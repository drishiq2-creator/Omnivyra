/**
 * Platform Content Capability Registry
 * ──────────────────────────────────────────────────────────────────────────
 * Canonical source of truth for "which content types is each social platform
 * capable of publishing." Used by:
 *   - UI: filter "Repurpose for connected platforms" so incompatible platforms
 *     never appear (e.g. hide Instagram for a text-only post).
 *   - API: server-side hard validator that rejects incompatible publishes
 *     even if a client bypasses the filter.
 *
 * NON-NEGOTIABLES (see implementation brief):
 *   - No "if Instagram" checks may live outside this registry.
 *   - All platform compatibility decisions route through
 *     `getSupportedPlatformsForContentType`.
 *   - Extensible: adding `reels` / `shorts` / `stories` / `podcasts` /
 *     `threads` is a registry-only change.
 *
 * Activation contract (Phase 2.C — asset-aware):
 *   The filter helper (`filterConnectedPlatformsForContent`) resolves a
 *   capability *set* from the input (base content capability + any
 *   capabilities unlocked by attached Creator assets). A platform is
 *   considered supported when it can publish ANY capability in the set.
 *   So a Post with an attached image asset matches BOTH `'text'` (LinkedIn,
 *   X, …) AND `'image'` (Instagram, Pinterest). The earlier "text/writer
 *   only" assumption — where Instagram was hidden for every Writer flow —
 *   is no longer valid; see `ASSET_TYPE_CAPABILITY_MAP` in
 *   `contentCapability.ts` for the asset→capability mapping.
 */

import {
  APP_APPROVAL,
  APPROVAL_VERIFIED,
  blockingDimensions,
  primaryBlockingDimension,
  type CapabilityDimensions,
  type CapabilityDimensionStatus,
} from '../../engagementCapabilities';

export type ContentCapability =
  | 'text'
  | 'writer'
  | 'image'
  | 'video'
  | 'carousel'
  | 'creator';

export const CONTENT_CAPABILITIES: readonly ContentCapability[] = [
  'text',
  'writer',
  'image',
  'video',
  'carousel',
  'creator',
] as const;

export interface PlatformCapabilityConfig {
  /** Canonical platform key. Aliases (twitter↔x) are resolved before lookup. */
  platform: string;
  /** Content capabilities this platform can publish. `supportedContent` is the
   *  sole authority for "can this platform publish capability X" — derived
   *  helpers (e.g. supports text-only) must compute from this list. */
  supportedContent: ContentCapability[];
  /** True when a publish without media will be rejected by the platform API
   *  EVEN FOR a capability the platform otherwise supports. This is the
   *  payload-level guard for media-first platforms (Instagram/Pinterest etc).
   *  Cannot be derived from `supportedContent` because it depends on payload
   *  state, not capability set. */
  requiresMediaForPublish: boolean;
  /** Human-readable explanation used in UI tooltips / API error messages. */
  notes?: string;
  /**
   * E2 (owner rule 2026-11-29): content capabilities the PROVIDER offers but
   * Omnivyra cannot execute, declared with the five dimensions (provider
   * capability, application approval, tenant permission, connector
   * implementation, runtime availability; see lib/engagementCapabilities.ts)
   * and a reason. A legitimate provider capability is kept here instead of
   * being erased; it is NEVER also in `supportedContent`, which stays the sole
   * EXECUTABLE list every consumer reads (validator, planner, picker).
   */
  disabledContent?: Partial<Record<ContentCapability, DisabledContentCapability>>;
}

/** A provider capability that is declared but disabled (not executable). */
export interface DisabledContentCapability {
  dimensions: CapabilityDimensions;
  /** User-facing explanation of why it is disabled. */
  reason: string;
}

const AVAILABLE: CapabilityDimensionStatus = { state: 'available' };
const TENANT_AT_PUBLISH: CapabilityDimensionStatus = {
  state: 'available',
  reason: 'The publish scope is requested at connect (EXT01-B §3); the tenant\'s connected account and token are also checked at publish time.',
};
const REFUSED_BEFORE_DISPATCH: CapabilityDimensionStatus = {
  state: 'unavailable',
  reason: 'Refused before dispatch by the capability validator (not in supportedContent).',
};
/** D-E2-1: approval for Meta products outside the engagement matrix. */
const WHATSAPP_APPROVAL: CapabilityDimensionStatus = {
  state: 'unknown',
  reason: "App approval not verified — WhatsApp (Meta WhatsApp Business Platform access): no approval, granted product or successful production use is recorded for this operation (EXT01-B §7; D-E2-1 evidence 2026-11-29), so it is disabled until it is verified.",
};
const THREADS_APPROVAL: CapabilityDimensionStatus = {
  state: 'unknown',
  reason: "App approval not verified — Threads (Meta Threads API access): no approval, granted product or successful production use is recorded for this operation (EXT01-B §7; D-E2-1 evidence 2026-11-29), so it is disabled until it is verified.",
};

function redditPublishDisabled(what: string): ContentDeclSpec {
  return {
    reason: `${what} are not implemented in Omnivyra: there is no Reddit submit adapter.`,
    dimensions: {
      connector_implementation: { state: 'unavailable', reason: 'No Reddit submit adapter exists.' },
      runtime_availability: {
        state: 'unavailable',
        reason: 'backend/adapters/platformAdapter.ts has no Reddit publish case.',
      },
    },
  };
}

/** Derived: does this platform accept text-only payloads? Computed from
 *  `supportedContent` (Phase 4 — single source of truth). */
export function platformSupportsTextOnly(cfg: PlatformCapabilityConfig): boolean {
  return cfg.supportedContent.includes('text');
}

/**
 * Alias resolution. The runtime data flow uses `'x'` (see
 * `getConnectedPlatformsForCompany` and `/api/social-accounts/status`), but
 * the canonical taxonomy in `lib/shared/platforms.ts` lists `'twitter'`. The
 * registry accepts either form.
 */
const PLATFORM_KEY_ALIASES: Record<string, string> = {
  twitter: 'x',
  'twitter/x': 'x',
  tw: 'x',
  li: 'linkedin',
  fb: 'facebook',
  ig: 'instagram',
  insta: 'instagram',
  meta: 'facebook',
};

/** The alias vocabulary, exported READ-ONLY so word-scanners (e.g. the
 *  skeleton prompt extractor) can enumerate candidates from the registry
 *  instead of maintaining a parallel list. Resolution still goes through
 *  normalizePlatformKey — this is the single alias source. */
export const PLATFORM_ALIAS_KEYS: readonly string[] = Object.keys(PLATFORM_KEY_ALIASES);

export function normalizePlatformKey(platform: string | null | undefined): string {
  const raw = String(platform ?? '').trim().toLowerCase();
  return PLATFORM_KEY_ALIASES[raw] ?? raw;
}

/**
 * Default dimensions for one (platform, content capability): the provider
 * documents it and Omnivyra's adapter publishes it; application approval comes
 * from the platform (owner D-E2-1: unknown approval is not approval).
 */
export type ContentDeclSpec = {
  /** Overrides on top of the platform defaults. */
  dimensions?: Partial<CapabilityDimensions>;
  /** User-facing text when disabled; defaults to the primary blocking dimension's reason. */
  reason?: string;
};

export type PlatformDeclSpec = {
  platform: string;
  requiresMediaForPublish: boolean;
  /** Application approval for this platform's publish path. */
  approval: CapabilityDimensionStatus;
  /** Provider publish evidence (applies to every capability unless overridden). */
  provider: CapabilityDimensionStatus;
  /** Every content capability declared for this platform, in display order. */
  content: Partial<Record<ContentCapability, ContentDeclSpec>>;
  /** Platform-specific explanation (shown after an approval refusal). */
  notes?: string;
};

/**
 * Derive a registry entry from its declarations. `supportedContent` is exactly
 * the capabilities whose five dimensions do not block (blockingDimensions), in
 * declaration order; every other declared capability lands in
 * `disabledContent` with its dimensions and reason. Nothing is erased.
 */
export function declarePlatform(spec: PlatformDeclSpec): PlatformCapabilityConfig {
  const supportedContent: ContentCapability[] = [];
  const disabledContent: Partial<Record<ContentCapability, DisabledContentCapability>> = {};
  let approvalBlocks = false;
  for (const [capability, decl] of Object.entries(spec.content) as Array<[ContentCapability, ContentDeclSpec]>) {
    const dimensions: CapabilityDimensions = {
      provider_capability: spec.provider,
      application_approval: spec.approval,
      tenant_permission: TENANT_AT_PUBLISH,
      connector_implementation: AVAILABLE,
      runtime_availability: AVAILABLE,
      ...(decl.dimensions ?? {}),
    };
    const blocked = blockingDimensions(dimensions);
    if (blocked.length === 0) {
      supportedContent.push(capability);
      continue;
    }
    if (blocked.includes('application_approval')) approvalBlocks = true;
    const primary = primaryBlockingDimension(dimensions)!;
    disabledContent[capability] = {
      dimensions,
      reason: decl.reason ?? dimensions[primary].reason ?? `${spec.platform} ${capability} is disabled.`,
    };
  }
  const approvalNote = approvalBlocks ? spec.approval.reason : undefined;
  const notes = [approvalNote, spec.notes].filter(Boolean).join(' ') || undefined;
  return {
    platform: spec.platform,
    supportedContent,
    requiresMediaForPublish: spec.requiresMediaForPublish,
    ...(notes ? { notes } : {}),
    ...(Object.keys(disabledContent).length > 0 ? { disabledContent } : {}),
  };
}

const ADAPTER_PUBLISHES = (adapter: string, section: string): CapabilityDimensionStatus => ({
  state: 'available',
  reason: `Documented provider publish path, implemented by ${adapter} (EXT01-C ${section}).`,
});
const NOT_IMPLEMENTED_PUBLISH = (reason: string): CapabilityDimensionStatus => ({ state: 'unavailable', reason });

/**
 * Registry. New platforms or capability changes go here and nowhere else.
 *
 * Capability mapping rules (Phase 3):
 *   - Instagram: media-first; no text-only publish path → text/writer excluded.
 *   - Pinterest: image-first → text/writer excluded.
 *   - TikTok / YouTube: video/creator content only.
 *   - LinkedIn / X / Facebook / Reddit: support text; longform (writer) only
 *     where the platform meaningfully renders it.
 *   - WhatsApp: text-only broadcast; no media-first content types.
 *   - Blog: longform writer, plus image embeds.
 *
 * D-E2-1 (owner 2026-11-29): every social platform's publish approval is
 * unverified (EXT01-B §7), so its capabilities are declared but disabled with
 * APP_APPROVAL_UNVERIFIED. Recording evidence in APP_APPROVAL
 * (lib/engagementCapabilities.ts) re-enables a platform with no other change.
 */
export const PLATFORM_CAPABILITY_DECLARATIONS: Record<string, PlatformDeclSpec> = {
  linkedin: {
    platform: 'linkedin',
    requiresMediaForPublish: false,
    approval: APPROVAL_VERIFIED.linkedin_share_product,
    provider: ADAPTER_PUBLISHES('linkedinAdapter (POST /rest/posts)', '§3'),
    // D-E2-1: the "Share on LinkedIn" product is proven by post / article
    // publishes and covers every LinkedIn content type (approval is
    // product-level). Media upload is still gated at publish time by
    // publishReadinessValidator (LINKEDIN_MEDIA_UPLOAD_ENABLED).
    content: { text: {}, writer: {}, image: {}, video: {}, carousel: {} },
  },
  x: {
    platform: 'x',
    requiresMediaForPublish: false,
    approval: APP_APPROVAL.twitter,
    provider: ADAPTER_PUBLISHES('xAdapter (POST /2/tweets)', '§4'),
    // D-E2-1 evidence: 'tweet' normalizes to 'text' and 'thread' to 'writer'.
    // X image / video posts have no recorded proof and stay unverified.
    content: {
      text: { dimensions: { application_approval: APPROVAL_VERIFIED.x_publish_tweet } },
      writer: { dimensions: { application_approval: APPROVAL_VERIFIED.x_publish_thread } },
      image: {},
      video: {},
    },
  },
  // E2 (owner rule 2026-11-29; EXT01-C M7): 'video' and 'carousel' are
  // DISABLED declarations. facebookAdapter refuses both (a video, or more than
  // one media item → MEDIA_WOULD_BE_STRIPPED); the adapter refusals stay as the
  // last line of defence (Instagram carousel precedent, 2026-09-18).
  facebook: {
    platform: 'facebook',
    requiresMediaForPublish: false,
    approval: APP_APPROVAL.facebook,
    provider: ADAPTER_PUBLISHES('facebookAdapter (POST /{page_id}/feed)', '§1'),
    notes:
      'Facebook publishes text, a link or a single image; video and multi-image posts are not implemented in Omnivyra.',
    content: {
      text: {},
      writer: {},
      image: {},
      video: {
        reason: 'Facebook video publishing is not implemented in Omnivyra (the adapter refuses video rather than drop it).',
        dimensions: {
          provider_capability: {
            state: 'available',
            reason:
              'POST /{page-id}/videos with pages_show_list, pages_read_engagement, pages_manage_posts (Meta developer docs, fetched 2026-11-29): https://developers.facebook.com/docs/video-api/guides/publishing',
          },
          connector_implementation: NOT_IMPLEMENTED_PUBLISH('facebookAdapter has no video upload; it returns MEDIA_WOULD_BE_STRIPPED.'),
          runtime_availability: REFUSED_BEFORE_DISPATCH,
        },
      },
      carousel: {
        reason: 'Facebook multi-image posts are not implemented in Omnivyra (the adapter refuses more than one media item).',
        dimensions: {
          provider_capability: {
            state: 'available',
            reason:
              'Upload photos to /{page-id}/photos with published=false, then publish a multi-photo post with their ids on /{page-id}/feed (Meta developer docs, fetched 2026-11-29): https://developers.facebook.com/docs/graph-api/reference/page/photos',
          },
          connector_implementation: NOT_IMPLEMENTED_PUBLISH('facebookAdapter publishes at most one media item; more returns MEDIA_WOULD_BE_STRIPPED.'),
          runtime_availability: REFUSED_BEFORE_DISPATCH,
        },
      },
    },
  },
  // 'carousel' REMOVED from the executable list — owner decision, 2026-09-18.
  // instagramAdapter has no carousel container flow, so every multi-media
  // Instagram row was refused at publish with MEDIA_WOULD_BE_STRIPPED. The
  // adapter's refusal is KEPT as the last line of defence. `notes` is the
  // user-facing string for BOTH the MEDIA_REQUIRED rejection and the picker's
  // "why hidden" reason, so it is worded to be true of both.
  instagram: {
    platform: 'instagram',
    requiresMediaForPublish: true,
    approval: APP_APPROVAL.instagram,
    provider: ADAPTER_PUBLISHES('instagramAdapter (POST /{IG_ID}/media + /media_publish)', '§2'),
    notes:
      'Instagram publishes a single image or video and requires media; ' +
      'multi-image carousel publishing is not implemented.',
    content: {
      image: {},
      video: {},
      creator: {},
      carousel: {
        reason: 'Instagram carousel publishing is not implemented in Omnivyra (no CAROUSEL container flow).',
        dimensions: {
          provider_capability: { state: 'available', reason: 'media_type=CAROUSEL, up to 20 items (EXT01-C §2).' },
          connector_implementation: NOT_IMPLEMENTED_PUBLISH('instagramAdapter has no carousel container flow (owner decision 2026-09-18).'),
          runtime_availability: REFUSED_BEFORE_DISPATCH,
        },
      },
    },
  },
  // E2 follow-up (2026-11-29): carousel and video are DISABLED declarations.
  // pinterestAdapter publishes media_urls[0] only and (E1, b01a1bb07) refuses
  // 2+ media with MEDIA_WOULD_BE_STRIPPED.
  pinterest: {
    platform: 'pinterest',
    requiresMediaForPublish: true,
    approval: APP_APPROVAL.pinterest,
    provider: ADAPTER_PUBLISHES('pinterestAdapter (POST /v5/pins, image_url)', '§7'),
    notes: 'Pinterest publishes a single image pin and requires an image; multi-image and video pins are not implemented in Omnivyra.',
    content: {
      image: {},
      carousel: {
        reason: 'Pinterest multi-image pins are not implemented in Omnivyra (the adapter publishes a single image).',
        dimensions: {
          provider_capability: {
            state: 'available',
            reason: 'POST /v5/pins with media_source multiple_image_urls / multiple_image_base64 (Pinterest OpenAPI 5.32.0, EXT01-C §7).',
          },
          connector_implementation: NOT_IMPLEMENTED_PUBLISH('Not implemented: adapter publishes a single image; multi-image would be stripped (MEDIA_WOULD_BE_STRIPPED).'),
          runtime_availability: REFUSED_BEFORE_DISPATCH,
        },
      },
      video: {
        reason: 'Pinterest video pins are not implemented in Omnivyra (the adapter publishes image pins only).',
        dimensions: {
          provider_capability: {
            state: 'available',
            reason: 'Upload via the /media endpoint, then POST /v5/pins with media_source source_type video_id (Pinterest OpenAPI spec, EXT01-C section 7 "Publish video: SUPPORTED").',
          },
          connector_implementation: NOT_IMPLEMENTED_PUBLISH('Not implemented: pinterestAdapter has no media upload or video_id pin path.'),
          runtime_availability: REFUSED_BEFORE_DISPATCH,
        },
      },
    },
  },
  tiktok: {
    platform: 'tiktok',
    requiresMediaForPublish: true,
    approval: APP_APPROVAL.tiktok,
    provider: {
      state: 'available',
      reason: 'Rests on the implemented tiktokAdapter (Content Posting API); the provider docs could not be fetched in EXT01-C §6.',
    },
    notes: 'TikTok only supports video content.',
    content: { video: {}, creator: {} },
  },
  youtube: {
    platform: 'youtube',
    requiresMediaForPublish: true,
    approval: APP_APPROVAL.youtube,
    provider: ADAPTER_PUBLISHES('youtubeAdapter (videos.insert)', '§5'),
    notes: 'YouTube only supports video content.',
    content: { video: {}, creator: {} },
  },
  // E2 (owner rule 2026-11-29; EXT01-C M11): Reddit publishes NOTHING. There
  // is no Reddit case in backend/adapters/platformAdapter.ts, so a Reddit row
  // that passed this registry reached the dispatcher's default branch, threw,
  // and came back PUBLISH_ERROR retryable:true. With an empty executable list
  // the capability validator refuses it first (CAPABILITY_NOT_SUPPORTED,
  // retryable:false, delivery:'not_sent'). Reddit stays a registered platform.
  reddit: {
    platform: 'reddit',
    requiresMediaForPublish: false,
    approval: APP_APPROVAL.reddit,
    provider: { state: 'available', reason: 'POST /api/submit (kind self / link / image) with the submit scope (EXT01-C §8).' },
    notes: 'Reddit publishing is not implemented in Omnivyra (no submit adapter; commercial use also needs a Reddit Data API agreement).',
    content: {
      text: redditPublishDisabled('Reddit text posts'),
      writer: redditPublishDisabled('Reddit long-form text posts'),
      image: redditPublishDisabled('Reddit image posts'),
    },
  },
  whatsapp: {
    platform: 'whatsapp',
    requiresMediaForPublish: false,
    approval: WHATSAPP_APPROVAL,
    provider: { state: 'available', reason: 'WhatsApp Business Platform messaging (Meta).' },
    content: { text: {}, image: {} },
  },
  threads: {
    platform: 'threads',
    requiresMediaForPublish: false,
    approval: THREADS_APPROVAL,
    provider: { state: 'available', reason: 'Threads publishing API (Meta).' },
    // Only the approval dimension changes here (D-E2-1). The missing Threads
    // publish path (publishReadinessValidator: threads=false) is a separate,
    // pre-existing finding and is not re-declared in this change.
    content: { text: {}, writer: {}, image: {}, video: {} },
  },
  blog: {
    platform: 'blog',
    requiresMediaForPublish: false,
    approval: { state: 'not_required', reason: 'Published to the tenant\'s own CMS; no social provider app is involved.' },
    provider: { state: 'available', reason: 'The tenant\'s own blog / CMS.' },
    content: { writer: {}, image: {} },
  },
};

export interface PlatformCapabilityLookup {
  registry: Record<string, PlatformCapabilityConfig>;
  getPlatformCapability(platform: string | null | undefined): PlatformCapabilityConfig | null;
  platformSupportsCapability(platform: string | null | undefined, capability: ContentCapability): boolean;
  getSupportedPlatformsForContentType(capability: ContentCapability, candidatePlatforms: string[]): string[];
}

/** Derive a registry from declarations (each entry through declarePlatform). */
export function buildPlatformCapabilityRegistry(
  declarations: Record<string, PlatformDeclSpec>,
): Record<string, PlatformCapabilityConfig> {
  const out: Record<string, PlatformCapabilityConfig> = {};
  for (const [key, spec] of Object.entries(declarations)) out[key] = declarePlatform(spec);
  return out;
}

/**
 * The lookup functions over one registry. The live module exports the lookup
 * over the live registry; tests may build one over a fixture registry derived
 * from the same declarations, so the shape and the lookups cannot drift.
 */
export function createPlatformCapabilityLookup(
  registry: Record<string, PlatformCapabilityConfig>,
): PlatformCapabilityLookup {
  function getPlatformCapability(platform: string | null | undefined): PlatformCapabilityConfig | null {
    const key = normalizePlatformKey(platform);
    if (!key) return null;
    return registry[key] ?? null;
  }

  function platformSupportsCapability(
    platform: string | null | undefined,
    capability: ContentCapability,
  ): boolean {
    const cfg = getPlatformCapability(platform);
    if (!cfg) return false;
    return cfg.supportedContent.includes(capability);
  }

  /**
   * Given a content capability and a candidate list of platforms (typically the
   * company's connected platforms), return the subset that can actually publish
   * this capability.
   *
   * This is the SINGLE entry point for compatibility filtering. UI and server
   * MUST call it — no inline platform checks anywhere else.
   *
   * Unknown platforms are excluded (fail closed) rather than passed through —
   * an unmapped platform almost certainly means the registry is incomplete and
   * we'd rather hide a chip than let a publish fail at the adapter layer.
   */
  function getSupportedPlatformsForContentType(
    capability: ContentCapability,
    candidatePlatforms: string[],
  ): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of candidatePlatforms) {
      const key = normalizePlatformKey(p);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (platformSupportsCapability(key, capability)) out.push(key);
    }
    return out;
  }

  return { registry, getPlatformCapability, platformSupportsCapability, getSupportedPlatformsForContentType };
}

const LIVE_LOOKUP = createPlatformCapabilityLookup(buildPlatformCapabilityRegistry(PLATFORM_CAPABILITY_DECLARATIONS));

/** The live registry, derived from PLATFORM_CAPABILITY_DECLARATIONS. */
export const PLATFORM_CAPABILITY_REGISTRY: Record<string, PlatformCapabilityConfig> = LIVE_LOOKUP.registry;
export const getPlatformCapability = LIVE_LOOKUP.getPlatformCapability;
export const platformSupportsCapability = LIVE_LOOKUP.platformSupportsCapability;
export const getSupportedPlatformsForContentType = LIVE_LOOKUP.getSupportedPlatformsForContentType;
