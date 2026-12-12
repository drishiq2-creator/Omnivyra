/**
 * Platform Analytics Ingester
 *
 * Fetches post-level engagement metrics from each platform API.
 * Called by analyticsIngestionProcessor for each social account.
 *
 * Returns a normalized IngestionResult that analyticsNormalizationService
 * maps into content_analytics rows.
 *
 * Platform coverage:
 *  - LinkedIn  : Share statistics via UGC API
 *  - Facebook  : Insights edge on published post
 *  - Instagram : Media insights edge
 *  - Twitter/X : Tweet lookup v2 with public_metrics
 *  - YouTube   : Videos.list statistics
 *  - TikTok    : /v2/video/list/ video_id stats
 *  - Pinterest : Pin analytics endpoint
 *  - Threads   : GET /{post-id}/insights
 *  - WhatsApp  : Passthrough — metrics come from webhook delivery events
 */

import { fetchJsonWithBearer } from './platformAdapters/baseAdapter';

// G F4 (CT 12-12): the Graph version for the Meta (Facebook + Instagram via Facebook Login) calls below. It is not
// imported from metaAuthService.META_GRAPH_VERSION, because that module loads the DB client and the token store;
// instagramMetricsGraphFacebook.test.ts reads both files and fails if they diverge.
export const META_GRAPH_BASE = 'https://graph.facebook.com/v22.0';

// SH-9 / LI-7: a failed or empty provider read is NOT a measurement. Every ingester below lets a provider error
// (fetchJsonWithBearer throws on any non-2xx) propagate, and throws when a 2xx carries no body or does not contain
// the requested object. It used to `catch { return {}; }`, and the job then stored that as an all-zero row and
// closed the poll. The caller (analyticsIngestionJob) owns the failure path: markPollFailed / a logged growth skip.
function requireBody(platform: string, data: unknown): any {
  if (data === null || data === undefined || typeof data !== 'object') {
    throw new Error(`${platform}: provider returned no metrics body`);
  }
  return data;
}

const present = (v: unknown): boolean => v !== undefined && v !== null;

/**
 * A 2xx that carries NONE of the requested metrics is "not returned", not a row of zeros. A response that carries
 * at least one keeps today's per-field default for the others. Growth calls pass only the follower count: without
 * it, follower_gain would be written as 0 - previous.
 */
function requireAnyMetric(platform: string, values: unknown[]): void {
  if (!values.some(present)) throw new Error(`${platform}: requested metrics not returned`);
}

/** Graph-style insights `{ data: [{ name, values: [{ value }] }] }`: is at least one requested metric present? */
function requireAnyInsight(platform: string, data: any, names: string[]): void {
  const list: any[] = Array.isArray(data?.data) ? data.data : [];
  requireAnyMetric(platform, names.map((n) => list.find((m: any) => m?.name === n)?.values?.[0]?.value));
}

async function fetchBody(
  platform: string,
  ...args: Parameters<typeof fetchJsonWithBearer>
): Promise<any> {
  return requireBody(platform, await fetchJsonWithBearer(...args));
}

export interface RawPostMetrics {
  platform_post_id: string;
  likes:            number;
  comments:         number;
  shares:           number;
  /** null = not returned by the provider (not measured); never an invented 0 (G F3, CT 12-12) */
  views:            number | null;
  saves:            number;
  reactions:        number;
  reach:            number;
  /** null = not returned by the provider (not measured); e.g. Instagram has no media impressions metric any more */
  impressions:      number | null;
  /** Extra platform-specific fields stored in raw_metrics JSONB */
  raw:              Record<string, unknown>;
}

export interface AccountGrowthMetrics {
  followers:     number;
  following:     number;
  follower_gain: number; // delta vs previous snapshot (0 if first snapshot)
  impressions:   number;
  reach:         number;
  raw:           Record<string, unknown>;
}

/** Full result of one ingest run for a single social account + post */
export interface PostIngestionResult {
  scheduled_post_id: string;
  social_account_id: string;
  platform:          string;
  platform_post_id:  string;
  metrics:           RawPostMetrics;
}

export interface AccountIngestionResult {
  social_account_id: string;
  company_id:        string;
  platform:          string;
  growth:            AccountGrowthMetrics;
}

// ─────────────────────────────────────────────────────────────────────────────
// LinkedIn
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestLinkedInPost(
  platformPostId: string,
  accessToken: string,
): Promise<Partial<RawPostMetrics>> {
  const shareUrn = encodeURIComponent(platformPostId);
  const data = await fetchBody(
    'linkedin',
    `https://api.linkedin.com/v2/socialActions/${shareUrn}`,
    accessToken,
    { extraHeaders: { 'X-Restli-Protocol-Version': '2.0.0' } },
  );
  requireAnyMetric('linkedin', [data?.likesSummary?.totalLikes, data?.commentsSummary?.totalFirstLevelComments, data?.shareStatistics?.shareCount]);
  const likes     = data?.likesSummary?.totalLikes ?? 0;
  const comments  = data?.commentsSummary?.totalFirstLevelComments ?? 0;
  const shares    = data?.shareStatistics?.shareCount ?? 0;
  // G F3: socialActions carries no view count, so views is NOT returned (stored null = not measured). It used to be a
  // hard-coded `views: 0`, an invented zero.
  return { likes, comments, shares, raw: data ?? {} };
}

export async function ingestLinkedInGrowth(
  accessToken: string,
  previousFollowers = 0,
): Promise<Partial<AccountGrowthMetrics>> {
  const me = await fetchBody(
    'linkedin',
    'https://api.linkedin.com/v2/networkSizes/urn:li:person:~?edgeType=CompanyFollowedByMember',
    accessToken,
  );
  requireAnyMetric('linkedin', [me?.firstDegreeSize]);
  const followers = me?.firstDegreeSize ?? 0;
  return { followers, follower_gain: followers - previousFollowers, raw: me ?? {} };
}

// ─────────────────────────────────────────────────────────────────────────────
// Instagram
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestInstagramPost(
  platformPostId: string,
  accessToken: string,
): Promise<Partial<RawPostMetrics>> {
  // 3E matrix (CT 12-12), Meta docs read 2026-12-12 (instagram-media/insights). A Facebook-Login token is served on
  // graph.facebook.com (graph.instagram.com is the Instagram-Login host). The metrics are the ones valid for BOTH
  // FEED and REELS: `impressions` is deprecated for media created after 2024-07-02, and `likes_count` /
  // `comments_count` are not insight metrics. `period` is set to lifetime by Meta. The token travels ONLY as the
  // bearer (fetchJsonWithBearer), never in the URL. Album media have no insights: Meta errors, and the job records
  // a failed read (SH-9), never zeros.
  const metrics = ['reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'views'];
  const data = await fetchBody(
    'instagram',
    `${META_GRAPH_BASE}/${encodeURIComponent(platformPostId)}/insights?metric=${metrics.join(',')}`,
    accessToken,
  );
  const byName = (name: string) =>
    (data?.data ?? []).find((m: any) => m.name === name)?.values?.[0]?.value ?? 0;
  requireAnyInsight('instagram', data, metrics);
  // `views` (plays) goes to the VIEWS field, not impressions: Meta deprecated media impressions without a stated
  // replacement, and dashboards total "Impressions" across platforms (SystemStateDashboardMain StatTile), so plays
  // must not be shown as impressions. impressions is left unset (not measured, stored as null by the normaliser),
  // never 0. (CT 12-12: impressions <- views was accepted only with a UI note; this avoids the relabel.)
  return {
    views:       byName('views'),
    reach:       byName('reach'),
    likes:       byName('likes'),
    comments:    byName('comments'),
    saves:       byName('saved'),
    shares:      byName('shares'),
    raw:         data ?? {},
  };
}

export async function ingestInstagramGrowth(
  igUserId: string,
  accessToken: string,
  previousFollowers = 0,
): Promise<Partial<AccountGrowthMetrics>> {
  const data = await fetchBody(
    'instagram',
    // IG User fields (Meta ig-user reference): followers_count, follows_count (not following_count); FB-Login host.
    `${META_GRAPH_BASE}/${encodeURIComponent(igUserId)}?fields=followers_count,follows_count`,
    accessToken,
  );
  requireAnyMetric('instagram', [data?.followers_count]);
  const followers = data?.followers_count ?? 0;
  return {
    followers,
    following:     data?.follows_count ?? 0,
    follower_gain: followers - previousFollowers,
    raw:           data ?? {},
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Twitter / X
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestTwitterPost(
  tweetId: string,
  bearerToken: string,
): Promise<Partial<RawPostMetrics>> {
  const data = await fetchBody(
    'twitter',
    `https://api.twitter.com/2/tweets/${tweetId}?tweet.fields=public_metrics,non_public_metrics,organic_metrics`,
    bearerToken,
  );
  const pm = data?.data?.public_metrics ?? {};
  const om = data?.data?.organic_metrics ?? {};
  requireAnyMetric('twitter', [pm.like_count, pm.retweet_count, pm.reply_count, om.impression_count, pm.impression_count]);
  return {
    likes:       pm.like_count     ?? 0,
    shares:      pm.retweet_count  ?? 0,
    comments:    pm.reply_count    ?? 0,
    views:       om.impression_count ?? pm.impression_count ?? 0,
    impressions: om.impression_count ?? pm.impression_count ?? 0,
    raw:         data ?? {},
  };
}

export async function ingestTwitterGrowth(
  userId: string,
  bearerToken: string,
  previousFollowers = 0,
): Promise<Partial<AccountGrowthMetrics>> {
  const data = await fetchBody(
    'twitter',
    `https://api.twitter.com/2/users/${userId}?user.fields=public_metrics`,
    bearerToken,
  );
  const pm = data?.data?.public_metrics ?? {};
  requireAnyMetric('twitter', [pm.followers_count]);
  const followers = pm.followers_count ?? 0;
  return {
    followers,
    following:     pm.following_count ?? 0,
    follower_gain: followers - previousFollowers,
    raw:           data ?? {},
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// YouTube
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestYouTubePost(
  videoId: string,
  accessToken: string,
): Promise<Partial<RawPostMetrics>> {
  const data = await fetchBody(
    'youtube',
    `https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${videoId}`,
    accessToken,
  );
  const item = data?.items?.[0];
  if (!item) throw new Error('youtube: video not returned (deleted, private or wrong id)');
  const stats = item.statistics ?? {};
  requireAnyMetric('youtube', [stats.viewCount, stats.likeCount, stats.commentCount]);
  return {
    views:    Number(stats.viewCount)    ?? 0,
    likes:    Number(stats.likeCount)    ?? 0,
    comments: Number(stats.commentCount) ?? 0,
    raw:      data ?? {},
  };
}

export async function ingestYouTubeGrowth(
  channelId: string,
  accessToken: string,
  previousFollowers = 0,
): Promise<Partial<AccountGrowthMetrics>> {
  const data = await fetchBody(
    'youtube',
    `https://www.googleapis.com/youtube/v3/channels?part=statistics&id=${channelId}`,
    accessToken,
  );
  const channel = data?.items?.[0];
  if (!channel) throw new Error('youtube: channel not returned');
  const stats = channel.statistics ?? {};
  // hiddenSubscriberCount omits subscriberCount: unknown, never NaN or 0.
  requireAnyMetric('youtube', [stats.subscriberCount]);
  const followers = Number(stats.subscriberCount) ?? 0;
  return {
    followers,
    follower_gain: followers - previousFollowers,
    views:         Number(stats.viewCount) ?? 0,
    raw:           data ?? {},
  } as any;
}

// ─────────────────────────────────────────────────────────────────────────────
// Threads
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestThreadsPost(
  postId: string,
  accessToken: string,
): Promise<Partial<RawPostMetrics>> {
  const metrics = 'views,likes,replies,reposts,quotes';
  const data = await fetchBody(
    'threads',
    `https://graph.threads.net/v1.0/${postId}/insights?metric=${metrics}&access_token=${accessToken}`,
    accessToken,
  );
  const byName = (name: string) =>
    (data?.data ?? []).find((m: any) => m.name === name)?.values?.[0]?.value ?? 0;
  requireAnyInsight('threads', data, ['views', 'likes', 'replies', 'reposts', 'quotes']);
  return {
    views:    byName('views'),
    likes:    byName('likes'),
    comments: byName('replies'),
    shares:   byName('reposts'),
    raw:      data ?? {},
  };
}

export async function ingestThreadsGrowth(
  accessToken: string,
  previousFollowers = 0,
): Promise<Partial<AccountGrowthMetrics>> {
  const data = await fetchBody(
    'threads',
    'https://graph.threads.net/v1.0/me?fields=id,threads_profile_audience_size',
    accessToken,
  );
  requireAnyMetric('threads', [data?.threads_profile_audience_size]);
  const followers = data?.threads_profile_audience_size ?? 0;
  return {
    followers,
    follower_gain: followers - previousFollowers,
    raw:           data ?? {},
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// TikTok
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestTikTokPost(
  videoId: string,
  accessToken: string,
): Promise<Partial<RawPostMetrics>> {
  const data = await fetchBody(
    'tiktok',
    `https://open.tiktokapis.com/v2/video/list/?fields=id,like_count,comment_count,share_count,view_count`,
    accessToken,
    {
      init: {
        method: 'POST',
        body: JSON.stringify({ filters: { video_ids: [videoId] } }),
        headers: { 'Content-Type': 'application/json' },
      },
    },
  );
  const video = (data?.data?.videos ?? []).find((v: any) => v.id === videoId);
  if (!video) throw new Error('tiktok: video not returned');
  requireAnyMetric('tiktok', [video.like_count, video.comment_count, video.share_count, video.view_count]);
  return {
    likes:    video.like_count    ?? 0,
    comments: video.comment_count ?? 0,
    shares:   video.share_count   ?? 0,
    views:    video.view_count    ?? 0,
    raw:      data ?? {},
  };
}

export async function ingestTikTokGrowth(
  accessToken: string,
  previousFollowers = 0,
): Promise<Partial<AccountGrowthMetrics>> {
  const data = await fetchBody(
    'tiktok',
    'https://open.tiktokapis.com/v2/user/info/?fields=follower_count,following_count',
    accessToken,
  );
  const user = data?.data?.user ?? {};
  requireAnyMetric('tiktok', [user.follower_count]);
  const followers = user.follower_count ?? 0;
  return {
    followers,
    following:     user.following_count ?? 0,
    follower_gain: followers - previousFollowers,
    raw:           data ?? {},
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Pinterest
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestPinterestPost(
  pinId: string,
  accessToken: string,
): Promise<Partial<RawPostMetrics>> {
  const data = await fetchBody(
    'pinterest',
    `https://api.pinterest.com/v5/pins/${pinId}/analytics?metric_types=IMPRESSION,PIN_CLICK,SAVE,OUTBOUND_CLICK`,
    accessToken,
  );
  const summary = data?.all?.daily_metrics?.[0] ?? {};
  requireAnyMetric('pinterest', [summary.IMPRESSION, summary.SAVE, summary.OUTBOUND_CLICK, summary.PIN_CLICK]);
  return {
    impressions: summary.IMPRESSION    ?? 0,
    saves:       summary.SAVE          ?? 0,
    views:       summary.OUTBOUND_CLICK ?? 0,
    raw:         data ?? {},
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Facebook
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestFacebookPost(
  postId: string,
  accessToken: string,
): Promise<Partial<RawPostMetrics>> {
  const data = await fetchBody(
    'facebook',
    `${META_GRAPH_BASE}/${postId}/insights?metric=post_impressions,post_reach,post_reactions_by_type_total,post_clicks&period=lifetime&access_token=${accessToken}`,
    accessToken,
  );
  const byName = (name: string) =>
    (data?.data ?? []).find((m: any) => m.name === name)?.values?.[0]?.value ?? 0;
  requireAnyInsight('facebook', data, ['post_impressions', 'post_reach', 'post_reactions_by_type_total', 'post_clicks']);
  return {
    impressions: byName('post_impressions'),
    reach:       byName('post_reach'),
    views:       byName('post_clicks'),
    raw:         data ?? {},
  };
}

export async function ingestFacebookGrowth(
  pageId: string,
  accessToken: string,
  previousFollowers = 0,
): Promise<Partial<AccountGrowthMetrics>> {
  const data = await fetchBody(
    'facebook',
    `${META_GRAPH_BASE}/${pageId}?fields=fan_count,followers_count&access_token=${accessToken}`,
    accessToken,
  );
  requireAnyMetric('facebook', [data?.fan_count, data?.followers_count]);
  const followers = data?.fan_count ?? data?.followers_count ?? 0;
  return {
    followers,
    follower_gain: followers - previousFollowers,
    raw:           data ?? {},
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Pinterest growth
// ─────────────────────────────────────────────────────────────────────────────

export async function ingestPinterestGrowth(
  accessToken: string,
  previousFollowers = 0,
): Promise<Partial<AccountGrowthMetrics>> {
  const data = await fetchBody(
    'pinterest',
    'https://api.pinterest.com/v5/user_account',
    accessToken,
  );
  requireAnyMetric('pinterest', [data?.follower_count]);
  const followers = data?.follower_count ?? 0;
  return {
    followers,
    follower_gain: followers - previousFollowers,
    raw:           data ?? {},
  };
}
