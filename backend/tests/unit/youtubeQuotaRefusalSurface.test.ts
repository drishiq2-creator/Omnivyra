/**
 * WP-YT-LEDGER, G on 991a56f19 N-c: a YouTube quota-ledger refusal (no request was made) is REPORTED as a refusal at
 * the admin surfaces and the poller, never as a generic failure (500) or as "no data":
 *   - GET /api/external-apis/[id]/test, POST /api/external-apis/test and GET /api/external-apis/[id]/validate answer
 *     429 { code: 'YOUTUBE_QUOTA_REFUSED', reason, kind, units } and record no failed health test; POST
 *     /api/external-apis/[id]/test-connection answers 429 with the service's YOUTUBE_QUOTA_REFUSED result;
 *   - ingestSignals says skipped_reason 'youtube_quota_refused:<reason>'.
 * UNIT: the external-API service, auth, cache and data layer are fakes; the routes and the ingestion module are real.
 */
export {};
import { YouTubeQuotaRefusedError } from '../../services/youtube/youtubeQuotaLedger';

const ROW = {
  id: 'src-yt', company_id: null, name: 'Trend Feed', category: 'video', is_whitelisted: true,
  base_url: 'https://www.googleapis.com/youtube/v3/search?part=snippet&q=growth', method: 'GET', auth_type: 'none',
  api_key_env_name: null, api_key_name: null, headers: {}, query_params: {}, is_active: true,
};
let refuse = true;
/** the ledger's refusal reason for the routes' service fakes (G nit: quota_unknown is 503) */
let refuseReason: 'quota' | 'quota_exhausted' | 'quota_unknown' = 'quota_exhausted';
const dbWrites: Array<{ table: string; op: 'insert' | 'update'; row: Record<string, unknown> }> = [];

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const b: any = {};
    b.select = () => b; b.eq = () => b;
    b.single = async () => ({ data: table === 'recommendation_jobs'
      ? { id: 'job-1', company_id: 'co-1', created_by_user_id: 'u', selected_api_ids: [], regions: ['US'], keyword: null, goal: null, use_company_profile: true, status: 'QUEUED' }
      : null, error: null });
    b.insert = async (row: Record<string, unknown>) => { dbWrites.push({ table, op: 'insert', row }); return { error: null }; };
    b.update = (row: Record<string, unknown>) => { dbWrites.push({ table, op: 'update', row }); return { eq: async () => ({ error: null }) }; };
    b.then = (r: (v: unknown) => unknown) => r({ data: [], error: null });
    return b;
  },
}));
jest.mock('../../services/recommendationConsolidator', () => ({ consolidateMultiRegionSignals: jest.fn(async () => undefined) }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: () => {
      const b: any = {};
      b.select = () => b; b.eq = () => b; b.or = () => b;
      b.single = async () => ({ data: { ...ROW }, error: null });
      b.maybeSingle = async () => ({ data: { ...ROW }, error: null });
      return b;
    },
  },
}));
jest.mock('../../services/externalApiService', () => {
  const exec = jest.requireActual('../../services/externalApi/execution');
  const { YouTubeQuotaRefusedError: E } = jest.requireActual('../../services/youtube/youtubeQuotaLedger');
  return {
    buildExternalApiRequest: exec.buildExternalApiRequest,
    validatePlatformConfig: jest.fn(() => ({ ok: true })),
    executeExternalApiRequest: jest.fn(async () => {
      if (refuse) throw new E(refuseReason, 'intelligence', 100);
      return { response: new Response('{"items":[]}', { status: 200, headers: { 'content-type': 'application/json' } }), latencyMs: 1 };
    }),
    validateExternalApiSource: jest.fn(async () => {
      if (refuse) throw new E('quota', 'intelligence', 100);
      return { freshness_score: 1, reliability_score: 1 };
    }),
    getExternalApiSourceById: jest.fn(async () => ({ ...ROW })),
    checkCompanyApiLimitsForPolling: jest.fn(async () => ({ allowed: true })),
    addSignalsGenerated: jest.fn(async () => undefined),
    INTELLIGENCE_POLLER_USER_ID: 'intelligence-polling',
    fetchSingleSourceWithQueryBuilder: jest.fn(async () => (refuse ? { results: [], quotaRefused: 'quota_unknown' } : { results: [] })),
    // G N-c-2: the recommendation job's and /api/trends/fetch's view of a refused YouTube source
    fetchExternalTrends: jest.fn(async () => ({
      results: refuse
        ? [{ source: { ...ROW }, payload: null, cache_hit: false, quota_refused: 'quota' }]
        : [{ source: { ...ROW }, payload: { items: [] }, cache_hit: false }],
      missing_env_placeholders: [], cache_stats: {}, rate_limited_sources: [], signal_confidence_summary: null,
    })),
    fetchTrendsFromApis: jest.fn(async (_c: unknown, _g: unknown, _k: unknown, opts: any) => {
      if (refuse) opts?.quotaRefusals?.push({ source_id: ROW.id, source_name: ROW.name, reason: 'quota' });
      return [];
    }),
  };
});
jest.mock('../../services/externalApiHealthService', () => ({ updateApiHealth: jest.fn(async () => null) }));
jest.mock('../../services/redisExternalApiCache', () => ({
  buildCacheKey: jest.fn(() => 'k'), getCacheStats: jest.fn(() => ({})),
  getCachedResponse: jest.fn(() => null), setCachedResponse: jest.fn(() => undefined),
}));
jest.mock('../../services/trendNormalizationService', () => ({ normalizeExternalTrends: jest.fn(() => []), normalizeTrends: jest.fn(() => []) }));
jest.mock('../../services/intelligenceSignalStore', () => ({ insertFromTrendApiResults: jest.fn(async () => ({ inserted: 0, skipped: 0, results: [] })) }));
jest.mock('../../services/companySignalDistributionService', () => ({ distributeSignalsToCompanies: jest.fn(async () => ({ inserted: 0 })) }));
jest.mock('../../services/userContextService', () => ({
  resolveUserContext: jest.fn(async () => ({ userId: 'u', role: 'user', companyIds: [], defaultCompanyId: '', authenticated: true })),
}));
jest.mock('../../services/superAdminSession', () => ({ getLegacySuperAdminSession: jest.fn(() => ({ userId: 'legacy-admin' })) }));
jest.mock('../../services/supabaseAuthService', () => ({ getSupabaseUserFromRequest: jest.fn(async () => ({ user: null, error: 'x' })) }));
jest.mock('../../middleware/withRBAC', () => ({ withRBAC: (h: any) => h }));
jest.mock('../../../lib/auth/rateLimit', () => ({ checkRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock('../../services/apiConnectionTestService', () => ({
  PLATFORM_SOURCE_SUPER_ADMIN_ONLY: 'PLATFORM_SOURCE_SUPER_ADMIN_ONLY',
  testApiConnection: jest.fn(async () => (refuse
    ? {
      success: false, status: 0, message: 'YOUTUBE_QUOTA_REFUSED:quota: 100 unit(s) of intelligence not admitted for this attempt', latency_ms: 0, code: 'YOUTUBE_QUOTA_REFUSED',
      refusal: { status: 429, body: { error: 'YouTube quota refused for this attempt', code: 'YOUTUBE_QUOTA_REFUSED', reason: 'quota', kind: 'intelligence', units: 100, earlier_attempts_may_have_reached_youtube: false } },
    }
    : { success: true, status: 200, message: 'OK', latency_ms: 1 })),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

function mockRes() {
  const res: any = { statusCode: 0, body: undefined, headers: {} as Record<string, string> };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  return res;
}

beforeEach(() => {
  refuse = true; refuseReason = 'quota_exhausted'; dbWrites.length = 0;
  (require('../../services/externalApiHealthService').updateApiHealth as jest.Mock).mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const REFUSED = (reason: string) => expect.objectContaining({
  code: 'YOUTUBE_QUOTA_REFUSED', reason, kind: 'intelligence', units: 100,
  error: expect.stringMatching(/for this attempt/), earlier_attempts_may_have_reached_youtube: false,
});

describe('admin routes answer a typed refusal (429), not a 500, and record no failed test', () => {
  it('CRITICAL GET /api/external-apis/[id]/test', async () => {
    const handler = require('../../../pages/api/external-apis/[id]/test').default;
    const res = mockRes();
    await handler({ method: 'GET', query: { id: ROW.id, scope: 'platform' }, headers: {}, body: {} }, res);
    expect({ status: res.statusCode, body: res.body }).toEqual({ status: 429, body: REFUSED('quota_exhausted') });
    expect(require('../../services/externalApiHealthService').updateApiHealth).not.toHaveBeenCalled();
  });
  it('CRITICAL POST /api/external-apis/test (ad hoc)', async () => {
    const handler = require('../../../pages/api/external-apis/test').default;
    const res = mockRes();
    await handler({ method: 'POST', query: { scope: 'platform' }, headers: {}, body: { name: ROW.name, base_url: ROW.base_url, method: 'GET', auth_type: 'none' } }, res);
    expect({ status: res.statusCode, body: res.body }).toEqual({ status: 429, body: REFUSED('quota_exhausted') });
  });
  it('CRITICAL GET /api/external-apis/[id]/validate', async () => {
    const handler = require('../../../pages/api/external-apis/[id]/validate').default;
    const res = mockRes();
    await handler({ method: 'GET', query: { id: ROW.id }, headers: {}, body: {} }, res);
    expect({ status: res.statusCode, body: res.body }).toEqual({ status: 429, body: REFUSED('quota') });
  });
  it('CRITICAL POST /api/external-apis/[id]/test-connection: the service result YOUTUBE_QUOTA_REFUSED is a 429', async () => {
    const handler = require('../../../pages/api/external-apis/[id]/test-connection').default;
    const res = mockRes();
    await handler({ method: 'POST', query: { id: ROW.id, scope: 'platform' }, headers: {}, body: {} }, res);
    // G N-c-1: the same typed body as the other three routes (reason / kind / units), not the service's result shape
    expect({ status: res.statusCode, body: res.body }).toEqual({ status: 429, body: REFUSED('quota') });
  });
  it('CRITICAL (G nit): quota_unknown (the ledger is unreadable) is 503, not 429; code/reason unchanged', async () => {
    refuseReason = 'quota_unknown';
    const handler = require('../../../pages/api/external-apis/[id]/test').default;
    const res = mockRes();
    await handler({ method: 'GET', query: { id: ROW.id, scope: 'platform' }, headers: {}, body: {} }, res);
    expect({ status: res.statusCode, body: res.body }).toEqual({ status: 503, body: REFUSED('quota_unknown') });
  });
  it('CONTROL: an admitted connection test is still 200', async () => {
    refuse = false;
    const handler = require('../../../pages/api/external-apis/[id]/test-connection').default;
    const res = mockRes();
    await handler({ method: 'POST', query: { id: ROW.id, scope: 'platform' }, headers: {}, body: {} }, res);
    expect(res.statusCode).toBe(200);
  });
  it('CONTROL: an admitted validation is still 200', async () => {
    refuse = false;
    const handler = require('../../../pages/api/external-apis/[id]/validate').default;
    const res = mockRes();
    await handler({ method: 'GET', query: { id: ROW.id }, headers: {}, body: {} }, res);
    expect(res.statusCode).toBe(200);
  });
});

describe('the poller says "quota refused", not "no data"', () => {
  it('CRITICAL ingestSignals: skipped_reason youtube_quota_refused:<reason>', async () => {
    const { ingestSignals } = require('../../services/intelligenceIngestionModule');
    expect(await ingestSignals(ROW.id, null)).toEqual({ signals_inserted: 0, signals_skipped: 0, skipped_reason: 'youtube_quota_refused:quota_unknown' });
  });
  it('CONTROL: an empty, admitted fetch has no skipped_reason', async () => {
    refuse = false;
    const { ingestSignals } = require('../../services/intelligenceIngestionModule');
    expect(await ingestSignals(ROW.id, null)).toEqual({ signals_inserted: 0, signals_skipped: 0 });
  });
});

it('the error class is the one the routes recognise (sanity)', () => {
  expect(new YouTubeQuotaRefusedError('quota', 'intelligence', 1).code).toBe('YOUTUBE_QUOTA_REFUSED');
});

describe('G N-c-2: the recommendation path and /api/trends/fetch never call a refusal FAILED / "no data"', () => {
  it('CRITICAL executeRecommendationJob: a refused source writes NO FAILED raw signal (and is logged as a refusal)', async () => {
    const warn = console.warn as unknown as jest.Mock;
    const { executeRecommendationJob } = require('../../services/recommendationExecutionService');
    await executeRecommendationJob('job-1');
    const signals = dbWrites.filter((w) => w.table === 'recommendation_raw_signals');
    expect(signals.filter((w) => w.row.status === 'FAILED')).toEqual([]);
    expect(warn.mock.calls.some((c) => c[0] === 'RECOMMENDATION_SOURCE_QUOTA_REFUSED')).toBe(true);
  });
  it('CONTROL: an admitted source still writes its SUCCESS raw signal', async () => {
    refuse = false;
    const { executeRecommendationJob } = require('../../services/recommendationExecutionService');
    await executeRecommendationJob('job-1');
    expect(dbWrites.filter((w) => w.table === 'recommendation_raw_signals').map((w) => w.row.status)).toEqual(['SUCCESS']);
  });
  it('CRITICAL GET /api/trends/fetch: the response names the refused sources (quota_refused)', async () => {
    const ctx = require('../../services/userContextService');
    (ctx.resolveUserContext as jest.Mock).mockResolvedValueOnce({ userId: 'u', role: 'user', companyIds: ['co-1'], defaultCompanyId: 'co-1', authenticated: true });
    const handler = require('../../../pages/api/trends/fetch').default;
    const res = mockRes();
    await handler({ method: 'GET', query: {}, headers: {}, body: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.quota_refused).toEqual([{ source_id: ROW.id, source_name: ROW.name, reason: 'quota' }]);
  });
});
