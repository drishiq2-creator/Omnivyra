/**
 * youtubeReadUnitsFor (for SOCIAL-3E's 5b-pre meteredYouTubeRead): the price of one GET page of a native-post read,
 * taken from the SAME table youtubeUnitsFor prices a URL with, so the meter holds no YouTube Data API URL literal of
 * its own. Pinned to youtubeUnitsFor for each of the four reads; anything else throws - never 0, never a guess.
 * Pure: no network, no Redis.
 */
import { youtubeReadUnitsFor, youtubeUnitsFor, YOUTUBE_UNIT_COSTS } from '../../services/youtube/youtubeQuotaLedger';

const BASE = 'https://www.googleapis.com/youtube/v3';
const READS = ['channels', 'playlistItems', 'commentThreads', 'comments'] as const;

describe('youtubeReadUnitsFor', () => {
  it.each(READS)('%s: equals youtubeUnitsFor for a GET of that resource, and is a real positive cost', (resource) => {
    const byUrl = youtubeUnitsFor(`${BASE}/${resource}?part=snippet`, 'GET');
    expect(byUrl).not.toBe(YOUTUBE_UNIT_COSTS.unknown); // the URL form really priced it (not the conservative fallback)
    expect(youtubeReadUnitsFor(resource)).toBe(byUrl);
    expect(youtubeReadUnitsFor(resource)).toBeGreaterThan(0);
  });

  it.each([
    ['an unknown resource', 'videos'],
    ['a search (100 units, not a native read)', 'search'],
    ['wrong case', 'commentthreads'],
    ['empty', ''],
    ['undefined', undefined],
    ['null', null],
  ])('%s throws YOUTUBE_READ_RESOURCE_UNKNOWN - never 0', (_label, resource) => {
    expect(() => youtubeReadUnitsFor(resource as never)).toThrow(/^YOUTUBE_READ_RESOURCE_UNKNOWN/);
  });
});
