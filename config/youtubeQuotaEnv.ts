/**
 * WP-YT-LEDGER, G on 991a56f19 N-e: the ONE parser for the four YouTube quota variables. config/env.schema.ts and
 * backend/services/youtube/youtubeQuotaLedger.ts both use it, so the schema can never accept a value the ledger then
 * ignores (or the reverse). A value is used only when it is a real number (strict decimal / exponent syntax) inside
 * [min, max] (and an integer where `int`); anything else falls back to the default, and a SET but unusable value logs
 * one warning per variable and value, so a misconfiguration is visible instead of silently becoming the default.
 */
export type YoutubeQuotaEnvName =
  | 'YOUTUBE_DAILY_QUOTA_UNITS'
  | 'YOUTUBE_PUBLISH_RESERVE_FRACTION'
  | 'YOUTUBE_INTELLIGENCE_SUBCAP_FRACTION'
  | 'YOUTUBE_TREND_CACHE_TTL_MS';

/** N7: the publishing reserve never goes below this fraction of the day (a misconfiguration cannot starve publishing). */
export const YOUTUBE_PUBLISH_RESERVE_FLOOR = 0.3;

export const YOUTUBE_QUOTA_ENV: Record<YoutubeQuotaEnvName, { dflt: number; min: number; max: number; int: boolean }> = {
  YOUTUBE_DAILY_QUOTA_UNITS: { dflt: 10_000, min: 1, max: 10_000_000, int: true },
  YOUTUBE_PUBLISH_RESERVE_FRACTION: { dflt: 0.5, min: YOUTUBE_PUBLISH_RESERVE_FLOOR, max: 1, int: false },
  YOUTUBE_INTELLIGENCE_SUBCAP_FRACTION: { dflt: 0.2, min: 0, max: 1, int: false },
  YOUTUBE_TREND_CACHE_TTL_MS: { dflt: 6 * 3600 * 1000, min: 60 * 1000, max: 7 * 24 * 3600 * 1000, int: true },
};

const NUMBER_SYNTAX = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** The value to use, or undefined when it is unset or unusable (the caller then uses the default). No logging. */
export function parseYoutubeQuotaEnv(name: YoutubeQuotaEnvName, raw: string | undefined): number | undefined {
  const spec = YOUTUBE_QUOTA_ENV[name];
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim();
  if (t === '' || !NUMBER_SYNTAX.test(t)) return undefined;
  const v = Number(t);
  if (!Number.isFinite(v) || v < spec.min || v > spec.max) return undefined;
  if (spec.int && !Number.isInteger(v)) return undefined;
  return v;
}

const warned = new Set<string>();

/** The value the ledger uses: the parsed value, else the default; a SET but unusable value warns (once per value). */
export function youtubeQuotaEnvValue(
  name: YoutubeQuotaEnvName,
  raw: string | undefined,
  warn: (message: string) => void = (m) => console.warn(m),
): number {
  const spec = YOUTUBE_QUOTA_ENV[name];
  const v = parseYoutubeQuotaEnv(name, raw);
  if (v !== undefined) return v;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const k = `${name}=${raw}`;
    if (!warned.has(k)) {
      warned.add(k);
      warn(`[youtube-quota] ${name} is set but unusable (needs ${spec.int ? 'an integer' : 'a number'} in ${spec.min}..${spec.max}); using the default ${spec.dflt}`);
    }
  }
  return spec.dflt;
}

/** Test seam: forget which values already warned. */
export function resetYoutubeQuotaEnvWarnings(): void {
  warned.clear();
}
