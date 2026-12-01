/**
 * Phase 6G-1 — content↔platform assignment authority tests.
 *
 * The authority derives from PLATFORM_CAPABILITY_REGISTRY + normalizeContentCapability
 * + FORMAT_EXCLUSIVE_PLATFORMS (the same pair the publisher uses), so planning-time
 * and publish-time agree. Fail-closed for unresolvable capabilities (podcast/audio).
 */

// UPDATED (E2 D-E2-1): owner decision D-E2-1 disables every content capability
// whose app approval is unverified, so the LIVE registry now executes only
// LinkedIn, X text / thread and blog. This suite tests planner / registry
// MECHANICS, so it runs on a fixture registry built from the same declarations
// and derivation with approval treated as verified (= the ac40eae33 set; see
// backend/tests/helpers/platformCapabilityFixture.ts). The live executable set
// is pinned in the last describe block of this file.
jest.mock('../../../lib/shared/social/platformCapabilities', () =>
  require('../helpers/platformCapabilityFixture').platformCapabilityFixtureModule());

import {
  getSupportedPlatformsForFormat,
  getSupportedFormatsForPlatform,
  isValidPlatformFormatPair,
  filterPlatformsForFormat,
} from '@/lib/shared/bolt/contentPlatformAssignment';

describe('6G-1 — invalid pairs rejected', () => {
  test('carousel → youtube rejected', () => {
    expect(isValidPlatformFormatPair('youtube', 'carousel')).toBe(false);
  });
  test('infographic → youtube rejected', () => {
    expect(isValidPlatformFormatPair('youtube', 'infographic')).toBe(false);
  });
  test('podcast → image-only platform (pinterest) rejected (no audio capability)', () => {
    expect(isValidPlatformFormatPair('pinterest', 'podcast')).toBe(false);
    expect(getSupportedPlatformsForFormat('podcast')).toEqual([]); // fail-closed everywhere
  });
  test('tweet → linkedin rejected (X-exclusive)', () => {
    expect(isValidPlatformFormatPair('linkedin', 'tweet')).toBe(false);
  });
});

describe('6G-1 — valid pairs allowed', () => {
  test('video → youtube allowed', () => {
    expect(isValidPlatformFormatPair('youtube', 'video')).toBe(true);
  });
  test('video → linkedin allowed', () => {
    expect(isValidPlatformFormatPair('linkedin', 'video')).toBe(true);
  });
  test('carousel → linkedin allowed', () => {
    expect(isValidPlatformFormatPair('linkedin', 'carousel')).toBe(true);
  });
});

describe('6G-1 — getSupportedPlatformsForFormat (derived)', () => {
  test('tweet → x only (FORMAT_EXCLUSIVE intersected with capability)', () => {
    expect(getSupportedPlatformsForFormat('tweet')).toEqual(['x']);
  });
  test('carousel → linkedin/facebook/pinterest, NOT youtube, x or instagram', () => {
    // Instagram dropped 'carousel' by owner decision 2026-09-18 — no carousel
    // container flow exists in instagramAdapter, so planning the pair only
    // produced rows that failed at publish.
    const p = getSupportedPlatformsForFormat('carousel');
    // UPDATED (E2, owner 2026-11-29): Facebook carousel disabled (EXT01-C M7).
    // UPDATED (E2 follow-up, 2026-11-29): Pinterest carousel is now a disabled declaration too — pinterestAdapter publishes a single image and refuses 2+ media (E1 b01a1bb07). Exactly LinkedIn remains.
    expect(p).toEqual(['linkedin']);
    expect(p).not.toContain('instagram');
    expect(p).not.toContain('youtube');
    expect(p).not.toContain('x');
  });
  test('video → includes youtube + linkedin', () => {
    const p = getSupportedPlatformsForFormat('video');
    expect(p).toEqual(expect.arrayContaining(['youtube', 'linkedin', 'instagram']));
  });
});

describe('6G-1 — getSupportedFormatsForPlatform (derived)', () => {
  test('youtube supports video, NOT carousel / infographic', () => {
    const f = getSupportedFormatsForPlatform('youtube');
    expect(f).toContain('video');
    expect(f).not.toContain('carousel');
    expect(f).not.toContain('infographic');
  });
  test('linkedin supports carousel + video + image + post, NOT tweet', () => {
    const f = getSupportedFormatsForPlatform('linkedin');
    expect(f).toEqual(expect.arrayContaining(['carousel', 'video', 'image', 'post']));
    expect(f).not.toContain('tweet'); // tweet is X-exclusive
  });
});

describe('6G-1 — filterPlatformsForFormat: never expands eligibility, preserves order', () => {
  test('prioritization order preserved; incompatible dropped (membership ⊆ input)', () => {
    // Simulate a 6D-C/6D-D pre-ordered list for carousel.
    const ordered = ['youtube', 'linkedin', 'x', 'pinterest'];
    const out = filterPlatformsForFormat(ordered, 'carousel');
    // UPDATED (E2 follow-up, 2026-11-29): Pinterest carousel is now a disabled declaration too — pinterestAdapter publishes a single image and refuses 2+ media (E1 b01a1bb07).
    expect(out).toEqual(['linkedin']); // youtube/x/pinterest dropped
    for (const p of out) expect(ordered).toContain(p); // never added
  });
  test('no-capability format (podcast) → empty filter result', () => {
    expect(filterPlatformsForFormat(['linkedin', 'youtube'], 'podcast')).toEqual([]);
  });
  // UPDATED (E2 final, 2026-11-29): re-pointed from 'carousel' to 'image'.
  // Carousel now has a single eligible platform (LinkedIn), so an order check
  // on it could not fail. Image has several eligible platforms, so a
  // non-alphabetical valid-only list proves order is preserved, not re-sorted.
  test('valid-only input is returned unchanged (in order)', () => {
    expect(filterPlatformsForFormat(['pinterest', 'linkedin', 'instagram'], 'image')).toEqual([
      'pinterest',
      'linkedin',
      'instagram',
    ]);
  });

  test('an invalid entry is dropped and the rest keep their order', () => {
    // youtube and tiktok cannot publish an image; the three survivors keep
    // their input (non-alphabetical) order.
    expect(filterPlatformsForFormat(['youtube', 'pinterest', 'tiktok', 'facebook', 'linkedin'], 'image')).toEqual([
      'pinterest',
      'facebook',
      'linkedin',
    ]);
  });

  test('carousel resolves to LinkedIn only (Pinterest, Facebook and Instagram dropped)', () => {
    // UPDATED (E2 follow-up, 2026-11-29): Pinterest and Facebook carousel are
    // disabled declarations; Instagram carousel was removed 2026-09-18.
    expect(filterPlatformsForFormat(['linkedin', 'instagram', 'pinterest', 'facebook'], 'carousel')).toEqual(['linkedin']);
  });
});

// UPDATED (E2 D-E2-1): live-registry pin (this suite otherwise runs on the fixture).
describe('E2 D-E2-1 — live content registry pin', () => {
  it('the suite ran on the fixture, and the LIVE executable set is exactly the approval-verified one', () => {
    const fx = require('../helpers/platformCapabilityFixture');
    const mocked = require('../../../lib/shared/social/platformCapabilities');
    expect(fx.executableContent(mocked.PLATFORM_CAPABILITY_REGISTRY)).toEqual([...fx.FIXTURE_EXECUTABLE_CONTENT]);
    expect(fx.executableContent(fx.livePlatformCapabilities().PLATFORM_CAPABILITY_REGISTRY)).toEqual([...fx.LIVE_EXECUTABLE_CONTENT]);
  });
});
