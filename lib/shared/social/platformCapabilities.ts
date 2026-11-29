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

import type {
  CapabilityDimensions,
  CapabilityDimensionStatus,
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

const APP_NOT_RECORDED: CapabilityDimensionStatus = {
  state: 'runtime_check',
  reason:
    'App review / access tier is not recorded in Omnivyra (EXT01-B §7); the provider enforces it when the call is made.',
};
const TENANT_AT_PUBLISH: CapabilityDimensionStatus = {
  state: 'runtime_check',
  reason: 'Checked at publish time: the tenant needs a connected account with a valid token.',
};
const REFUSED_BEFORE_DISPATCH: CapabilityDimensionStatus = {
  state: 'unavailable',
  reason: 'Refused before dispatch by the capability validator (not in supportedContent).',
};

function redditPublishDisabled(what: string): DisabledContentCapability {
  return {
    reason: `${what} are not implemented in Omnivyra: there is no Reddit submit adapter.`,
    dimensions: {
      provider_capability: {
        state: 'available',
        reason: 'POST /api/submit (kind self / link / image) with the submit scope (EXT01-C §8).',
      },
      // Owner decision (2026-11-29): application approval is runtime_check for
      // every platform action, Reddit included; the missing adapter is what
      // disables this. (A commercial-use Data API agreement is still not recorded.)
      application_approval: APP_NOT_RECORDED,
      tenant_permission: TENANT_AT_PUBLISH,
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
 */
export const PLATFORM_CAPABILITY_REGISTRY: Record<string, PlatformCapabilityConfig> = {
  linkedin: {
    platform: 'linkedin',
    supportedContent: ['text', 'writer', 'image', 'video', 'carousel'],
    requiresMediaForPublish: false,
  },
  x: {
    platform: 'x',
    supportedContent: ['text', 'writer', 'image', 'video'],
    requiresMediaForPublish: false,
  },
  // E2 (owner rule 2026-11-29; EXT01-C M7): 'video' and 'carousel' moved from
  // the executable list to DISABLED declarations. facebookAdapter refuses both
  // (a video, or more than one media item → MEDIA_WOULD_BE_STRIPPED), so while
  // they were listed here the planner and the picker offered Facebook for
  // formats that could only fail. The adapter refusals stay as the last line of
  // defence (Instagram carousel precedent, owner decision 2026-09-18).
  facebook: {
    platform: 'facebook',
    supportedContent: ['text', 'writer', 'image'],
    requiresMediaForPublish: false,
    notes:
      'Facebook publishes text, a link or a single image; video and multi-image posts are not implemented in Omnivyra.',
    disabledContent: {
      video: {
        reason: 'Facebook video publishing is not implemented in Omnivyra (the adapter refuses video rather than drop it).',
        dimensions: {
          provider_capability: {
            state: 'available',
            reason:
              'POST /{page-id}/videos with pages_show_list, pages_read_engagement, pages_manage_posts (Meta developer docs, fetched 2026-11-29): https://developers.facebook.com/docs/video-api/guides/publishing',
          },
          application_approval: APP_NOT_RECORDED,
          tenant_permission: TENANT_AT_PUBLISH,
          connector_implementation: {
            state: 'unavailable',
            reason: 'facebookAdapter has no video upload; it returns MEDIA_WOULD_BE_STRIPPED.',
          },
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
          application_approval: APP_NOT_RECORDED,
          tenant_permission: TENANT_AT_PUBLISH,
          connector_implementation: {
            state: 'unavailable',
            reason: 'facebookAdapter publishes at most one media item; more returns MEDIA_WOULD_BE_STRIPPED.',
          },
          runtime_availability: REFUSED_BEFORE_DISPATCH,
        },
      },
    },
  },
  // 'carousel' REMOVED — owner decision, 2026-09-18.
  //
  // instagramAdapter has no carousel container flow (a real one needs per-child
  // containers collected into a CAROUSEL parent), so every multi-media
  // Instagram row was refused at publish with MEDIA_WOULD_BE_STRIPPED. While
  // this registry advertised 'carousel', the planner and the BOLT picker went
  // on offering Instagram for carousel / pdf / slider, scheduling work that
  // could only ever fail. The owner chose to stop advertising a capability
  // that cannot publish rather than leave that loop in place; implementing the
  // container flow stays out of scope (no precedent for the request shape
  // exists in this repo).
  //
  // The adapter's publish-time refusal is deliberately KEPT as the last line
  // of defence for any row that reaches it anyway — see instagramAdapter.ts.
  // Restore this entry only together with that flow.
  instagram: {
    platform: 'instagram',
    supportedContent: ['image', 'video', 'creator'],
    requiresMediaForPublish: true,
    // `notes` is the user-facing string for BOTH the MEDIA_REQUIRED rejection
    // and the "why is this platform hidden" reason in the BOLT picker
    // (platformContentFilter.reasonFor → cfg.notes). With carousel removed, a
    // carousel row began being hidden under the OLD text — "Instagram requires
    // media (image or video)" — which is flatly wrong: the post has media, the
    // carousel shape is what is unsupported. Worded to be true of both.
    notes:
      'Instagram publishes a single image or video and requires media; ' +
      'multi-image carousel publishing is not implemented.',
    // E2: the removed capability is declared, not erased (owner rule 2026-11-29).
    disabledContent: {
      carousel: {
        reason: 'Instagram carousel publishing is not implemented in Omnivyra (no CAROUSEL container flow).',
        dimensions: {
          provider_capability: { state: 'available', reason: 'media_type=CAROUSEL, up to 20 items (EXT01-C §2).' },
          application_approval: APP_NOT_RECORDED,
          tenant_permission: TENANT_AT_PUBLISH,
          connector_implementation: {
            state: 'unavailable',
            reason: 'instagramAdapter has no carousel container flow (owner decision 2026-09-18).',
          },
          runtime_availability: REFUSED_BEFORE_DISPATCH,
        },
      },
    },
  },
  // E2 follow-up (2026-11-29): 'carousel' moved to a DISABLED declaration.
  // pinterestAdapter publishes media_urls[0] only and (E1, b01a1bb07) refuses
  // 2+ media with MEDIA_WOULD_BE_STRIPPED, so advertising carousel planned work
  // that could only fail. The provider supports it (multiple_image_urls).
  pinterest: {
    platform: 'pinterest',
    supportedContent: ['image'],
    requiresMediaForPublish: true,
    notes: 'Pinterest publishes a single image pin and requires an image; multi-image and video pins are not implemented in Omnivyra.',
    disabledContent: {
      carousel: {
        reason: 'Pinterest multi-image pins are not implemented in Omnivyra (the adapter publishes a single image).',
        dimensions: {
          provider_capability: {
            state: 'available',
            reason: 'POST /v5/pins with media_source multiple_image_urls / multiple_image_base64 (Pinterest OpenAPI 5.32.0, EXT01-C §7).',
          },
          application_approval: APP_NOT_RECORDED,
          tenant_permission: TENANT_AT_PUBLISH,
          connector_implementation: {
            state: 'unavailable',
            reason: 'Not implemented: adapter publishes a single image; multi-image would be stripped (MEDIA_WOULD_BE_STRIPPED).',
          },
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
          application_approval: APP_NOT_RECORDED,
          tenant_permission: TENANT_AT_PUBLISH,
          connector_implementation: {
            state: 'unavailable',
            reason: 'Not implemented: pinterestAdapter has no media upload or video_id pin path.',
          },
          runtime_availability: REFUSED_BEFORE_DISPATCH,
        },
      },
    },
  },
  tiktok: {
    platform: 'tiktok',
    supportedContent: ['video', 'creator'],
    requiresMediaForPublish: true,
    notes: 'TikTok only supports video content.',
  },
  youtube: {
    platform: 'youtube',
    supportedContent: ['video', 'creator'],
    requiresMediaForPublish: true,
    notes: 'YouTube only supports video content.',
  },
  // E2 (owner rule 2026-11-29; EXT01-C M11): Reddit publishes NOTHING. There
  // is no Reddit case in backend/adapters/platformAdapter.ts, so a Reddit row
  // that passed this registry reached the dispatcher's default branch, threw,
  // and came back PUBLISH_ERROR retryable:true — accepted, failed, retried.
  // With an empty executable list the capability validator refuses it first
  // (CAPABILITY_NOT_SUPPORTED, retryable:false, delivery:'not_sent') and the
  // planner / picker never offer it. The provider capability is kept below.
  // Reddit stays a registered platform (and an engagement platform).
  reddit: {
    platform: 'reddit',
    supportedContent: [],
    requiresMediaForPublish: false,
    notes:
      'Reddit publishing is not implemented in Omnivyra (no submit adapter; commercial use also needs a Reddit Data API agreement).',
    disabledContent: {
      text: redditPublishDisabled('Reddit text posts'),
      writer: redditPublishDisabled('Reddit long-form text posts'),
      image: redditPublishDisabled('Reddit image posts'),
    },
  },
  whatsapp: {
    platform: 'whatsapp',
    supportedContent: ['text', 'image'],
    requiresMediaForPublish: false,
  },
  threads: {
    platform: 'threads',
    supportedContent: ['text', 'writer', 'image', 'video'],
    requiresMediaForPublish: false,
  },
  blog: {
    platform: 'blog',
    supportedContent: ['writer', 'image'],
    requiresMediaForPublish: false,
  },
};

export function getPlatformCapability(platform: string | null | undefined): PlatformCapabilityConfig | null {
  const key = normalizePlatformKey(platform);
  if (!key) return null;
  return PLATFORM_CAPABILITY_REGISTRY[key] ?? null;
}

export function platformSupportsCapability(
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
export function getSupportedPlatformsForContentType(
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
