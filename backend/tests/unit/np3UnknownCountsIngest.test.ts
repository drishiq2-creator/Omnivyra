/**
 * NP-3 G follow-up F1 (G on 3b6806dca..a05ace5f1, CT 2026-12-11): an UNKNOWN count stays unknown on the live
 * scheduled path, at every layer, so it can never overwrite a count another writer knows.
 *
 * Before this fix the merge RPC already kept a stored count when the key was absent (realschema
 * np3_merge_engagement_message "counts: absent or JSON null = unknown (kept)"), but the scheduled path turned
 * "the platform gave no number" into 0 twice BEFORE the merge:
 *   - the per-platform comment normalisers in engagementIngestionService (`typeof x === 'number' ? x : 0`, and a
 *     hard-coded 0 for X / Twitter);
 *   - syncToUnifiedEngagement (`like_count: r.like_count ?? 0`).
 * A stored 37 therefore became 0 on the next scheduled poll. These tests drive the REAL ingestComments with each
 * platform's raw shape (count missing / count present / explicit 0) and read what reaches the writer.
 * The writer end (null -> key not sent -> stored value kept) is pinned in np3EngagementWriter.test.ts and, against
 * the real function, in the realschema suite.
 */
export {};

jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));

const mockSyncFromPostComments = jest.fn();
const mockAdapterFetch = jest.fn();
let platform = 'facebook';

function fakeTable(table: string): any {
  if (table === 'post_comments') {
    return {
      upsert: async (rows: Record<string, unknown>[]) => ({ data: rows, error: null }),
      select: () => ({ eq: () => ({ in: async () => ({ data: [], error: null }) }) }),
    };
  }
  if (table === 'user_company_roles') {
    return { select: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }) }) };
  }
  if (table === 'social_accounts') {
    return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { company_id: 'co-1' }, error: null }) }) }) };
  }
  throw new Error(`unexpected table in ingestion path: ${table}`);
}

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => fakeTable(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => fakeTable(t) } }));
jest.mock('../../services/campaignAccessService', () => ({ resolveCampaignCompanyId: async () => 'co-1' }));
jest.mock('../../services/engagementNormalizationService', () => ({
  syncFromPostComments: (...a: any[]) => mockSyncFromPostComments(...a),
}));
jest.mock('../../auth/tokenStore', () => ({
  getToken: async () => ({ access_token: 'tok', refresh_token: 'r', is_active: true }),
  isTokenExpiringSoon: () => false,
  markSocialAccountNeedsReauth: jest.fn(),
}));
jest.mock('../../auth/tokenRefresh', () => ({ refreshPlatformToken: jest.fn() }));
jest.mock('../../db/queries', () => ({
  getScheduledPost: async () => ({
    id: 'p1', platform, platform_post_id: 't1', social_account_id: 'acct-1', campaign_id: 'camp-1', user_id: 'user-1',
  }),
}));
jest.mock('../../services/platformAdapters', () => ({
  getPlatformAdapter: () => ({ fetchComments: (...a: any[]) => mockAdapterFetch(...a) }),
}));
jest.mock('../../services/platformRegistryService', () => ({ getPlatformCategory: () => 'social' }));
jest.mock('../../services/engagementEvaluationService', () => ({ evaluatePostEngagement: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/creator/strategyAnalyticsRuntime', () => ({ recordCommentStrategyEvents: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/systemHealthMetricsService', () => ({ recordMetric: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../queue/bullmqClient', () => ({ getConversationMemoryRebuildQueue: () => null }));
jest.mock('../../middleware/queueBackpressure', () => ({ safeEnqueue: jest.fn().mockResolvedValue(undefined) }));

let ingestComments: typeof import('../../services/engagementIngestionService').ingestComments;
beforeAll(async () => {
  ({ ingestComments } = await import('../../services/engagementIngestionService'));
});

beforeEach(() => {
  mockSyncFromPostComments.mockReset().mockResolvedValue({ synced: 1, errors: 0 });
  mockAdapterFetch.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

type Counts = { like: number | undefined; reply: number | undefined };

/** Each platform's raw comment, with the provider's own count fields set or left out. */
const RAW: Record<string, (c: Counts) => unknown> = {
  facebook: (c) => ({ data: [{ id: 'c1', message: 'hi', from: { id: 'u1', name: 'U' }, created_time: '2026-12-10T08:00:00+0000',
    ...(c.like !== undefined ? { like_count: c.like } : {}), ...(c.reply !== undefined ? { comment_count: c.reply } : {}) }] }),
  instagram: (c) => ({ data: [{ id: 'c1', text: 'hi', username: 'u1', timestamp: '2026-12-10T08:00:00+0000',
    ...(c.like !== undefined ? { like_count: c.like } : {}), ...(c.reply !== undefined ? { reply_count: c.reply } : {}) }] }),
  youtube: (c) => ({ items: [{ id: 'c1', snippet: { topLevelComment: { id: 'c1', snippet: { textDisplay: 'hi', authorDisplayName: 'U',
    publishedAt: '2026-12-10T08:00:00Z', ...(c.like !== undefined ? { likeCount: c.like } : {}) } },
    ...(c.reply !== undefined ? { totalReplyCount: c.reply } : {}) } }] }),
  linkedin: (c) => ({ elements: [{ id: 'c1', $URN: 'urn:li:comment:c1', message: { text: 'hi' }, actor: 'urn:li:person:u1',
    created: { time: 1765353600000 },
    ...(c.like !== undefined ? { likesSummary: { totalLikes: c.like } } : {}),
    ...(c.reply !== undefined ? { commentsSummary: { totalFirstLevelComments: c.reply } } : {}) }] }),
  x: (c) => ({ data: [{ id: 'c1', text: 'hi', author_id: 'u1', created_at: '2026-12-10T08:00:00Z',
    ...(c.like !== undefined || c.reply !== undefined
      ? { public_metrics: { ...(c.like !== undefined ? { like_count: c.like } : {}), ...(c.reply !== undefined ? { reply_count: c.reply } : {}) } }
      : {}) }] }),
};

async function countsReachingTheWriter(p: string, c: Counts) {
  platform = p;
  mockAdapterFetch.mockResolvedValue(RAW[p](c));
  await ingestComments('p1');
  await new Promise((r) => setImmediate(r)); // the unified sync is fire-and-forget
  const call = mockSyncFromPostComments.mock.calls[0];
  if (!call) throw new Error(`scenario guard: ${p} produced no row for the writer`);
  const rows = call[0] as Array<{ like_count?: unknown; reply_count?: unknown }>;
  expect(rows).toHaveLength(1);
  return { like_count: rows[0].like_count, reply_count: rows[0].reply_count };
}

describe('F1: the scheduled path hands the writer null for a count the platform did not give', () => {
  for (const p of Object.keys(RAW)) {
    it(`${p}: no count in the provider answer -> null (never 0)`, async () => {
      expect(await countsReachingTheWriter(p, { like: undefined, reply: undefined })).toEqual({ like_count: null, reply_count: null });
    });
    it(`${p}: a count the provider gave is passed through, an explicit 0 included`, async () => {
      expect(await countsReachingTheWriter(p, { like: 37, reply: 0 })).toEqual({ like_count: 37, reply_count: 0 });
    });
  }
});

describe('knownCount: the one rule for "did the platform give a number"', () => {
  it('a non-negative integer (or its digit string) is known; anything else is unknown (null)', () => {
    const { knownCount } = jest.requireActual('../../services/engagement/knownCount');
    expect([37, 0, '12'].map(knownCount)).toEqual([37, 0, 12]);
    expect([undefined, null, '', 'abc', -1, 1.5, NaN, Infinity, {}, []].map(knownCount)).toEqual(Array(10).fill(null));
  });
});
