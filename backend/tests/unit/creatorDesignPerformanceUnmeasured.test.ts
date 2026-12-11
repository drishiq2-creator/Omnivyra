/**
 * HP-4 (#499 consumer check, CT 2026-12-10): since #499 a published post whose analytics could not be read has no
 * content_analytics row. With assets published but none measured, the design dashboard must say "no measurements
 * yet", not "publish assets to build design-system intelligence" (they WERE published). Nothing published keeps the
 * publish advice; an unreadable published count gives neither claim.
 * CT 2026-12-10 (a): a FAILED analytics or campaign read used to become [] ("no measured assets"), which item 3 would
 * now turn into "N published posts have not been measured". A failed read is UNREADABLE: "Performance could not be
 * read right now", with no count and no publish advice.
 */
let mockAnalyticsError: { message: string } | null = null;
let mockCampaignsError: { message: string } | null = null;
/** CT G F2 (2026-12-10): postgrest-js turns a blank 404 into { data: null, error: null }. */
let mockAnalyticsBlank = false;
/**
 * CT G2 L1 (2026-12-10): the analytics rows, served like PostgREST - the requested range, never more than
 * mockAnalyticsCap rows per answer, and the exact match count (mockAnalyticsCount overrides it; undefined = the real
 * total, null = no count in the answer).
 */
let mockAnalyticsRows: Array<Record<string, unknown>> = [];
let mockAnalyticsCap = 1000;
let mockAnalyticsCount: number | null | undefined;
let mockAnalyticsCalls = 0;
let mockPublishedCount: { count: number | null; error: { message: string } | null } = { count: 0, error: null };
const mockCountCalls: Array<{ table: string; status?: unknown; ids?: unknown[] }> = [];

function mockBuilder(table: string) {
  const call: { table: string; status?: unknown; ids?: unknown[]; count?: boolean; range?: [number, number] } = { table };
  const b: Record<string, unknown> = {};
  const chain = () => b;
  Object.assign(b, {
    select: (_c: string, opts?: { count?: unknown }) => { if (opts?.count && table === 'content_analytics') call.count = true; return b; },
    order: chain,
    range: (from: number, to: number) => { call.range = [from, to]; return b; },
    eq: (c: string, v: unknown) => { if (c === 'status') call.status = v; return b; },
    in: (c: string, ids: unknown[]) => { if (c === 'campaign_id') call.ids = ids; return b; },
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      let out: unknown;
      if (table === 'scheduled_posts') { mockCountCalls.push(call); out = { data: null, status: 200, ...mockPublishedCount }; }
      else if (table === 'campaigns') out = mockCampaignsError ? { data: null, error: mockCampaignsError } : { data: [{ id: 'camp-1' }], error: null };
      else if (mockAnalyticsBlank) out = { data: null, error: null, status: 404 };
      else if (mockAnalyticsError) out = { data: null, error: mockAnalyticsError };
      else {
        mockAnalyticsCalls += 1;
        const [from, to] = call.range ?? [0, mockAnalyticsRows.length - 1];
        const page = mockAnalyticsRows.slice(from, Math.min(to + 1, from + mockAnalyticsCap));
        const count = mockAnalyticsCount !== undefined ? mockAnalyticsCount : mockAnalyticsRows.length;
        out = { data: page, error: null, status: 200, count: call.count ? count : null };
      }
      return Promise.resolve(out).then(res, rej);
    },
  });
  return b;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockBuilder(t) } }));
jest.mock('../../services/creator/campaignDesignSystemService', () => ({ getCampaignDesignSystem: async () => null }));

import { buildCampaignPerformance, getCampaignDesignPerformance, getCompanyDesignPerformance } from '../../services/creator/designPerformanceService';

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
  beforeEach(() => { mockCountCalls.length = 0; mockAnalyticsError = null; mockCampaignsError = null; });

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

describe('(a) a failed read is unreadable, never "nothing measured"', () => {
  const NOT_READ = /^Performance could not be read right now\.?$/;
  beforeEach(() => { mockCountCalls.length = 0; mockAnalyticsError = null; mockCampaignsError = null; mockPublishedCount = { count: 3, error: null }; });

  it('the analytics read fails (campaign): the unreadable text, no count, no publish advice, no "not measured"', async () => {
    mockAnalyticsError = { message: 'connection reset' };
    const p = await getCampaignDesignPerformance('camp-1');
    expect(p.readState).toBe('unreadable');
    expect(p.recommendations).toEqual([expect.stringMatching(NOT_READ)]);
    expect(JSON.stringify(p.recommendations)).not.toMatch(/publish|not been measured|No measured|No measurements/i);
    expect(mockCountCalls).toHaveLength(0); // no count is read or shown
  });

  it.each([
    ['the analytics read', () => { mockAnalyticsError = { message: 'boom' }; }],
    ['the campaign list read', () => { mockCampaignsError = { message: 'boom' }; }],
  ])('company-wide: %s fails -> unreadable', async (_l, arrange) => {
    arrange();
    const p = await getCompanyDesignPerformance('co-1');
    expect(p.readState).toBe('unreadable');
    expect(p.recommendations).toEqual([expect.stringMatching(NOT_READ)]);
  });

  it('CONTROL: a readable empty result is ok and keeps the measured/published wording', async () => {
    const p = await getCampaignDesignPerformance('camp-1');
    expect(p.readState).toBe('ok');
    expect(p.recommendations[0]).toMatch(/no measurements yet/i);
  });
});

describe('CT G NO on 593d83d17..2c561a5e7 (2026-12-10)', () => {
  beforeEach(() => { mockCountCalls.length = 0; mockAnalyticsError = null; mockCampaignsError = null; mockAnalyticsBlank = false; mockPublishedCount = { count: 3, error: null }; });

  it.each([
    ['campaign', () => getCampaignDesignPerformance('camp-1')],
    ['company-wide', () => getCompanyDesignPerformance('co-1')],
  ])('F2: a blank analytics answer (data null, error null) is unreadable, never "nothing measured" (%s)', async (_l, read) => {
    mockAnalyticsBlank = true;
    const p = await read();
    expect(p.readState).toBe('unreadable');
    expect(p.recommendations).toEqual(['Performance could not be read right now.']);
    expect(mockCountCalls).toHaveLength(0);
  });

  it('F5: posts measured WITHOUT a design link are not called "not measured": the published wording claims only "no design-linked measurement"', () => {
    const r = buildCampaignPerformance([], [], 4).recommendations[0];
    expect(r).not.toMatch(/have not been measured/i);
    expect(r).toMatch(/4 published posts/);
    expect(r).toMatch(/linked to a design/i);
  });
});

describe('CT G2 L1 (2026-12-10): the analytics page loop never takes a capped answer for the end', () => {
  const row = (i: number) => ({
    id: `ca-${i}`, platform: 'linkedin', impressions: 10, likes: 1,
    scheduled_posts: { content_type: 'image', platform: 'linkedin', design_attribution: { templateId: `tpl-${i % 3}` } },
  });
  beforeEach(() => {
    mockCountCalls.length = 0; mockAnalyticsError = null; mockCampaignsError = null; mockAnalyticsBlank = false;
    mockPublishedCount = { count: 3, error: null }; mockAnalyticsCap = 1000; mockAnalyticsCount = undefined; mockAnalyticsCalls = 0;
  });
  afterAll(() => { mockAnalyticsRows = []; mockAnalyticsCount = undefined; mockAnalyticsCap = 1000; });

  it('a server cap of 500 rows per answer: all 1200 rows are read (pages advance by the rows served)', async () => {
    mockAnalyticsRows = Array.from({ length: 1200 }, (_, i) => row(i));
    mockAnalyticsCap = 500;
    const p = await getCampaignDesignPerformance('camp-1');
    expect(p.readState).toBe('ok');
    expect(p.assetCount).toBe(1200);
    expect(mockAnalyticsCalls).toBe(3);
  });

  it('CONTROL: 1200 rows with no lower cap are read in 2 pages', async () => {
    mockAnalyticsRows = Array.from({ length: 1200 }, (_, i) => row(i));
    const p = await getCampaignDesignPerformance('camp-1');
    expect(p.assetCount).toBe(1200);
    expect(mockAnalyticsCalls).toBe(2);
  });

  it('no exact count in the answer: unreadable, never "complete"', async () => {
    mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => row(i));
    mockAnalyticsCount = null;
    expect((await getCampaignDesignPerformance('camp-1')).readState).toBe('unreadable');
  });

  it('the count says more rows exist but the next page is empty: unreadable after exactly 2 calls (the empty-page guard, not the page cap)', async () => {
    mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => row(i));
    mockAnalyticsCount = 5000;
    expect((await getCampaignDesignPerformance('camp-1')).readState).toBe('unreadable');
    expect(mockAnalyticsCalls).toBe(2);
  });

  it('the page cap: a count that keeps growing past the cap is unreadable, never an endless loop', async () => {
    mockAnalyticsRows = Array.from({ length: 1200 }, (_, i) => row(i));
    mockAnalyticsCap = 1;
    mockAnalyticsCount = 1_000_000;
    expect((await getCampaignDesignPerformance('camp-1')).readState).toBe('unreadable');
    expect(mockAnalyticsCalls).toBe(500); // ANALYTICS_MAX_PAGES: the 501st page is never requested
  });
});
