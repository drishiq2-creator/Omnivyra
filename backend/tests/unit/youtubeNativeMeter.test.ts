/**
 * 5b-pre (SOCIAL-3E, design APPROVED by CT 2026-12-10 / red list 2026-12-11): the native YouTube meter
 * (backend/services/youtube/youtubeNativeMeter.ts) over the WP-YT-LEDGER daily quota ledger.
 *
 *   - meteredYouTubeRead({ companyId }, get, deps): a YouTubeRead decorator. ONE atomic Lua debit BEFORE the read
 *     (refuse if the day is exhausted, or total > daily, or read > readPool; else INCRBY total, read, read:<companyId>);
 *     a refusal never reaches `get`; Redis unreadable => quota_unknown (fail closed); a pre-aborted signal => no debit,
 *     an abort after the debit => no refund (C3); a Google quotaExceeded / dailyLimitExceeded answer marks the day
 *     exhausted and rethrows the SAME error.
 *   - meterYouTubeReplyWrite({ companyId }, deps): reply writes count HONESTLY (CT Q1: the ledger mirrors Google's real
 *     spend) - INCRBY total, read, write, write:<companyId> by YOUTUBE_UNIT_COSTS.write, NEVER refused, NEVER throws
 *     into the send path (C2).
 *   - no company (null / undefined / '' / whitespace) => a typed refusal before ANY ledger or provider call (R10).
 *
 * MOCKED (most blocks): Redis is a JS MODEL of the two Lua scripts. The model and the scripts are tied together by the
 * TEXT PIN and the EXACT SCRIPT PIN below (each script byte-equal to its reviewed text), so neither can drift silently.
 * REAL REDIS (one block, G F1 on 5271b3d73): "LOCAL INTEGRATION" runs both scripts on a throwaway Redis when
 * YT_LEDGER_TEST_REDIS_URL is set, and is skipped otherwise; the YouTube Quota Ledger CI job sets it and fails on any
 * skipped test. No network: no YouTube / Google endpoint is contacted.
 *
 * The module is loaded lazily in each test so that, before it exists, each test fails on its own (red-first).
 */
import { ProviderRequestError } from '../../services/engagement/providerRequestError';
import { youtubeQuotaLimits, YOUTUBE_UNIT_COSTS, isYouTubeQuotaRefusal, YouTubeQuotaRefusedError, pacificQuotaDate } from '../../services/youtube/youtubeQuotaLedger';
import type { YouTubeRead } from '../../services/platformAdapters/youtubeAdapter';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const meter = () => require('../../services/youtube/youtubeNativeMeter');

const NOW = new Date('2026-12-11T20:00:00Z');
const DATE = pacificQuotaDate(NOW);
const ENV = { YOUTUBE_DAILY_QUOTA_UNITS: '1000' }; // readPool 500, publish reserve 500 (default fraction 0.5)
const LIMITS = youtubeQuotaLimits(ENV);

/** JS model of the two scripts. Which script is decided by identity with the module's exported script text. */
function modelRedis() {
  const store = new Map<string, number>();
  const exhausted = new Set<string>();
  const evals: Array<{ which: 'read' | 'write'; keys: string[]; args: string[] }> = [];
  const get = (k: string) => store.get(k) ?? 0;
  const redis = {
    eval: jest.fn(async (script: string, nkeys: number, ...rest: string[]) => {
      const m = meter();
      const keys = rest.slice(0, nkeys);
      const args = rest.slice(nkeys);
      if (script === m.YOUTUBE_NATIVE_READ_DEBIT_SCRIPT) {
        evals.push({ which: 'read', keys, args });
        // KEYS: total, read, read:<co>, exhausted. ARGV: units, daily, readPool, ttl.
        if (exhausted.has(keys[3])) return -1;
        const units = Number(args[0]);
        if (get(keys[0]) + units > Number(args[1]) || get(keys[1]) + units > Number(args[2])) return 0;
        for (let i = 0; i < 3; i++) store.set(keys[i], get(keys[i]) + units);
        return 1;
      }
      if (script === m.YOUTUBE_REPLY_WRITE_DEBIT_SCRIPT) {
        evals.push({ which: 'write', keys, args });
        // KEYS: total, read, write, write:<co>. ARGV: units, ttl. Never refuses.
        const units = Number(args[0]);
        for (let i = 0; i < 4; i++) store.set(keys[i], get(keys[i]) + units);
        return 1;
      }
      throw new Error('unknown script');
    }),
    set: jest.fn(async (k: string) => { exhausted.add(k); return 'OK'; }),
  };
  return { redis, store, exhausted, evals, get };
}

const depsFor = (redis: any, extra: Record<string, unknown> = {}) => ({ redis: () => redis, now: () => NOW, env: ENV, ...extra });
const okGet = () => jest.fn(async () => ({ items: [] })) as unknown as jest.Mock & YouTubeRead;
const signal = () => new AbortController().signal;

describe('R1 meteredYouTubeRead: one atomic debit BEFORE the read; a refusal never reaches get', () => {
  it('CRITICAL debits total + read + read:<companyId> by the resource units, then reads', async () => {
    const r = modelRedis();
    const get = okGet();
    const read = meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis));
    await read('commentThreads', { part: 'snippet' }, 'tok', signal());
    expect(r.evals).toHaveLength(1);
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    expect(r.evals[0].keys).toEqual([k.total, k.read, k.readCompany, k.exhausted]);
    expect([r.get(k.total), r.get(k.read), r.get(k.readCompany)]).toEqual([1, 1, 1]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(r.redis.eval.mock.invocationCallOrder[0]).toBeLessThan(get.mock.invocationCallOrder[0]);
  });

  it('CRITICAL over the read pool => YouTubeQuotaRefusedError quota (kind read) and get is NOT called', async () => {
    const r = modelRedis();
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    r.store.set(k.read, LIMITS.readPool); // pool spent
    const get = okGet();
    const err = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis))('comments', {}, 'tok', signal()).catch((e: unknown) => e);
    expect(r.evals).toHaveLength(1); // scenario exists: the debit ran and refused
    expect(isYouTubeQuotaRefusal(err)).toBe(true);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota');
    expect((err as YouTubeQuotaRefusedError).kind).toBe('read');
    expect(get).not.toHaveBeenCalled();
  });

  it('CRITICAL the day marked exhausted => quota_exhausted and get is NOT called', async () => {
    const r = modelRedis();
    r.exhausted.add(meter().youtubeNativeMeterKeys(DATE, 'co-1').exhausted);
    const get = okGet();
    const err = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis))('channels', {}, 'tok', signal()).catch((e: unknown) => e);
    expect(r.evals).toHaveLength(1);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota_exhausted');
    expect(get).not.toHaveBeenCalled();
  });

  it('the per-company counter is per company: co-2 reads do not move co-1', async () => {
    const r = modelRedis();
    await meter().meteredYouTubeRead({ companyId: 'co-2' }, okGet(), depsFor(r.redis))('comments', {}, 'tok', signal());
    const m = meter();
    expect(r.get(m.youtubeNativeMeterKeys(DATE, 'co-1').readCompany)).toBe(0);
    expect(r.get(m.youtubeNativeMeterKeys(DATE, 'co-2').readCompany)).toBe(1);
  });
});

describe('R2 Redis unreadable => quota_unknown, fail closed (get never called)', () => {
  it('CRITICAL an eval that throws => quota_unknown; get not called', async () => {
    const get = okGet();
    const redis = { eval: jest.fn(async () => { throw new Error('ECONNREFUSED'); }), set: jest.fn() };
    const err = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(redis))('comments', {}, 'tok', signal()).catch((e: unknown) => e);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota_unknown');
    expect(get).not.toHaveBeenCalled();
  });

  it('CRITICAL an eval that never answers => quota_unknown within the timeout; get not called', async () => {
    const get = okGet();
    const redis = { eval: jest.fn(() => new Promise(() => undefined)), set: jest.fn() };
    const err = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(redis, { timeoutMs: 30 }))('comments', {}, 'tok', signal()).catch((e: unknown) => e);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota_unknown');
    expect(get).not.toHaveBeenCalled();
  });
});

describe('R3 (C3) abort: before the debit = no debit; after the debit = no refund', () => {
  it('CRITICAL an already-aborted signal => no eval, no get, the read rejects', async () => {
    const r = modelRedis();
    const get = okGet();
    const ac = new AbortController();
    ac.abort();
    await expect(meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis))('comments', {}, 'tok', ac.signal)).rejects.toBeDefined();
    expect(r.redis.eval).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('CRITICAL an abort AFTER the debit (the read rejects with AbortError) keeps the debit: no refund call', async () => {
    const r = modelRedis();
    const ac = new AbortController();
    const get = jest.fn(async () => { ac.abort(); const e = new Error('aborted'); e.name = 'AbortError'; throw e; }) as unknown as YouTubeRead;
    await expect(meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis))('comments', {}, 'tok', ac.signal)).rejects.toThrow('aborted');
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    expect(r.evals).toHaveLength(1); // only the debit: no second (refund) script
    expect([r.get(k.total), r.get(k.read), r.get(k.readCompany)]).toEqual([1, 1, 1]);
  });
});

describe('R4 a Google daily-quota answer marks the day and rethrows the SAME error', () => {
  const providerError = (status: number, providerCode?: string) =>
    new ProviderRequestError({ provider: 'youtube', status, endpointCategory: 'comments', kind: 'rate_limited', providerCode });

  it.each(['quotaExceeded', 'dailyLimitExceeded'])('CRITICAL %s => the exhausted key is set, the same error rethrown', async (code) => {
    const r = modelRedis();
    const e = providerError(403, code);
    const get = jest.fn(async () => { throw e; }) as unknown as YouTubeRead;
    const thrown = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis))('comments', {}, 'tok', signal()).catch((x: unknown) => x);
    expect(thrown).toBe(e);
    expect(r.redis.set).toHaveBeenCalledTimes(1);
    expect(r.redis.set.mock.calls[0][0]).toBe(meter().youtubeNativeMeterKeys(DATE, 'co-1').exhausted);
  });

  it.each([
    ['rateLimitExceeded on 403', 403, 'rateLimitExceeded'],
    ['no readable body (providerCode undefined) on 403', 403, undefined],
    ['a 429 with no body', 429, undefined],
  ])('CONTROL %s => rethrown, the day is NOT marked', async (_l, status, code) => {
    const r = modelRedis();
    const e = providerError(status as number, code as string | undefined);
    const get = jest.fn(async () => { throw e; }) as unknown as YouTubeRead;
    const thrown = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis))('comments', {}, 'tok', signal()).catch((x: unknown) => x);
    expect(r.evals).toHaveLength(1); // scenario exists: debited and read
    expect(thrown).toBe(e);
    expect(r.redis.set).not.toHaveBeenCalled();
  });

  it('a ledger refusal thrown by get passes through unchanged and marks nothing', async () => {
    const r = modelRedis();
    const refusal = new YouTubeQuotaRefusedError('quota', 'read', 1);
    const get = jest.fn(async () => { throw refusal; }) as unknown as YouTubeRead;
    const thrown = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis))('comments', {}, 'tok', signal()).catch((x: unknown) => x);
    expect(r.evals).toHaveLength(1);
    expect(thrown).toBe(refusal);
    expect(r.redis.set).not.toHaveBeenCalled();
  });
});

describe('R5 (C2) meterYouTubeReplyWrite counts honestly and NEVER throws', () => {
  it('CRITICAL debits total + read + write + write:<companyId> by YOUTUBE_UNIT_COSTS.write', async () => {
    const r = modelRedis();
    await meter().meterYouTubeReplyWrite({ companyId: 'co-1' }, depsFor(r.redis));
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    expect(r.evals).toHaveLength(1);
    expect(r.evals[0].keys).toEqual([k.total, k.read, k.write, k.writeCompany]);
    expect([r.get(k.total), r.get(k.read), r.get(k.write), r.get(k.writeCompany)]).toEqual(Array(4).fill(YOUTUBE_UNIT_COSTS.write));
  });

  it('CRITICAL never refused: the day exhausted and every pool spent, the write is still counted', async () => {
    const r = modelRedis();
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    r.exhausted.add(k.exhausted);
    r.store.set(k.total, LIMITS.daily);
    r.store.set(k.read, LIMITS.readPool);
    await expect(meter().meterYouTubeReplyWrite({ companyId: 'co-1' }, depsFor(r.redis))).resolves.toBeUndefined();
    expect(r.get(k.total)).toBe(LIMITS.daily + YOUTUBE_UNIT_COSTS.write);
  });

  it.each([
    ['an eval that throws', { eval: jest.fn(async () => { throw new Error('ECONNREFUSED'); }), set: jest.fn() }],
    ['an eval that never answers', { eval: jest.fn(() => new Promise(() => undefined)), set: jest.fn() }],
    ['a redis() factory that throws', null],
  ])('CRITICAL %s => resolves (never throws into the send path) and logs', async (_l, redis) => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const deps = redis === null
      ? { redis: () => { throw new Error('no client'); }, now: () => NOW, env: ENV, timeoutMs: 30 }
      : depsFor(redis, { timeoutMs: 30 });
    await expect(meter().meterYouTubeReplyWrite({ companyId: 'co-1' }, deps)).resolves.toBeUndefined();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe('R6 (CT Q1) a reply burst lowers read headroom, is never refused, and is counted honestly', () => {
  it('CRITICAL within the read pool: a read that fit is refused after the burst; total stays <= readPool (publish reserve untouched)', async () => {
    const r = modelRedis();
    const read = meter().meteredYouTubeRead({ companyId: 'co-1' }, okGet(), depsFor(r.redis));
    await read('comments', {}, 'tok', signal()); // fits: 1 unit
    const burst = Math.floor((LIMITS.readPool - 1) / YOUTUBE_UNIT_COSTS.write); // 9 x 50 = 450 -> read = 451
    for (let i = 0; i < burst; i++) await meter().meterYouTubeReplyWrite({ companyId: 'co-1' }, depsFor(r.redis));
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    r.store.set(k.read, LIMITS.readPool); // fill the last units of the pool with reads
    const err = await read('comments', {}, 'tok', signal()).catch((e: unknown) => e);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota');
    expect(r.evals.filter((e) => e.which === 'write')).toHaveLength(burst); // every write admitted
    expect(r.get(k.total)).toBeLessThanOrEqual(LIMITS.readPool);
    expect(LIMITS.daily - r.get(k.total)).toBeGreaterThanOrEqual(LIMITS.publishReserve);
  });

  it('DOCUMENTED (CT Q1): a burst BEYOND the read pool is still counted and eats into the publish reserve', async () => {
    const r = modelRedis();
    const n = Math.ceil(LIMITS.readPool / YOUTUBE_UNIT_COSTS.write) + 2; // 12 x 50 = 600 > readPool 500
    for (let i = 0; i < n; i++) await meter().meterYouTubeReplyWrite({ companyId: 'co-1' }, depsFor(r.redis));
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    expect(r.get(k.total)).toBe(n * YOUTUBE_UNIT_COSTS.write);
    expect(r.get(k.total)).toBeGreaterThan(LIMITS.readPool); // the reserve is no longer whole: owner question (PL)
  });
});

describe('R10 no company => a typed refusal before ANY ledger or provider call', () => {
  it.each([null, undefined, '', '   '])('CRITICAL meteredYouTubeRead companyId %p => YT_METER_NO_TENANT, zero eval, zero get', async (bad) => {
    const r = modelRedis();
    const get = okGet();
    // scenario exists: the SAME call with a company reads
    await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(r.redis))('comments', {}, 'tok', signal());
    expect(get).toHaveBeenCalledTimes(1);
    r.redis.eval.mockClear(); (get as jest.Mock).mockClear();
    const err = await Promise.resolve()
      .then(() => meter().meteredYouTubeRead({ companyId: bad as any }, get, depsFor(r.redis))('comments', {}, 'tok', signal()))
      .catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('YT_METER_NO_TENANT');
    expect(r.redis.eval).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('LUA TEXT PIN: the model above and the scripts share the key list and the comparison operators', () => {
  it('read script: EXISTS on KEYS[4]; exactly the two > comparisons on total/daily and read/readPool; INCRBY KEYS 1..3', () => {
    const s: string = meter().YOUTUBE_NATIVE_READ_DEBIT_SCRIPT;
    expect(s).toMatch(/redis\.call\('EXISTS', KEYS\[4\]\) == 1 then return -1/);
    expect(s).toMatch(/total \+ units > tonumber\(ARGV\[2\]\) or read \+ units > tonumber\(ARGV\[3\]\)/);
    expect((s.match(/>=?/g) ?? []).filter((op) => op === '>').length).toBe(2);
    expect(s).not.toMatch(/>=|<=|</);
    expect(s).toMatch(/for i = 1, 3 do\s+redis\.call\('INCRBY', KEYS\[i\], units\)/);
    expect(s).not.toMatch(/DECRBY|INCRBY', KEYS\[\d\], -/); // never a refund
  });
  it('write script: no EXISTS, no comparison, INCRBY KEYS 1..4', () => {
    const s: string = meter().YOUTUBE_REPLY_WRITE_DEBIT_SCRIPT;
    expect(s).not.toMatch(/EXISTS|[<>]/);
    expect(s).toMatch(/for i = 1, 4 do\s+redis\.call\('INCRBY', KEYS\[i\], units\)/);
  });
  it('keys share the ledger day hash tag, so each script stays single-slot', () => {
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    for (const v of Object.values(k) as string[]) expect(v.startsWith(`yt:q:{${DATE}}:`)).toBe(true);
    expect(k.readCompany).toBe(`yt:q:{${DATE}}:read:co-1`);
    expect(k.writeCompany).toBe(`yt:q:{${DATE}}:write:co-1`);
  });
});

// ── G on 5271b3d73 (F1): the scripts are pinned EXACTLY against the reviewed text. The regex pin above missed the key
// indices (a read of total from KEYS[3], the per-company key, passed all tests and let each company spend up to the
// daily limit), the ARGV[1] units and the EXPIRE ttl argument. Any change to a script now needs a reviewed constant.
const REVIEWED_READ_DEBIT_SCRIPT = `
if redis.call('EXISTS', KEYS[4]) == 1 then return -1 end
local units = tonumber(ARGV[1])
local total = tonumber(redis.call('GET', KEYS[1]) or '0')
local read = tonumber(redis.call('GET', KEYS[2]) or '0')
if total + units > tonumber(ARGV[2]) or read + units > tonumber(ARGV[3]) then return 0 end
for i = 1, 3 do
  redis.call('INCRBY', KEYS[i], units)
  redis.call('EXPIRE', KEYS[i], tonumber(ARGV[4]))
end
return 1
`;
const REVIEWED_REPLY_WRITE_SCRIPT = `
local units = tonumber(ARGV[1])
for i = 1, 4 do
  redis.call('INCRBY', KEYS[i], units)
  redis.call('EXPIRE', KEYS[i], tonumber(ARGV[2]))
end
return 1
`;

describe('G F1 EXACT SCRIPT PIN: each Lua script equals its reviewed text (key indices, ARGV indices, TTL)', () => {
  it('the read debit script is byte-equal to the reviewed text', () => {
    expect(meter().YOUTUBE_NATIVE_READ_DEBIT_SCRIPT).toBe(REVIEWED_READ_DEBIT_SCRIPT);
  });
  it('the reply write script is byte-equal to the reviewed text', () => {
    expect(meter().YOUTUBE_REPLY_WRITE_DEBIT_SCRIPT).toBe(REVIEWED_REPLY_WRITE_SCRIPT);
  });
  it('RED CONTROL: a key swap (total read from the per-company KEYS[3]) is NOT equal', () => {
    const swapped = REVIEWED_READ_DEBIT_SCRIPT.replace("GET', KEYS[1])", "GET', KEYS[3])");
    expect(swapped).not.toBe(REVIEWED_READ_DEBIT_SCRIPT);
  });
  it('the read call passes KEYS total, read, read:<co>, exhausted and ARGV units, daily, readPool, 48 h ttl - in that order', async () => {
    const r = modelRedis();
    await meter().meteredYouTubeRead({ companyId: 'co-1' }, okGet(), depsFor(r.redis))('comments', {}, 'tok', signal());
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    const limits = youtubeQuotaLimits(ENV);
    expect(r.evals[0].keys).toEqual([k.total, k.read, k.readCompany, k.exhausted]);
    expect(r.evals[0].args).toEqual(['1', String(limits.daily), String(limits.readPool), String(48 * 3600)]);
  });
  it('the reply call passes KEYS total, read, write, write:<co> and ARGV write units, 48 h ttl - in that order', async () => {
    const r = modelRedis();
    await meter().meterYouTubeReplyWrite({ companyId: 'co-1' }, depsFor(r.redis));
    const k = meter().youtubeNativeMeterKeys(DATE, 'co-1');
    expect(r.evals[0].keys).toEqual([k.total, k.read, k.write, k.writeCompany]);
    expect(r.evals[0].args).toEqual([String(YOUTUBE_UNIT_COSTS.write), String(48 * 3600)]);
  });
});

// ── G on 5271b3d73 (F2): only an exact 0 is "over a limit" (quota, a definite refusal). Any other reply that is not
// -1 / 1 means the ledger's answer is unreadable: quota_unknown (fail closed, 503), and the read is not made.
describe('G F2 an unexpected eval reply => quota_unknown (never quota); the read is not made', () => {
  it.each([[null], [undefined], ['OK'], ['1'], [2], [Number.NaN], [{}]])('CRITICAL eval reply %p => quota_unknown, get not called', async (reply) => {
    const get = okGet();
    const redis = { eval: jest.fn(async () => reply), set: jest.fn(async () => 'OK') };
    const err = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(redis))('comments', {}, 'tok', signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(YouTubeQuotaRefusedError);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota_unknown');
    expect(get).not.toHaveBeenCalled();
  });
  it.each([[0, 'quota'], [-1, 'quota_exhausted']])('CONTROL eval reply %p => %s', async (reply, reason) => {
    const get = okGet();
    const redis = { eval: jest.fn(async () => reply), set: jest.fn(async () => 'OK') };
    const err = await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(redis))('comments', {}, 'tok', signal()).catch((e: unknown) => e);
    expect((err as YouTubeQuotaRefusedError).reason).toBe(reason);
    expect(get).not.toHaveBeenCalled();
  });
  it('CONTROL eval reply 1 => the read is made', async () => {
    const get = okGet();
    const redis = { eval: jest.fn(async () => 1), set: jest.fn(async () => 'OK') };
    await meter().meteredYouTubeRead({ companyId: 'co-1' }, get, depsFor(redis))('comments', {}, 'tok', signal());
    expect(get).toHaveBeenCalledTimes(1);
  });
});

// ── G on 5271b3d73 (F1, the stronger fix): both scripts run on a REAL Redis, as the ledger's own block does. Skipped
// without YT_LEDGER_TEST_REDIS_URL; the YouTube Quota Ledger CI job sets it and fails on ANY skipped test.
import IORedis from 'ioredis';
const METER_REDIS_URL = process.env.YT_LEDGER_TEST_REDIS_URL;
(METER_REDIS_URL ? describe : describe.skip)('LOCAL INTEGRATION: the native meter Lua scripts (throwaway Redis)', () => {
  let client: IORedis;
  const deps = () => ({ redis: () => client, now: () => NOW, env: ENV });
  const k = (co = 'co-1') => meter().youtubeNativeMeterKeys(DATE, co);
  const limits = youtubeQuotaLimits(ENV); // daily 1000, readPool 500
  const read = (co = 'co-1') => meter().meteredYouTubeRead({ companyId: co }, okGet(), deps())('comments', {}, 'tok', signal());
  beforeAll(() => { client = new IORedis(METER_REDIS_URL!, { lazyConnect: false, maxRetriesPerRequest: 1 }); });
  afterAll(async () => { await client.quit(); });
  beforeEach(async () => { await client.flushdb(); });

  it('CRITICAL a read debits total, read and read:<co> by its units, with the 48 h TTL; nothing else', async () => {
    await read();
    expect(await client.get(k().total)).toBe('1');
    expect(await client.get(k().read)).toBe('1');
    expect(await client.get(k().readCompany)).toBe('1');
    expect(await client.get(k().write)).toBeNull();
    for (const key of [k().total, k().read, k().readCompany]) expect(await client.ttl(key)).toBeGreaterThan(40 * 3600);
  });
  it('CRITICAL the DAILY TOTAL is compared, not the per-company counter: another company\'s spend refuses this one', async () => {
    await client.set(k().total, String(limits.daily)); // the day is spent (by publishing, by other companies)
    const err = await read('co-2').catch((e: unknown) => e);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota');
    expect(await client.get(k('co-2').readCompany)).toBeNull();
  });
  it('CRITICAL the READ POOL is compared: a full read pool refuses even with total headroom', async () => {
    await client.set(k().read, String(limits.readPool));
    const err = await read().catch((e: unknown) => e);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota');
    expect(await client.get(k().total)).toBeNull();
  });
  it('CONTROL a high per-company counter alone does not refuse (it is a record, not a budget)', async () => {
    await client.set(k().readCompany, String(limits.daily));
    await read();
    expect(await client.get(k().total)).toBe('1');
  });
  it('CRITICAL a marked-exhausted day refuses (quota_exhausted) and debits nothing', async () => {
    await client.set(k().exhausted, '1');
    const err = await read().catch((e: unknown) => e);
    expect((err as YouTubeQuotaRefusedError).reason).toBe('quota_exhausted');
    expect(await client.get(k().total)).toBeNull();
  });
  it('concurrent reads never overshoot the read pool (atomic)', async () => {
    await client.set(k().read, String(limits.readPool - 5));
    const results = await Promise.all(Array.from({ length: 12 }, () => read().then(() => 'ok', () => 'refused')));
    expect(results.filter((r) => r === 'ok')).toHaveLength(5);
    expect(await client.get(k().read)).toBe(String(limits.readPool));
  });
  it('CRITICAL a reply is counted on total, read, write and write:<co> with the 48 h TTL, and never refused past the limit', async () => {
    await client.set(k().total, String(limits.daily));
    await meter().meterYouTubeReplyWrite({ companyId: 'co-1' }, deps());
    const w = String(YOUTUBE_UNIT_COSTS.write);
    expect(await client.get(k().total)).toBe(String(limits.daily + YOUTUBE_UNIT_COSTS.write));
    expect(await client.get(k().read)).toBe(w);
    expect(await client.get(k().write)).toBe(w);
    expect(await client.get(k().writeCompany)).toBe(w);
    for (const key of [k().total, k().read, k().write, k().writeCompany]) expect(await client.ttl(key)).toBeGreaterThan(40 * 3600);
  });
});
