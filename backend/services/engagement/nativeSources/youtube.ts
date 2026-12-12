/**
 * Native-post engagement: the YouTube source (package 5b NP-YT, YT-01). Implements the frozen contract in ./types.ts.
 *
 * This file only maps the contract onto the YouTube functions in platformAdapters/youtubeAdapter.ts, which hold the
 * provider reads (one injected read seam, the quota-ledger swap point), the paging rules and the pure normaliser.
 *
 * - discovery: listChannelComments (commentThreads allThreadsRelatedToChannelId, order=time; 1 unit per 100 threads
 *   for the whole channel). listComments reads ONE named video, for resume / backfill.
 * - reply sweep: listReplies (comments.list?parentId) for the rows marked repliesIncomplete.
 * - posts: listRecentPosts reads the channel's uploads playlist (no metrics: YouTube's playlist has none).
 * Like every source: no token read, no DB, no env switch, no job, no URL built here.
 */
import type { NativeEngagementSource } from './types';
import {
  listYouTubeRecentUploads,
  listYouTubeVideoComments,
  listYouTubeChannelComments,
  fetchYouTubeCommentReplies,
  normaliseYouTubeComment,
} from '../../platformAdapters/youtubeAdapter';

const listing = (r: { rows: any[]; exhausted: boolean; nextPageToken: string | null }) =>
  ({ rows: r.rows, exhausted: r.exhausted, nextPageToken: r.nextPageToken });

export const youtubeNativeSource: NativeEngagementSource = {
  platform: 'youtube',
  listRecentPosts: (acct, token, o) => listYouTubeRecentUploads(acct, token, { since: o.since, pageCap: o.pageCap }),
  listComments: async (acct, token, post, o) =>
    listing(await listYouTubeVideoComments(acct, token, post, { since: o.since, pageCap: o.pageCap, pageToken: o.pageToken })),
  listChannelComments: async (acct, token, o) =>
    listing(await listYouTubeChannelComments(acct, token, { since: o.since, pageCap: o.pageCap, pageToken: o.pageToken })),
  listReplies: async (acct, token, parent, o) =>
    listing(await fetchYouTubeCommentReplies(acct.company_id, token, {
      parentId: parent.platformCommentId,
      videoId: parent.platformPostId,
      since: o.since,
      pageCap: o.pageCap,
      pageToken: o.pageToken,
    })),
  normalise: (acct, raw) => normaliseYouTubeComment(acct, raw),
};
