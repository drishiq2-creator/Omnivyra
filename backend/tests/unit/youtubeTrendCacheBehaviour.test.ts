/**
 * WP-YT-LEDGER, G on 302ba0790: the trend result cache, by BEHAVIOUR (replaces the source pin on the two cache writes).
 *   - the owner's 6 h rule: a YouTube Data API source's result is cached for >= 6 h; any other source keeps its TTL;
 *   - N3: the key is per COMPANY (two users of one company share one result) and includes a hash of the RESOLVED
 *     request (runtime overrides / profile values, geo, category), so a different request never reads another answer;
 *   - N4: a cache hit made no provider request, so it records NO fresh success / health, says cache_hit, and carries
 *     the time the payload was fetched (detected_at).
 * Real fetchTrendsFromApis / fetchExternalTrends; the cache, the provider loop, sources and health are fixtures.
 */
type Row = Record<string, any>;
const store = new Map<string, { value: unknown; ttlMs: number }>();
const providerCalls: Array<{ source: string; url: string }> = [];

jest.mock('../../services/redisExternalApiCache', () => ({
  getCachedResponse: jest.fn(async (key: string) => (store.has(key) ? store.get(key)!.value : null)),
  setCachedResponse: jest.fn(async (key: string, value: unknown, ttlMs: number) => { store.set(key, { value, ttlMs }); }),
  buildCacheKey: (i: Row) => `${i.apiId}::${i.geo || 'any'}::${i.category || 'any'}::${i.userId || 'global'}`,
  getCacheStats: () => ({}),
  clearLastRateLimitedSources: () => undefined,
  getLastRateLimitedSources: () => [],
}));
jest.mock('../../services/externalApiHealthService', () => ({ updateApiHealth: jest.fn(async () => ({ health_score: 1 })) }));
jest.mock('../../services/intelligenceSignalStore', () => ({ insertFromTrendApiResults: jest.fn(async () => ({ inserted: 0, skipped: 0, results: [] })) }));
jest.mock('../../services/omnivyraClientV1', () => ({ isOmnivyraEnabled: () => false, getTrendRanking: jest.fn(), getTrendRelevance: jest.fn() }));
jest.mock('../../services/providerAccountService', () => ({ resolveAllAccountsForRequest: jest.fn(async () => []) }));
jest.mock('../../services/externalApi/dbHelpers', () => ({ getHealthForSource: jest.fn(async () => null) }));
jest.mock('../../services/externalApi/usageLogging', () => ({
  buildUsageUserId: (u: string | null, c: string | null) => `${c ?? 'none'}:${u ?? 'anon'}`,
  logExternalApiUsage: jest.fn(async () => undefined),
}));
let profile: Row = { industry: 'saas' };
jest.mock('../../services/externalApi/internalHelpers', () => ({
  ...jest.requireActual('../../services/externalApi/internalHelpers'),
  buildProfileRuntimeValues: jest.fn(async () => profile),
}));
let sources: Row[] = [];
/** G on 991a56f19 B1: per-user merged sources (mergeSourceWithAccess applies query_params_override etc.). */
let sourcesByUser: Record<string, Row[]> | null = null;
jest.mock('../../services/externalApi/userAccess', () => ({
  getExternalApiSourcesForUser: jest.fn(async (_c: string, userId: string | null) => (sourcesByUser && userId && sourcesByUser[userId]) || sources),
  getExternalApiSourceById: jest.fn(async (id: string) => sources.find((s) => s.id === id) ?? null),
}));
jest.mock('../../services/intelligenceQueryBuilder', () => ({
  expand: jest.fn(async () => ({ runtimeValues: {}, queryParams: {}, queryHash: 'h' })),
}));
/** G on 991a56f19 N-c: the account loop's ledger refusal (no request was made). */
let loopRefusal: string | null = null;
jest.mock('../../services/externalApi/execution', () => ({
  ...jest.requireActual('../../services/externalApi/execution'),
  executeWithAccountLoop: jest.fn(async (input: Row) => {
    if (loopRefusal) {
      return { success: false, payload: null, accountId: null, exhausted: false, clientError: false, missingEnv: [], health: null, healthScore: null, quotaRefused: loopRefusal };
    }
    const built = input.buildRequestFn(null, null);
    providerCalls.push({ source: input.source.name, url: built.details?.url ?? '' });
    return { success: true, payload: { items: [{ topic: 'growth' }] }, accountId: null, exhausted: false, clientError: false, missingEnv: [], health: null, healthScore: 1 };
  }),
}));

import { fetchTrendsFromApis, fetchExternalTrends } from '../../services/externalApi/trendFetching';

const YT_SOURCE = { id: 'yt-1', name: 'YouTube Search', base_url: 'https://www.googleapis.com/youtube/v3/search?part=snippet&q={{industry}}', method: 'GET', is_active: true };
const NEWS_SOURCE = { id: 'news-1', name: 'News', base_url: 'https://api.example.com/trends?q={{industry}}', method: 'GET', is_active: true };
const SIX_HOURS = 6 * 3600 * 1000;

beforeEach(() => {
  store.clear(); providerCalls.length = 0; profile = { industry: 'saas' }; sourcesByUser = null; loopRefusal = null;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (require('../../services/externalApiHealthService').updateApiHealth as jest.Mock).mockClear();
});
afterEach(() => jest.restoreAllMocks());

describe('owner 6 h rule, by behaviour (both cache writes)', () => {
  it.each([['fetchTrendsFromApis', () => fetchTrendsFromApis('co-1', 'US', 'tech', { userId: 'u-1' })],
           ['fetchExternalTrends', () => fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' })]] as const)(
    'CRITICAL %s: the YouTube source is cached for >= 6 h; the other source keeps its default TTL', async (_n, run) => {
      sources = [YT_SOURCE, NEWS_SOURCE];
      await run();
      const ttls = [...store.entries()].map(([k, v]) => [k.split('::')[0], v.ttlMs]);
      expect(ttls.find(([id]) => id === 'yt-1')![1]).toBeGreaterThanOrEqual(SIX_HOURS);
      expect(ttls.find(([id]) => id === 'news-1')![1]).toBeLessThan(SIX_HOURS);
    });
});

describe('N3: the cache key is per company and per resolved request', () => {
  it('CRITICAL: two users of ONE company share the cached result (one provider call)', async () => {
    sources = [YT_SOURCE];
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-2' });
    expect(providerCalls).toHaveLength(1);
  });
  it('CRITICAL: a different company never reads another company’s result', async () => {
    sources = [YT_SOURCE];
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    await fetchExternalTrends('co-2', 'US', 'tech', { userId: 'u-1' });
    expect(providerCalls).toHaveLength(2);
  });
  it('CRITICAL: different runtime overrides (a different resolved request) are a different key', async () => {
    sources = [YT_SOURCE];
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1', runtimeOverrides: { industry: 'saas' } });
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1', runtimeOverrides: { industry: 'fintech' } });
    expect(providerCalls).toHaveLength(2);
  });
  it('CRITICAL: changed company-profile values are a different key (fetchTrendsFromApis)', async () => {
    sources = [YT_SOURCE];
    await fetchTrendsFromApis('co-1', 'US', 'tech', { userId: 'u-1' });
    profile = { industry: 'fintech' };
    await fetchTrendsFromApis('co-1', 'US', 'tech', { userId: 'u-1' });
    expect(providerCalls).toHaveLength(2);
  });
});

describe('N4: a cache hit is not a fresh provider success', () => {
  it('CRITICAL: hit -> no health update, cache_hit true, detected_at = the time the payload was fetched', async () => {
    sources = [YT_SOURCE];
    const first = await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    expect(first.results[0]).toMatchObject({ cache_hit: false });
    const { updateApiHealth } = require('../../services/externalApiHealthService');
    (updateApiHealth as jest.Mock).mockClear();
    const envelope = [...store.values()][0].value as Row;
    const second = await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-2' });
    expect(second.results[0]).toMatchObject({ cache_hit: true, detected_at: envelope.created_at, health_score: null });
    expect(updateApiHealth).not.toHaveBeenCalled();
  });
  it('fetchTrendsFromApis passes the cached fetch time on to the signal store (detected_at per result)', async () => {
    sources = [YT_SOURCE];
    await fetchTrendsFromApis('co-1', 'US', 'tech', { userId: 'u-1' });
    const { insertFromTrendApiResults } = require('../../services/intelligenceSignalStore');
    (insertFromTrendApiResults as jest.Mock).mockClear();
    await fetchTrendsFromApis('co-1', 'US', 'tech', { userId: 'u-2' });
    const created = ([...store.values()][0].value as Row).created_at;
    expect((insertFromTrendApiResults as jest.Mock).mock.calls[0][0][0]).toMatchObject({ cache_hit: true, detected_at: created });
  });
});

describe('G on 991a56f19 B1: the key hashes the EFFECTIVE request (per-user overrides, admin edits)', () => {
  it('CRITICAL: two users whose query_params_override differ get DIFFERENT keys (each user’s own request is made)', async () => {
    sourcesByUser = {
      'u-1': [{ ...YT_SOURCE, query_params: { regionCode: 'US' } }],
      'u-2': [{ ...YT_SOURCE, query_params: { regionCode: 'IN' } }],
    };
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-2' });
    expect(providerCalls).toHaveLength(2);
  });
  it('CRITICAL: different headers_override shape a different request -> different key', async () => {
    sourcesByUser = {
      'u-1': [{ ...YT_SOURCE, headers: { 'X-Locale': 'en' } }],
      'u-2': [{ ...YT_SOURCE, headers: { 'X-Locale': 'hi' } }],
    };
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-2' });
    expect(providerCalls).toHaveLength(2);
  });
  it('CRITICAL: an admin edit to the source (query_params) is honoured at once, not after 6 h', async () => {
    sources = [{ ...YT_SOURCE, query_params: { maxResults: '10' } }];
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    sources = [{ ...YT_SOURCE, query_params: { maxResults: '25' } }];
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    expect(providerCalls).toHaveLength(2);
  });
  it('CONTROL: two users with the SAME effective request still share one result', async () => {
    sourcesByUser = { 'u-1': [{ ...YT_SOURCE, query_params: { regionCode: 'US' } }], 'u-2': [{ ...YT_SOURCE, query_params: { regionCode: 'US' } }] };
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-2' });
    expect(providerCalls).toHaveLength(1);
  });
  it('CRITICAL (G B1-b): a REALLY injected secret never appears in the key (the hash is over the MASKED request)', async () => {
    const saved = process.env.YT_TEST_KEY;
    process.env.YT_TEST_KEY = 'SECRET-KEY-VALUE-123';
    try {
      // {{YT_TEST_KEY}} matches the placeholder syntax and is the source's own key name, so the value IS injected.
      sources = [{ ...YT_SOURCE, auth_type: 'query', api_key_env_name: 'YT_TEST_KEY', query_params: { key: '{{YT_TEST_KEY}}' } }];
      await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
      expect(providerCalls[0].url).toContain('SECRET-KEY-VALUE-123'); // proves the injection happened
      expect(store.size).toBe(1);
      expect([...store.keys()].join('|')).not.toContain('SECRET-KEY-VALUE-123'); // cannot fail by construction (a hash)
      // G on 13af313b0 NB-2: what goes INTO the hash. This CAN go red: hashing the resolved request would put the
      // secret here (proven by a manual mutation, see the commit message).
      const { trendCacheKeyMaterial } = require('../../services/externalApi/trendFetching');
      const material: string = trendCacheKeyMaterial({ source: sources[0], companyId: 'co-1', usageUserId: 'co-1:u-1', geo: 'US', category: 'tech', runtimeValues: profile });
      expect(material).toContain('{{YT_TEST_KEY}}');
      expect(material).not.toContain('SECRET-KEY-VALUE-123');
    } finally {
      if (saved === undefined) delete process.env.YT_TEST_KEY; else process.env.YT_TEST_KEY = saved;
    }
  });
  it('CRITICAL (G B1-a): overrides naming DIFFERENT env placeholders (both mask to ****) are different keys', async () => {
    const saved = { a: process.env.SERPAPI_API_KEY, b: process.env.SERP_API_KEY };
    process.env.SERPAPI_API_KEY = 'fake-value-a';
    process.env.SERP_API_KEY = 'fake-value-b';
    try {
      sourcesByUser = {
        'u-1': [{ ...YT_SOURCE, query_params: { key: '{{SERPAPI_API_KEY}}' } }],
        'u-2': [{ ...YT_SOURCE, query_params: { key: '{{SERP_API_KEY}}' } }],
      };
      await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
      await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-2' });
      expect(providerCalls.map((c) => c.url.includes('fake-value-a') || c.url.includes('fake-value-b'))).toEqual([true, true]);
      expect(providerCalls).toHaveLength(2);
      expect([...store.keys()].join('|')).not.toMatch(/fake-value/);
    } finally {
      for (const [k, v] of [['SERPAPI_API_KEY', saved.a], ['SERP_API_KEY', saved.b]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});

describe('G on 991a56f19 N-c: a quota refusal is reported as "quota refused", never as "no data"', () => {
  it('CRITICAL fetchExternalTrends: the refused source is a result with quota_refused (payload null), nothing cached', async () => {
    sources = [YT_SOURCE];
    loopRefusal = 'quota_exhausted';
    const out = await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    expect(out.results).toEqual([expect.objectContaining({ payload: null, cache_hit: false, quota_refused: 'quota_exhausted' })]);
    expect(out.results[0].source.id).toBe('yt-1');
    expect(store.size).toBe(0);
  });
  it('CRITICAL fetchTrendsFromApis: the caller learns which source was refused and why', async () => {
    sources = [YT_SOURCE, NEWS_SOURCE];
    const { executeWithAccountLoop } = require('../../services/externalApi/execution');
    (executeWithAccountLoop as jest.Mock).mockImplementationOnce(async () => ({
      success: false, payload: null, accountId: null, exhausted: false, clientError: false, missingEnv: [], health: null, healthScore: null, quotaRefused: 'quota',
    }));
    const quotaRefusals: Array<{ source_id: string; source_name: string; reason: string }> = [];
    await fetchTrendsFromApis('co-1', 'US', 'tech', { userId: 'u-1', quotaRefusals });
    expect(quotaRefusals).toEqual([expect.objectContaining({ source_id: 'yt-1', reason: 'quota' })]);
  });
  it('CRITICAL fetchSingleSourceWithQueryBuilder: no results AND quotaRefused (the poller can tell refused from empty)', async () => {
    sources = [YT_SOURCE];
    loopRefusal = 'quota_unknown';
    const { fetchSingleSourceWithQueryBuilder } = require('../../services/externalApi/singleSourceFetcher');
    const out = await fetchSingleSourceWithQueryBuilder('yt-1', 'co-1');
    expect(out).toMatchObject({ results: [], quotaRefused: 'quota_unknown' });
  });
  it('CONTROL: an admitted source reports no refusal', async () => {
    sources = [YT_SOURCE];
    const quotaRefusals: unknown[] = [];
    const out = await fetchExternalTrends('co-1', 'US', 'tech', { userId: 'u-1' });
    await fetchTrendsFromApis('co-1', 'US', 'tech', { userId: 'u-9', quotaRefusals } as never);
    expect(out.results[0].quota_refused).toBeUndefined();
    expect(quotaRefusals).toEqual([]);
  });
});
