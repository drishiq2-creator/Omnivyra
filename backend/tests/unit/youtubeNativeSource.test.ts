/**
 * 5b NP-YT: YouTube native-post source functions (raw adapter layer, below the
 * v2.4 §6 contract). MOCKED: every provider read goes through the injected
 * YouTubeRead seam (or, in one test, a stubbed global fetch for the default
 * seam). No network, no token, no DB.
 *
 * Pinned:
 *   - each read is one of 4 list resources at 1 quota unit per page, in step
 *     with the ledger's youtubeUnitsFor;
 *   - recent uploads: channels -> uploads playlist -> playlistItems, `since`,
 *     `pageCap` (capped => exhausted:false), ISO UTC timestamps, no metrics;
 *   - video comments: order=time, `since` stop, pageToken in / nextPageToken
 *     out, capped => exhausted:false + token, inline replies, incomplete
 *     threads, the per-video backoffs;
 *   - fetchYouTubeCommentReplies: comments.list?parentId paging, cap + token;
 *   - errors: a provider answer stays typed (quotaExceeded => rate_limited), a
 *     ledger refusal passes through, NO answer => 'provider' status 0, never empty;
 *   - normaliser: own channel => 'outgoing', counts YouTube did not send => null.
 */
import {
  listYouTubeRecentUploads,
  listYouTubeVideoComments,
  fetchYouTubeCommentReplies,
  normaliseYouTubeComment,
  YOUTUBE_NATIVE_READ_UNITS,
  youtubeCommentsDisabledBackoff,
  youtubeForbiddenStreak,
  youtubeForbiddenBackoff,
  type YouTubeNativeAccount,
  type YouTubeRawComment,
  type YouTubeRead,
} from '../../services/platformAdapters/youtubeAdapter';
import { ProviderRequestError } from '../../services/engagement/providerRequestError';
import { youtubeUnitsFor, YouTubeQuotaRefusedError } from '../../services/youtube/youtubeQuotaLedger';

const CHANNEL = 'UC_own_channel';
const ACCT: YouTubeNativeAccount = {
  id: 'acct-1', company_id: 'co-1', platform: 'youtube', platform_user_id: CHANNEL, linked_page_id: null, granted_scopes: null,
};
const POST = { platformPostId: 'vid-1', createdAt: '2026-12-01T00:00:00.000Z', permalink: null };
const SINCE = '2026-12-01T00:00:00Z';

type Call = { resource: string; params: Record<string, string> };

/** A read seam that answers from a queue per resource and records every call. */
function seam(answers: Record<string, Array<unknown | (() => never)>>) {
  const calls: Call[] = [];
  const read: YouTubeRead = jest.fn(async (resource, params) => {
    calls.push({ resource, params: { ...params } });
    const queue = answers[resource] ?? [];
    if (queue.length === 0) throw new Error(`unexpected read: ${resource}`);
    const next = queue.shift();
    if (typeof next === 'function') return (next as () => never)();
    return next;
  });
  return { read, calls };
}

const comment = (id: string, at: string, extra: Record<string, unknown> = {}) => ({
  id,
  snippet: { videoId: 'vid-1', textDisplay: `text ${id}`, authorChannelId: { value: 'UC_viewer' }, authorDisplayName: 'Viewer', publishedAt: at, likeCount: 2, ...extra },
});
const thread = (id: string, at: string, opts: { total?: number | null; inline?: any[] } = {}) => ({
  id,
  snippet: {
    videoId: 'vid-1',
    topLevelComment: comment(id, at),
    ...(opts.total === null ? {} : { totalReplyCount: opts.total ?? 0 }),
  },
  ...(opts.inline ? { replies: { comments: opts.inline } } : {}),
});
const upload = (videoId: string, at: string) => ({ snippet: { publishedAt: at }, contentDetails: { videoId, videoPublishedAt: at } });

beforeEach(() => {
  youtubeCommentsDisabledBackoff.clear();
  youtubeForbiddenStreak.clear();
  youtubeForbiddenBackoff.clear();
});

describe('read seam and quota cost', () => {
  it('every native read is a list resource costing 1 unit per page, matching the ledger cost table', () => {
    for (const [resource, units] of Object.entries(YOUTUBE_NATIVE_READ_UNITS)) {
      expect(units).toBe(1);
      expect(youtubeUnitsFor(`https://www.googleapis.com/youtube/v3/${resource}?part=snippet`, 'GET')).toBe(units);
    }
  });

  it('the functions read ONLY through the seam, and only those resources', async () => {
    const realFetch = global.fetch;
    (global as any).fetch = jest.fn(async () => { throw new Error('direct fetch must not happen'); });
    try {
      const s = seam({
        channels: [{ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] }],
        playlistItems: [{ items: [upload('vid-1', '2026-12-02T00:00:00Z')] }],
        commentThreads: [{ items: [thread('c1', '2026-12-02T00:00:00Z')] }],
        comments: [{ items: [comment('c1.r1', '2026-12-02T01:00:00Z', { parentId: 'c1' })] }],
      });
      await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 2, read: s.read });
      await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 2, read: s.read });
      await fetchYouTubeCommentReplies('tok', { parentId: 'c1', videoId: 'vid-1', pageCap: 2, read: s.read });
      expect(s.calls.map((c) => c.resource)).toEqual(['channels', 'playlistItems', 'commentThreads', 'comments']);
      expect(s.calls.every((c) => c.resource in YOUTUBE_NATIVE_READ_UNITS)).toBe(true);
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      (global as any).fetch = realFetch;
    }
  });

  it('the DEFAULT seam is the typed youTubeGet: bearer GET to the v3 resource; quotaExceeded 403 => rate_limited', async () => {
    const realFetch = global.fetch;
    const seen: Array<{ url: string; auth: string }> = [];
    (global as any).fetch = jest.fn(async (u: string, init: any) => {
      seen.push({ url: u, auth: init?.headers?.Authorization });
      const body = JSON.stringify({ error: { code: 403, message: 'quota', errors: [{ reason: 'quotaExceeded' }] } });
      return { ok: false, status: 403, text: async () => body, json: async () => JSON.parse(body) };
    });
    try {
      const err = await fetchYouTubeCommentReplies('tok', { parentId: 'c1', videoId: 'vid-1', pageCap: 1 }).catch((e) => e);
      expect(seen).toHaveLength(1);                     // scenario exists: one real (stubbed) request
      const url = new URL(seen[0].url);
      expect(`${url.host}${url.pathname}`).toBe('www.googleapis.com/youtube/v3/comments');
      expect(url.searchParams.get('parentId')).toBe('c1');
      expect(seen[0].auth).toBe('Bearer tok');
      expect(err).toBeInstanceOf(ProviderRequestError);
      expect(err.kind).toBe('rate_limited');
      expect(err.status).toBe(403);
      expect(err.providerCode).toBe('quotaExceeded');
    } finally {
      (global as any).fetch = realFetch;
    }
  });
});

describe('listYouTubeRecentUploads', () => {
  const channels = { items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU_own' } } }] };

  it('reads the channel by its id, then the uploads playlist, newest first, until a page has nothing in the window', async () => {
    const s = seam({
      channels: [channels],
      playlistItems: [
        { items: [upload('v1', '2026-12-05T00:00:00Z'), upload('v2', '2026-12-04T00:00:00Z')], nextPageToken: 'p2' },
        { items: [upload('v3', '2026-12-02T00:00:00Z'), upload('v4', '2026-11-30T00:00:00Z')], nextPageToken: 'p3' },
        { items: [upload('v5', '2026-11-20T00:00:00Z')], nextPageToken: 'p4' },
      ],
    });
    const r = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 10, read: s.read });
    expect(s.calls[0]).toEqual({ resource: 'channels', params: { part: 'contentDetails', id: CHANNEL, maxResults: '1' } });
    expect(s.calls.slice(1).map((c) => c.params.pageToken ?? null)).toEqual([null, 'p2', 'p3']);
    expect(s.calls[1].params).toEqual(expect.objectContaining({ playlistId: 'UU_own', maxResults: '50' }));
    expect(r.posts.map((p) => p.platformPostId)).toEqual(['v1', 'v2', 'v3']);
    expect(r.exhausted).toBe(true);
  });

  it('CRITICAL: stopping at pageCap with more pages is exhausted:false', async () => {
    const s = seam({
      channels: [channels],
      playlistItems: [
        { items: [upload('v1', '2026-12-05T00:00:00Z')], nextPageToken: 'p2' },
        { items: [upload('v2', '2026-12-04T00:00:00Z')], nextPageToken: 'p3' },
      ],
    });
    const r = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 2, read: s.read });
    expect(s.calls).toHaveLength(3);
    expect(r.posts).toHaveLength(2);
    expect(r.exhausted).toBe(false);
  });

  it('the end of the playlist is exhausted:true', async () => {
    const s = seam({ channels: [channels], playlistItems: [{ items: [upload('v1', '2026-12-05T00:00:00Z')] }] });
    const r = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 5, read: s.read });
    expect(r).toEqual({ posts: [expect.objectContaining({ platformPostId: 'v1' })], exhausted: true });
  });

  it('a post: platformPostId is the video id, createdAt ISO UTC Z, a watch permalink, NO metrics (never zeros)', async () => {
    const s = seam({ channels: [channels], playlistItems: [{ items: [upload('v1', '2026-12-05T10:00:00+01:00')] }] });
    const r = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read });
    expect(r.posts[0]).toEqual({ platformPostId: 'v1', createdAt: '2026-12-05T09:00:00.000Z', permalink: 'https://www.youtube.com/watch?v=v1' });
    expect(r.posts[0]).not.toHaveProperty('metrics');
  });

  it('a channel with no uploads playlist answers no posts, complete (no playlist read)', async () => {
    const s = seam({ channels: [{ items: [] }] });
    const r = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 3, read: s.read });
    expect(r).toEqual({ posts: [], exhausted: true });
    expect(s.calls.map((c) => c.resource)).toEqual(['channels']);
  });

  it('CRITICAL: no provider answer (network error) is a typed provider failure, status 0, never an empty list', async () => {
    const s = seam({ channels: [() => { throw new TypeError('fetch failed'); }] });
    const err = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 3, read: s.read }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err.kind).toBe('provider');
    expect(err.status).toBe(0);
    expect(err.providerCode).toBe('no_response');
    expect(err.message).not.toMatch(/googleapis|tok/);
  });
});

describe('listYouTubeVideoComments', () => {
  it('asks for one video, newest thread first, plain text; top-level rows plus inlined replies linked to their parent', async () => {
    const reply = comment('c1.r1', '2026-12-03T00:00:00Z', { parentId: 'c1' });
    const s = seam({ commentThreads: [{ items: [thread('c1', '2026-12-02T00:00:00Z', { total: 1, inline: [reply] })] }] });
    const r = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 3, read: s.read });
    expect(s.calls[0].params).toEqual({ part: 'snippet,replies', videoId: 'vid-1', order: 'time', maxResults: '100', textFormat: 'plainText' });
    expect(r.rows.map((x) => [x.platformCommentId, x.parentPlatformId, x.platformPostId])).toEqual([
      ['c1', null, 'vid-1'],
      ['c1.r1', 'c1', 'vid-1'],
    ]);
    expect(r.rows[0].createdAt).toBe('2026-12-02T00:00:00.000Z');
    expect(r.incompleteThreadIds).toEqual([]);
    expect(r).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
  });

  it('a thread with more replies than YouTube inlined is listed for the reply sweep; an unknown reply count is not', async () => {
    const s = seam({ commentThreads: [{ items: [
      thread('c1', '2026-12-03T00:00:00Z', { total: 7, inline: [comment('c1.r1', '2026-12-03T01:00:00Z', { parentId: 'c1' })] }),
      thread('c2', '2026-12-02T00:00:00Z', { total: null }),
    ] }] });
    const r = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1, read: s.read });
    expect(r.incompleteThreadIds).toEqual(['c1']);
    expect((r.rows.find((x) => x.platformCommentId === 'c2')!.resource as any).threadTotalReplyCount).toBeNull();
  });

  it('stops at the first thread older than since: exhausted:true, no token, no further page', async () => {
    const s = seam({ commentThreads: [
      { items: [thread('c1', '2026-12-03T00:00:00Z'), thread('c0', '2026-11-29T00:00:00Z'), thread('cX', '2026-12-04T00:00:00Z')], nextPageToken: 't2' },
    ] });
    const r = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 5, read: s.read });
    expect(s.calls).toHaveLength(1);
    expect(r.rows.map((x) => x.platformCommentId)).toEqual(['c1']);
    expect(r).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
  });

  it('CRITICAL: capped with more to read is exhausted:false + the nextPageToken; a resumed read starts from the given token', async () => {
    const s = seam({ commentThreads: [
      { items: [thread('c3', '2026-12-05T00:00:00Z')], nextPageToken: 't2' },
      { items: [thread('c2', '2026-12-04T00:00:00Z')], nextPageToken: 't3' },
    ] });
    const r = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: null, pageCap: 2, read: s.read });
    expect(r).toEqual(expect.objectContaining({ exhausted: false, nextPageToken: 't3' }));
    expect(r.rows.map((x) => x.platformCommentId)).toEqual(['c3', 'c2']);

    const resumed = seam({ commentThreads: [{ items: [thread('c1', '2026-12-03T00:00:00Z')] }] });
    const r2 = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: null, pageCap: 2, pageToken: 't3', read: resumed.read });
    expect(resumed.calls[0].params.pageToken).toBe('t3');
    expect(r2).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
  });

  it('a commentsDisabled 403 backs the video off: the next call is answered without a read', async () => {
    const disabled = new ProviderRequestError({ provider: 'youtube', status: 403, endpointCategory: 'comments', kind: 'provider', providerCode: 'commentsDisabled' });
    const s = seam({ commentThreads: [() => { throw disabled; }] });
    await expect(listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1, read: s.read })).rejects.toBe(disabled);
    const again = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1, read: s.read }).catch((e) => e);
    expect(s.calls).toHaveLength(1);
    expect(again).toBeInstanceOf(ProviderRequestError);
    expect(again.providerCode).toBe('commentsDisabled');
  });

  it('CRITICAL: no answer is a typed provider failure (status 0) AND leaves the 403 streak untouched', async () => {
    youtubeForbiddenStreak.set('vid-1', 1);
    const s = seam({ commentThreads: [() => { throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }); }] });
    const err = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1, read: s.read }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err).toEqual(expect.objectContaining({ kind: 'provider', status: 0, providerCode: 'no_response' }));
    expect(youtubeForbiddenStreak.get('vid-1')).toBe(1);
  });

  it('a ledger quota refusal passes through unchanged (not re-labelled provider)', async () => {
    const refusal = new YouTubeQuotaRefusedError('quota', 'read', 1);
    const s = seam({ commentThreads: [() => { throw refusal; }] });
    await expect(listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1, read: s.read })).rejects.toBe(refusal);
  });
});

describe('fetchYouTubeCommentReplies (reply sweep read)', () => {
  it('pages comments.list by parentId to the end; rows are replies of that parent', async () => {
    const s = seam({ comments: [
      { items: [comment('c1.r1', '2026-12-03T00:00:00Z', { parentId: 'c1' })], nextPageToken: 'r2' },
      { items: [comment('c1.r2', '2026-12-03T01:00:00Z', { parentId: 'c1', videoId: undefined })] },
    ] });
    const r = await fetchYouTubeCommentReplies('tok', { parentId: 'c1', videoId: 'vid-1', pageCap: 5, read: s.read });
    expect(s.calls.map((c) => c.params)).toEqual([
      { part: 'snippet', parentId: 'c1', maxResults: '100', textFormat: 'plainText' },
      { part: 'snippet', parentId: 'c1', maxResults: '100', textFormat: 'plainText', pageToken: 'r2' },
    ]);
    expect(r.rows.map((x) => [x.platformCommentId, x.parentPlatformId, x.platformPostId])).toEqual([
      ['c1.r1', 'c1', 'vid-1'],
      ['c1.r2', 'c1', 'vid-1'],
    ]);
    expect(r).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
  });

  it('CRITICAL: capped is exhausted:false + the token; resuming starts there', async () => {
    const s = seam({ comments: [{ items: [comment('c1.r1', '2026-12-03T00:00:00Z', { parentId: 'c1' })], nextPageToken: 'r2' }] });
    const r = await fetchYouTubeCommentReplies('tok', { parentId: 'c1', videoId: 'vid-1', pageCap: 1, read: s.read });
    expect(r).toEqual(expect.objectContaining({ exhausted: false, nextPageToken: 'r2' }));
    const resumed = seam({ comments: [{ items: [] }] });
    await fetchYouTubeCommentReplies('tok', { parentId: 'c1', videoId: 'vid-1', pageCap: 1, pageToken: 'r2', read: resumed.read });
    expect(resumed.calls[0].params.pageToken).toBe('r2');
  });
});

describe('normaliseYouTubeComment (pure)', () => {
  const raw = (c: any, parent: string | null = null, total: number | null = null): YouTubeRawComment => ({
    platformCommentId: c.id,
    platformPostId: 'vid-1',
    parentPlatformId: parent,
    createdAt: c.snippet.publishedAt ?? null,
    authorPlatformId: c.snippet.authorChannelId?.value ?? null,
    resource: { comment: c, threadTotalReplyCount: total },
  });

  it("CRITICAL: the connected channel's own comment is 'outgoing'; anyone else, or an unnamed author, is 'incoming'", () => {
    const own = normaliseYouTubeComment(ACCT, raw(comment('c1', '2026-12-02T00:00:00Z', { authorChannelId: { value: CHANNEL } })));
    const other = normaliseYouTubeComment(ACCT, raw(comment('c2', '2026-12-02T00:00:00Z')));
    const unnamed = normaliseYouTubeComment(ACCT, raw(comment('c3', '2026-12-02T00:00:00Z', { authorChannelId: undefined })));
    expect(own!.direction).toBe('outgoing');
    expect(other!.direction).toBe('incoming');
    expect(unnamed!.direction).toBe('incoming');
  });

  it('CRITICAL: a count YouTube did not send is null, never 0; a sent 0 stays 0', () => {
    const noCounts = normaliseYouTubeComment(ACCT, raw(comment('c1', '2026-12-02T00:00:00Z', { likeCount: undefined }), null, null));
    expect(noCounts!.like_count).toBeNull();
    expect(noCounts!.reply_count).toBeNull();
    const zero = normaliseYouTubeComment(ACCT, raw(comment('c2', '2026-12-02T00:00:00Z', { likeCount: 0 }), null, 0));
    expect(zero!.like_count).toBe(0);
    expect(zero!.reply_count).toBe(0);
    const some = normaliseYouTubeComment(ACCT, raw(comment('c3', '2026-12-02T00:00:00Z', { likeCount: 7 }), null, 5));
    expect([some!.like_count, some!.reply_count]).toEqual([7, 5]);
  });

  it('a top-level comment and a reply map to the §6 row shape', () => {
    const top = normaliseYouTubeComment(ACCT, raw(comment('c1', '2026-12-02T10:00:00+02:00', {
      authorChannelUrl: 'http://www.youtube.com/@some_viewer', authorDisplayName: 'Some Viewer',
    }), null, 3));
    expect(top).toEqual({
      platform_message_id: 'c1',
      platform_parent_id: null,
      message_type: 'comment',
      direction: 'incoming',
      content: 'text c1',
      platform_created_at: '2026-12-02T08:00:00.000Z',
      author: { platform_user_id: 'UC_viewer', username: 'some_viewer', display_name: 'Some Viewer', profile_url: 'http://www.youtube.com/@some_viewer' },
      like_count: 2,
      reply_count: 3,
      raw_payload: { youtube_comment: expect.objectContaining({ id: 'c1' }), video_id: 'vid-1' },
    });
    const reply = normaliseYouTubeComment(ACCT, raw(comment('c1.r1', '2026-12-02T11:00:00Z', { parentId: 'c1' }), 'c1'));
    expect(reply).toEqual(expect.objectContaining({ platform_message_id: 'c1.r1', platform_parent_id: 'c1', message_type: 'reply', reply_count: null }));
  });

  it('no id or no text => null (skipped), never an empty row', () => {
    expect(normaliseYouTubeComment(ACCT, { ...raw(comment('c1', '2026-12-02T00:00:00Z')), platformCommentId: '', resource: { comment: { snippet: {} }, threadTotalReplyCount: null } })).toBeNull();
    expect(normaliseYouTubeComment(ACCT, raw(comment('c2', '2026-12-02T00:00:00Z', { textDisplay: undefined })))).toBeNull();
  });

  it('is pure: no read, no fetch', () => {
    const realFetch = global.fetch;
    (global as any).fetch = jest.fn();
    try {
      normaliseYouTubeComment(ACCT, raw(comment('c1', '2026-12-02T00:00:00Z')));
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      (global as any).fetch = realFetch;
    }
  });
});
