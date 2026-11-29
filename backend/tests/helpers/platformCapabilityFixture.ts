/**
 * E2 D-E2-1 (2026-11-29) — fixture content-capability registry for PLANNER /
 * BOLT MECHANICS suites.
 *
 * Owner decision D-E2-1 disables every content capability whose provider app
 * approval is unverified, so the LIVE registry now executes only LinkedIn,
 * X text / thread and blog. Suites that test planner mechanics (rotation,
 * frequency, cadence, format routing, BOLT modes) used the live registry as
 * their data and would become vacuous. They run on this fixture instead:
 *
 *   - built from the SAME declarations (PLATFORM_CAPABILITY_DECLARATIONS) and
 *     the SAME derivation (buildPlatformCapabilityRegistry → declarePlatform,
 *     createPlatformCapabilityLookup), so its shape cannot drift;
 *   - the only change: application approval is treated as verified for every
 *     declaration (a fixture evidence string), so the fixture's executable set
 *     is "everything the provider + connector + runtime dimensions allow" —
 *     the pre-D-E2-1 set (ac40eae33).
 *
 * Every suite that uses it ALSO pins the live executable set
 * (LIVE_EXECUTABLE_CONTENT below), so the real policy stays under test.
 *
 * Usage (jest.mock factories are hoisted, so require inside the factory):
 *   jest.mock('../../../lib/shared/social/platformCapabilities', () =>
 *     require('../helpers/platformCapabilityFixture').platformCapabilityFixtureModule());
 */

import type * as PlatformCapabilitiesModule from '../../../lib/shared/social/platformCapabilities';

type Mod = typeof PlatformCapabilitiesModule;

const MODULE_PATH = '../../../lib/shared/social/platformCapabilities';

export const FIXTURE_APPROVAL = {
  state: 'verified' as const,
  evidence: 'jest fixture: backend/tests/helpers/platformCapabilityFixture.ts (mechanics only, not production evidence)',
  reason: 'Fixture approval for planner-mechanics tests.',
};

/** The live executable content set after D-E2-1 (pinned by every fixture suite). */
export const LIVE_EXECUTABLE_CONTENT: readonly string[] = [
  'linkedin.text', 'linkedin.writer', 'linkedin.image', 'linkedin.video', 'linkedin.carousel',
  'x.text', 'x.writer',
  'blog.writer', 'blog.image',
];

/** The fixture executable set (= the ac40eae33 set). */
export const FIXTURE_EXECUTABLE_CONTENT: readonly string[] = [
  'linkedin.text', 'linkedin.writer', 'linkedin.image', 'linkedin.video', 'linkedin.carousel',
  'x.text', 'x.writer', 'x.image', 'x.video',
  'facebook.text', 'facebook.writer', 'facebook.image',
  'instagram.image', 'instagram.video', 'instagram.creator',
  'pinterest.image',
  'tiktok.video', 'tiktok.creator',
  'youtube.video', 'youtube.creator',
  'whatsapp.text', 'whatsapp.image',
  'threads.text', 'threads.writer', 'threads.image', 'threads.video',
  'blog.writer', 'blog.image',
];

export function executableContent(registry: Mod['PLATFORM_CAPABILITY_REGISTRY']): string[] {
  const out: string[] = [];
  for (const [k, cfg] of Object.entries(registry)) for (const c of cfg.supportedContent) out.push(`${k}.${c}`);
  return out;
}

function withVerifiedApproval(decls: Mod['PLATFORM_CAPABILITY_DECLARATIONS']): Mod['PLATFORM_CAPABILITY_DECLARATIONS'] {
  const out: Mod['PLATFORM_CAPABILITY_DECLARATIONS'] = {};
  for (const [key, spec] of Object.entries(decls)) {
    const content: typeof spec.content = {};
    for (const [cap, decl] of Object.entries(spec.content)) {
      const { application_approval: _drop, ...rest } = decl?.dimensions ?? {};
      content[cap as keyof typeof content] = { ...decl, dimensions: rest };
    }
    out[key] = { ...spec, approval: FIXTURE_APPROVAL, content };
  }
  return out;
}

/** The real module, for live-registry assertions inside a fixture suite. */
export function livePlatformCapabilities(): Mod {
  return jest.requireActual(MODULE_PATH) as Mod;
}

/** jest.mock factory body: the real module with its registry + lookups swapped for the fixture. */
export function platformCapabilityFixtureModule(): Mod {
  const actual = livePlatformCapabilities();
  const lookup = actual.createPlatformCapabilityLookup(
    actual.buildPlatformCapabilityRegistry(withVerifiedApproval(actual.PLATFORM_CAPABILITY_DECLARATIONS)),
  );
  return {
    ...actual,
    PLATFORM_CAPABILITY_REGISTRY: lookup.registry,
    getPlatformCapability: lookup.getPlatformCapability,
    platformSupportsCapability: lookup.platformSupportsCapability,
    getSupportedPlatformsForContentType: lookup.getSupportedPlatformsForContentType,
  };
}
