/**
 * UAT-05 / UAT-06 (owner 2026-12-03), retargeted to the Engagement redesign chip row (owner 2026-12-07,
 * lib/engagement/engagementChips.ts; the old tab builder and PlatformTabs were removed as dead code):
 *   - INBOX_CAPABLE_PLATFORMS stays exactly the platforms with a comment normaliser in the ingestion service;
 *   - D3: a connected platform the inbox cannot read (Pinterest, Threads, TikTok) gets no chip;
 *   - D4: an unconnected platform other than LinkedIn gets no chip (the old "Not connected" registry tabs are gone);
 *   - a list that was not read claims nothing; a successful empty read flags LinkedIn as not connected;
 *   - W-1: the chips do NOT depend on app approval (VERIFIED_ENGAGEMENT_PLATFORMS mocked empty).
 */
import * as fs from 'fs';
import * as path from 'path';
import { INBOX_CAPABLE_PLATFORMS } from '../../../lib/engagement/engagementTabPlatforms';
import { buildEngagementChips } from '../../../lib/engagement/engagementChips';
import { ENGAGEMENT_PLATFORMS } from '../../../lib/engagementCapabilities';

const chips = (connected: string[], listState: 'loading' | 'ready' | 'unknown' = 'ready', readFailed = false) =>
  buildEngagementChips({ connected, reconnect: [], listState, readFailed });

describe('UAT-05 registry facts behind the chips', () => {
  it('the canonical registry includes YouTube and Reddit (guards the premise of the next tests)', () => {
    expect(ENGAGEMENT_PLATFORMS).toEqual(expect.arrayContaining(['linkedin', 'youtube', 'reddit', 'tiktok', 'pinterest']));
  });
  it('INBOX_CAPABLE_PLATFORMS = exactly the platforms with a comment normaliser in the ingestion service', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../services/engagementIngestionService.ts'), 'utf8');
    const normalised = Array.from(src.matchAll(/if \(p === '([a-z]+)'(?: \|\| p === '[a-z]+')?\) return normalize\w+Comments/g)).map((m) => m[1]).sort();
    expect(normalised.length).toBeGreaterThan(0);
    expect([...INBOX_CAPABLE_PLATFORMS].sort()).toEqual(normalised);
  });
});

describe('UAT-05 rules on the chip row', () => {
  it('D4: unconnected YouTube / Reddit get no chip; only LinkedIn is kept (with its dot)', () => {
    const c = chips(['facebook', 'instagram', 'twitter']);
    expect(c.map((x) => x.slug)).toEqual(['linkedin', 'twitter', 'facebook', 'instagram']);
    expect(c[0].attention?.reason).toBe('not_connected');
  });
  it('D3: TikTok, Pinterest, Threads connected -> no chip', () => {
    expect(chips(['tiktok', 'pinterest', 'threads', 'linkedin']).map((x) => x.slug)).toEqual(['linkedin']);
  });
  it.each(['loading', 'unknown'] as const)('listState %s -> LinkedIn chip only, no "not connected" dot', (listState) => {
    const c = chips([], listState);
    expect(c.map((x) => x.slug)).toEqual(['linkedin']);
    expect(c[0].attention).toBeNull();
  });
  it('CONTROL: a SUCCESSFUL empty read flags LinkedIn as not connected', () => {
    expect(chips([])[0].attention?.reason).toBe('not_connected');
  });
  it('CONTROL: a failed read flags nothing', () => {
    expect(chips([], 'unknown', true)[0].attention).toBeNull();
  });
});

describe('W-1: the chips do NOT depend on app approval (VERIFIED_ENGAGEMENT_PLATFORMS mocked EMPTY)', () => {
  it('connected LinkedIn and Facebook keep their chips without a dot', () => {
    jest.isolateModules(() => {
      jest.doMock('@/lib/engagementCapabilities', () => ({ ...jest.requireActual('@/lib/engagementCapabilities'), VERIFIED_ENGAGEMENT_PLATFORMS: [] }));
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const caps = require('@/lib/engagementCapabilities');
      expect(caps.VERIFIED_ENGAGEMENT_PLATFORMS).toEqual([]);           // scenario exists: the set IS empty
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { buildEngagementChips: build } = require('@/lib/engagement/engagementChips');
      const c = build({ connected: ['linkedin', 'facebook'], reconnect: [], readFailed: false, listState: 'ready' });
      expect(c.map((x: { slug: string }) => x.slug)).toEqual(['linkedin', 'facebook']);
      expect(c.every((x: { attention: unknown }) => x.attention === null)).toBe(true);
    });
  });
});
