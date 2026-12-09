/**
 * WP-YT-LEDGER guard on the external-API fetch path (G v2.3 R1-residual, item 5): a DB-configured source whose
 * base_url is a YouTube Data API URL and whose NAME does not mention YouTube is metered on EVERY attempt (Google
 * charges retries), refused when the ledger says no (never sent), and fails closed when the ledger is unreadable.
 * UNIT: safeFetch and Redis are fakes (fixtures only; the Lua itself is covered by youtubeQuotaLedger.test.ts).
 */
type Row = Record<string, any>;
const sent: string[] = [];
let responses: Array<{ status: number; body: string }> = [];
const evals: Array<{ units: number }> = [];
let evalResult: number | 'throw' = 1;
const sets: string[] = [];

jest.mock('../../../lib/security/safeFetch', () => ({
  safeFetch: jest.fn(async (url: string) => {
    sent.push(url);
    const r = responses.shift() ?? { status: 200, body: '{"items":[]}' };
    return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
  }),
}));
jest.mock('../../queue/bullmqClient', () => ({
  getSharedRedisClient: () => ({
    eval: async (_script: string, _n: number, ..._rest: string[]) => {
      const units = Number(_rest[4]);
      if (evalResult === 'throw') throw new Error('redis down');
      evals.push({ units });
      return evalResult;
    },
    set: async (key: string) => { sets.push(key); return 'OK'; },
  }),
}));
jest.mock('../../services/usageEnforcementService', () => ({ checkUsageBeforeExecution: jest.fn(async () => ({ allowed: true })) }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/usageMeterService', () => ({ incrementUsageMeter: jest.fn(async () => undefined) }));
jest.mock('../../services/externalApiHealthService', () => ({ updateApiHealth: jest.fn(async () => undefined) }));
let mockSourceRow: Row | null = null;
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      const b: any = {
        insert: async () => ({ error: null }), select: () => b, eq: () => b, or: () => b, update: () => b,
        maybeSingle: async () => ({ data: null, error: null }),
        // G replacement of the source pin: the connection test reads its source row with .single().
        single: async () => (table === 'external_api_sources' && mockSourceRow ? { data: mockSourceRow, error: null } : { data: null, error: { message: 'nf' } }),
      };
      return b;
    },
  },
}));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: () => ({ insert: async () => ({ error: null }), update: () => ({ eq: async () => ({ error: null }) }) }) }));

jest.mock('../../services/externalApi/usageLogging', () => ({ logExternalApiUsage: jest.fn(async () => undefined) }));
import { executeExternalApiRequest, executeWithAccountLoop } from '../../services/externalApi/execution';
import { YouTubeQuotaRefusedError } from '../../services/youtube/youtubeQuotaLedger';

const YT = 'https://www.googleapis.com/youtube/v3/search?part=snippet&q=growth&key=K';
const source = (base_url: string) => ({ id: 'src-1', company_id: 'co-1', name: 'Trend Feed', base_url } as unknown as Row);
const run = (url: string, retryCount = 2) => executeExternalApiRequest({
  source: source(url) as never,
  request: { url, method: 'GET', headers: {} } as never,
  retryCount,
  timeoutMs: 1000,
});

beforeEach(() => { sent.length = 0; responses = []; evals.length = 0; sets.length = 0; evalResult = 1; jest.useRealTimers(); });

describe('external-API YouTube guard (name-agnostic, per attempt)', () => {
  it('CRITICAL: a source NOT named YouTube with a youtube/v3 base_url is metered; 429 then 200 debits TWICE (100 units each)', async () => {
    responses = [{ status: 429, body: '{}' }, { status: 200, body: '{"items":[]}' }];
    const r = await run(YT);
    expect('response' in r && r.response.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(evals).toEqual([{ units: 100 }, { units: 100 }]);
  });

  it('CRITICAL: a refused debit (over the intelligence sub-cap) sends NOTHING and is not retried', async () => {
    evalResult = 0;
    const err = await run(YT).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(YouTubeQuotaRefusedError);
    expect(err.reason).toBe('quota');
    expect(sent).toHaveLength(0);
    expect(evals).toHaveLength(1);
  });

  it('CRITICAL: the ledger unreadable (Redis down) fails CLOSED: quota_unknown, nothing sent', async () => {
    evalResult = 'throw';
    const err = await run(YT).then(() => null, (e) => e);
    expect(err?.reason).toBe('quota_unknown');
    expect(sent).toHaveLength(0);
  });

  it('a day already marked exhausted refuses with quota_exhausted', async () => {
    evalResult = -1;
    const err = await run(YT).then(() => null, (e) => e);
    expect(err?.reason).toBe('quota_exhausted');
    expect(sent).toHaveLength(0);
  });

  it('Google answering quotaExceeded marks the Pacific day exhausted', async () => {
    responses = [{ status: 403, body: '{"error":{"errors":[{"reason":"quotaExceeded"}]}}' }];
    await run(YT, 0);
    expect(sets.some((k) => /^yt:q:\{\d{4}-\d{2}-\d{2}\}:exhausted$/.test(k))).toBe(true);
  });

  it('CONTROL: a non-YouTube source is never metered', async () => {
    const r = await run('https://api.example.com/trends?geo=IN');
    expect('response' in r && r.response.status).toBe(200);
    expect(evals).toHaveLength(0);
    expect(sent).toHaveLength(1);
  });
});

describe('the direct connection test is metered too (by behaviour; replaces the source pin)', () => {
  const { testApiConnection } = require('../../services/apiConnectionTestService');
  beforeEach(() => { mockSourceRow = { id: 'src-1', company_id: null, name: 'Trend Feed', base_url: YT, method: 'GET', auth_type: 'none', is_active: true }; });
  afterEach(() => { mockSourceRow = null; });
  it('CRITICAL: a refused debit means the connection test sends NOTHING (a failed test)', async () => {
    evalResult = 0;
    const r = await testApiConnection({ apiId: 'src-1', platformScope: true });
    expect(r.success).toBe(false);
    expect(sent).toEqual([]);
    expect(evals).toHaveLength(1);
  });
  it('CRITICAL G on 991a56f19 N-c: a refused test is reported as YOUTUBE_QUOTA_REFUSED and records NO failed health test', async () => {
    const { updateApiHealth } = require('../../services/externalApiHealthService');
    (updateApiHealth as jest.Mock).mockClear();
    evalResult = 0;
    const r = await testApiConnection({ apiId: 'src-1', platformScope: true });
    expect(r).toMatchObject({ success: false, code: 'YOUTUBE_QUOTA_REFUSED' });
    expect(updateApiHealth).not.toHaveBeenCalled();
  });
  it('CONTROL: an admitted debit sends once (metered BEFORE the request: 100 units), and a quotaExceeded answer marks the day exhausted', async () => {
    evalResult = 1;
    responses = [{ status: 403, body: '{"error":{"errors":[{"reason":"quotaExceeded"}]}}' }];
    await testApiConnection({ apiId: 'src-1', platformScope: true });
    expect(evals).toEqual([{ units: 100 }]);
    expect(sent).toHaveLength(1);
    expect(sets.some((k) => /exhausted/.test(k))).toBe(true);
  });
});

describe('G N2: a ledger refusal is its own outcome in the account loop', () => {
  const { updateApiHealth } = require('../../services/externalApiHealthService');
  const { logExternalApiUsage } = require('../../services/externalApi/usageLogging');
  const loop = () => executeWithAccountLoop({
    source: { id: 'src-1', company_id: null, name: 'Trend Feed', base_url: YT, retry_count: 0 } as never,
    allAccounts: [{ id: 'acc-1' }, { id: 'acc-2' }] as never,
    buildRequestFn: () => ({ details: { url: YT, method: 'GET', headers: {} } as never, missingEnv: [] }),
    usageUserId: 'u-1', feature: null, companyId: null, recordHealth: true,
  });
  beforeEach(() => { (updateApiHealth as jest.Mock).mockClear(); (logExternalApiUsage as jest.Mock).mockClear(); jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  it('CRITICAL: refused -> quotaRefused, NO health penalty, NO network-error log, NO retry on the next account, nothing sent', async () => {
    evalResult = 0;
    const r = await loop();
    expect(r).toMatchObject({ success: false, quotaRefused: 'quota', exhausted: false, clientError: false });
    expect(updateApiHealth).not.toHaveBeenCalled();
    expect(logExternalApiUsage).not.toHaveBeenCalled();
    expect(evals).toHaveLength(1); // the ledger was asked ONCE: the second account was never tried
    expect(sent).toHaveLength(0);
  });
  it('CONTROL: a real network failure still penalises health and moves to the next account', async () => {
    evalResult = 1;
    responses = [];
    const { safeFetch } = require('../../../lib/security/safeFetch');
    (safeFetch as jest.Mock).mockImplementation(async () => { throw new Error('ECONNRESET'); });
    const r = await loop();
    expect(r.success).toBe(false);
    expect(r.quotaRefused).toBeUndefined();
    expect(updateApiHealth).toHaveBeenCalled();
  });
});

describe('G on 991a56f19 N-c: validateExternalApiSource on a refusal', () => {
  const { updateApiHealth } = require('../../services/externalApiHealthService');
  beforeEach(() => {
    mockSourceRow = { id: 'src-1', company_id: null, name: 'Trend Feed', base_url: YT, method: 'GET', auth_type: 'none', is_active: true, retry_count: 0 };
    (updateApiHealth as jest.Mock).mockClear();
    // an earlier test replaces safeFetch with a network failure: restore the scripted fake
    const { safeFetch } = require('../../../lib/security/safeFetch');
    (safeFetch as jest.Mock).mockImplementation(async (url: string) => {
      sent.push(url);
      const r = responses.shift() ?? { status: 200, body: '{"items":[]}' };
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
    });
  });
  afterEach(() => { mockSourceRow = null; });
  it('CRITICAL: a refusal throws the typed YouTubeQuotaRefusedError and applies NO health penalty (nothing sent)', async () => {
    evalResult = 0;
    const { validateExternalApiSource } = require('../../services/externalApi/singleSourceFetcher');
    await expect(validateExternalApiSource('src-1')).rejects.toBeInstanceOf(YouTubeQuotaRefusedError);
    expect(updateApiHealth).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
  it('CONTROL: an admitted validation still records health', async () => {
    evalResult = 1;
    responses = [{ status: 200, body: '{"items":[]}' }];
    const { validateExternalApiSource } = require('../../services/externalApi/singleSourceFetcher');
    await validateExternalApiSource('src-1');
    expect(updateApiHealth).toHaveBeenCalledWith(expect.objectContaining({ apiId: 'src-1', success: true }));
  });
});
