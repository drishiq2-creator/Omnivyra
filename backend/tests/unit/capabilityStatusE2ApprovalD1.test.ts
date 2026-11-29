/**
 * E2 T-6d — owner decision D-E2-1 (2026-11-29), verbatim:
 *   - Verified app approval plus the other required gates may permit execution.
 *   - Unknown app approval is not equivalent to approval.
 *   - Runtime provider checks supplement, but do not replace, application and
 *     tenant authorisation.
 *   - If a platform's approval state cannot be verified, fail closed for
 *     operations requiring that approval.
 *   - Preserve provider capabilities in the registry even when Omnivyra cannot
 *     execute them.
 *
 * EXT01-B §7 records no app review, granted product or access tier for any
 * platform. The only proof is successful production use, recorded in
 * D-E2-1-APP-APPROVAL-EVIDENCE-20261129.md: LinkedIn publish post / article,
 * LinkedIn API reply / like, X publish tweet / thread. Approval is a product /
 * scope state: the LinkedIn "Share on LinkedIn" product (proven by text
 * publishes) covers every LinkedIn content type; X media upload is a separate
 * endpoint and stays unverified. Every refusal below is paired with a control through the
 * same derivation.
 */

export {};

import {
  APP_APPROVAL,
  APPROVAL_EVIDENCE_FILE,
  CAPABILITY_DIMENSIONS,
  ENGAGEMENT_CAPABILITY_MATRIX,
  ENGAGEMENT_PLATFORMS,
  VERIFIED_ENGAGEMENT_PLATFORMS,
  VERIFIED_PUBLISH_PLATFORMS,
  blockingDimensions,
  declareCapability,
  resolveEngagementCapability,
  type CapabilityDimensions,
} from '../../../lib/engagementCapabilities';
import {
  PLATFORM_CAPABILITY_REGISTRY,
  platformSupportsCapability,
} from '../../../lib/shared/social/platformCapabilities';
import { validatePlatformContentCompatibility } from '../../services/platformContentValidator';

const ACTIONS = ['reply', 'like', 'dm', 'post_create'] as const;

function open(): CapabilityDimensions {
  return {
    provider_capability: { state: 'available' },
    application_approval: { state: 'verified', evidence: 'test: approved app review ref' },
    tenant_permission: { state: 'available' },
    connector_implementation: { state: 'available' },
    runtime_availability: { state: 'available' },
  };
}

describe('D-E2-1 §1 derivation rules (declareCapability / blockingDimensions)', () => {
  it('control: verified approval with every other gate open is executable', () => {
    const cap = declareCapability({ mode: 'api', dimensions: open() });
    expect(cap.executable).toBe(true);
    expect(cap.status).toBe('api_verified');
    expect(cap.reason_code).toBeUndefined();
  });

  it('unknown approval blocks an approval-requiring op, with APP_APPROVAL_UNVERIFIED', () => {
    const cap = declareCapability({
      mode: 'api',
      dimensions: { ...open(), application_approval: { state: 'unknown', reason: 'Not recorded.' } },
    });
    expect(cap.executable).toBe(false);
    expect(cap.blocked_by).toEqual(['application_approval']);
    expect(cap.reason_code).toBe('APP_APPROVAL_UNVERIFIED');
    expect(cap.reason).toBe('Not recorded.');
  });

  it('runtime_check is NOT accepted as application approval (or tenant permission)', () => {
    expect(blockingDimensions({ ...open(), application_approval: { state: 'runtime_check' } })).toEqual(['application_approval']);
    expect(blockingDimensions({ ...open(), tenant_permission: { state: 'runtime_check' } })).toEqual(['tenant_permission']);
    // control: it IS accepted for the runtime dimension it describes.
    expect(blockingDimensions({ ...open(), runtime_availability: { state: 'runtime_check' } })).toEqual([]);
  });

  it('"available" is not approval either: only verified (with evidence) or not_required', () => {
    expect(blockingDimensions({ ...open(), application_approval: { state: 'available' } })).toEqual(['application_approval']);
    expect(blockingDimensions({ ...open(), application_approval: { state: 'not_required', reason: 'no API call' } })).toEqual([]);
  });

  it('verified WITHOUT an evidence reference is not verified', () => {
    expect(blockingDimensions({ ...open(), application_approval: { state: 'verified' } })).toEqual(['application_approval']);
    expect(blockingDimensions({ ...open(), application_approval: { state: 'verified', evidence: '  ' } })).toEqual(['application_approval']);
  });

  it('verified approval with a tenant permission block stays blocked', () => {
    const cap = declareCapability({
      mode: 'api',
      dimensions: { ...open(), tenant_permission: { state: 'unavailable', reason: 'Scope not requested.' } },
    });
    expect(cap.executable).toBe(false);
    expect(cap.blocked_by).toEqual(['tenant_permission']);
    expect(cap.reason_code).toBe('TENANT_PERMISSION_MISSING');
  });

  it('an op that does not require approval is unaffected (not_required + open gates)', () => {
    const cap = declareCapability({
      mode: 'browser',
      dimensions: { ...open(), application_approval: { state: 'not_required', reason: 'browser extension' } },
    });
    expect(cap.executable).toBe(true);
  });
});

describe('D-E2-1 §2 the registry today', () => {
  it('platform DEFAULT approvals are all unknown (EXT01-B §7 records no approval)', () => {
    for (const p of ENGAGEMENT_PLATFORMS) {
      expect(APP_APPROVAL[p].state).toBe('unknown');
      expect(APP_APPROVAL[p].reason).toMatch(/App approval not verified/);
    }
  });

  function verifiedEntries(): Array<[string, CapabilityDimensions['application_approval']]> {
    const out: Array<[string, CapabilityDimensions['application_approval']]> = [];
    for (const p of ENGAGEMENT_PLATFORMS) for (const a of ACTIONS) {
      const ap = ENGAGEMENT_CAPABILITY_MATRIX[p][a].dimensions.application_approval;
      if (ap.state === 'verified') out.push([`engagement:${p}.${a}`, ap]);
    }
    for (const [k, cfg] of Object.entries(PLATFORM_CAPABILITY_REGISTRY)) {
      // Executable content entries are not stored with dimensions; probe the
      // verified ones through the evidence constants they were declared with.
      for (const [c, decl] of Object.entries(cfg.disabledContent ?? {})) {
        if (decl!.dimensions.application_approval.state === 'verified') out.push([`content:${k}.${c}`, decl!.dimensions.application_approval]);
      }
    }
    return out;
  }

  it('EXACT set of verified engagement approvals, each citing the evidence file and its date', () => {
    const v = verifiedEntries();
    expect(v.map(([k]) => k)).toEqual([
      'engagement:linkedin.reply',
      'engagement:linkedin.like',
      'engagement:linkedin.post_create',
      'engagement:twitter.post_create',
    ]);
    const dates: Record<string, string> = {
      'engagement:linkedin.reply': '2026-04-27',
      'engagement:linkedin.like': '2026-04-25',
      'engagement:linkedin.post_create': '2026-10-18',
      'engagement:twitter.post_create': '2026-06-03',
    };
    for (const [k, ap] of v) {
      expect(ap.evidence).toContain(APPROVAL_EVIDENCE_FILE);
      expect(ap.evidence).toContain('D-E2-1-APP-APPROVAL-EVIDENCE-20261129.md');
      expect(ap.reason).toContain(`last success ${dates[k]}`);
    }
  });

  it('no application_approval anywhere is runtime_check', () => {
    for (const p of ENGAGEMENT_PLATFORMS) for (const a of ACTIONS) {
      expect(ENGAGEMENT_CAPABILITY_MATRIX[p][a].dimensions.application_approval.state).not.toBe('runtime_check');
    }
    for (const cfg of Object.values(PLATFORM_CAPABILITY_REGISTRY)) {
      for (const decl of Object.values(cfg.disabledContent ?? {})) {
        expect(decl!.dimensions.application_approval.state).not.toBe('runtime_check');
      }
    }
  });

  it('EXACT executable set — engagement', () => {
    const executable: string[] = [];
    for (const p of ENGAGEMENT_PLATFORMS) for (const a of ACTIONS) {
      if (ENGAGEMENT_CAPABILITY_MATRIX[p][a].executable) executable.push(`${p}.${a}`);
    }
    expect(executable).toEqual(['linkedin.reply', 'linkedin.like', 'linkedin.dm', 'linkedin.post_create', 'twitter.post_create']);
    expect(ENGAGEMENT_CAPABILITY_MATRIX.linkedin.dm.dimensions.application_approval.state).toBe('not_required');
    // X keeps publish but loses its last inbox action (like), so it leaves the inbox list.
    expect([...VERIFIED_ENGAGEMENT_PLATFORMS]).toEqual(['linkedin']);
    expect([...VERIFIED_PUBLISH_PLATFORMS]).toEqual(['linkedin', 'twitter']);
  });

  it('EXACT executable set — content', () => {
    const executable: string[] = [];
    for (const [k, cfg] of Object.entries(PLATFORM_CAPABILITY_REGISTRY)) {
      for (const c of cfg.supportedContent) executable.push(`${k}.${c}`);
    }
    expect(executable).toEqual([
      'linkedin.text', 'linkedin.writer', 'linkedin.image', 'linkedin.video', 'linkedin.carousel',
      'x.text', 'x.writer',
      'blog.writer', 'blog.image',
    ]);
  });

  it.each([
    ['facebook', 'reply'], ['facebook', 'like'], ['facebook', 'post_create'],
    ['instagram', 'reply'], ['instagram', 'post_create'],
    ['twitter', 'like'],
    ['youtube', 'reply'], ['youtube', 'post_create'],
    ['reddit', 'reply'], ['reddit', 'like'],
    ['tiktok', 'post_create'], ['pinterest', 'post_create'],
  ] as const)('%s.%s: formerly executable, now refused APP_APPROVAL_UNVERIFIED with only approval blocking', (p, a) => {
    const cap = resolveEngagementCapability(p, a);
    expect(cap.status).toBe('unsupported');
    expect(cap.reason_code).toBe('APP_APPROVAL_UNVERIFIED');
    expect(cap.blocked_by).toEqual(['application_approval']);
    expect(cap.reason).toMatch(/App approval not verified/);
    expect(cap.mode).toBeUndefined();
  });

  it.each([
    ['linkedin', 'reply'], ['linkedin', 'like'], ['linkedin', 'post_create'], ['twitter', 'post_create'], ['x', 'post_create'],
  ] as const)('control: %s.%s (verified by production use) stays executable in api mode', (p, a) => {
    const cap = resolveEngagementCapability(p, a);
    expect(cap.status).toBe('api_verified');
    expect(cap.mode).toBe('api');
  });

  it('control: flipping an unverified approval to verified (with evidence) re-enables an open action', () => {
    const fb = ENGAGEMENT_CAPABILITY_MATRIX.facebook.reply;
    expect(fb.executable).toBe(false);
    const cap = declareCapability({
      mode: 'api',
      dimensions: { ...fb.dimensions, application_approval: { state: 'verified', evidence: 'test evidence' } },
    });
    expect(cap.executable).toBe(true);
  });

  it('provider capabilities are preserved: every non-verified content type is declared disabled, none erased', () => {
    const declared = (k: string) => Object.keys(PLATFORM_CAPABILITY_REGISTRY[k].disabledContent ?? {}).sort();
    expect(declared('linkedin')).toEqual([]);
    expect(declared('x')).toEqual(['image', 'video']);
    expect(declared('facebook')).toEqual(['carousel', 'image', 'text', 'video', 'writer']);
    expect(declared('instagram')).toEqual(['carousel', 'creator', 'image', 'video']);
    expect(declared('pinterest')).toEqual(['carousel', 'image', 'video']);
    expect(declared('tiktok')).toEqual(['creator', 'video']);
    expect(declared('youtube')).toEqual(['creator', 'video']);
    expect(declared('reddit')).toEqual(['image', 'text', 'writer']);
    expect(declared('whatsapp')).toEqual(['image', 'text']);
    expect(declared('threads')).toEqual(['image', 'text', 'video', 'writer']);
    const xi = PLATFORM_CAPABILITY_REGISTRY.x.disabledContent!.image!;
    expect(xi.dimensions.provider_capability.state).toBe('available');
    expect(blockingDimensions(xi.dimensions)).toEqual(['application_approval']);
    for (const d of CAPABILITY_DIMENSIONS) expect(xi.dimensions[d]).toBeDefined();
  });

  it('publish validator: X image refused with the approval reason; controls LinkedIn image (product-level), X thread, blog ok', () => {
    const refused = validatePlatformContentCompatibility({ platform: 'x', contentCapability: 'image', payload: { hasText: true, mediaUrls: ['https://x/i.png'] } });
    expect(refused.ok).toBe(false);
    expect((refused as any).code).toBe('CAPABILITY_NOT_SUPPORTED');
    expect((refused as any).message).toMatch(/App approval not verified — X/);
    expect(platformSupportsCapability('x', 'image')).toBe(false);
    expect(validatePlatformContentCompatibility({ platform: 'linkedin', contentCapability: 'image', payload: { hasText: true, mediaUrls: ['https://x/i.png'] } }).ok).toBe(true);
    expect(validatePlatformContentCompatibility({ platform: 'linkedin', contentCapability: 'text', payload: { hasText: true } }).ok).toBe(true);
    expect(validatePlatformContentCompatibility({ platform: 'x', contentCapability: 'writer', payload: { hasText: true } }).ok).toBe(true);
    expect(validatePlatformContentCompatibility({ platform: 'blog', contentCapability: 'writer', payload: { hasText: true } }).ok).toBe(true);
  });

  it('LinkedIn content approval is product-level: one verified entry covers every content type, citing both rows', () => {
    const li = PLATFORM_CAPABILITY_REGISTRY.linkedin;
    expect(li.supportedContent).toEqual(['text', 'writer', 'image', 'video', 'carousel']);
    const ap = ENGAGEMENT_CAPABILITY_MATRIX.linkedin.post_create.dimensions.application_approval;
    expect(ap.state).toBe('verified');
    expect(ap.evidence).toContain('"linkedin | publish post"');
    expect(ap.evidence).toContain('"linkedin | publish article"');
    expect(ap.reason).toMatch(/product-level/);
  });

  it('Facebook publish refused with the approval reason (connected account, never published)', () => {
    const refused = validatePlatformContentCompatibility({ platform: 'facebook', contentCapability: 'text', payload: { hasText: true } });
    expect(refused.ok).toBe(false);
    expect((refused as any).message).toMatch(/App approval not verified — Facebook/);
  });
});
