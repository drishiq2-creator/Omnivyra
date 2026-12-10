/**
 * Design Performance Service — rolls EXISTING analytics up to Template /
 * Collection / Campaign Design System via the asset attribution stamp, then
 * scores deterministically. Reuses `content_analytics` (the existing analytics
 * pipeline) — no duplicate analytics model. Best-effort: missing tables / no
 * data yield empty results so the rest of the surface is unaffected.
 */

import { supabase } from '../../db/supabaseClient';
import {
  type AssetPerformance,
  type PerfRollup,
  type PerformanceScore,
  aggregateTemplateMetrics,
  aggregateCollectionMetrics,
  aggregateCampaignDesignMetrics,
  aggregateFamilyMetrics,
  scorePerformance,
  weakAssetFamilies,
  toHistoricalCompatibility,
  performanceReasons,
} from '../../../lib/creator-templates/designPerformance';
import { buildDesignAttribution, type DesignAttribution } from '../../../lib/creator-templates/designAttribution';
import { getCampaignDesignSystem } from './campaignDesignSystemService';

/* ── Pure orchestration (testable without DB) ──────────────────────────── */

export interface ScoredRollup extends PerfRollup { performance: PerformanceScore }
export interface CampaignPerformance {
  /** HP-4 (a): 'unreadable' when the analytics (or campaign) read FAILED - never shown as "nothing measured". */
  readState: 'ok' | 'unreadable';
  assetCount: number;
  templates: ScoredRollup[];
  collections: ScoredRollup[];
  campaignDesign: ScoredRollup | null;
  weakFamilies: string[];
  recommendations: string[];
}

function scoreSort(rollups: PerfRollup[]): ScoredRollup[] {
  return rollups
    .map((r) => ({ ...r, performance: scorePerformance(r) }))
    .sort((a, b) => (b.performance.score - a.performance.score) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * HP-4 (#499 consumer check, CT 2026-12-10): since #499 a published post whose analytics could not be read has no
 * row, so "no measured assets" no longer means "nothing published". `publishedCount`: the published posts in scope,
 * null when it could not be read, undefined when the caller did not supply it (pure callers).
 */
function emptyRecommendation(publishedCount: number | null | undefined): string {
  if (typeof publishedCount === 'number' && publishedCount > 0) {
    // CT G F5 (2026-12-10): a post measured WITHOUT a design link is skipped by the rollup, so the honest claim is
    // "no design-linked measurement", never "not measured".
    return `No measurements yet: none of the ${publishedCount} published posts has measured performance linked to a design.`;
  }
  if (publishedCount === 0 || publishedCount === undefined) {
    return 'No measured performance yet — publish assets to build design-system intelligence.';
  }
  return 'No measured performance yet.'; // the published count is unknown: claim neither
}

function buildRecommendations(templates: ScoredRollup[], collections: ScoredRollup[], weakFamilies: string[], assetCount: number, publishedCount?: number | null): string[] {
  const out: string[] = [];
  if (assetCount === 0) return [emptyRecommendation(publishedCount)];
  const topCollection = collections[0];
  if (topCollection && topCollection.performance.score >= 60) out.push(`Reuse your strongest collection — ${topCollection.performance.score}/100 measured performance.`);
  const weakTemplate = [...templates].reverse().find((t) => t.impressions > 0 && t.performance.score < 40);
  if (weakTemplate) out.push(`Replace under-performing templates (lowest scored ${weakTemplate.performance.score}/100).`);
  for (const f of weakFamilies) out.push(`Strengthen ${f}: missing or under-performing in this campaign.`);
  if (!out.length) out.push('Performance is healthy across templates and families.');
  return out;
}

/** Build the deterministic dashboard payload from measured assets. */
export function buildCampaignPerformance(assets: AssetPerformance[], requiredFamilies: string[] = [], publishedCount?: number | null): CampaignPerformance {
  const templates = scoreSort(aggregateTemplateMetrics(assets));
  const collections = scoreSort(aggregateCollectionMetrics(assets));
  const campaignDesign = scoreSort(aggregateCampaignDesignMetrics(assets));
  const families = aggregateFamilyMetrics(assets);
  const weakFamilies = weakAssetFamilies(families, requiredFamilies);
  return {
    readState: 'ok',
    assetCount: assets.length,
    templates,
    collections,
    campaignDesign: campaignDesign[0] ?? null,
    weakFamilies,
    recommendations: buildRecommendations(templates, collections, weakFamilies, assets.length, publishedCount),
  };
}

/** HP-4 (a): a failed read. Callers answer it as unreadablePerformance(), never as an empty (unmeasured) result. */
class DesignPerformanceUnreadable extends Error {
  constructor(what: string) { super(`design_performance_unreadable:${what}`); }
}

export const PERFORMANCE_UNREADABLE_MESSAGE = 'Performance could not be read right now.';

/** The answer when the read failed: no rollups, no count, no publish advice. */
function unreadablePerformance(): CampaignPerformance {
  return {
    readState: 'unreadable', assetCount: 0, templates: [], collections: [], campaignDesign: null, weakFamilies: [],
    recommendations: [PERFORMANCE_UNREADABLE_MESSAGE],
  };
}

/* ── Analytics reader (reuses content_analytics) ───────────────────────── */

function mapRow(attribution: DesignAttribution, post: Record<string, unknown>, r: Record<string, unknown>): AssetPerformance {
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const pm = (r.platform_metrics && typeof r.platform_metrics === 'object' ? r.platform_metrics : {}) as Record<string, unknown>;
  const engagement = n(r.likes) + n(r.comments) + n(r.shares) + n(r.reactions) + n(r.saves);
  return {
    attribution,
    assetFamily: typeof post.content_type === 'string' ? post.content_type : undefined,
    platform: String(r.platform ?? post.platform ?? 'unknown'),
    impressions: n(r.impressions),
    reach: n(r.reach),
    engagement,
    clicks: n(pm.clicks),
    saves: n(r.saves),
    shares: n(r.shares),
    comments: n(r.comments),
    conversions: n(pm.conversions),
  };
}

const ANALYTICS_PAGE_SIZE = 1000;
const CAMPAIGN_IN_CHUNK = 100; // bound the IN-list size for company-wide rollups
/**
 * CT G2 L1 (2026-12-10): the server may cap an answer below ANALYTICS_PAGE_SIZE, so a short page is NOT the end. The
 * loop asks for the exact count, advances by the rows actually served and stops at the count. No count, an empty
 * page before the count, or more than this many pages (all chunks together) is unreadable - never a partial rollup.
 */
const ANALYTICS_MAX_PAGES = 500;

/**
 * Canonical campaign→company join (campaigns.company_id, indexed). Returns the
 * campaign ids a company owns — the company-wide rollups aggregate ONLY these,
 * so there is zero cross-company leakage.
 */
async function resolveCompanyCampaignIds(companyId: string): Promise<string[]> {
  // HP-4 (a): a failed read throws (unreadable); only a proven empty list is "no campaigns".
  let answer: { data?: unknown; error?: unknown };
  try {
    answer = await supabase.from('campaigns').select('id').eq('company_id', companyId);
  } catch {
    throw new DesignPerformanceUnreadable('campaigns');
  }
  if (answer.error || !Array.isArray(answer.data)) throw new DesignPerformanceUnreadable('campaigns');
  return (answer.data as Record<string, unknown>[]).map((r) => String(r.id)).filter(Boolean);
}

/**
 * Single-JOIN asset performance for a SET of campaigns (campaign-scoped = a
 * one-element list; company-wide = the company's campaign ids). One query per
 * 1000-row page; the IN-list is chunked so a company with many campaigns still
 * issues a bounded number of queries. content_analytics ⋈ scheduled_posts via
 * the FK (content_analytics.scheduled_post_id → scheduled_posts.id), filtered on
 * the embedded scheduled_posts.campaign_id. The dedicated `design_attribution`
 * column is read directly — no transformation. Rows map to the SAME
 * AssetPerformance objects; the unchanged pure aggregation produces byte-
 * identical rollups (no SQL-side score recomputation).
 */
async function loadAssetPerformanceForCampaigns(campaignIds: string[]): Promise<AssetPerformance[]> {
  if (!campaignIds.length) return [];
  // HP-4 (a): a failed page read throws (unreadable); it never ends the loop as if there were no more rows.
  try {
    const out: AssetPerformance[] = [];
    let pages = 0;
    for (let ci = 0; ci < campaignIds.length; ci += CAMPAIGN_IN_CHUNK) {
      const chunk = campaignIds.slice(ci, ci + CAMPAIGN_IN_CHUNK);
      for (let offset = 0; ; ) {
        if (++pages > ANALYTICS_MAX_PAGES) throw new DesignPerformanceUnreadable('content_analytics');
        const { data, error, count } = await supabase
          .from('content_analytics')
          .select('*, scheduled_posts!inner(design_attribution, content_type, platform)', { count: 'exact' })
          .in('scheduled_posts.campaign_id', chunk)
          .order('id', { ascending: true })
          .range(offset, offset + ANALYTICS_PAGE_SIZE - 1);
        // CT G F2 (2026-12-10): postgrest-js turns a blank 404 into { data: null, error: null }. Only an ARRAY is an
        // answer; anything else is unreadable, never "no more rows".
        if (error || !Array.isArray(data) || typeof count !== 'number') throw new DesignPerformanceUnreadable('content_analytics');
        for (const r of data as Record<string, unknown>[]) {
          const post = (r.scheduled_posts && typeof r.scheduled_posts === 'object' ? r.scheduled_posts : {}) as Record<string, unknown>;
          const raw = (post.design_attribution && typeof post.design_attribution === 'object' ? post.design_attribution : {}) as Partial<DesignAttribution>;
          const attribution = buildDesignAttribution(raw);
          // Include the asset if it carries ANY rollup dimension (template /
          // collection / campaign-design-system) — template id may be null while
          // collection/design-system attribution is still present.
          if (!(attribution.templateId || attribution.collectionId || attribution.campaignDesignSystemId)) continue;
          out.push(mapRow(attribution, post, r));
        }
        offset += data.length;
        if (offset >= count) break;
        // The count says more rows exist but the server served none: the rest cannot be read.
        if (data.length === 0) throw new DesignPerformanceUnreadable('content_analytics');
      }
    }
    return out;
  } catch (e) {
    if (e instanceof DesignPerformanceUnreadable) throw e;
    throw new DesignPerformanceUnreadable('content_analytics');
  }
}

/**
 * HP-4: the number of PUBLISHED posts in these campaigns (a head count), or null when it cannot be read - never 0 on a
 * failure, which would turn "unknown" into "publish assets". Only read when no asset was measured.
 */
async function countPublishedPosts(campaignIds: string[]): Promise<number | null> {
  if (!campaignIds.length) return 0;
  try {
    let total = 0;
    for (let ci = 0; ci < campaignIds.length; ci += CAMPAIGN_IN_CHUNK) {
      const { count, error } = await supabase
        .from('scheduled_posts')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'published')
        .in('campaign_id', campaignIds.slice(ci, ci + CAMPAIGN_IN_CHUNK));
      if (error || typeof count !== 'number') return null;
      total += count;
    }
    return total;
  } catch {
    return null;
  }
}

/* ── Public API ────────────────────────────────────────────────────────── */

export async function getCampaignDesignPerformance(campaignId: string): Promise<CampaignPerformance> {
  const ds = await getCampaignDesignSystem(campaignId);
  let assets: AssetPerformance[];
  try {
    assets = await loadAssetPerformanceForCampaigns([campaignId]);
  } catch (e) {
    if (e instanceof DesignPerformanceUnreadable) return unreadablePerformance();
    throw e;
  }
  const published = assets.length === 0 ? await countPublishedPosts([campaignId]) : undefined;
  return buildCampaignPerformance(assets, ds?.requiredFamilies ?? [], published);
}

/**
 * Company-wide performance — resolves the company's campaigns via the canonical
 * campaign→company join, then runs the IDENTICAL aggregation pipeline used by
 * campaign dashboards. Empty only when the company has no measured assets.
 */
export async function getCompanyDesignPerformance(companyId: string): Promise<CampaignPerformance> {
  let campaignIds: string[];
  let assets: AssetPerformance[];
  try {
    campaignIds = await resolveCompanyCampaignIds(companyId);
    assets = await loadAssetPerformanceForCampaigns(campaignIds);
  } catch (e) {
    if (e instanceof DesignPerformanceUnreadable) return unreadablePerformance();
    throw e;
  }
  const published = assets.length === 0 ? await countPublishedPosts(campaignIds) : undefined;
  return buildCampaignPerformance(assets, [], published);
}

/**
 * Strategist feed — REAL historical compatibility + measured reasons per
 * collection, company-wide. Replaces the previous placeholder.
 */
export async function getStrategistPerformanceSignals(companyId: string): Promise<{ historicalCompatibility: Record<string, number>; performanceReasons: Record<string, string[]> }> {
  let assets: AssetPerformance[];
  try {
    assets = await loadAssetPerformanceForCampaigns(await resolveCompanyCampaignIds(companyId));
  } catch (e) {
    // Unchanged contract for the strategist (optional enrichment): an unreadable history is "no signals", as before.
    if (e instanceof DesignPerformanceUnreadable) return { historicalCompatibility: {}, performanceReasons: {} };
    throw e;
  }
  if (!assets.length) return { historicalCompatibility: {}, performanceReasons: {} };

  const collections = aggregateCollectionMetrics(assets);
  const historicalCompatibility = toHistoricalCompatibility(collections);

  // Top performer = highest-scoring collection (deterministic).
  const ranked = collections.map((r) => ({ r, score: scorePerformance(r).score })).sort((a, b) => (b.score - a.score) || (a.r.key < b.r.key ? -1 : 1));
  const topId = ranked[0]?.r.key ?? null;
  const reasons: Record<string, string[]> = {};
  for (const r of collections) reasons[r.key] = performanceReasons(r, { isTopPerformer: r.key === topId });
  return { historicalCompatibility, performanceReasons: reasons };
}
