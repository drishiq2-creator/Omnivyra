/**
 * HP-4 (#499 consumer check, CT 2026-12-10): since #499 a published post whose analytics could not be read has no
 * content_analytics row. With assets published but none measured, the design dashboard must say "no measurements
 * yet", not "publish assets to build design-system intelligence" (they WERE published). Nothing published keeps the
 * publish advice; an unreadable published count gives neither claim.
 */
let mockPublishedCount: { count: number | null; error: { message: string } | null } = { count: 0, error: null };
const mockCountCalls: Array<{ table: string; status?: unknown; ids?: unknown[] }> = [];

function mockBuilder(table: string) {
  const call: { table: string; status?: unknown; ids?: unknown[] } = { table };
  const b: Record<string, unknown> = {};
  const chain = () => b;
  Object.assign(b, {
    select: chain, order: chain, range: chain,
    eq: (c: string, v: unknown) => { if (c === 'status') call.status = v; return b; },
    in: (c: string, ids: unknown[]) => { if (c === 'campaign_id') call.ids = ids; return b; },
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      let out: unknown;
      if (table === 'scheduled_posts') { mockCountCalls.push(call); out = { data: null, status: 200, ...mockPublishedCount }; }
      else out = { data: [], error: null, status: 200 }; // content_analytics: no measured rows at all
      return Promise.resolve(out).then(res, rej);
    },
  });
  return b;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockBuilder(t) } }));
jest.mock('../../services/creator/campaignDesignSystemService', () => ({ getCampaignDesignSystem: async () => null }));

import { buildCampaignPerformance, getCampaignDesignPerformance } from '../../services/creator/designPerformanceService';

const PUBLISH_ADVICE = /publish assets to build/i;

describe('the empty-state recommendation', () => {
  it('assets published but none measured: "no measurements yet", never "publish assets"', () => {
    const p = buildCampaignPerformance([], [], 4);
    expect(p.assetCount).toBe(0);
    expect(p.recommendations[0]).toMatch(/no measurements yet/i);
    expect(p.recommendations[0]).toMatch(/4 published posts/);
    expect(p.recommendations[0]).not.toMatch(PUBLISH_ADVICE);
  });

  it('CONTROL: nothing published keeps the publish advice', () => {
    expect(buildCampaignPerformance([], [], 0).recommendations[0]).toMatch(PUBLISH_ADVICE);
  });

  it('an unknown published count claims neither (no publish advice)', () => {
    const r = buildCampaignPerformance([], [], null).recommendations[0];
    expect(r).toMatch(/No measured performance yet/);
    expect(r).not.toMatch(PUBLISH_ADVICE);
  });
});

describe('getCampaignDesignPerformance reads the published count', () => {
  beforeEach(() => { mockCountCalls.length = 0; });

  it('published posts with no analytics rows: "no measurements yet"', async () => {
    mockPublishedCount = { count: 3, error: null };
    const p = await getCampaignDesignPerformance('camp-1');
    expect(p.recommendations[0]).toMatch(/no measurements yet/i);
    expect(mockCountCalls).toEqual([{ table: 'scheduled_posts', status: 'published', ids: ['camp-1'] }]);
  });

  it('CONTROL: no published posts: the publish advice', async () => {
    mockPublishedCount = { count: 0, error: null };
    expect((await getCampaignDesignPerformance('camp-1')).recommendations[0]).toMatch(PUBLISH_ADVICE);
  });

  it('an unreadable count is unknown, never 0 (no publish advice)', async () => {
    mockPublishedCount = { count: null, error: { message: 'boom' } };
    expect((await getCampaignDesignPerformance('camp-1')).recommendations[0]).not.toMatch(PUBLISH_ADVICE);
  });
});
