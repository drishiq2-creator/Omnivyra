/**
 * 5b-pre (SOCIAL-3E; design approved by CT 2026-12-10/11): the native YouTube meter over the WP-YT-LEDGER daily quota
 * ledger (youtubeQuotaLedger.ts, YT-01). It meters the two native paths the ledger did not cover yet:
 *
 *   - meteredYouTubeRead: the read seam of the native-post source (channels / playlistItems / commentThreads /
 *     comments). ONE atomic debit BEFORE each request; a refusal never reaches the request.
 *   - meterYouTubeReplyWrite: a reply sent by the community-AI connector. Counted HONESTLY (CT Q1: the ledger mirrors
 *     Google's real spend), never refused, never throws into the send path (C2).
 *
 * Both run on the ledger's day keys (same hash tag, so each script is single-slot), its limits, its unit prices and
 * its exhausted marker. A per-company counter (read:<companyId> / write:<companyId>) records who spent the units; it
 * is NOT a per-company budget (the limits stay global, ledger G N8).
 *
 * No company (null / undefined / blank) is a typed refusal before ANY ledger or provider call (R10): a read with no
 * tenant to charge is never made.
 */
import type IORedis from 'ioredis';
import { ProviderRequestError } from '../engagement/providerRequestError';
import {
  YouTubeQuotaRefusedError,
  LEDGER_COMMAND_TIMEOUT_MS,
  YOUTUBE_UNIT_COSTS,
  markYouTubeQuotaExhausted,
  pacificQuotaDate,
  youtubeQuotaKeys,
  youtubeQuotaLimits,
  youtubeReadUnitsFor,
  type YouTubeNativeReadResource,
  type YouTubeQuotaDeps,
} from './youtubeQuotaLedger';
import type { YouTubeRead } from '../platformAdapters/youtubeAdapter';

/** The ledger's key TTL (48 h): a day's counters outlive the Pacific day they belong to. */
const KEY_TTL_SECONDS = 48 * 3600;

/** A native YouTube read or reply with no company to charge: refused before any ledger or provider call. */
export class YouTubeMeterNoTenantError extends Error {
  readonly code = 'YT_METER_NO_TENANT' as const;
  constructor(where: string) {
    super(`YT_METER_NO_TENANT: ${where} has no company to meter YouTube quota against; nothing was sent`);
    this.name = 'YouTubeMeterNoTenantError';
  }
}

/** The company id, or a YouTubeMeterNoTenantError when it is missing or blank. */
export function requireYouTubeMeterCompany(companyId: unknown, where: string): string {
  if (typeof companyId !== 'string' || companyId.trim() === '') throw new YouTubeMeterNoTenantError(where);
  return companyId;
}

export function youtubeNativeMeterKeys(date: string, companyId: string) {
  const day = youtubeQuotaKeys(date);
  return {
    total: day.total,
    read: day.read,
    write: `yt:q:{${date}}:write`,
    exhausted: day.exhausted,
    readCompany: `yt:q:{${date}}:read:${companyId}`,
    writeCompany: `yt:q:{${date}}:write:${companyId}`,
  };
}

/**
 * Read debit (one slot via the day hash tag). KEYS: total, read, read:<company>, exhausted. ARGV: units, daily,
 * readPool, ttl. Returns -1 when the day is marked exhausted, 0 when total or read would pass its limit, else INCRBY
 * the three counters and 1. Never decrements (an aborted or failed read keeps its debit: C3).
 */
export const YOUTUBE_NATIVE_READ_DEBIT_SCRIPT = `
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

/**
 * Reply-write debit. KEYS: total, read, write, write:<company>. ARGV: units, ttl. Never refuses: the reply is counted
 * on the total AND the read pool (CT Q1), so a reply burst lowers read headroom, and a burst beyond the read pool
 * eats into the publish reserve (documented; owner question).
 */
export const YOUTUBE_REPLY_WRITE_DEBIT_SCRIPT = `
local units = tonumber(ARGV[1])
for i = 1, 4 do
  redis.call('INCRBY', KEYS[i], units)
  redis.call('EXPIRE', KEYS[i], tonumber(ARGV[2]))
end
return 1
`;

export type YouTubeNativeMeterDeps = YouTubeQuotaDeps;

function defaultDeps(): YouTubeNativeMeterDeps {
  return {
    // Lazy: the queue client is only loaded when a YouTube request is actually metered (as the ledger does).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    redis: () => require('../../queue/bullmqClient').getSharedRedisClient() as Pick<IORedis, 'eval' | 'set'>,
    now: () => new Date(),
    env: process.env,
  };
}

/** The ledger's command timeout (G N1: the shared client queues forever with Redis down). Not exported there. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('youtube native meter: ledger command timed out')), ms);
  });
  return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

const DAILY_QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded']);

/** Google's answer that the project's DAILY quota is spent (not a per-minute rate limit). */
function isDailyQuotaAnswer(error: unknown): boolean {
  return error instanceof ProviderRequestError
    && error.provider === 'youtube'
    && typeof error.providerCode === 'string'
    && DAILY_QUOTA_REASONS.has(error.providerCode);
}

function abortErrorOf(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * The read seam, metered: before EACH read, one atomic debit of the resource's units on total + read +
 * read:<companyId>. Refused => YouTubeQuotaRefusedError ('quota' over a limit, 'quota_exhausted' when the day is
 * marked, 'quota_unknown' when the ledger is unreadable: fail closed), and the read is NOT made. A signal already
 * aborted makes no debit and no read. A debit is never refunded. A Google daily-quota answer marks the day exhausted
 * and the SAME error is rethrown.
 */
export function meteredYouTubeRead(
  scope: { companyId: string },
  get: YouTubeRead,
  deps: YouTubeNativeMeterDeps = defaultDeps(),
): YouTubeRead {
  const companyId = requireYouTubeMeterCompany(scope?.companyId, 'meteredYouTubeRead');
  return async (resource, params, token, signal) => {
    if (signal?.aborted) throw abortErrorOf(signal);
    // The ledger's price (YT-01 7d1c0f27f): an unpriceable resource THROWS here, before any debit or request.
    const units = youtubeReadUnitsFor(resource as YouTubeNativeReadResource);
    const keys = youtubeNativeMeterKeys(pacificQuotaDate(deps.now()), companyId);
    const limits = youtubeQuotaLimits(deps.env);
    let result: unknown;
    try {
      result = await withTimeout(Promise.resolve(deps.redis().eval(
        YOUTUBE_NATIVE_READ_DEBIT_SCRIPT, 4, keys.total, keys.read, keys.readCompany, keys.exhausted,
        String(units), String(limits.daily), String(limits.readPool), String(KEY_TTL_SECONDS),
      )), deps.timeoutMs ?? LEDGER_COMMAND_TIMEOUT_MS);
    } catch {
      throw new YouTubeQuotaRefusedError('quota_unknown', 'read', units);
    }
    // Only the script's own integer replies mean something (G F2 on 5271b3d73): -1 the day is marked, 0 over a limit
    // (a definite 'quota'), 1 admitted. Anything else (null, a string, NaN, another number) is an unreadable ledger
    // answer: 'quota_unknown', fail closed, never 'quota'.
    if (result === -1) throw new YouTubeQuotaRefusedError('quota_exhausted', 'read', units);
    if (result === 0) throw new YouTubeQuotaRefusedError('quota', 'read', units);
    if (result !== 1) throw new YouTubeQuotaRefusedError('quota_unknown', 'read', units);
    try {
      return await get(resource, params, token, signal);
    } catch (error) {
      if (isDailyQuotaAnswer(error)) await markYouTubeQuotaExhausted(deps);
      throw error;
    }
  };
}

/**
 * Count ONE reply write (YOUTUBE_UNIT_COSTS.write) on total + read + write + write:<companyId>. Never refused and
 * never throws (C2): a ledger failure is logged and the send goes ahead unchanged. A missing company THROWS
 * YouTubeMeterNoTenantError: the caller refuses the send (CT D2).
 */
export async function meterYouTubeReplyWrite(
  scope: { companyId: string },
  deps: YouTubeNativeMeterDeps = defaultDeps(),
): Promise<void> {
  const companyId = requireYouTubeMeterCompany(scope?.companyId, 'meterYouTubeReplyWrite');
  try {
    const keys = youtubeNativeMeterKeys(pacificQuotaDate(deps.now()), companyId);
    await withTimeout(Promise.resolve(deps.redis().eval(
      YOUTUBE_REPLY_WRITE_DEBIT_SCRIPT, 4, keys.total, keys.read, keys.write, keys.writeCompany,
      String(YOUTUBE_UNIT_COSTS.write), String(KEY_TTL_SECONDS),
    )), deps.timeoutMs ?? LEDGER_COMMAND_TIMEOUT_MS);
  } catch (error) {
    const name = typeof (error as { name?: unknown })?.name === 'string' ? String((error as { name: string }).name).slice(0, 40) : 'Error';
    console.error(`[youtubeNativeMeter] reply write NOT counted (ledger unavailable: ${name}); the send goes ahead`);
  }
}
