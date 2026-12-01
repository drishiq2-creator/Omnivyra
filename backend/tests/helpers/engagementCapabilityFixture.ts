/**
 * E2 D-E2-1 — fixture ENGAGEMENT capability matrix (companion of
 * platformCapabilityFixture.ts).
 *
 * Built from the SAME specs (ENGAGEMENT_CAPABILITY_SPECS) and the SAME
 * derivation (buildEngagementCapabilityMatrix → declareCapability,
 * createEngagementCapabilityLookup). The only change: an application approval
 * that is 'unknown' is treated as verified (fixture evidence), so every other
 * dimension — provider, tenant, connector, runtime, and the account_type route
 * — still applies exactly as declared. Use it to exercise dispatch paths for
 * platforms whose live approval is unverified.
 *
 * Switchable mock (default LIVE), so one suite can run its live assertions
 * and its fixture assertions through the same harness:
 *   jest.mock('../../../lib/engagementCapabilities', () =>
 *     require('../helpers/engagementCapabilityFixture').switchableEngagementCapabilitiesModule());
 *   const { setEngagementCapabilityMode } = require('../helpers/engagementCapabilityFixture');
 *   beforeEach(() => setEngagementCapabilityMode('fixture')); afterEach(() => setEngagementCapabilityMode('live'));
 */

import type * as EngagementCapabilitiesModule from '../../../lib/engagementCapabilities';

type Mod = typeof EngagementCapabilitiesModule;
const MODULE_PATH = '../../../lib/engagementCapabilities';

export const FIXTURE_APPROVAL = {
  state: 'verified' as const,
  evidence: 'jest fixture: backend/tests/helpers/engagementCapabilityFixture.ts (dispatch mechanics only, not production evidence)',
  reason: 'Fixture approval for dispatch-mechanics tests.',
};

export function liveEngagementCapabilities(): Mod {
  return jest.requireActual(MODULE_PATH) as Mod;
}

export function fixtureEngagementLookup(): ReturnType<Mod['createEngagementCapabilityLookup']> {
  const actual = liveEngagementCapabilities();
  const specs = {} as Mod['ENGAGEMENT_CAPABILITY_SPECS'];
  for (const [platform, row] of Object.entries(actual.ENGAGEMENT_CAPABILITY_SPECS)) {
    const out: Record<string, unknown> = {};
    for (const [action, spec] of Object.entries(row)) {
      const approval = spec.dimensions.application_approval;
      out[action] = {
        ...spec,
        dimensions: {
          ...spec.dimensions,
          application_approval: approval.state === 'unknown' ? FIXTURE_APPROVAL : approval,
        },
      };
    }
    (specs as Record<string, unknown>)[platform] = out;
  }
  return actual.createEngagementCapabilityLookup(actual.buildEngagementCapabilityMatrix(specs));
}

let mode: 'live' | 'fixture' = 'live';
export function setEngagementCapabilityMode(next: 'live' | 'fixture'): void {
  mode = next;
}

/** jest.mock factory body: the real module whose lookups follow the current mode. */
export function switchableEngagementCapabilitiesModule(): Mod {
  const actual = liveEngagementCapabilities();
  const live = actual.createEngagementCapabilityLookup(actual.ENGAGEMENT_CAPABILITY_MATRIX);
  let fixture: ReturnType<Mod['createEngagementCapabilityLookup']> | null = null;
  const current = () => (mode === 'fixture' ? (fixture ??= fixtureEngagementLookup()) : live);
  const mod: any = { ...actual };
  mod.resolveEngagementCapability = (...a: Parameters<Mod['resolveEngagementCapability']>) => current().resolveEngagementCapability(...a);
  mod.isEngagementPlatformVerified = (p: string | null | undefined) => current().isEngagementPlatformVerified(p);
  mod.isPublishPlatformVerified = (p: string | null | undefined) => current().isPublishPlatformVerified(p);
  Object.defineProperty(mod, 'ENGAGEMENT_CAPABILITY_MATRIX', { enumerable: true, get: () => current().matrix });
  Object.defineProperty(mod, 'VERIFIED_ENGAGEMENT_PLATFORMS', { enumerable: true, get: () => current().VERIFIED_ENGAGEMENT_PLATFORMS });
  Object.defineProperty(mod, 'VERIFIED_PUBLISH_PLATFORMS', { enumerable: true, get: () => current().VERIFIED_PUBLISH_PLATFORMS });
  return mod as Mod;
}
