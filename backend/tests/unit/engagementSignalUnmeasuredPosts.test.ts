/**
 * HP-4 (#499 consumer check, CT 2026-12-10): since #499 a failed or empty provider read writes NO content_analytics
 * row (it used to write zeros, which this dashboard counted as low-confidence rows). Unmeasured published posts must
 * still count: they lower the confidence and raise a "could not be measured" warning, or a dashboard built on 2 of 10
 * posts would claim 'high' confidence. A failure to READ the post list or the coverage is never "all measured".
 */
type Answer = { data: unknown; error: { message: string } | null; status?: number; count?: number | null };
let mockAnalyticsRows: Array<Record<string, unknown>> = [];
let mockPublished: Answer = { data: [], error: null, status: 200 };
let mockCoverage: Answer = { data: [], error: null, status: 200 };
/** CT G F4 (2026-12-10): PostgREST caps every answer at max-rows; the mock serves at most this many rows per request. */
let mockRowCap = 1000;
const mockCalls: Array<{ table: string; inIds?: unknown[]; range?: [number, number]; count?: unknown }> = [];

function mockBuilder(table: string) {
  const call: { table: string; inIds?: unknown[]; range?: [number, number]; count?: unknown } = { table };
  mockCalls.push(call);
  const b: Record<string, unknown> = {};
  const chain = () => b;
  Object.assign(b, {
    eq: chain, gte: chain, order: chain, limit: chain, not: chain,
    select: (_cols: string, opts?: { count?: unknown }) => { if (opts?.count) call.count = opts.count; return b; },
    in: (_c: string, ids: unknown[]) => { call.inIds = ids; return b; },
    range: (from: number, to: number) => { call.range = [from, to]; return b; },
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      let out: Answer;
      if (table === 'scheduled_posts') out = mockPublished;
      else if (call.inIds) {
        // The coverage answer, served like PostgREST: the requested range, never more than the row cap; the exact
        // count (when asked for) is the full match count.
        const all = mockCoverage.data;
        if (!Array.isArray(all)) out = mockCoverage;
        else {
          const [from, to] = call.range ?? [0, all.length - 1];
          const page = all.slice(from, Math.min(to + 1, from + mockRowCap));
          out = { ...mockCoverage, data: page, count: call.count ? (mockCoverage.count !== undefined ? mockCoverage.count : all.length) : null };
        }
      } else out = { data: mockAnalyticsRows, error: null, status: 200 };
      return Promise.resolve(out).then(res, rej);
    },
  });
  return b;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockBuilder(t) } }));

import { getEngagementSignalsDashboardData } from '../../services/engagementSignalIntelligenceService';

const CO = 'company-1';
const post = (i: number) => `post-${i}`;
const goodRow = (i: number) => ({
  platform: 'linkedin', analytics_date: '2026-12-09', likes: 5, comments: 1, shares: 1, impressions: 100, views: 0,
  platform_metrics: {}, scheduled_post_id: post(i),
  scheduled_posts: { id: post(i), company_id: CO, campaign_id: null, content: `Post ${i}`, published_at: '2026-12-08T00:00:00Z' },
});
const published = (n: number) => ({ data: Array.from({ length: n }, (_, i) => ({ id: post(i) })), error: null, status: 200 });
const covered = (ids: number[]) => ({ data: ids.map((i) => ({ scheduled_post_id: post(i) })), error: null, status: 200 });

beforeEach(() => {
  mockCalls.length = 0;
  mockAnalyticsRows = [];
  mockPublished = { data: [], error: null, status: 200 };
  mockCoverage = { data: [], error: null, status: 200 };
  mockRowCap = 1000;
});

it('10 published posts, 8 never measured, 2 good: low_confidence with a "have no analytics yet" warning', async () => {
  mockAnalyticsRows = [goodRow(0), goodRow(1)];
  mockPublished = published(10);
  mockCoverage = covered([0, 1]);
  const d = await getEngagementSignalsDashboardData(CO);
  expect(d.confidence).toBe('low_confidence');
  // CT G F5: a post published minutes ago has not been polled yet - "no analytics yet", never "could not be measured".
  expect(d.warnings.join(' ')).toMatch(/8 of 10 published posts have no analytics yet/i);
  expect(d.warnings.join(' ')).not.toMatch(/could not be measured/i);
  expect(d.warnings.join(' ')).not.toMatch(/excluded/i);
});

it('CONTROL: 10 of 10 published posts measured and good: high, no measurement warning', async () => {
  mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => goodRow(i));
  mockPublished = published(10);
  mockCoverage = covered([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const d = await getEngagementSignalsDashboardData(CO);
  expect(d.confidence).toBe('high');
  expect(d.warnings.join(' ')).not.toMatch(/no analytics yet|could not be measured|could not be checked/i);
});

it('a post measured BEFORE the window (a row on any date) counts as measured, not unmeasured', async () => {
  mockAnalyticsRows = [goodRow(0), goodRow(1)];
  mockPublished = published(3);
  mockCoverage = covered([0, 1, 2]); // post-2 has an older row only
  const d = await getEngagementSignalsDashboardData(CO);
  expect(d.confidence).toBe('high');
  expect(d.warnings.join(' ')).not.toMatch(/no analytics yet|could not be measured/i);
  expect(mockCalls.find((c) => c.inIds)?.inIds).toEqual([post(0), post(1), post(2)]);
});

it.each([
  ['the published-post list', () => { mockPublished = { data: null, error: { message: 'boom' }, status: 500 }; }],
  ['the measurement coverage', () => { mockPublished = published(2); mockCoverage = { data: null, error: { message: 'boom' }, status: 500 }; }],
])('an unreadable %s is never "all measured": low_confidence and a "could not be checked" warning', async (_l, arrange) => {
  mockAnalyticsRows = [goodRow(0), goodRow(1)];
  arrange();
  const d = await getEngagementSignalsDashboardData(CO);
  expect(d.confidence).toBe('low_confidence');
  expect(d.warnings.join(' ')).toMatch(/could not be checked/i);
});

it('(b) the 500-post cap was hit: coverage is partial, said so, and never presented as complete', async () => {
  mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => goodRow(i));
  mockPublished = published(500);
  mockCoverage = covered(Array.from({ length: 500 }, (_, i) => i));
  const d = await getEngagementSignalsDashboardData(CO);
  expect(d.warnings.join(' ')).toMatch(/Measurement coverage was checked for the latest 500 posts only/);
  expect(mockCalls.filter((c) => c.inIds).flatMap((c) => c.inIds as unknown[])).toHaveLength(500);
});

it('(b) CONTROL: 499 posts is not the cap: no partial-coverage warning', async () => {
  mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => goodRow(i));
  mockPublished = published(499);
  mockCoverage = covered(Array.from({ length: 499 }, (_, i) => i));
  const d = await getEngagementSignalsDashboardData(CO);
  expect(d.warnings.join(' ')).not.toMatch(/latest 500 posts only/);
  expect(d.confidence).toBe('high');
});

describe('CT G NO on 593d83d17..2c561a5e7 (2026-12-10)', () => {
  // 30 analytics rows per post (one per day): many rows per post, so 100 posts are 3000 rows.
  const coveredDaily = (ids: number[], perPost = 30) => ({
    data: ids.flatMap((i) => Array.from({ length: perPost }, () => ({ scheduled_post_id: post(i) }))), error: null, status: 200,
  });

  it('F4: the coverage read hits the row cap (100 posts x 30 rows, cap 1000): every post is still read as measured', async () => {
    mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => goodRow(i));
    mockPublished = published(100);
    mockCoverage = coveredDaily(Array.from({ length: 100 }, (_, i) => i));
    const d = await getEngagementSignalsDashboardData(CO);
    expect(d.warnings.join(' ')).not.toMatch(/no analytics yet|could not be checked/i);
    expect(d.confidence).toBe('high');
  });

  it('F4: a capped answer that cannot be completed (count missing) is never "measured" or "complete": could not be checked', async () => {
    mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => goodRow(i));
    mockPublished = published(100);
    mockCoverage = { ...coveredDaily(Array.from({ length: 100 }, (_, i) => i)), count: null };
    const d = await getEngagementSignalsDashboardData(CO);
    expect(d.warnings.join(' ')).toMatch(/could not be checked/i);
    expect(d.warnings.join(' ')).not.toMatch(/no analytics yet/i);
    expect(d.confidence).toBe('low_confidence');
  });

  it('F4: the server answers an empty page while the count says more rows exist: could not be checked', async () => {
    mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => goodRow(i));
    mockPublished = published(100);
    mockCoverage = { ...coveredDaily(Array.from({ length: 10 }, (_, i) => i)), count: 5000 };
    const d = await getEngagementSignalsDashboardData(CO);
    expect(d.warnings.join(' ')).toMatch(/could not be checked/i);
    expect(d.confidence).toBe('low_confidence');
    // CT G2 L3: the EMPTY-PAGE guard stops it (page 1: 300 rows, page 2: empty), never the 50-page cap.
    expect(mockCalls.filter((c) => c.inIds)).toHaveLength(2);
  });

  it('CT G2 L3: the 50-page cap - pages that never run dry and never reach the count are unreadable after exactly 50 calls', async () => {
    mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => goodRow(i));
    mockPublished = published(100);
    mockCoverage = { ...coveredDaily(Array.from({ length: 100 }, (_, i) => i), 200), count: 1_000_000 };
    mockRowCap = 1; // one row per answer: every page is non-empty, the count is never reached
    const d = await getEngagementSignalsDashboardData(CO);
    expect(d.warnings.join(' ')).toMatch(/could not be checked/i);
    expect(d.confidence).toBe('low_confidence');
    expect(mockCalls.filter((c) => c.inIds)).toHaveLength(50);
  });

  it('CT G2 INFO: the per-row rule on its own - every post measured, but most rows unreliable: low_confidence', async () => {
    const incomplete = (i: number) => ({ ...goodRow(i), platform: '' });
    mockAnalyticsRows = [goodRow(0), goodRow(1), incomplete(0), incomplete(1), incomplete(1)];
    mockPublished = published(2);
    mockCoverage = covered([0, 1]);
    const d = await getEngagementSignalsDashboardData(CO);
    expect(d.warnings.join(' ')).not.toMatch(/no analytics yet|could not be checked/i); // the post rule is NOT what fires
    expect(d.warnings.join(' ')).toMatch(/excluded/i);
    expect(d.confidence).toBe('low_confidence');
  });

  it('F6: 10 measured posts (300 good rows) + 100 unmeasured posts is NOT high confidence (post-level ratio)', async () => {
    mockAnalyticsRows = Array.from({ length: 10 }, (_, i) => Array.from({ length: 30 }, () => goodRow(i))).flat();
    mockPublished = published(110);
    mockCoverage = covered(Array.from({ length: 10 }, (_, i) => i));
    const d = await getEngagementSignalsDashboardData(CO);
    expect(d.warnings.join(' ')).toMatch(/100 of 110 published posts have no analytics yet/);
    expect(d.confidence).toBe('low_confidence');
  });

  it('F6 CONTROL: 100 measured posts + 10 unmeasured stays high', async () => {
    mockAnalyticsRows = Array.from({ length: 100 }, (_, i) => goodRow(i));
    mockPublished = published(110);
    mockCoverage = covered(Array.from({ length: 100 }, (_, i) => i));
    const d = await getEngagementSignalsDashboardData(CO);
    expect(d.warnings.join(' ')).toMatch(/10 of 110 published posts have no analytics yet/);
    expect(d.confidence).toBe('high');
  });
});
