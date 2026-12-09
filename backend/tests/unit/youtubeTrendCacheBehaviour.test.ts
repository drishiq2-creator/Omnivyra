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
jest.mock('../../services/externalApi/userAccess', () => ({ getExternalApiSourcesForUser: jest.fn(async () => sources) }));
jest.mock('../../services/externalApi/execution', () => ({
  ...jest.requireActual('../../services/externalApi/execution'),
  executeWithAccountLoop: jest.fn(async (input: Row) => {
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
  store.clear(); providerCalls.length = 0; profile = { industry: 'saas' };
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
