/**
 * trendFetching.ts
 *
 * High-level trend-fetching orchestrators that loop over all accessible API
 * sources for a company and aggregate results into TrendSignal arrays or
 * ExternalApiFetchSummary payloads.
 */
import { createHash } from 'crypto';
import {
  getCachedResponse,
  setCachedResponse,
  buildCacheKey,
  getCacheStats,
  clearLastRateLimitedSources,
  getLastRateLimitedSources,
} from '../redisExternalApiCache';
import { insertFromTrendApiResults } from '../intelligenceSignalStore';
import { getTrendRanking, getTrendRelevance, isOmnivyraEnabled } from '../omnivyraClientV1';
import { resolveAllAccountsForRequest } from '../providerAccountService';
import type {
  ExternalApiSource,
  TrendSignal,
  ExternalApiFetchResult,
  ExternalApiFetchSummary,
} from './types';
import { buildUsageUserId } from './usageLogging';
import { buildProfileRuntimeValues, DEFAULT_CACHE_TTL_MS } from './internalHelpers';
import { trendCacheTtlMsFor } from '../youtube/youtubeQuotaLedger';
import { getExternalApiSourcesForUser } from './userAccess';
import { getHealthForSource } from './dbHelpers';
import { executeWithAccountLoop, buildExternalApiRequest } from './execution';
import {
  normalizeTrendSignals,
  toTrendInput,
  mapOmnivyraTrends,
  applyRankingOrder,
  lastSignalConfidenceSummary,
} from './responseMapping';
import { buildMissingEnvPlaceholders } from './requestValidation';

const logCacheEvent = (type: 'CACHE_HIT' | 'CACHE_MISS', input: { source: string }) => {
  console.log(`EXTERNAL_API_${type}`, { source: input.source });
};

/**
 * G on 302ba0790 N3 / G on 991a56f19 B1: the trend cache key. Per COMPANY (two users of one company share one result
 * when they make the SAME request) and it hashes the EFFECTIVE request: the request buildExternalApiRequest actually
 * builds from the per-user merged source (mergeSourceWithAccess: query_params_override / headers_override /
 * api_key_env_name) and the runtime values - method, URL with query, headers, key env name - with secrets MASKED
 * (maskedUrl / maskedHeaders). So a user whose overrides shape the request differently, or an admin edit to the
 * source, never reads another request's cached answer.
 * DECIDED (CT, 12-10): no provider-account id in the key. The cached payload is public trend data fixed by the request,
 * so an identical merged request returns the same answer whichever account pays; splitting by account only spends quota.
 */
type TrendCacheKeyInput = {
  source: ExternalApiSource;
  companyId: string | null | undefined;
  usageUserId: string;
  geo?: string;
  category?: string;
  runtimeValues: Record<string, unknown>;
};

/**
 * G on 13af313b0 NB-2: the exact string the request hash is taken over. Exported so a test can prove what goes INTO
 * the hash (the masked request, the raw templates such as {{YT_TEST_KEY}}) and that no resolved secret ever does;
 * the hash itself cannot show that.
 */
export function trendCacheKeyMaterial(input: TrendCacheKeyInput): string {
  const stable = (v: Record<string, unknown>) => JSON.stringify(Object.keys(v).sort().map((k) => [k, v[k]]));
  let effective: Record<string, unknown>;
  try {
    // Credential-free build (the account's own key is not part of the request SHAPE); secrets are masked anyway.
    const { details } = buildExternalApiRequest(input.source, {
      queryParams: { geo: input.geo, category: input.category },
      runtimeValues: input.runtimeValues as Record<string, string>,
      accountCredentials: null,
    });
    effective = {
      method: String(details.method ?? 'GET').toUpperCase(),
      url: details.maskedUrl ?? '',
      headers: stable((details.maskedHeaders ?? {}) as Record<string, unknown>),
    };
  } catch {
    // A source that cannot be built still keys on every field that shapes its request (never a shared key).
    const src = input.source as ExternalApiSource & Record<string, unknown>;
    effective = { base_url: src.base_url ?? '', method: src.method ?? null, query_params: src.query_params ?? null, headers: src.headers ?? null };
  }
  const keyEnv = (input.source as ExternalApiSource & { api_key_env_name?: unknown }).api_key_env_name ?? null;
  // G B1-a: masking hides WHICH env placeholder a template names ({{A_KEY}} and {{B_KEY}} both mask to ****), so the
  // raw merged query_params / headers TEMPLATES are hashed too (the configured strings, never resolved env values).
  const src = input.source as ExternalApiSource & Record<string, unknown>;
  const templates = {
    tq: stable(((src.query_params ?? {}) as Record<string, unknown>)),
    th: stable(((src.headers ?? {}) as Record<string, unknown>)),
  };
  return stable({ ...effective, ...templates, key_env: keyEnv, rv: stable(input.runtimeValues ?? {}) });
}

export function trendCacheKey(input: TrendCacheKeyInput): string {
  const requestHash = createHash('sha256').update(trendCacheKeyMaterial(input)).digest('hex').slice(0, 16);
  const scope = input.companyId ? `co:${input.companyId}` : `user:${input.usageUserId}`;
  return `${buildCacheKey({ apiId: input.source.id, geo: input.geo, category: input.category, userId: scope })}::rq:${requestHash}`;
}

/**
 * N4: cached trend results carry the time they were fetched. A pre-envelope entry reads with createdAt null.
 * G on 991a56f19 N-d (accepted): entries written before the envelope (and under the old per-user key) are simply never
 * read again under the new key and expire within one TTL; no migration is needed.
 */
type TrendCacheEnvelope = { __trendCacheV: 1; payload: unknown; created_at: string };
async function readTrendCache(key: string, apiId: string): Promise<{ payload: any; createdAt: string | null } | null> {
  const cached = await getCachedResponse<any>(key, apiId);
  if (!cached) return null;
  if (cached && typeof cached === 'object' && (cached as TrendCacheEnvelope).__trendCacheV === 1) {
    return { payload: (cached as TrendCacheEnvelope).payload, createdAt: (cached as TrendCacheEnvelope).created_at ?? null };
  }
  return { payload: cached, createdAt: null };
}
async function writeTrendCache(key: string, payload: unknown, ttlMs: number): Promise<void> {
  const envelope: TrendCacheEnvelope = { __trendCacheV: 1, payload, created_at: new Date().toISOString() };
  await setCachedResponse(key, envelope, ttlMs);
}

export async function fetchTrendsFromApis(
  companyId?: string | null,
  geo?: string,
  category?: string,
  options?: {
    recordHealth?: boolean;
    minReliability?: number;
    userId?: string | null;
    selectedApiIds?: string[] | null;
    feature?: string | null;
    /**
     * G on 991a56f19 N-c: filled with every source the YouTube quota ledger refused (no request made), so a caller
     * can say "quota refused" instead of "no data". The return type stays TrendSignal[] for existing callers.
     */
    quotaRefusals?: Array<{ source_id: string; source_name: string; reason: string }>;
  }
): Promise<TrendSignal[]> {
  const userId = options?.userId ?? null;
  const usageUserId = buildUsageUserId(userId, companyId);
  const selectedApiIds = options?.selectedApiIds;
  if (Array.isArray(selectedApiIds) && selectedApiIds.length === 0) return [];
  const profileRuntimeValues = await buildProfileRuntimeValues(companyId);
  const sources = await getExternalApiSourcesForUser(companyId, userId, selectedApiIds);
  if (sources.length === 0) return [];

  const results: Array<{
    source: ExternalApiSource;
    payload: any;
    health?: { freshness_score: number; reliability_score: number } | null;
    health_score?: number | null;
    /** N4: true when the payload came from the trend cache (no provider request). */
    cache_hit?: boolean;
    /** N4: the time a cached payload was fetched. */
    detected_at?: string;
  }> = [];
  const recordHealth = options?.recordHealth ?? true;
  const minReliability = options?.minReliability ?? 0;
  clearLastRateLimitedSources();

  for (const source of sources) {
    const allAccounts = await resolveAllAccountsForRequest(source.id);
    const primaryAccountId = allAccounts[0]?.id ?? null;
    const health = await getHealthForSource(source, primaryAccountId);
    const reliability = health?.reliability_score ?? 1;
    if (reliability < minReliability) {
      console.warn('EXTERNAL_API_SKIP_UNRELIABLE', { source: source.name });
      continue;
    }

    const cacheKey = trendCacheKey({ source, companyId, usageUserId, geo, category, runtimeValues: profileRuntimeValues ?? {} });
    const cached = await readTrendCache(cacheKey, source.id);
    if (cached) {
      // N4: a cache hit made NO provider request: no fresh success, no health update; the result keeps the time it
      // was fetched (detected_at) and says it came from the cache.
      logCacheEvent('CACHE_HIT', { source: source.name });
      results.push({
        source,
        payload: cached.payload,
        health,
        health_score: null,
        cache_hit: true,
        ...(cached.createdAt ? { detected_at: cached.createdAt } : {}),
      });
      continue;
    }
    logCacheEvent('CACHE_MISS', { source: source.name });

    const loopResult = await executeWithAccountLoop({
      source,
      allAccounts,
      buildRequestFn: (credentials) => buildExternalApiRequest(source, {
        queryParams: { geo, category },
        runtimeValues: profileRuntimeValues,
        accountCredentials: credentials,
      }),
      usageUserId,
      feature: options?.feature ?? null,
      companyId: companyId ?? null,
      recordHealth,
    });

    if (loopResult.success && loopResult.payload !== null) {
      await writeTrendCache(cacheKey, loopResult.payload, trendCacheTtlMsFor(source.base_url, DEFAULT_CACHE_TTL_MS));
      results.push({
        source,
        payload: loopResult.payload,
        health: loopResult.health ?? health ?? undefined,
        health_score: loopResult.healthScore,
        cache_hit: false,
      });
    } else if (loopResult.quotaRefused) {
      options?.quotaRefusals?.push({ source_id: source.id, source_name: source.name, reason: loopResult.quotaRefused });
    }
  }

  if (results.length > 0) {
    void insertFromTrendApiResults(results, companyId ?? null).catch((err) => {
      console.warn('intelligenceSignalStore.insertFromTrendApiResults failed', err?.message ?? err);
    });
  }

  const normalized = normalizeTrendSignals(results);
  if (!isOmnivyraEnabled()) {
    return normalized;
  }

  const relevance = await getTrendRelevance({
    signals: normalized.map(toTrendInput),
    geo,
    category,
  });

  const withRelevance =
    relevance.status === 'ok'
      ? mapOmnivyraTrends(
          relevance.data?.relevant_trends ?? relevance.data?.trends,
          normalized
        )
      : normalized;

  if (relevance.status !== 'ok') {
    console.warn('OMNIVYRA_FALLBACK_TRENDS', { reason: relevance.error?.message });
  }

  const ranking = await getTrendRanking({
    signals: withRelevance.map(toTrendInput),
    geo,
    category,
  });

  if (ranking.status !== 'ok') {
    console.warn('OMNIVYRA_FALLBACK_RANKING', { reason: ranking.error?.message });
    return withRelevance;
  }

  const ordered = applyRankingOrder(
    ranking.data?.ranked_trends ?? ranking.data?.trends,
    withRelevance
  );

  return ordered.map((signal) => ({
    ...signal,
    omnivyra: {
      decision_id: ranking.decision_id,
      confidence: ranking.confidence,
      placeholders: ranking.placeholders,
      explanation: ranking.explanation,
      contract_version: ranking.contract_version,
      partial: ranking.partial,
    },
  }));
}

export async function fetchExternalTrends(
  companyId?: string | null,
  geo?: string,
  category?: string,
  options?: {
    recordHealth?: boolean;
    minReliability?: number;
    userId?: string | null;
    selectedApiIds?: string[] | null;
    feature?: string | null;
    runtimeOverrides?: Record<string, string>;
  }
): Promise<ExternalApiFetchSummary> {
  if (!companyId) {
    console.log('EXTERNAL_API_COMPANY_SCOPE', companyId);
    return {
      results: [],
      missing_env_placeholders: [],
      cache_stats: getCacheStats(),
      rate_limited_sources: [],
      signal_confidence_summary: lastSignalConfidenceSummary,
    };
  }
  const userId = options?.userId ?? null;
  const usageUserId = buildUsageUserId(userId, companyId);
  const selectedApiIds = options?.selectedApiIds;
  if (Array.isArray(selectedApiIds) && selectedApiIds.length === 0) {
    return {
      results: [],
      missing_env_placeholders: [],
      cache_stats: getCacheStats(),
      rate_limited_sources: [],
      signal_confidence_summary: lastSignalConfidenceSummary,
    };
  }
  const sources = await getExternalApiSourcesForUser(companyId, userId, selectedApiIds);
  const results: ExternalApiFetchResult[] = [];
  const missingEnv: string[] = [];
  const recordHealth = options?.recordHealth ?? true;
  const minReliability = options?.minReliability ?? 0;
  clearLastRateLimitedSources();

  const profileRuntimeValues = await buildProfileRuntimeValues(companyId);
  const runtimeValues = {
    ...profileRuntimeValues,
    ...(options?.runtimeOverrides && typeof options.runtimeOverrides === 'object' ? options.runtimeOverrides : {}),
  };
  if (typeof geo !== 'undefined' && geo != null) runtimeValues.geo = String(geo);
  if (typeof category !== 'undefined' && category != null) runtimeValues.category = String(category);

  const apiIds = sources.map((source) => source.id);
  console.log('EXTERNAL_API_SOURCES_USED', apiIds);

  for (const source of sources) {
    try {
      const allAccounts = await resolveAllAccountsForRequest(source.id);
      const primaryAccountId = allAccounts[0]?.id ?? null;
      const health = await getHealthForSource(source, primaryAccountId);
      const reliability = health?.reliability_score ?? 1;
      if (reliability < minReliability) {
        console.warn('EXTERNAL_API_SKIP_UNRELIABLE', {
          source: source.name,
          reason: 'unreliable source',
        });
        continue;
      }

      const cacheKey = trendCacheKey({ source, companyId, usageUserId, geo, category, runtimeValues });
      const cached = await readTrendCache(cacheKey, source.id);
      if (cached) {
        // N4: no provider request was made: no fresh success / health; the fetch time is carried.
        logCacheEvent('CACHE_HIT', { source: source.name });
        results.push({
          source,
          payload: cached.payload,
          health,
          health_score: null,
          cache_hit: true,
          ...(cached.createdAt ? { detected_at: cached.createdAt } : {}),
        });
        continue;
      }
      logCacheEvent('CACHE_MISS', { source: source.name });

      const loopResult = await executeWithAccountLoop({
        source,
        allAccounts,
        buildRequestFn: (credentials) => buildExternalApiRequest(source, {
          queryParams: { geo, category },
          runtimeValues,
          accountCredentials: credentials,
        }),
        usageUserId,
        feature: options?.feature ?? null,
        companyId: companyId ?? null,
        recordHealth,
      });

      if (loopResult.missingEnv.length > 0) missingEnv.push(...loopResult.missingEnv);

      if (loopResult.success && loopResult.payload !== null) {
        await writeTrendCache(cacheKey, loopResult.payload, trendCacheTtlMsFor(source.base_url, DEFAULT_CACHE_TTL_MS));
        results.push({
          source,
          payload: loopResult.payload,
          health: loopResult.health ?? health ?? undefined,
          health_score: loopResult.healthScore,
          cache_hit: false,
        });
      } else if (loopResult.quotaRefused) {
        // G on 991a56f19 N-c: reported as a refusal (no request made), not silently dropped as "no data".
        results.push({
          source,
          payload: null,
          health: loopResult.health ?? health ?? undefined,
          health_score: loopResult.healthScore,
          cache_hit: false,
          quota_refused: loopResult.quotaRefused,
        });
      } else if (loopResult.missingEnv.length > 0) {
        results.push({
          source,
          payload: null,
          health: loopResult.health ?? health ?? undefined,
          health_score: loopResult.healthScore,
          cache_hit: false,
          missing_env: loopResult.missingEnv,
        });
      }
    } catch (error) {
      console.warn('EXTERNAL_API_FETCH_ERROR', { source: source.name, error: (error as Error)?.message });
    }
  }

  return {
    results,
    missing_env_placeholders: buildMissingEnvPlaceholders(missingEnv),
    cache_stats: getCacheStats(),
    rate_limited_sources: [...getLastRateLimitedSources()],
    signal_confidence_summary: lastSignalConfidenceSummary,
  };
}

export async function fetchExternalApis(
  companyId: string,
  geo?: string,
  category?: string,
  options?: {
    recordHealth?: boolean;
    minReliability?: number;
    userId?: string | null;
    selectedApiIds?: string[] | null;
    feature?: string | null;
    runtimeOverrides?: Record<string, string>;
  }
): Promise<ExternalApiFetchSummary> {
  return fetchExternalTrends(companyId, geo, category, options);
}
