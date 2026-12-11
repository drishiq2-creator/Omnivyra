/**
 * PL-241 (from G on HP-4 2c561a5e7): /api/super-admin/analytics-summary's "Measured posts" count.
 *   - the whole of content_analytics is read (keyset pages by id until an EMPTY page), so a PostgREST row cap can
 *     never undercount - whatever the server's max-rows is;
 *   - posts are DISTINCT scheduled_post_id values (several rows of one post are one post); a row without a
 *     scheduled_post_id is not a post (reported as rows_without_post, never counted as its own post);
 *   - an error OR a blank read (data not an array, e.g. postgrest's 204 { data: null, error: null }) on ANY page is
 *     UNREADABLE: 503 ANALYTICS_UNREADABLE, never a 200 with 0 or a partial count.
 * Mocked: a fake PostgREST builder over in-memory rows; nothing touches a database.
 */
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (handler: unknown) => handler }));
jest.mock('@/backend/services/superAdminSession', () => ({ getLegacySuperAdminSession: () => ({ ok: true }) }));
jest.mock('../../../backend/services/supabaseAuthService', () => ({ getSupabaseUserFromRequest: jest.fn() }));
jest.mock('../../../backend/services/rbacService', () => ({ isPlatformSuperAdmin: jest.fn() }));

type Row = Record<string, unknown> & { id: string };
type PageAnswer = { data: unknown; error: unknown } | undefined;
const mockDb: { rows: Row[]; cap: number; calls: Array<{ gt: string | null; limit: number | null }>; answerFor: (page: number) => PageAnswer } = {
  rows: [], cap: 1000, calls: [], answerFor: () => undefined,
};
jest.mock('../../../backend/db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      if (table !== 'content_analytics') throw new Error(`unexpected table ${table}`);
      const q = { gt: null as string | null, limit: null as number | null, ordered: false };
      const b: Record<string, unknown> = {
        select: () => b,
        order: (col: string, o?: { ascending?: boolean }) => { if (col === 'id' && o?.ascending !== false) q.ordered = true; return b; },
        gt: (col: string, v: string) => { if (col === 'id') q.gt = v; return b; },
        limit: (n: number) => { q.limit = n; return b; },
        range: (from: number, to: number) => { q.limit = to - from + 1; return b; },
        then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          const page = mockDb.calls.length;
          mockDb.calls.push({ gt: q.gt, limit: q.limit });
          const forced = mockDb.answerFor(page);
          if (forced) return Promise.resolve(forced).then(resolve, reject);
          // PostgREST semantics: rows in id order after the cursor, at most min(limit, server max-rows).
          const sorted = [...mockDb.rows].sort((a, b2) => (a.id < b2.id ? -1 : a.id > b2.id ? 1 : 0));
          const after = q.gt === null ? sorted : sorted.filter((r) => r.id > (q.gt as string));
          const n = Math.min(q.limit ?? Infinity, mockDb.cap);
          return Promise.resolve({ data: q.ordered ? after.slice(0, n) : sorted.slice(0, n), error: null }).then(resolve, reject);
        },
      };
      return b;
    },
  },
}));

import handler from '../../../pages/api/super-admin/analytics-summary';

function call(): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const res: any = { statusCode: 200 };
    res.status = (s: number) => { res.statusCode = s; return res; };
    res.json = (b: unknown) => { resolve({ status: res.statusCode, body: b }); return res; };
    res.setHeader = () => res;
    void (handler as any)({ method: 'GET', headers: {}, query: {}, url: '/api/super-admin/analytics-summary' }, res);
  });
}
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (n: number, post: string | null, extra: Record<string, unknown> = {}): Row =>
  ({ id: id(n), scheduled_post_id: post, platform: 'linkedin', likes: 1, comments: 0, shares: 0, saves: 0, retweets: 0, quotes: 0, reactions: 0, reach: 10, impressions: 0, engagement_rate: 0, ...extra });

beforeEach(() => { mockDb.rows = []; mockDb.cap = 1000; mockDb.calls = []; mockDb.answerFor = () => undefined; });

describe('PL-241: measured posts = DISTINCT posts over the WHOLE table', () => {
  it('a server row cap (max-rows 1000) does not undercount: 2500 rows of 2500 posts -> 2500', async () => {
    mockDb.rows = Array.from({ length: 2500 }, (_, i) => row(i + 1, `post-${i + 1}`));
    const r = await call();
    expect(r.status).toBe(200);
    expect(r.body.total_posts).toBe(2500);
    expect(r.body.platforms).toEqual([expect.objectContaining({ platform: 'linkedin', total_posts: 2500 })]);
  });
  it('a cap SMALLER than the page size (max-rows 300) still reads everything (paging ends on an EMPTY page)', async () => {
    mockDb.cap = 300;
    mockDb.rows = Array.from({ length: 1234 }, (_, i) => row(i + 1, `post-${i + 1}`));
    const r = await call();
    expect(r.body.total_posts).toBe(1234);
  });
  it('several rows of ONE post are one measured post (engagement summed per post)', async () => {
    mockDb.rows = [row(1, 'p1'), row(2, 'p1'), row(3, 'p1'), row(4, 'p2')];
    const r = await call();
    expect(r.body.total_posts).toBe(2);
    expect(r.body.total_engagement).toBe(4);
  });
  it('rows without scheduled_post_id are NOT posts: not counted, reported as rows_without_post', async () => {
    mockDb.rows = [row(1, 'p1'), row(2, null), row(3, null), row(4, '')];
    const r = await call();
    expect(r.status).toBe(200);
    expect(r.body.total_posts).toBe(1);
    expect(r.body.platforms[0].total_posts).toBe(1);
    expect(r.body.rows_without_post).toBe(3);
  });
  it('CONTROL: an empty table is a real, READ zero (200, 0 posts)', async () => {
    const r = await call();
    expect(r.status).toBe(200);
    expect(r.body.total_posts).toBe(0);
    expect(r.body.rows_without_post).toBe(0);
  });
});

describe('PL-241: an unreadable page is UNREADABLE, never 0 and never a partial count', () => {
  const UNREADABLE = { error: 'ANALYTICS_UNREADABLE' };
  it('an error on the first page -> 503 ANALYTICS_UNREADABLE', async () => {
    mockDb.rows = [row(1, 'p1')];
    mockDb.answerFor = (p) => (p === 0 ? { data: null, error: { message: 'boom' } } : undefined);
    const r = await call();
    expect(r.status).toBe(503);
    expect(r.body).toEqual(UNREADABLE);
  });
  it('a BLANK read (data null, error null) -> 503, never 0', async () => {
    mockDb.rows = [row(1, 'p1')];
    mockDb.answerFor = (p) => (p === 0 ? { data: null, error: null } : undefined);
    const r = await call();
    expect(r.status).toBe(503);
    expect(r.body).toEqual(UNREADABLE);
  });
  it('an error on a LATER page -> 503, never the partial count of the pages already read', async () => {
    mockDb.rows = Array.from({ length: 2500 }, (_, i) => row(i + 1, `post-${i + 1}`));
    mockDb.answerFor = (p) => (p === 1 ? { data: null, error: { message: 'timeout' } } : undefined);
    const r = await call();
    expect(r.status).toBe(503);
    expect(r.body).toEqual(UNREADABLE);
    expect(mockDb.calls.length).toBeGreaterThanOrEqual(2);
  });
});
