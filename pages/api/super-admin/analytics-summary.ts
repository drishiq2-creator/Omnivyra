import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { supabase } from '../../../backend/db/supabaseClient';
import { getSupabaseUserFromRequest } from '../../../backend/services/supabaseAuthService';
import { isPlatformSuperAdmin } from '../../../backend/services/rbacService';
import { getLegacySuperAdminSession } from '@/backend/services/superAdminSession';

const toNumber = (value: any): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const computeEngagement = (row: any): number =>
  toNumber(row.likes) +
  toNumber(row.comments) +
  toNumber(row.shares) +
  toNumber(row.saves) +
  toNumber(row.retweets) +
  toNumber(row.quotes) +
  toNumber(row.reactions);

const computeReach = (row: any): number => {
  const reach = toNumber(row.reach);
  if (reach > 0) return reach;
  return toNumber(row.impressions);
};

const requireSuperAdminAccess = async (
  req: NextApiRequest,
  res: NextApiResponse
): Promise<boolean> => {
  const hasSession = getLegacySuperAdminSession(req) !== null;
  if (hasSession) {
    console.debug('SUPER_ADMIN_LEGACY_SESSION', { path: req.url });
    return true;
  }
  const { user, error } = await getSupabaseUserFromRequest(req);
  if (!error && user?.id) {
    const isAdmin = await isPlatformSuperAdmin(user.id);
    if (!isAdmin) {
      res.status(403).json({ error: 'FORBIDDEN_ROLE' });
      return false;
    }
    return true;
  }
  res.status(403).json({ error: 'NOT_AUTHORIZED' });
  return false;
};

/**
 * PL-241: the WHOLE of content_analytics, in keyset pages by id. Paging ends only on an EMPTY page, so a PostgREST
 * max-rows cap of any size cannot cut the read short (a short page is not taken as the end). Any page that errors or
 * comes back blank (data not an array: postgrest's 204 { data: null, error: null }) makes the whole read unreadable -
 * never a partial result. The id cursor is compared by the database (uuid order), never in JS.
 */
const ANALYTICS_PAGE = 1000;
const ANALYTICS_MAX_PAGES = 5000; // 5M rows: beyond that the summary is unreadable rather than partial
const ANALYTICS_COLUMNS =
  'id, scheduled_post_id, platform, likes, comments, shares, saves, retweets, quotes, reactions, reach, impressions, engagement_rate';

type AnalyticsRead = { readonly ok: true; readonly rows: any[] } | { readonly ok: false; readonly why: string };

async function readAllAnalyticsRows(): Promise<AnalyticsRead> {
  const rows: any[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < ANALYTICS_MAX_PAGES; page++) {
    let q = supabase.from('content_analytics').select(ANALYTICS_COLUMNS).order('id', { ascending: true }).limit(ANALYTICS_PAGE);
    if (cursor !== null) q = q.gt('id', cursor);
    const { data, error } = await q;
    if (error) return { ok: false, why: 'read_error' };
    if (!Array.isArray(data)) return { ok: false, why: 'blank_read' };
    if (data.length === 0) return { ok: true, rows };
    for (const r of data as any[]) {
      if (!r || typeof r.id !== 'string') return { ok: false, why: 'row_without_id' };
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push(r);
    }
    cursor = (data[data.length - 1] as any).id;
  }
  return { ok: false, why: 'too_many_pages' };
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!(await requireSuperAdminAccess(req, res))) return;

  // PL-256 Step 1: the page's mount-time auth probe asks only "may I?". It runs the SAME auth check above and then
  // answers 204 with NO body and NO content_analytics read: the page no longer scans the whole table twice per load,
  // and a probe can no longer fail on the read (so an unreadable table never reads as an auth problem).
  if (req.query?.probe === '1') {
    return res.status(204).end();
  }

  try {
    const read = await readAllAnalyticsRows();
    if (read.ok === false) {
      // PL-241: unreadable is never 0 and never a partial count (the tab renders it as unknown).
      console.warn('[super-admin] analytics-summary unreadable:', read.why);
      return res.status(503).json({ error: 'ANALYTICS_UNREADABLE' });
    }

    const rows = read.rows;
    let rowsWithoutPost = 0;
    const perPost = new Map<
      string,
      {
        platform: string;
        engagement: number;
        reach: number;
        engagementRateSum: number;
        engagementRateCount: number;
      }
    >();

    rows.forEach((row: any) => {
      // PL-241: a measured post is a DISTINCT scheduled_post_id. A row without one is not a post: it is EXCLUDED FROM
      // ALL TOTALS (posts, engagement, reach, rate, and every platform row) and only counted in rows_without_post.
      if (row.scheduled_post_id === null || row.scheduled_post_id === undefined || String(row.scheduled_post_id) === '') {
        rowsWithoutPost += 1;
        return;
      }
      const postKey = String(row.scheduled_post_id);
      const existing = perPost.get(postKey) || {
        platform: row.platform || 'unknown',
        engagement: 0,
        reach: 0,
        engagementRateSum: 0,
        engagementRateCount: 0,
      };
      existing.engagement += computeEngagement(row);
      existing.reach += computeReach(row);
      const rate = toNumber(row.engagement_rate);
      if (rate > 0) {
        existing.engagementRateSum += rate;
        existing.engagementRateCount += 1;
      }
      perPost.set(postKey, existing);
    });

    let totalPosts = 0;
    let totalEngagement = 0;
    let totalReach = 0;
    let totalRateSum = 0;
    let totalRateCount = 0;

    const platformAgg = new Map<
      string,
      {
        total_posts: number;
        total_engagement: number;
        total_reach: number;
        rateSum: number;
        rateCount: number;
      }
    >();

    perPost.forEach((post) => {
      totalPosts += 1;
      totalEngagement += post.engagement;
      totalReach += post.reach;
      if (post.engagementRateCount > 0) {
        totalRateSum += post.engagementRateSum / post.engagementRateCount;
        totalRateCount += 1;
      }

      const platformKey = post.platform || 'unknown';
      const bucket = platformAgg.get(platformKey) || {
        total_posts: 0,
        total_engagement: 0,
        total_reach: 0,
        rateSum: 0,
        rateCount: 0,
      };
      bucket.total_posts += 1;
      bucket.total_engagement += post.engagement;
      bucket.total_reach += post.reach;
      if (post.engagementRateCount > 0) {
        bucket.rateSum += post.engagementRateSum / post.engagementRateCount;
        bucket.rateCount += 1;
      }
      platformAgg.set(platformKey, bucket);
    });

    const platforms = Array.from(platformAgg.entries())
      .map(([platform, value]) => ({
        platform,
        total_posts: value.total_posts,
        total_engagement: value.total_engagement,
        total_reach: value.total_reach,
        avg_engagement_rate: value.rateCount ? value.rateSum / value.rateCount : 0,
      }))
      .sort((a, b) => b.total_engagement - a.total_engagement);

    return res.status(200).json({
      total_posts: totalPosts,
      total_engagement: totalEngagement,
      total_reach: totalReach,
      avg_engagement_rate: totalRateCount ? totalRateSum / totalRateCount : 0,
      platforms,
      rows_without_post: rowsWithoutPost, // excluded from every total above (PL-241, G F7)
    });
  } catch (error) {
    return res.status(503).json({ error: 'ANALYTICS_UNREADABLE' });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/super-admin/analytics-summary' });
