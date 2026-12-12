/**
 * YouTube Data API v3 daily quota ledger (WP-YT-LEDGER, native-post design v2.4 §5, step 0a).
 *
 * WHY: the YouTube Data API quota is ONE daily unit budget per Google Cloud project, shared by every Omnivyra
 * company and by publishing (an upload costs ~1,600 units; the default budget is 10,000/day). Intelligence sources
 * configured in `external_api_sources` (presets "YouTube Trends" / "YouTube Shorts Trends", search.list = 100 units)
 * were calling it with NO metering — three were active in production (CT read, 2026-12-09). Nothing bounded them,
 * so they could consume the budget publishing and comment reading depend on.
 *
 * WHAT (this package, step 0a): the ledger + metering of every request that goes through the external-API fetch
 * path (`externalApi/internalHelpers.ts fetchWithRetry`, which DB-configured sources, trend fetching and the
 * external-API test routes reach) and the direct connection test (`apiConnectionTestService`). Other YouTube call
 * sites (publishing, comment reads/replies, analytics, probes) migrate onto this ledger in later packages.
 *
 * MODEL (owner Q3, CT decisions):
 *   - budget = YOUTUBE_DAILY_QUOTA_UNITS (default 10,000), keyed by the Pacific date (Google resets at PT midnight);
 *   - ~50% reserved for PUBLISHING (YOUTUBE_PUBLISH_RESERVE_FRACTION, default 0.5); reads use the rest;
 *   - intelligence (search.list etc.) has a SUB-CAP inside the read pool (YOUTUBE_INTELLIGENCE_SUBCAP_FRACTION of the
 *     read pool, default 0.2) so 100-unit searches can never consume every company's read share;
 *   - debit BEFORE every attempt (Google charges failed and retried requests too); a debit is never refunded once a
 *     request may have been sent;
 *   - a provider `quotaExceeded` answer marks the day exhausted: further reads are refused until PT midnight;
 *   - Redis unreadable: reads (incl. intelligence) FAIL CLOSED (`quota_unknown`). (Publishing is never blocked by the
 *     ledger; that rule applies when publishing migrates.)
 * Keys share one hash tag per day (`yt:q:{<date>}:…`) so the Lua debit stays single-slot on a Redis cluster.
 */
import type IORedis from 'ioredis';
import { YOUTUBE_PUBLISH_RESERVE_FLOOR, youtubeQuotaEnvValue } from '../../../config/youtubeQuotaEnv';

export type YouTubeQuotaKind = 'intelligence' | 'read' | 'write' | 'publish';
export type YouTubeQuotaRefusal = 'quota' | 'quota_unknown' | 'quota_exhausted';

/**
 * The ledger refused THIS attempt: it was not sent. G on 991a56f19 N-c-3: metering runs before EVERY attempt, so an
 * earlier attempt of the same request (a retry after a 5xx / network error) may already have reached YouTube; the
 * retry loop records that here (earlierAttemptsMayHaveReachedYouTube, priorFailureStatus / priorNetworkError).
 */
export class YouTubeQuotaRefusedError extends Error {
  readonly code = 'YOUTUBE_QUOTA_REFUSED' as const;
  earlierAttemptsMayHaveReachedYouTube = false;
  /** the HTTP status of the last earlier attempt when it was a real failure (>= 500 or 429). */
  priorFailureStatus?: number;
  /** true when the last earlier attempt failed at the network level (timeout, reset). */
  priorNetworkError?: boolean;
  constructor(readonly reason: YouTubeQuotaRefusal, readonly kind: YouTubeQuotaKind, readonly units: number) {
    super(`YOUTUBE_QUOTA_REFUSED:${reason}: ${units} unit(s) of ${kind} not admitted for this attempt`);
    this.name = 'YouTubeQuotaRefusedError';
  }
}

/** True when `error` is a ledger refusal (by name + code, so a second copy of this module still matches). */
export function isYouTubeQuotaRefusal(error: unknown): error is YouTubeQuotaRefusedError {
  const e = error as { name?: unknown; code?: unknown } | null;
  return !!e && e.name === 'YouTubeQuotaRefusedError' && e.code === 'YOUTUBE_QUOTA_REFUSED';
}

/** True when an earlier attempt before the refusal really failed (a 5xx / 429 answer or a network error). */
export function refusalFollowedRealFailure(error: unknown): boolean {
  if (!isYouTubeQuotaRefusal(error)) return false;
  return error.priorNetworkError === true || (typeof error.priorFailureStatus === 'number' && error.priorFailureStatus >= 429);
}

/**
 * G on 991a56f19 N-c / N-c-1 / N-c-3 / nit: the typed HTTP answer every admin surface gives for a ledger refusal, or
 * null when `error` is not one. 503 when the ledger was unreadable (quota_unknown: the service is degraded), else 429.
 */
export function youtubeQuotaRefusalResponse(error: unknown): {
  status: 429 | 503;
  body: {
    error: string; code: 'YOUTUBE_QUOTA_REFUSED'; reason: string; kind: string; units: number;
    earlier_attempts_may_have_reached_youtube: boolean;
  };
} | null {
  if (!isYouTubeQuotaRefusal(error)) return null;
  const earlier = error.earlierAttemptsMayHaveReachedYouTube === true;
  const reason = String(error.reason ?? 'quota');
  return {
    status: reason === 'quota_unknown' ? 503 : 429,
    body: {
      error: earlier
        ? 'YouTube quota refused for this attempt; earlier attempts of this request may have reached YouTube'
        : 'YouTube quota refused for this attempt',
      code: 'YOUTUBE_QUOTA_REFUSED',
      reason,
      kind: String(error.kind ?? 'intelligence'),
      units: Number(error.units ?? 0),
      earlier_attempts_may_have_reached_youtube: earlier,
    },
  };
}

const YOUTUBE_HOSTS = new Set(['www.googleapis.com', 'youtube.googleapis.com']);

/** True for any YouTube Data API v3 URL (incl. the upload host path), decided on the PARSED URL, never a name. */
export function isYouTubeDataApiUrl(rawUrl: string): boolean {
  let u: URL;
  try { u = new URL(rawUrl); } catch { return false; }
  return YOUTUBE_HOSTS.has(u.hostname.toLowerCase()) && /\/youtube\/v3(\/|$)/.test(u.pathname);
}

/**
 * Unit cost per resource + method, from Google's published YouTube Data API v3 quota costs (the quota calculator; taken
 * from the documentation, NOT verified against live billing): list = 1, search.list = 100, most insert / update /
 * delete = 50, videos.insert = 1,600, captions.list 50 / download 200 / insert 400 / update 450 / delete 50.
 * G on 302ba0790 N6: an UNKNOWN resource, an unparseable URL or a method a known resource does not cost is charged the
 * LARGEST published single cost (videos.insert, 1,600): truly conservative, never under-counted.
 */
export const YOUTUBE_UNIT_COSTS = {
  list: 1,
  search: 100,
  write: 50,
  videoUpload: 1600,
  captionsList: 50,
  captionsDownload: 200,
  captionsInsert: 400,
  captionsUpdate: 450,
  unknown: 1600,
} as const;

/** resource -> method -> units (a resource not listed, or a method it does not list, costs YOUTUBE_UNIT_COSTS.unknown). */
const COSTS_BY_RESOURCE: Record<string, Partial<Record<'GET' | 'POST' | 'PUT' | 'DELETE', number>>> = {
  search: { GET: 100 },
  videos: { GET: 1, POST: 1600, PUT: 50, DELETE: 50 },
  thumbnails: { POST: 50 },
  commentthreads: { GET: 1, POST: 50 },
  comments: { GET: 1, POST: 50, PUT: 50, DELETE: 50 },
  channels: { GET: 1, PUT: 50 },
  channelsections: { GET: 1, POST: 50, PUT: 50, DELETE: 50 },
  playlists: { GET: 1, POST: 50, PUT: 50, DELETE: 50 },
  playlistitems: { GET: 1, POST: 50, PUT: 50, DELETE: 50 },
  subscriptions: { GET: 1, POST: 50, DELETE: 50 },
  activities: { GET: 1 },
  videocategories: { GET: 1 },
  i18nlanguages: { GET: 1 },
  i18nregions: { GET: 1 },
  members: { GET: 1 },
  membershipslevels: { GET: 1 },
  watermarks: { POST: 50 },
};

/** The reads the native-post YouTube source makes (backend/services/platformAdapters/youtubeAdapter.ts YouTubeRead). */
export type YouTubeNativeReadResource = 'channels' | 'playlistItems' | 'commentThreads' | 'comments';
const NATIVE_READ_RESOURCES: ReadonlySet<string> = new Set<YouTubeNativeReadResource>(['channels', 'playlistItems', 'commentThreads', 'comments']);

/**
 * Units one GET page of a native-post read costs, from the SAME table youtubeUnitsFor prices a URL with, so a caller
 * (the 5b-pre meteredYouTubeRead decorator) can price a read without holding its own YouTube Data API URL literal.
 * Only the four native read resources are priced: anything else THROWS (YOUTUBE_READ_RESOURCE_UNKNOWN), never 0 and
 * never a guess - a read that cannot be priced must not be sent.
 */
export function youtubeReadUnitsFor(resource: YouTubeNativeReadResource): number {
  if (typeof resource !== 'string' || !NATIVE_READ_RESOURCES.has(resource)) {
    throw new Error(`YOUTUBE_READ_RESOURCE_UNKNOWN: ${String(resource).slice(0, 40)} is not a native read resource`);
  }
  const cost = COSTS_BY_RESOURCE[resource.toLowerCase()]?.GET;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) {
    throw new Error(`YOUTUBE_READ_RESOURCE_UNKNOWN: no GET cost for ${resource}`);
  }
  return cost;
}

export function youtubeUnitsFor(rawUrl: string, method = 'GET'): number {
  let u: URL;
  try { u = new URL(rawUrl); } catch { return YOUTUBE_UNIT_COSTS.unknown; }
  const m = /\/youtube\/v3\/([a-zA-Z0-9]+)(\/[^?]*)?/.exec(u.pathname);
  const resource = (m?.[1] ?? '').toLowerCase();
  const sub = (m?.[2] ?? '').toLowerCase();
  const verb = String(method || 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE';
  if (resource === 'captions') {
    if (verb === 'GET') return sub && sub !== '/' ? YOUTUBE_UNIT_COSTS.captionsDownload : YOUTUBE_UNIT_COSTS.captionsList;
    if (verb === 'POST') return YOUTUBE_UNIT_COSTS.captionsInsert;
    if (verb === 'PUT') return YOUTUBE_UNIT_COSTS.captionsUpdate;
    if (verb === 'DELETE') return YOUTUBE_UNIT_COSTS.write;
    return YOUTUBE_UNIT_COSTS.unknown;
  }
  // videos/rate, videos/reportAbuse (POST 50) and videos/getRating (GET 1): the sub-path, not videos.insert.
  if (resource === 'videos' && sub && sub !== '/') return verb === 'GET' ? YOUTUBE_UNIT_COSTS.list : YOUTUBE_UNIT_COSTS.write;
  const cost = COSTS_BY_RESOURCE[resource]?.[verb];
  return typeof cost === 'number' ? cost : YOUTUBE_UNIT_COSTS.unknown;
}

/** YYYY-MM-DD in America/Los_Angeles (Google's quota day). */
export function pacificQuotaDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * G on 302ba0790 N7 / G on 991a56f19 N-e: env values go through the ONE parser shared with config/env.schema.ts
 * (strict number syntax, range, integer where required; an unusable SET value warns once and is the default).
 */
export { YOUTUBE_PUBLISH_RESERVE_FLOOR };

/**
 * G on 302ba0790 N8 (CT takes it to the owner): these limits are GLOBAL. The intelligence sub-cap is one budget shared
 * by ALL tenants, and the daily total pools every Google project / API key behind the YouTube sources (the ledger keys
 * on the Pacific day only). Per-tenant or per-project budgets are not implemented.
 */
export function youtubeQuotaLimits(env: Record<string, string | undefined> = process.env) {
  const daily = youtubeQuotaEnvValue('YOUTUBE_DAILY_QUOTA_UNITS', env.YOUTUBE_DAILY_QUOTA_UNITS);
  const publishFraction = youtubeQuotaEnvValue('YOUTUBE_PUBLISH_RESERVE_FRACTION', env.YOUTUBE_PUBLISH_RESERVE_FRACTION);
  const intelFraction = youtubeQuotaEnvValue('YOUTUBE_INTELLIGENCE_SUBCAP_FRACTION', env.YOUTUBE_INTELLIGENCE_SUBCAP_FRACTION);
  const readPool = Math.floor(daily * (1 - publishFraction));
  return { daily, readPool, publishReserve: daily - readPool, intelligenceCap: Math.floor(readPool * intelFraction) };
}

const KEY_TTL_SECONDS = 48 * 3600;
export const youtubeQuotaKeys = (date: string) => ({
  total: `yt:q:{${date}}:total`,
  read: `yt:q:{${date}}:read`,
  intelligence: `yt:q:{${date}}:intelligence`,
  exhausted: `yt:q:{${date}}:exhausted`,
});

/**
 * Lua (one slot via the hash tag): refuse if the day is marked exhausted or any limit would be exceeded; otherwise
 * INCRBY every counter and set the TTL. KEYS: total, read, intelligence, exhausted. ARGV: units, daily, readPool,
 * intelligenceCap, ttl. Returns 1 admitted, 0 over a limit, -1 exhausted.
 */
const DEBIT_INTELLIGENCE_SCRIPT = `
if redis.call('EXISTS', KEYS[4]) == 1 then return -1 end
local units = tonumber(ARGV[1])
local total = tonumber(redis.call('GET', KEYS[1]) or '0')
local read = tonumber(redis.call('GET', KEYS[2]) or '0')
local intel = tonumber(redis.call('GET', KEYS[3]) or '0')
if total + units > tonumber(ARGV[2]) or read + units > tonumber(ARGV[3]) or intel + units > tonumber(ARGV[4]) then return 0 end
for i = 1, 3 do
  redis.call('INCRBY', KEYS[i], units)
  redis.call('EXPIRE', KEYS[i], tonumber(ARGV[5]))
end
return 1
`;

export interface YouTubeQuotaDeps {
  redis: () => Pick<IORedis, 'eval' | 'set'>;
  now: () => Date;
  env: Record<string, string | undefined>;
  /** Max wait for one ledger command (G N1). Default LEDGER_COMMAND_TIMEOUT_MS. */
  timeoutMs?: number;
}

/**
 * G on 302ba0790 N1: the shared BullMQ client has maxRetriesPerRequest null, no command timeout and an offline queue,
 * so with Redis down a ledger command QUEUES FOREVER and 'quota_unknown' (fail closed) was unreachable: the caller hung.
 * Every ledger command is raced against this timeout; a timeout is 'quota_unknown' (the request is NOT made). A command
 * that later runs anyway can only over-count (conservative: it never admits a request).
 */
export const LEDGER_COMMAND_TIMEOUT_MS = 2000;

class LedgerTimeoutError extends Error {
  constructor() { super('youtube quota ledger command timed out'); this.name = 'LedgerTimeoutError'; }
}

function withLedgerTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new LedgerTimeoutError()), ms); });
  return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function defaultDeps(): YouTubeQuotaDeps {
  return {
    // Lazy: the queue client is only loaded when a YouTube request is actually metered.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    redis: () => require('../../queue/bullmqClient').getSharedRedisClient(),
    now: () => new Date(),
    env: process.env,
  };
}

/**
 * Debit `units` of intelligence before ONE request attempt. Throws YouTubeQuotaRefusedError when not admitted:
 * over a limit ('quota'), the day already exhausted ('quota_exhausted'), or the ledger unreadable ('quota_unknown',
 * fail closed). Never returns without either admitting or throwing.
 */
export async function debitYouTubeIntelligence(units: number, deps: YouTubeQuotaDeps = defaultDeps()): Promise<void> {
  const keys = youtubeQuotaKeys(pacificQuotaDate(deps.now()));
  const limits = youtubeQuotaLimits(deps.env);
  let result: unknown;
  try {
    result = await withLedgerTimeout(Promise.resolve(deps.redis().eval(
      DEBIT_INTELLIGENCE_SCRIPT, 4, keys.total, keys.read, keys.intelligence, keys.exhausted,
      String(units), String(limits.daily), String(limits.readPool), String(limits.intelligenceCap), String(KEY_TTL_SECONDS),
    )), deps.timeoutMs ?? LEDGER_COMMAND_TIMEOUT_MS);
  } catch {
    throw new YouTubeQuotaRefusedError('quota_unknown', 'intelligence', units);
  }
  const r = Number(result);
  if (r === 1) return;
  throw new YouTubeQuotaRefusedError(r === -1 ? 'quota_exhausted' : 'quota', 'intelligence', units);
}

/** Google answered quotaExceeded: stop further reads for the rest of the Pacific day. Best-effort. */
export async function markYouTubeQuotaExhausted(deps: YouTubeQuotaDeps = defaultDeps()): Promise<void> {
  const keys = youtubeQuotaKeys(pacificQuotaDate(deps.now()));
  try {
    await withLedgerTimeout(Promise.resolve(deps.redis().set(keys.exhausted, '1', 'EX', KEY_TTL_SECONDS)), deps.timeoutMs ?? LEDGER_COMMAND_TIMEOUT_MS);
  } catch { /* reads still fail closed on the next debit if Redis is down (and that debit now times out to quota_unknown) */ }
}

/** True when a YouTube error response body is a daily-quota refusal (reason quotaExceeded / dailyLimitExceeded). */
export function isYouTubeQuotaExceededBody(body: string): boolean {
  return /"reason"\s*:\s*"(quotaExceeded|dailyLimitExceeded)"/.test(body);
}

/**
 * The guard the external-API fetch path calls BEFORE every attempt: a no-op for non-YouTube URLs; for a YouTube Data
 * API URL it debits the attempt's units as intelligence or throws YouTubeQuotaRefusedError.
 */
export async function meterExternalYouTubeAttempt(url: string, method = 'GET', deps?: YouTubeQuotaDeps): Promise<void> {
  if (!isYouTubeDataApiUrl(url)) return;
  await debitYouTubeIntelligence(youtubeUnitsFor(url, method), deps);
}

/** After a YouTube response: if Google says the daily quota is spent, mark the day exhausted. Reads a CLONE. */
export async function observeExternalYouTubeResponse(url: string, response: Response, deps?: YouTubeQuotaDeps): Promise<void> {
  if (!isYouTubeDataApiUrl(url) || response.status !== 403) return;
  try {
    const body = await response.clone().text();
    if (isYouTubeQuotaExceededBody(body)) await markYouTubeQuotaExhausted(deps);
  } catch { /* unreadable body: nothing to mark */ }
}

/**
 * Owner decision 2026-12-09 (via CT): keep the intelligence cap and REDUCE how often YouTube trend sources are called,
 * so they fit ~10 searches/day until Google grants the quota increase. YouTube trend calls are user-triggered (campaign
 * optimise-week, /api/trends/*, recommendation simulation); the 2-hour intelligencePolling cron is intent-gated and does
 * not fire today. The lever is the result cache: a YouTube-host source keeps its trend result for at least
 * YOUTUBE_TREND_CACHE_TTL_MS (default 6 h) instead of the 12-minute default, so repeated actions reuse it. Every other
 * source keeps its own TTL. Raise the quota (and shorten this) once the increase is granted.
 */
export function trendCacheTtlMsFor(baseUrl: string | null | undefined, defaultTtlMs: number, env: Record<string, string | undefined> = process.env): number {
  if (!baseUrl || !isYouTubeDataApiUrl(baseUrl)) return defaultTtlMs;
  const minTtl = youtubeQuotaEnvValue('YOUTUBE_TREND_CACHE_TTL_MS', env.YOUTUBE_TREND_CACHE_TTL_MS);
  return Math.max(defaultTtlMs, minTtl);
}
