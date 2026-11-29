/**
 * E2 (Extension 01, owner rows T-6 / T-6c, 2026-11-29): capability status with
 * explanatory refusal reasons.
 *
 * OWNER RULE: do not erase a legitimate provider capability from the registry
 * because Omnivyra lacks a verified implementation. Keep five dimensions apart
 *   (1) provider capability   (2) application approval   (3) tenant permission
 *   (4) connector implementation   (5) runtime availability
 * and mark an unverified or unavailable execution path DISABLED with a reason.
 *
 * Evidence for every provider statement: EXT01-C-PROVIDER-CAPABILITY-MATRIX.md
 * (master-parallel-20261128). No network, no credentials in this file.
 *
 * Every refusal below is paired with a control that is executable through the
 * same function, so a refusal cannot pass because the function refuses all.
 */

export {};

import {
  CAPABILITY_DIMENSIONS,
  CAPABILITY_MAP_VERSION,
  ENGAGEMENT_CAPABILITY_MATRIX,
  ENGAGEMENT_MODERATION_DECLARATIONS,
  ENGAGEMENT_PLATFORMS,
  VERIFIED_ENGAGEMENT_PLATFORMS,
  VERIFIED_PUBLISH_PLATFORMS,
  blockingDimensions,
  resolveEngagementCapability,
} from '../../../lib/engagementCapabilities';
import {
  PLATFORM_CAPABILITY_REGISTRY,
  getPlatformCapability,
  getSupportedPlatformsForContentType,
  platformSupportsCapability,
  type ContentCapability,
} from '../../../lib/shared/social/platformCapabilities';
import { getSupportedPlatformsForFormat } from '../../../lib/shared/bolt/contentPlatformAssignment';
import { validatePlatformContentCompatibility } from '../../services/platformContentValidator';
import { validatePublishReadiness } from '../../services/publishReadinessValidator';
import { PipelineErrorCode } from '../../../lib/shared/pipelineErrorCodes';
// UPDATED (E2 D-E2-1): the non-approval dimensions (provider / connector / runtime) are still
// asserted on a fixture registry built from the same declarations with
// approval verified, so a connector refusal stays distinguishable from an
// approval refusal. The live registry is asserted alongside.
import { platformCapabilityFixtureModule } from '../helpers/platformCapabilityFixture';

const FIXTURE = platformCapabilityFixtureModule();

const ACTIONS = ['reply', 'like', 'dm', 'post_create'] as const;
const NON_BLOCKING = new Set(['available', 'runtime_check']);

// ─────────────────────────────────────────────────────────────────────────────
describe('E2 §1 engagement matrix: every entry carries the five dimensions', () => {
  it('the dimension list is exactly the owner\'s five, in order', () => {
    expect([...CAPABILITY_DIMENSIONS]).toEqual([
      'provider_capability',
      'application_approval',
      'tenant_permission',
      'connector_implementation',
      'runtime_availability',
    ]);
  });

  for (const platform of ENGAGEMENT_PLATFORMS) {
    for (const action of ACTIONS) {
      it(`${platform}.${action}: all five dimensions, executable agrees with status`, () => {
        const cap = ENGAGEMENT_CAPABILITY_MATRIX[platform][action];
        expect(Object.keys(cap.dimensions).sort()).toEqual([...CAPABILITY_DIMENSIONS].sort());
        for (const d of CAPABILITY_DIMENSIONS) {
          expect(typeof cap.dimensions[d].state).toBe('string');
        }
        const blocked = blockingDimensions(cap.dimensions);
        expect(cap.blocked_by).toEqual(blocked);
        expect(cap.executable).toBe(blocked.length === 0);
        expect(cap.status).toBe(cap.executable ? 'api_verified' : 'unsupported');
        if (cap.executable) {
          expect(['api', 'browser']).toContain(cap.mode);
        } else {
          // A disabled entry never carries a route, and always says why.
          expect(cap.mode).toBeUndefined();
          expect((cap.reason ?? '').length).toBeGreaterThan(20);
          for (const d of blocked) {
            expect((cap.dimensions[d].reason ?? '').length).toBeGreaterThan(0);
          }
        }
      });
    }
  }

  // UPDATED (E2 D-E2-1): each dimension has its own non-blocking set; runtime_check passes
  // only runtime_availability, and approval needs verified (+evidence) or
  // not_required.
  it('blockingDimensions: per-dimension non-blocking states (fail closed)', () => {
    const base = Object.fromEntries(CAPABILITY_DIMENSIONS.map((d) => [d, { state: 'available' }])) as any;
    base.application_approval = { state: 'verified', evidence: 'test' };
    expect(blockingDimensions(base)).toEqual([]); // control
    for (const state of ['restricted', 'unavailable', 'unknown']) {
      expect(blockingDimensions({ ...base, provider_capability: { state, reason: 'r' } })).toEqual(['provider_capability']);
    }
    expect(blockingDimensions({ ...base, tenant_permission: { state: 'runtime_check' } })).toEqual(['tenant_permission']);
    expect(blockingDimensions({ ...base, runtime_availability: { state: 'runtime_check' } })).toEqual([]);
    // An unrecognised state is blocking, never silently allowed.
    expect(blockingDimensions({ ...base, runtime_availability: { state: 'maybe' } })).toEqual(['runtime_availability']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('E2 §2 extension contract does not move', () => {
  it('CAPABILITY_MAP_VERSION is unchanged (no coordinated extension bump in E2)', () => {
    expect(CAPABILITY_MAP_VERSION).toBe('2026-04-29.1');
  });

  it('every platform keeps exactly the four action keys the extension reads', () => {
    for (const p of ENGAGEMENT_PLATFORMS) {
      expect(Object.keys(ENGAGEMENT_CAPABILITY_MATRIX[p]).sort()).toEqual([...ACTIONS].sort());
    }
  });

  // UPDATED (E2 D-E2-1): approval-unverified pairs are now unsupported too (exact table).
  it('status per pair: only twitter.reply changes (api_verified -> unsupported)', () => {
    const statuses: Record<string, string> = {};
    for (const p of ENGAGEMENT_PLATFORMS) for (const a of ACTIONS) statuses[`${p}.${a}`] = ENGAGEMENT_CAPABILITY_MATRIX[p][a].status;
    expect(statuses).toEqual({
      'linkedin.reply': 'api_verified', 'linkedin.like': 'api_verified', 'linkedin.dm': 'api_verified', 'linkedin.post_create': 'api_verified',
      'facebook.reply': 'unsupported', 'facebook.like': 'unsupported', 'facebook.dm': 'unsupported', 'facebook.post_create': 'unsupported',
      'instagram.reply': 'unsupported', 'instagram.like': 'unsupported', 'instagram.dm': 'unsupported', 'instagram.post_create': 'unsupported',
      'twitter.reply': 'unsupported', 'twitter.like': 'unsupported', 'twitter.dm': 'unsupported', 'twitter.post_create': 'api_verified',
      'youtube.reply': 'unsupported', 'youtube.like': 'unsupported', 'youtube.dm': 'unsupported', 'youtube.post_create': 'unsupported',
      'reddit.reply': 'unsupported', 'reddit.like': 'unsupported', 'reddit.dm': 'unsupported', 'reddit.post_create': 'unsupported',
      'tiktok.reply': 'unsupported', 'tiktok.like': 'unsupported', 'tiktok.dm': 'unsupported', 'tiktok.post_create': 'unsupported',
      'pinterest.reply': 'unsupported', 'pinterest.like': 'unsupported', 'pinterest.dm': 'unsupported', 'pinterest.post_create': 'unsupported',
    });
  });

  // UPDATED (E2 D-E2-1): only approval-verified platforms remain in the derived lists.
  it('derived platform lists: only approval-verified platforms remain', () => {
    expect([...VERIFIED_ENGAGEMENT_PLATFORMS]).toEqual(['linkedin']);
    expect([...VERIFIED_PUBLISH_PLATFORMS]).toEqual(['linkedin', 'twitter']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('E2 §3 X reply: provider-restricted, eligibility unknown -> refused (fail closed)', () => {
  it.each(['twitter', 'x', 'tw', 'twitter/x'])('%s.reply is refused with the summoned-account reason', (p) => {
    const cap = resolveEngagementCapability(p, 'reply');
    expect(cap.status).toBe('unsupported');
    expect(cap.executable).toBe(false);
    expect(cap.mode).toBeUndefined();
    expect(cap.reason).toMatch(/mentioned or quoted/i);
  });

  it('the provider dimension says restricted, not unsupported: the capability is kept', () => {
    const cap = ENGAGEMENT_CAPABILITY_MATRIX.twitter.reply;
    expect(cap.dimensions.provider_capability.state).toBe('restricted');
    expect(cap.dimensions.provider_capability.reason).toMatch(/summoned|mentioned or quoted/i);
    // UPDATED (E2 D-E2-1): X approval for replies is also unverified; the provider
    // restriction is still the primary reason.
    expect(cap.blocked_by).toEqual(['provider_capability', 'application_approval']);
    expect(cap.reason_code).toBe('PROVIDER_CAPABILITY_BLOCKED');
    expect(cap.target_requirement).toEqual({ requirement: 'author_mentioned_or_quoted_account', eligibility: 'unknown' });
  });

  // UPDATED (E2 D-E2-1): X like is approval-unverified now; X publish is the same-platform control.
  it('control: X publish on the same platform stays executable in api mode', () => {
    const cap = resolveEngagementCapability('x', 'post_create');
    expect(cap.status).toBe('api_verified');
    expect(cap.mode).toBe('api');
  });

  // UPDATED (E2 D-E2-1): Facebook / YouTube reply are approval-unverified; LinkedIn is the control.
  it('control: LinkedIn reply stays executable', () => {
    expect(resolveEngagementCapability('linkedin', 'reply').status).toBe('api_verified');
    for (const p of ['facebook', 'youtube']) {
      expect(resolveEngagementCapability(p, 'reply').reason_code).toBe('APP_APPROVAL_UNVERIFIED');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('E2 §4 documented-unsupported actions carry evidence-based reasons', () => {
  it('Instagram like: no like endpoint (provider dimension unavailable)', () => {
    const cap = ENGAGEMENT_CAPABILITY_MATRIX.instagram.like;
    expect(cap.dimensions.provider_capability.state).toBe('unavailable');
    expect(cap.reason).toMatch(/like_count/);
  });

  it('YouTube like: the comments resource has no like or rate method', () => {
    const cap = ENGAGEMENT_CAPABILITY_MATRIX.youtube.like;
    expect(cap.dimensions.provider_capability.state).toBe('unavailable');
    expect(cap.reason).toMatch(/no like or rate method/i);
  });

  it('YouTube DM: the Data API has no messaging resource', () => {
    const cap = ENGAGEMENT_CAPABILITY_MATRIX.youtube.dm;
    expect(cap.dimensions.provider_capability.state).toBe('unavailable');
    expect(cap.reason).toMatch(/no messaging resource/i);
  });

  it('Pinterest reply/like: API v5 has no comment write endpoints', () => {
    for (const a of ['reply', 'like'] as const) {
      const cap = ENGAGEMENT_CAPABILITY_MATRIX.pinterest[a];
      expect(cap.dimensions.provider_capability.state).toBe('unavailable');
      expect(cap.reason).toMatch(/no comment write endpoints/i);
    }
  });

  it('Reddit post_create: provider supports /api/submit, Omnivyra has no submit connector', () => {
    const cap = ENGAGEMENT_CAPABILITY_MATRIX.reddit.post_create;
    expect(NON_BLOCKING.has(cap.dimensions.provider_capability.state)).toBe(true);
    expect(cap.dimensions.connector_implementation.state).toBe('unavailable');
    expect(cap.reason).toMatch(/not implemented/i);
  });

  // UPDATED (E2 D-E2-1): Reddit approval is unverified (same value as reply / like); the
  // missing adapter is still the primary reason.
  it('Reddit post_create: still not executable; approval unverified, connector the primary reason', () => {
    const cap = ENGAGEMENT_CAPABILITY_MATRIX.reddit.post_create;
    expect(cap.executable).toBe(false);
    expect(cap.status).toBe('unsupported');
    expect(cap.dimensions.application_approval.state).toBe('unknown');
    expect(cap.dimensions.application_approval).toEqual(ENGAGEMENT_CAPABILITY_MATRIX.reddit.reply.dimensions.application_approval);
    expect(cap.blocked_by).toEqual(['application_approval', 'connector_implementation', 'runtime_availability']);
    expect(cap.reason_code).toBe('CONNECTOR_NOT_IMPLEMENTED');
  });

  it('control: an executable pair carries no refusal reason', () => {
    expect(ENGAGEMENT_CAPABILITY_MATRIX.linkedin.reply.reason).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('E2 §5 comment hide is declared outside the matrix, disabled everywhere', () => {
  for (const p of ENGAGEMENT_PLATFORMS) {
    it(`${p}.hide is declared, disabled and has a reason`, () => {
      const cap = ENGAGEMENT_MODERATION_DECLARATIONS[p].hide;
      expect(Object.keys(cap.dimensions).sort()).toEqual([...CAPABILITY_DIMENSIONS].sort());
      expect(cap.executable).toBe(false);
      expect(cap.status).toBe('unsupported');
      expect((cap.reason ?? '').length).toBeGreaterThan(20);
    });
  }

  it('LinkedIn and Pinterest: no provider hide method at all', () => {
    expect(ENGAGEMENT_MODERATION_DECLARATIONS.linkedin.hide.dimensions.provider_capability.state).toBe('unavailable');
    expect(ENGAGEMENT_MODERATION_DECLARATIONS.linkedin.hide.reason).toMatch(/no hide method/i);
    expect(ENGAGEMENT_MODERATION_DECLARATIONS.pinterest.hide.dimensions.provider_capability.state).toBe('unavailable');
  });

  it('Facebook / Instagram / YouTube / X: provider supports hide, connector not implemented (capability kept)', () => {
    for (const p of ['facebook', 'instagram', 'youtube', 'twitter'] as const) {
      const cap = ENGAGEMENT_MODERATION_DECLARATIONS[p].hide;
      expect(cap.dimensions.provider_capability.state).toBe('available');
      expect(cap.dimensions.connector_implementation.state).toBe('unavailable');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('E2 §6 content registry: disabled provider capabilities are declared, not erased', () => {
  it('every disabled declaration has five dimensions, at least one blocking, and a reason', () => {
    let count = 0;
    for (const [key, cfg] of Object.entries(PLATFORM_CAPABILITY_REGISTRY)) {
      for (const [capability, decl] of Object.entries(cfg.disabledContent ?? {})) {
        count++;
        expect(Object.keys(decl!.dimensions).sort()).toEqual([...CAPABILITY_DIMENSIONS].sort());
        expect(blockingDimensions(decl!.dimensions).length).toBeGreaterThan(0);
        expect((decl!.reason ?? '').length).toBeGreaterThan(20);
        // Disabled means not executable: never also in the executable list.
        expect(cfg.supportedContent).not.toContain(capability as ContentCapability);
        expect(key).toBe(cfg.platform);
      }
    }
    expect(count).toBeGreaterThanOrEqual(8); // FB video+carousel, IG carousel, Pinterest carousel+video, Reddit text+writer+image
  });

  it('Facebook video and carousel: declared provider capabilities, connector disabled', () => {
    const fb = getPlatformCapability('facebook')!;
    for (const c of ['video', 'carousel'] as const) {
      expect(platformSupportsCapability('facebook', c)).toBe(false);
      expect(platformSupportsCapability('fb', c)).toBe(false);
      const decl = fb.disabledContent?.[c];
      expect(decl).toBeDefined();
      expect(decl!.dimensions.connector_implementation.state).toBe('unavailable');
    }
    expect(fb.notes).toMatch(/video and multi-image posts are not implemented/i);
  });

  // E2 follow-up: both are documented in Meta's official Graph API v27.0 docs, so
  // the provider dimension is available (with the doc URL); the implementation
  // dimension is what disables them.
  it('Facebook video / carousel: provider capability available, cited to the official doc', () => {
    const fb = getPlatformCapability('facebook')!;
    const video = fb.disabledContent!.video!.dimensions.provider_capability;
    expect(video.state).toBe('available');
    expect(video.reason).toContain('https://developers.facebook.com/docs/video-api/guides/publishing');
    expect(video.reason).toContain('fetched 2026-11-29');
    expect(video.reason).not.toMatch(/v\d+\.\d/);
    const carousel = fb.disabledContent!.carousel!.dimensions.provider_capability;
    expect(carousel.state).toBe('available');
    expect(carousel.reason).toContain('https://developers.facebook.com/docs/graph-api/reference/page/photos');
    expect(carousel.reason).not.toMatch(/v\d+\.\d/);
    for (const c of ['video', 'carousel'] as const) {
      // UPDATED (E2 D-E2-1): approval is unverified too (live).
      expect(blockingDimensions(fb.disabledContent![c]!.dimensions)).toEqual(['application_approval', 'connector_implementation', 'runtime_availability']);
      // Fixture (approval verified): still blocked by the connector.
      expect(blockingDimensions(FIXTURE.getPlatformCapability('facebook')!.disabledContent![c]!.dimensions)).toEqual(['connector_implementation', 'runtime_availability']);
    }
  });

  // E2 follow-up: E1 (b01a1bb07) makes pinterestAdapter refuse 2+ media items
  // (MEDIA_WOULD_BE_STRIPPED), so Pinterest carousel is a disabled declaration.
  it('Pinterest carousel: declared provider capability, connector disabled; single image stays executable', () => {
    const pin = getPlatformCapability('pinterest')!;
    // UPDATED (E2 D-E2-1): live Pinterest publishes nothing (approval unverified); the fixture
    // (approval verified) keeps the single image executable.
    expect(pin.supportedContent).toEqual([]);
    expect(FIXTURE.getPlatformCapability('pinterest')!.supportedContent).toEqual(['image']);
    const decl = pin.disabledContent?.carousel;
    expect(decl).toBeDefined();
    expect(decl!.dimensions.provider_capability.state).toBe('available');
    expect(decl!.dimensions.connector_implementation.state).toBe('unavailable');
    expect(decl!.dimensions.connector_implementation.reason).toMatch(/single image; multi-image would be stripped/);
    expect(platformSupportsCapability('pinterest', 'carousel')).toBe(false);
    expect(FIXTURE.platformSupportsCapability('pinterest', 'carousel')).toBe(false);
    expect(FIXTURE.platformSupportsCapability('pinterest', 'image')).toBe(true); // control
  });

  it('Pinterest video: declared provider capability (video_id pin), connector not implemented; control: image executable', () => {
    const decl = getPlatformCapability('pinterest')!.disabledContent?.video;
    expect(decl).toBeDefined();
    expect(decl!.dimensions.provider_capability.state).toBe('available');
    expect(decl!.dimensions.provider_capability.reason).toMatch(/video_id/);
    expect(decl!.dimensions.connector_implementation.state).toBe('unavailable');
    expect(decl!.dimensions.connector_implementation.reason).toMatch(/not implemented/i);
    expect(platformSupportsCapability('pinterest', 'video')).toBe(false);
    expect(FIXTURE.platformSupportsCapability('pinterest', 'video')).toBe(false);
    expect(FIXTURE.platformSupportsCapability('pinterest', 'image')).toBe(true); // control (UPDATED (E2 D-E2-1): fixture)
    const refused = validatePlatformContentCompatibility({
      platform: 'pinterest', contentCapability: 'video', payload: { hasText: true, mediaUrls: ['https://x/v.mp4'] },
    });
    expect(refused.ok).toBe(false);
    expect((refused as any).code).toBe('CAPABILITY_NOT_SUPPORTED');
    // UPDATED (E2 D-E2-1): live control moved to LinkedIn image (Pinterest approval unverified).
    const ok = validatePlatformContentCompatibility({
      platform: 'linkedin', contentCapability: 'image', payload: { hasText: true, mediaUrls: ['https://x/i.png'] },
    });
    expect(ok.ok).toBe(true); // control
  });

  it('carousel planning: exactly LinkedIn remains (no format is orphaned)', () => {
    expect(getSupportedPlatformsForFormat('carousel')).toEqual(['linkedin']);
    expect(getSupportedPlatformsForContentType('carousel', Object.keys(PLATFORM_CAPABILITY_REGISTRY))).toEqual(['linkedin']);
  });

  // UPDATED (E2 D-E2-1): Reddit approval is unverified; the fixture shows the connector
  // still blocks when approval is verified.
  it('Reddit content declarations: approval unverified (live); connector blocks even when verified (fixture)', () => {
    const reddit = getPlatformCapability('reddit')!;
    for (const c of ['text', 'writer', 'image'] as const) {
      const d = reddit.disabledContent![c]!.dimensions;
      expect(d.application_approval.state).toBe('unknown');
      expect(blockingDimensions(d)).toEqual(['application_approval', 'connector_implementation', 'runtime_availability']);
      const f = FIXTURE.getPlatformCapability('reddit')!.disabledContent![c]!.dimensions;
      expect(blockingDimensions(f)).toEqual(['connector_implementation', 'runtime_availability']);
    }
  });

  // UPDATED (E2 D-E2-1): live Facebook publishes nothing (approval unverified); with approval
  // verified (fixture) text / writer / image are executable.
  it('control: Facebook text / writer / image executable once approval is verified (fixture); live refused', () => {
    for (const c of ['text', 'writer', 'image'] as const) {
      expect(FIXTURE.platformSupportsCapability('facebook', c)).toBe(true);
      expect(platformSupportsCapability('facebook', c)).toBe(false);
    }
  });

  it('planning stops offering Facebook for video / carousel formats (control: LinkedIn still offered)', () => {
    expect(getSupportedPlatformsForFormat('video')).not.toContain('facebook');
    expect(getSupportedPlatformsForFormat('carousel')).not.toContain('facebook');
    expect(getSupportedPlatformsForFormat('video')).toContain('linkedin');
    // UPDATED (E2 D-E2-1): live image planning is LinkedIn only; the fixture keeps both.
    expect(getSupportedPlatformsForContentType('image', ['facebook', 'linkedin'])).toEqual(['linkedin']);
    expect(FIXTURE.getSupportedPlatformsForContentType('image', ['facebook', 'linkedin'])).toEqual(['facebook', 'linkedin']);
  });

  it('validator refuses a Facebook video BEFORE the adapter, with the registry note (control: image ok)', () => {
    const refused = validatePlatformContentCompatibility({
      platform: 'facebook', contentCapability: 'video', payload: { hasText: true, mediaUrls: ['https://x/v.mp4'] },
    });
    expect(refused.ok).toBe(false);
    expect((refused as any).code).toBe('CAPABILITY_NOT_SUPPORTED');
    expect((refused as any).message).toMatch(/not implemented/i);
    // UPDATED (E2 D-E2-1): live control moved to LinkedIn image (Facebook approval unverified).
    const ok = validatePlatformContentCompatibility({
      platform: 'linkedin', contentCapability: 'image', payload: { hasText: true, mediaUrls: ['https://x/i.png'] },
    });
    expect(ok.ok).toBe(true);
  });

  it('Reddit: registered (still a platform word), publishes nothing, every capability declared disabled', () => {
    const reddit = getPlatformCapability('reddit')!;
    expect(reddit).not.toBeNull();
    expect(reddit.supportedContent).toEqual([]);
    for (const c of ['text', 'writer', 'image'] as const) {
      const decl = reddit.disabledContent?.[c];
      expect(decl).toBeDefined();
      expect(decl!.dimensions.connector_implementation.state).toBe('unavailable');
      expect(decl!.dimensions.runtime_availability.state).toBe('unavailable');
    }
    expect(reddit.notes).toMatch(/Reddit publishing is not implemented/);
  });

  it('Reddit publish is refused by the validator before dispatch (control: LinkedIn text ok)', () => {
    const refused = validatePlatformContentCompatibility({
      platform: 'reddit', contentCapability: 'text', payload: { hasText: true },
    });
    expect(refused.ok).toBe(false);
    expect((refused as any).code).toBe('CAPABILITY_NOT_SUPPORTED');
    const ok = validatePlatformContentCompatibility({
      platform: 'linkedin', contentCapability: 'text', payload: { hasText: true },
    });
    expect(ok.ok).toBe(true);
  });

  it('Reddit publish readiness: PLATFORM_PUBLISH_PATH_MISSING, before any content check (control: LinkedIn ok)', () => {
    const r = validatePublishReadiness({ platform: 'reddit', contentCapability: 'text', hasText: true, skipSchedulingReadiness: true });
    expect(r.ok).toBe(false);
    expect((r as any).code).toBe(PipelineErrorCode.PLATFORM_PUBLISH_PATH_MISSING);
    const ok = validatePublishReadiness({ platform: 'linkedin', contentCapability: 'text', hasText: true, skipSchedulingReadiness: true });
    expect(ok.ok).toBe(true);
  });

  it('Reddit disappears from planning for every format (control: X still offered for text)', () => {
    for (const f of ['post', 'image', 'video', 'carousel', 'article']) {
      expect(getSupportedPlatformsForFormat(f)).not.toContain('reddit');
    }
    expect(getSupportedPlatformsForFormat('post')).toContain('x');
  });
});
