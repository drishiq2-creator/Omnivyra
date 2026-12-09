/**
 * WP-YT-LEDGER (step 0a): the YouTube Data API daily quota ledger and its guard on the external-API fetch path.
 * Two layers, labelled honestly:
 *   - LOCAL INTEGRATION: the real Lua debit against a real Redis-compatible server, when YT_LEDGER_TEST_REDIS_URL is
 *     set (locally: a throwaway Memurai on its own port; in CI: the redis:7-alpine service of
 *     .github/workflows/youtube-quota-ledger.yml, which fails if these tests are skipped).
 *   - UNIT: the guard's behaviour in fetchWithRetry / the connection test, with a fake Redis (fixtures only).
 */
import IORedis from 'ioredis';
import {
  debitYouTubeIntelligence,
  isYouTubeDataApiUrl,
  isYouTubeQuotaExceededBody,
  markYouTubeQuotaExhausted,
  pacificQuotaDate,
  youtubeQuotaKeys,
  youtubeQuotaLimits,
  youtubeUnitsFor,
  YouTubeQuotaRefusedError,
  type YouTubeQuotaDeps,
} from '../../services/youtube/youtubeQuotaLedger';

const SEARCH = 'https://www.googleapis.com/youtube/v3/search?part=snippet&q=ai&key=K';

describe('URL classification and unit costs (decided on the parsed URL, never a name)', () => {
  it('recognises every YouTube Data API host/path, including the upload path', () => {
    expect(isYouTubeDataApiUrl(SEARCH)).toBe(true);
    expect(isYouTubeDataApiUrl('https://youtube.googleapis.com/youtube/v3/commentThreads?part=snippet')).toBe(true);
    expect(isYouTubeDataApiUrl('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable')).toBe(true);
    expect(isYouTubeDataApiUrl('https://www.googleapis.com/drive/v3/files')).toBe(false);
    expect(isYouTubeDataApiUrl('https://evil.example/youtube/v3/search')).toBe(false);
    expect(isYouTubeDataApiUrl('not a url')).toBe(false);
  });
  it('charges Google\'s published costs', () => {
    expect(youtubeUnitsFor(SEARCH)).toBe(100);
    expect(youtubeUnitsFor('https://www.googleapis.com/youtube/v3/commentThreads')).toBe(1);
    expect(youtubeUnitsFor('https://www.googleapis.com/youtube/v3/comments', 'POST')).toBe(50);
    expect(youtubeUnitsFor('https://www.googleapis.com/upload/youtube/v3/videos', 'POST')).toBe(1600);
  });
  it('limits: ~50% publishing reserve, intelligence sub-cap 20% of the read pool', () => {
    expect(youtubeQuotaLimits({})).toEqual({ daily: 10_000, readPool: 5_000, publishReserve: 5_000, intelligenceCap: 1_000 });
  });
  it('the quota day is the Pacific date', () => {
    expect(pacificQuotaDate(new Date('2026-12-09T07:30:00Z'))).toBe('2026-12-08'); // 23:30 PST
    expect(pacificQuotaDate(new Date('2026-12-09T08:30:00Z'))).toBe('2026-12-09');
  });
  it('G tests: the quota day follows DAYLIGHT time too (PDT, UTC-7)', () => {
    expect(pacificQuotaDate(new Date('2026-07-15T06:30:00Z'))).toBe('2026-07-14'); // 23:30 PDT
    expect(pacificQuotaDate(new Date('2026-07-15T07:30:00Z'))).toBe('2026-07-15'); // 00:30 PDT
    // the switch day: 2026-03-08 02:00 PST -> 03:00 PDT
    expect(pacificQuotaDate(new Date('2026-03-09T06:59:00Z'))).toBe('2026-03-08');
    expect(pacificQuotaDate(new Date('2026-03-09T07:00:00Z'))).toBe('2026-03-09');
  });
  it('G N6: captions costs (list 50, download 200, insert 400, update 450, delete 50); videos.insert 1600', () => {
    const C = 'https://www.googleapis.com/youtube/v3/captions';
    expect(youtubeUnitsFor(`${C}?part=snippet&videoId=v`, 'GET')).toBe(50);
    expect(youtubeUnitsFor(`${C}/cap123?tfmt=srt`, 'GET')).toBe(200);
    expect(youtubeUnitsFor(`${C}?part=snippet`, 'POST')).toBe(400);
    expect(youtubeUnitsFor(`${C}?part=snippet`, 'PUT')).toBe(450);
    expect(youtubeUnitsFor(`${C}?id=cap123`, 'DELETE')).toBe(50);
    expect(youtubeUnitsFor('https://www.googleapis.com/youtube/v3/videos?part=snippet,status', 'POST')).toBe(1600);
    expect(youtubeUnitsFor('https://www.googleapis.com/youtube/v3/videos/rate?id=v&rating=like', 'POST')).toBe(50);
  });
  it('CRITICAL G N6: an UNKNOWN resource / method / unparseable URL is charged the largest published cost (1600)', () => {
    expect(youtubeUnitsFor('https://www.googleapis.com/youtube/v3/someNewResource', 'GET')).toBe(1600);
    expect(youtubeUnitsFor('https://www.googleapis.com/youtube/v3/search', 'POST')).toBe(1600);
    expect(youtubeUnitsFor('::not a url::', 'GET')).toBe(1600);
  });
  it('CRITICAL G N7: an empty / non-numeric env value is the default (Number("") is 0); the publishing reserve floor is 0.3', () => {
    expect(youtubeQuotaLimits({ YOUTUBE_PUBLISH_RESERVE_FRACTION: '' })).toMatchObject({ publishReserve: 5_000 });
    expect(youtubeQuotaLimits({ YOUTUBE_PUBLISH_RESERVE_FRACTION: '   ' })).toMatchObject({ publishReserve: 5_000 });
    expect(youtubeQuotaLimits({ YOUTUBE_INTELLIGENCE_SUBCAP_FRACTION: '' })).toMatchObject({ intelligenceCap: 1_000 });
    expect(youtubeQuotaLimits({ YOUTUBE_DAILY_QUOTA_UNITS: 'ten thousand' })).toMatchObject({ daily: 10_000 });
    expect(youtubeQuotaLimits({ YOUTUBE_PUBLISH_RESERVE_FRACTION: '0.1' })).toMatchObject({ publishReserve: 5_000 }); // below the floor -> default
    expect(youtubeQuotaLimits({ YOUTUBE_PUBLISH_RESERVE_FRACTION: '0.3' })).toMatchObject({ publishReserve: 3_000 }); // at the floor
  });
  it('G N7: the four YouTube ledger variables are registered in config/env.schema.ts', () => {
    const { envSchema } = require('../../../config/env.schema');
    const shape = (envSchema as any)?.shape ?? (envSchema as any)?._def?.schema?.shape ?? {};
    for (const k of ['YOUTUBE_DAILY_QUOTA_UNITS', 'YOUTUBE_PUBLISH_RESERVE_FRACTION', 'YOUTUBE_INTELLIGENCE_SUBCAP_FRACTION', 'YOUTUBE_TREND_CACHE_TTL_MS']) {
      expect(Object.keys(shape)).toContain(k);
    }
  });
  it('CRITICAL G on 991a56f19 N-e: config/env.schema.ts and the ledger read every value the SAME way (one parser)', () => {
    const { validateEnv } = require('../../../config/env.schema');
    const { parseYoutubeQuotaEnv } = require('../../../config/youtubeQuotaEnv');
    const cases: Array<[string, string]> = [
      ['YOUTUBE_DAILY_QUOTA_UNITS', '12abc'], ['YOUTUBE_DAILY_QUOTA_UNITS', '1.5'], ['YOUTUBE_DAILY_QUOTA_UNITS', '0x10'],
      ['YOUTUBE_DAILY_QUOTA_UNITS', '20000'], ['YOUTUBE_PUBLISH_RESERVE_FRACTION', '0.1'], ['YOUTUBE_PUBLISH_RESERVE_FRACTION', '0.4'],
      ['YOUTUBE_INTELLIGENCE_SUBCAP_FRACTION', '2'], ['YOUTUBE_TREND_CACHE_TTL_MS', '5'], ['YOUTUBE_TREND_CACHE_TTL_MS', '7200000'],
    ];
    const saved = { ...process.env };
    try {
      for (const [k, raw] of cases) {
        process.env[k] = raw;
        const schemaValue = (validateEnv() as Record<string, unknown>)[k];
        expect({ k, raw, schemaValue }).toEqual({ k, raw, schemaValue: parseYoutubeQuotaEnv(k, raw) });
        delete process.env[k];
      }
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    // and the ledger uses exactly that value (or the default when it is undefined)
    expect(youtubeQuotaLimits({ YOUTUBE_DAILY_QUOTA_UNITS: '12abc' })).toMatchObject({ daily: 10_000 });
    expect(youtubeQuotaLimits({ YOUTUBE_DAILY_QUOTA_UNITS: '1.5' })).toMatchObject({ daily: 10_000 });
    expect(youtubeQuotaLimits({ YOUTUBE_DAILY_QUOTA_UNITS: '20000' })).toMatchObject({ daily: 20_000 });
  });
  it('CRITICAL G on 991a56f19 N-e: a SET but unusable value warns (once per value); an unset or valid one does not', () => {
    const { resetYoutubeQuotaEnvWarnings } = require('../../../config/youtubeQuotaEnv');
    resetYoutubeQuotaEnvWarnings();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      youtubeQuotaLimits({ YOUTUBE_PUBLISH_RESERVE_FRACTION: '0.1' });
      youtubeQuotaLimits({ YOUTUBE_PUBLISH_RESERVE_FRACTION: '0.1' });
      const msgs = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('YOUTUBE_PUBLISH_RESERVE_FRACTION'));
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toMatch(/unusable.*0\.3\.\.1.*default 0\.5/);
      warn.mockClear();
      youtubeQuotaLimits({});
      youtubeQuotaLimits({ YOUTUBE_PUBLISH_RESERVE_FRACTION: '0.4' });
      expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('[youtube-quota]'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
  it('recognises Google\'s quota refusal bodies', () => {
    expect(isYouTubeQuotaExceededBody('{"error":{"errors":[{"reason":"quotaExceeded"}]}}')).toBe(true);
    expect(isYouTubeQuotaExceededBody('{"error":{"errors":[{"reason":"forbidden"}]}}')).toBe(false);
  });
});

const REDIS_URL = process.env.YT_LEDGER_TEST_REDIS_URL;
(REDIS_URL ? describe : describe.skip)('LOCAL INTEGRATION: the real Lua debit (throwaway Redis)', () => {
  let client: IORedis;
  const fixedNow = new Date('2026-12-09T20:00:00Z');
  const deps = (env: Record<string, string>): YouTubeQuotaDeps => ({ redis: () => client, now: () => fixedNow, env });
  beforeAll(() => { client = new IORedis(REDIS_URL!, { lazyConnect: false, maxRetriesPerRequest: 1 }); });
  afterAll(async () => { await client.quit(); });
  beforeEach(async () => { await client.flushdb(); });

  it('CRITICAL: admits up to the intelligence sub-cap, then refuses with reason quota; counters and TTL are set', async () => {
    const d = deps({ YOUTUBE_DAILY_QUOTA_UNITS: '2000' }); // readPool 1000, intelligence cap 200
    await debitYouTubeIntelligence(100, d);
    await debitYouTubeIntelligence(100, d);
    const err = await debitYouTubeIntelligence(100, d).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(YouTubeQuotaRefusedError);
    expect(err.reason).toBe('quota');
    const k = youtubeQuotaKeys(pacificQuotaDate(fixedNow));
    expect(await client.get(k.intelligence)).toBe('200');
    expect(await client.get(k.total)).toBe('200');
    expect(await client.get(k.read)).toBe('200');
    expect(await client.ttl(k.total)).toBeGreaterThan(40 * 3600);
  });

  it('CRITICAL: a marked-exhausted day refuses every further read (quota_exhausted) and debits nothing', async () => {
    const d = deps({});
    await markYouTubeQuotaExhausted(d);
    const err = await debitYouTubeIntelligence(1, d).then(() => null, (e) => e);
    expect(err?.reason).toBe('quota_exhausted');
    expect(await client.get(youtubeQuotaKeys(pacificQuotaDate(fixedNow)).total)).toBeNull();
  });

  it('concurrent debits never overshoot the cap (atomic)', async () => {
    const d = deps({ YOUTUBE_DAILY_QUOTA_UNITS: '2000' }); // cap 200 = two 100-unit searches
    const results = await Promise.all(Array.from({ length: 10 }, () => debitYouTubeIntelligence(100, d).then(() => 'ok', () => 'refused')));
    expect(results.filter((r) => r === 'ok')).toHaveLength(2);
    expect(await client.get(youtubeQuotaKeys(pacificQuotaDate(fixedNow)).intelligence)).toBe('200');
  });
});

import { trendCacheTtlMsFor } from '../../services/youtube/youtubeQuotaLedger';

describe('owner 2026-12-09: YouTube trend sources are called less often (result cache >= 6 h)', () => {
  const DEFAULT = 12 * 60 * 1000;
  it('CRITICAL: a YouTube Data API source keeps its trend result for at least 6 h', () => {
    expect(trendCacheTtlMsFor(SEARCH, DEFAULT, {})).toBe(6 * 3600 * 1000);
  });
  it('the minimum is configurable (YOUTUBE_TREND_CACHE_TTL_MS), never below the default', () => {
    expect(trendCacheTtlMsFor(SEARCH, DEFAULT, { YOUTUBE_TREND_CACHE_TTL_MS: String(2 * 3600 * 1000) })).toBe(2 * 3600 * 1000);
    expect(trendCacheTtlMsFor(SEARCH, DEFAULT, { YOUTUBE_TREND_CACHE_TTL_MS: '1000' })).toBe(6 * 3600 * 1000); // out of range -> default 6 h
  });
  it('CONTROL: every non-YouTube source keeps its own TTL', () => {
    expect(trendCacheTtlMsFor('https://api.example.com/trends', DEFAULT, {})).toBe(DEFAULT);
    expect(trendCacheTtlMsFor(null, DEFAULT, {})).toBe(DEFAULT);
  });
  // (G on 302ba0790: the source pin on the two cache writes is replaced by youtubeTrendCacheBehaviour.test.ts.)
});

describe('G N1: a ledger command that never answers fails CLOSED (quota_unknown), it does not hang', () => {
  const { debitYouTubeIntelligence, markYouTubeQuotaExhausted, YouTubeQuotaRefusedError } = require('../../services/youtube/youtubeQuotaLedger');
  const hangingRedis = { eval: () => new Promise(() => undefined), set: () => new Promise(() => undefined) };
  const deps = { redis: () => hangingRedis, now: () => new Date('2026-12-10T12:00:00Z'), env: {}, timeoutMs: 50 };
  it('CRITICAL: an eval that never resolves -> YouTubeQuotaRefusedError quota_unknown within the timeout', async () => {
    const started = Date.now();
    await expect(debitYouTubeIntelligence(100, deps)).rejects.toMatchObject({ reason: 'quota_unknown' });
    expect(Date.now() - started).toBeLessThan(1000);
    await expect(debitYouTubeIntelligence(100, deps)).rejects.toBeInstanceOf(YouTubeQuotaRefusedError);
  });
  it('markYouTubeQuotaExhausted with a hanging client returns (best effort) within the timeout', async () => {
    const started = Date.now();
    await expect(markYouTubeQuotaExhausted(deps)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
