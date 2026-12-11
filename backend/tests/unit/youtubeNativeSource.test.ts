/**
 * 5b NP-YT: the YouTube native-post source (nativeSources/youtube.ts) and the raw functions under it
 * (platformAdapters/youtubeAdapter.ts), against the frozen contract (nativeSources/types.ts, c71f67497).
 *
 * MOCKED: provider reads go through the injected YouTubeRead seam, or (for the source wrapper and the default seam) a
 * stubbed global fetch. No network, no token, no DB. Since 5b-pre the default seam is METERED: the shared Redis client
 * is a stub that admits every debit (the meter itself is pinned in youtubeNativeMeter*.test.ts).
 *
 * Pinned:
 *   - each read is one of 4 list resources at 1 quota unit per page, in step with the ledger's youtubeUnitsFor;
 *   - uploads: channels -> uploads playlist -> playlistItems, `since`, `pageCap` (capped => exhausted:false), ISO 'Z';
 *   - comment threads (per video AND channel-wide): order=time; `since` on each row's OWN createdAt; no stop at the
 *     first old thread (YouTube does not document the order's key) - a page with no row in the window ends the read;
 *     pageToken in / nextPageToken out; capped => exhausted:false + token; inline replies linked to their parent;
 *     repliesIncomplete on a parent with more replies than inlined; per-video backoffs (per-video read only);
 *   - replies (sweep): comments.list?parentId paging, `since`, cap + token, the parent's video;
 *   - errors THROW: provider answers stay typed (quotaExceeded => rate_limited; commentsDisabled stays per-video
 *     'provider'), a ledger refusal passes through, no answer => provider status 0 'no_response';
 *   - normalise: own channel => 'outgoing', counts YouTube did not send => null; the contract conformance helpers.
 */
jest.mock('../../queue/bullmqClient', () => ({
  getSharedRedisClient: () => ({ eval: async () => 1, set: async () => 'OK' }),
}));

import {
  listYouTubeRecentUploads,
  listYouTubeVideoComments,
  listYouTubeChannelComments,
  fetchYouTubeCommentReplies,
  normaliseYouTubeComment,
  YOUTUBE_NATIVE_READ_UNITS,
  youtubeCommentsDisabledBackoff,
  youtubeForbiddenStreak,
  youtubeForbiddenBackoff,
  type YouTubeRead,
} from '../../services/platformAdapters/youtubeAdapter';
import { youtubeNativeSource } from '../../services/engagement/nativeSources/youtube';
import type { NativeAccount, RawComment } from '../../services/engagement/nativeSources/types';
import { ProviderRequestError } from '../../services/engagement/providerRequestError';
import { youtubeUnitsFor, YouTubeQuotaRefusedError } from '../../services/youtube/youtubeQuotaLedger';
import { assertNormaliseConformance, assertListingShape } from '../helpers/nativeSourceConformance';

const CHANNEL = 'UC_own_channel';
const ACCT: NativeAccount = {
  id: 'acct-1', company_id: 'co-1', platform: 'youtube', platform_user_id: CHANNEL, linked_page_id: null, granted_scopes: null,
};
const POST = { platformPostId: 'vid-1', createdAt: '2026-12-01T00:00:00.000Z', permalink: null };
const SINCE = '2026-12-01T00:00:00.000Z';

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
const thread = (id: string, at: string, opts: { total?: number | null; inline?: any[]; videoId?: string } = {}) => ({
  id,
  snippet: {
    videoId: opts.videoId ?? 'vid-1',
    topLevelComment: comment(id, at, opts.videoId ? { videoId: opts.videoId } : {}),
    ...(opts.total === null ? {} : { totalReplyCount: opts.total ?? 0 }),
  },
  ...(opts.inline ? { replies: { comments: opts.inline } } : {}),
});
const upload = (videoId: string, at: string) => ({ snippet: { publishedAt: at }, contentDetails: { videoId, videoPublishedAt: at } });
const ids = (rows: RawComment[]) => rows.map((r) => r.platformCommentId);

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
        commentThreads: [{ items: [thread('c1', '2026-12-02T00:00:00Z')] }, { items: [thread('c2', '2026-12-02T00:00:00Z')] }],
        comments: [{ items: [comment('c1.r1', '2026-12-02T01:00:00Z', { parentId: 'c1' })] }],
      });
      await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 2, read: s.read });
      await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 2, read: s.read });
      await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 2, read: s.read });
      await fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: SINCE, pageCap: 2, read: s.read });
      expect(s.calls.map((c) => c.resource)).toEqual(['channels', 'playlistItems', 'commentThreads', 'commentThreads', 'comments']);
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
      const err = await fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: null, pageCap: 1 }).catch((e) => e);
      expect(seen).toHaveLength(1);                     // scenario exists: one (stubbed) request
      const url = new URL(seen[0].url);
      expect(`${url.host}${url.pathname}`).toBe('www.googleapis.com/youtube/v3/comments');
      expect(url.searchParams.get('parentId')).toBe('c1');
      expect(seen[0].auth).toBe('Bearer tok');
      expect(err).toBeInstanceOf(ProviderRequestError);
      expect(err).toEqual(expect.objectContaining({ kind: 'rate_limited', status: 403, providerCode: 'quotaExceeded' }));
    } finally {
      (global as any).fetch = realFetch;
    }
  });
});

describe('Google error reason -> ProviderRequestError.providerCode (the 5b-pre ledger marks the day exhausted from it)', () => {
  const realFetch = global.fetch;
  afterEach(() => { (global as any).fetch = realFetch; });
  const answer = (status: number, reasons: string[]) => {
    (global as any).fetch = jest.fn(async () => {
      const body = JSON.stringify({ error: { code: status, message: 'm', errors: reasons.map((reason) => ({ reason, domain: 'youtube' })) } });
      return { ok: false, status, text: async () => body, json: async () => JSON.parse(body) };
    });
  };
  const readErr = () => listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1 }).catch((e) => e);

  it.each([
    ['quotaExceeded', 403, 'rate_limited'],
    ['dailyLimitExceeded', 403, 'rate_limited'],
    ['rateLimitExceeded', 403, 'rate_limited'],
    ['userRateLimitExceeded', 403, 'rate_limited'],
    ['commentsDisabled', 403, 'provider'],
    ['forbidden', 403, 'provider'],
    ['insufficientPermissions', 403, 'auth'],
    ['authError', 401, 'auth'],
  ] as const)('%s (HTTP %i) -> providerCode %s, kind %s', async (reason, status, kind) => {
    answer(status, [reason]);
    const err = await readErr();
    expect(global.fetch).toHaveBeenCalledTimes(1);   // scenario exists: the default read path answered
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err).toEqual(expect.objectContaining({ providerCode: reason, kind, status }));
  });

  it('several reasons: a quota/rate reason anywhere in errors[] is the providerCode (not just errors[0])', async () => {
    answer(403, ['forbidden', 'quotaExceeded']);
    expect(await readErr()).toEqual(expect.objectContaining({ providerCode: 'quotaExceeded', kind: 'rate_limited' }));
  });

  it('no readable reason: providerCode is undefined (never invented), a 403 stays provider', async () => {
    answer(403, []);
    expect(await readErr()).toEqual(expect.objectContaining({ providerCode: undefined, kind: 'provider', status: 403 }));
  });
});

describe('listYouTubeRecentUploads', () => {
  const channels = { items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU_own' } } }] };

  it('reads the channel by its id, then the uploads playlist, until a page has nothing in the window', async () => {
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
    assertListingShape(r);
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
    assertListingShape(r);
  });

  it('a post: platformPostId is the video id, createdAt ISO UTC Z, a watch permalink, NO metrics (never zeros)', async () => {
    const s = seam({ channels: [channels], playlistItems: [{ items: [upload('v1', '2026-12-05T10:00:00+01:00')] }] });
    const r = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read });
    expect(r.posts[0]).toEqual({ platformPostId: 'v1', createdAt: '2026-12-05T09:00:00.000Z', permalink: 'https://www.youtube.com/watch?v=v1' });
    expect(r.posts[0]).not.toHaveProperty('metrics');
    expect(r.exhausted).toBe(true);
  });

  it('G F1: a channels read with NO channel (items: []) THROWS not_found (account-level stop), never "no posts"', async () => {
    const s = seam({ channels: [{ items: [] }] });
    const err = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 3, read: s.read }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err).toEqual(expect.objectContaining({ kind: 'not_found', providerCode: 'channel_not_found' }));
    expect(s.calls.map((c) => c.resource)).toEqual(['channels']);
  });

  it('G F1: a channel without an uploads playlist id THROWS invalid_response (no playlist read)', async () => {
    const s = seam({ channels: [{ items: [{ contentDetails: { relatedPlaylists: {} } }] }] });
    const err = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 3, read: s.read }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err).toEqual(expect.objectContaining({ kind: 'provider', providerCode: 'invalid_response' }));
    expect(s.calls.map((c) => c.resource)).toEqual(['channels']);
  });

  it('G F1: a REAL empty playlist page (items: []) is still a valid, complete answer', async () => {
    const s = seam({ channels: [channels], playlistItems: [{ items: [] }] });
    const r = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 3, read: s.read });
    expect(r).toEqual({ posts: [], exhausted: true });
    expect(s.calls.map((c) => c.resource)).toEqual(['channels', 'playlistItems']);
  });

  it('CRITICAL: no provider answer (network error) THROWS a typed provider failure, status 0, never an empty list', async () => {
    const s = seam({ channels: [() => { throw new TypeError('fetch failed'); }] });
    const err = await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 3, read: s.read }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err).toEqual(expect.objectContaining({ kind: 'provider', status: 0, providerCode: 'no_response' }));
    expect(err.message).not.toMatch(/googleapis|tok/);
  });
});

describe('comment threads: per video (listComments) and channel-wide (listChannelComments)', () => {
  it('per video: one video, newest thread first, plain text; top-level rows plus inlined replies linked to their parent', async () => {
    const reply = comment('c1.r1', '2026-12-03T00:00:00Z', { parentId: 'c1' });
    const s = seam({ commentThreads: [{ items: [thread('c1', '2026-12-02T00:00:00Z', { total: 1, inline: [reply] })] }] });
    const r = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 3, read: s.read });
    expect(s.calls[0].params).toEqual({ part: 'snippet,replies', videoId: 'vid-1', order: 'time', maxResults: '100', textFormat: 'plainText' });
    expect(r.rows.map((x) => [x.platformCommentId, x.parentPlatformId, x.platformPostId])).toEqual([
      ['c1', null, 'vid-1'],
      ['c1.r1', 'c1', 'vid-1'],
    ]);
    expect(r.rows[0].createdAt).toBe('2026-12-02T00:00:00.000Z');
    expect(r.rows[0].repliesIncomplete).toBeUndefined();
    expect(r).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
    assertListingShape(r);
  });

  it('CRITICAL channel-wide: filters by the CHANNEL (no videoId), each row carries ITS video id', async () => {
    const s = seam({ commentThreads: [{ items: [
      thread('a1', '2026-12-04T00:00:00Z', { videoId: 'vid-A' }),
      thread('b1', '2026-12-03T00:00:00Z', { videoId: 'vid-B', inline: [comment('b1.r1', '2026-12-03T01:00:00Z', { parentId: 'b1', videoId: 'vid-B' })], total: 1 }),
    ] }] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 2, read: s.read });
    expect(s.calls[0].params).toEqual({ part: 'snippet,replies', allThreadsRelatedToChannelId: CHANNEL, order: 'time', maxResults: '100', textFormat: 'plainText' });
    expect(s.calls[0].params).not.toHaveProperty('videoId');
    expect(r.rows.map((x) => [x.platformCommentId, x.platformPostId, x.parentPlatformId])).toEqual([
      ['a1', 'vid-A', null],
      ['b1', 'vid-B', null],
      ['b1.r1', 'vid-B', 'b1'],
    ]);
    assertListingShape(r);
  });

  it('CRITICAL: a parent with more replies than YouTube inlined is marked repliesIncomplete; an unknown count is not', async () => {
    const s = seam({ commentThreads: [{ items: [
      thread('c1', '2026-12-03T00:00:00Z', { total: 7, inline: [comment('c1.r1', '2026-12-03T01:00:00Z', { parentId: 'c1' })] }),
      thread('c2', '2026-12-02T00:00:00Z', { total: null }),
    ] }] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read });
    const byId = new Map(r.rows.map((x) => [x.platformCommentId, x]));
    expect(byId.get('c1')!.repliesIncomplete).toBe(true);
    expect(byId.get('c1.r1')!.repliesIncomplete).toBeUndefined();
    expect(byId.get('c2')!.repliesIncomplete).toBeUndefined();
    expect((byId.get('c2')!.resource as any).threadTotalReplyCount).toBeNull();
  });

  it('CRITICAL since: each row by its OWN time - an old top-level is left out, its NEW inline reply is kept; no stop at the first old thread', async () => {
    const s = seam({ commentThreads: [
      { items: [
        thread('c1', '2026-12-03T00:00:00Z'),
        thread('c0', '2026-11-29T00:00:00Z', { total: 1, inline: [comment('c0.r1', '2026-12-04T00:00:00Z', { parentId: 'c0' })] }),
        thread('cX', '2026-12-02T00:00:00Z'),
      ], nextPageToken: 't2' },
      { items: [thread('old', '2026-11-20T00:00:00Z')], nextPageToken: 't3' },
    ] });
    const r = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 5, read: s.read });
    expect(ids(r.rows)).toEqual(['c1', 'c0.r1', 'cX']);
    expect(r.rows.find((x) => x.platformCommentId === 'c0.r1')!.parentPlatformId).toBe('c0');
    expect(s.calls).toHaveLength(2);                    // the page with nothing in the window ends the read
    expect(r).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
  });

  it('CRITICAL exception (contract ac84dc601, option a): an OLD top-level that is repliesIncomplete AND has an in-window inlined reply is returned, so the sweep can reach it', async () => {
    const s = seam({ commentThreads: [{ items: [
      thread('old1', '2026-11-20T00:00:00Z', { total: 9, inline: [comment('old1.r1', '2026-12-04T00:00:00Z', { parentId: 'old1' })] }),
    ] }] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read });
    expect(ids(r.rows)).toEqual(['old1', 'old1.r1']);
    expect(r.rows[0]).toEqual(expect.objectContaining({ platformCommentId: 'old1', repliesIncomplete: true, createdAt: '2026-11-20T00:00:00.000Z' }));
  });

  it('exception: a newer updatedAt on an old, repliesIncomplete top-level also counts as in-window activity', async () => {
    const top = thread('old2', '2026-11-20T00:00:00Z', { total: 6 });
    (top.snippet.topLevelComment.snippet as any).updatedAt = '2026-12-05T00:00:00Z';
    const s = seam({ commentThreads: [{ items: [top] }] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read });
    expect(ids(r.rows)).toEqual(['old2']);
    expect(r.rows[0].repliesIncomplete).toBe(true);
  });

  it('CRITICAL exception is narrow: an old top-level stays OUT when it is complete (even with a new reply) or has no in-window activity', async () => {
    const s = seam({ commentThreads: [{ items: [
      thread('oldComplete', '2026-11-20T00:00:00Z', { total: 1, inline: [comment('oldComplete.r1', '2026-12-04T00:00:00Z', { parentId: 'oldComplete' })] }),
      thread('oldQuiet', '2026-11-20T00:00:00Z', { total: 9, inline: [comment('oldQuiet.r1', '2026-11-21T00:00:00Z', { parentId: 'oldQuiet' })] }),
    ] }] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read });
    expect(ids(r.rows)).toEqual(['oldComplete.r1']);
  });

  it('since:null is no lower bound: reads to the end', async () => {
    const s = seam({ commentThreads: [
      { items: [thread('c2', '2020-01-01T00:00:00Z')], nextPageToken: 't2' },
      { items: [thread('c1', '2019-01-01T00:00:00Z')] },
    ] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: null, pageCap: 5, read: s.read });
    expect(ids(r.rows)).toEqual(['c2', 'c1']);
    expect(r).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
  });

  it('CRITICAL: capped with more to read is exhausted:false + the nextPageToken; a resumed read starts from the given token', async () => {
    const s = seam({ commentThreads: [
      { items: [thread('c3', '2026-12-05T00:00:00Z')], nextPageToken: 't2' },
      { items: [thread('c2', '2026-12-04T00:00:00Z')], nextPageToken: 't3' },
    ] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: null, pageCap: 2, read: s.read });
    expect(r).toEqual(expect.objectContaining({ exhausted: false, nextPageToken: 't3' }));
    expect(ids(r.rows)).toEqual(['c3', 'c2']);
    assertListingShape(r);

    const resumed = seam({ commentThreads: [{ items: [thread('c1', '2026-12-03T00:00:00Z')] }] });
    const r2 = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: null, pageCap: 2, pageToken: 't3', read: resumed.read });
    expect(resumed.calls[0].params.pageToken).toBe('t3');
    expect(r2).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
  });

  it('per video: a commentsDisabled 403 stays a per-video provider failure and backs the video off (next call: no read)', async () => {
    const disabled = new ProviderRequestError({ provider: 'youtube', status: 403, endpointCategory: 'comments', kind: 'provider', providerCode: 'commentsDisabled' });
    const s = seam({ commentThreads: [() => { throw disabled; }] });
    await expect(listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1, read: s.read })).rejects.toBe(disabled);
    const again = await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1, read: s.read }).catch((e) => e);
    expect(s.calls).toHaveLength(1);
    expect(again).toEqual(expect.objectContaining({ kind: 'provider', providerCode: 'commentsDisabled' }));
  });

  it('channel-wide reads do not touch the per-video backoffs', async () => {
    youtubeCommentsDisabledBackoff.set('vid-1', Date.now() + 60_000);
    const s = seam({ commentThreads: [{ items: [thread('c1', '2026-12-03T00:00:00Z')] }] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read });
    expect(ids(r.rows)).toEqual(['c1']);
    expect(s.calls).toHaveLength(1);
  });

  it('CRITICAL: no answer THROWS a typed provider failure (status 0) AND leaves the 403 streak untouched', async () => {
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
    await expect(listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read })).rejects.toBe(refusal);
  });
});

describe('fetchYouTubeCommentReplies (the reply sweep read)', () => {
  it('pages comments.list by parentId to the end; rows are replies of that parent, on the parent\'s video', async () => {
    const s = seam({ comments: [
      { items: [comment('c1.r1', '2026-12-03T00:00:00Z', { parentId: 'c1' })], nextPageToken: 'r2' },
      { items: [comment('c1.r2', '2026-12-03T01:00:00Z', { parentId: 'c1', videoId: undefined })] },
    ] });
    const r = await fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: null, pageCap: 5, read: s.read });
    expect(s.calls.map((c) => c.params)).toEqual([
      { part: 'snippet', parentId: 'c1', maxResults: '100', textFormat: 'plainText' },
      { part: 'snippet', parentId: 'c1', maxResults: '100', textFormat: 'plainText', pageToken: 'r2' },
    ]);
    expect(r.rows.map((x) => [x.platformCommentId, x.parentPlatformId, x.platformPostId])).toEqual([
      ['c1.r1', 'c1', 'vid-1'],
      ['c1.r2', 'c1', 'vid-1'],
    ]);
    expect(r).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
    assertListingShape(r);
  });

  it('since leaves out replies older than the window (no order, so it still pages to the end)', async () => {
    const s = seam({ comments: [
      { items: [comment('c1.r1', '2026-11-01T00:00:00Z', { parentId: 'c1' })], nextPageToken: 'r2' },
      { items: [comment('c1.r2', '2026-12-03T00:00:00Z', { parentId: 'c1' })] },
    ] });
    const r = await fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: SINCE, pageCap: 5, read: s.read });
    expect(ids(r.rows)).toEqual(['c1.r2']);
    expect(s.calls).toHaveLength(2);
  });

  it('CRITICAL: capped is exhausted:false + the token; resuming starts there', async () => {
    const s = seam({ comments: [{ items: [comment('c1.r1', '2026-12-03T00:00:00Z', { parentId: 'c1' })], nextPageToken: 'r2' }] });
    const r = await fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: null, pageCap: 1, read: s.read });
    expect(r).toEqual(expect.objectContaining({ exhausted: false, nextPageToken: 'r2' }));
    const resumed = seam({ comments: [{ items: [] }] });
    await fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: null, pageCap: 1, pageToken: 'r2', read: resumed.read });
    expect(resumed.calls[0].params.pageToken).toBe('r2');
  });
});

describe('G conditions on 885616f17 (CT 12-10): F1 malformed 2xx, F3 per-read timeout, F6 pageCap, F7 since', () => {
  const channels = { items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU_own' } } }] };
  const runs: Array<[string, (read: YouTubeRead, o: any) => Promise<unknown>, string, Record<string, unknown[]>]> = [
    ['channels (uploads)', (read, o) => listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, ...o, read }), 'channels', {}],
    ['playlistItems (uploads)', (read, o) => listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, ...o, read }), 'playlistItems', { channels: [channels] }],
    ['commentThreads per video', (read, o) => listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, ...o, read }), 'commentThreads', {}],
    ['commentThreads channel-wide', (read, o) => listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, ...o, read }), 'commentThreads', {}],
    ['comments (reply sweep)', (read, o) => fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: SINCE, ...o, read }), 'comments', {}],
  ];

  describe.each(runs)('F1 %s', (_name, call, resource, before) => {
    it.each([
      ['no body', null],
      ['no items key', { nextPageToken: 'p2' }],
      ['items not an array', { items: { 0: 'x' } }],
      ['a non-JSON string body', 'Service Unavailable'],
    ])('a 2xx with %s THROWS provider invalid_response, never "complete, empty"', async (_n, body) => {
      const s = seam({ ...JSON.parse(JSON.stringify(before)), [resource]: [body] });
      const err = await call(s.read, { pageCap: 3 }).catch((e) => e);
      expect(s.calls.map((c) => c.resource)).toContain(resource); // scenario exists: the malformed answer was read
      expect(err).toBeInstanceOf(ProviderRequestError);
      expect(err).toEqual(expect.objectContaining({ kind: 'provider', providerCode: 'invalid_response' }));
    });
  });

  it('F1: a real items:[] on threads and replies is a valid, complete, empty answer', async () => {
    const s = seam({ commentThreads: [{ items: [] }, { items: [] }], comments: [{ items: [] }] });
    expect(await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 3, read: s.read })).toEqual({ rows: [], exhausted: true, nextPageToken: null });
    expect(await listYouTubeVideoComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 3, read: s.read })).toEqual({ rows: [], exhausted: true, nextPageToken: null });
    expect(await fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: SINCE, pageCap: 3, read: s.read })).toEqual({ rows: [], exhausted: true, nextPageToken: null });
  });

  it('F3: with no caller signal, EACH read gets its own timeout signal (not one 15 s budget across all pages)', async () => {
    const spy = jest.spyOn(AbortSignal, 'timeout');
    try {
      const signals: AbortSignal[] = [];
      const pages = [{ items: [thread('c1', '2026-12-05T00:00:00Z')], nextPageToken: 'p2' }, { items: [thread('c2', '2026-12-04T00:00:00Z')], nextPageToken: 'p3' }, { items: [thread('c3', '2026-12-03T00:00:00Z')] }];
      const read: YouTubeRead = async (_r, _p, _t, signal) => { signals.push(signal); return pages.shift(); };
      await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 5, read, timeoutMs: 1234 });
      expect(signals).toHaveLength(3);
      expect(new Set(signals).size).toBe(3);
      expect(spy).toHaveBeenCalledTimes(3);
      expect(spy.mock.calls.every((c) => c[0] === 1234)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('F3: a caller-supplied signal is passed to every read unchanged (the caller owns that budget)', async () => {
    const own = new AbortController().signal;
    const signals: AbortSignal[] = [];
    const pages = [{ items: [upload('v1', '2026-12-05T00:00:00Z')], nextPageToken: 'p2' }, { items: [upload('v2', '2026-12-04T00:00:00Z')] }];
    const read: YouTubeRead = async (r, _p, _t, signal) => { signals.push(signal); return r === 'channels' ? channels : pages.shift(); };
    await listYouTubeRecentUploads(ACCT, 'tok', { since: SINCE, pageCap: 5, read, signal: own });
    expect(signals).toHaveLength(3);
    expect(signals.every((x) => x === own)).toBe(true);
  });

  describe.each(runs)('F6/F7 %s', (_name, call) => {
    it.each([0, -1, NaN, Infinity, 0.5])('pageCap %p THROWS before any read (no unit spent)', async (pageCap) => {
      const s = seam({});
      await expect(call(s.read, { pageCap })).rejects.toThrow(RangeError);
      expect(s.calls).toHaveLength(0);
    });

    it.each(['not-a-date', '', '2026-13-45T00:00:00Z'])('an invalid since %p THROWS before any read, never "no lower bound"', async (since) => {
      const s = seam({});
      await expect(call(s.read, { pageCap: 1, since })).rejects.toThrow(RangeError);
      expect(s.calls).toHaveLength(0);
    });
  });

  it('F7: since:null on comment reads stays "no lower bound"; listRecentPosts REQUIRES a since (contract option A, 3E + CT 12-11)', async () => {
    const s = seam({ commentThreads: [{ items: [thread('c1', '2001-01-01T00:00:00Z')] }] });
    const r = await listYouTubeChannelComments(ACCT, 'tok', { since: null, pageCap: 1, read: s.read });
    expect(ids(r.rows)).toEqual(['c1']);
    const u = seam({});
    await expect(listYouTubeRecentUploads(ACCT, 'tok', { since: null as any, pageCap: 1, read: u.read })).rejects.toThrow(RangeError);
    expect(u.calls).toHaveLength(0);
  });
});

describe('normaliseYouTubeComment (pure)', () => {
  const raw = (c: any, parent: string | null = null, total: number | null = null): RawComment => ({
    platformCommentId: c.id,
    platformPostId: 'vid-1',
    parentPlatformId: parent,
    createdAt: c.snippet.publishedAt ?? null,
    authorPlatformId: c.snippet.authorChannelId?.value ?? null,
    resource: { comment: c, threadTotalReplyCount: total },
  });

  it('contract conformance (assertNormaliseConformance): pure, both directions, unknown counts null, ISO Z', () => {
    assertNormaliseConformance(youtubeNativeSource, {
      acct: ACCT,
      own: raw(comment('c1', '2026-12-02T00:00:00Z', { authorChannelId: { value: CHANNEL } }), null, 1),
      other: raw(comment('c2', '2026-12-02T00:00:00Z'), 'c1'),
      unknownCounts: raw(comment('c3', '2026-12-02T00:00:00Z', { likeCount: undefined }), null, null),
    });
  });

  it("CRITICAL: the connected channel's own comment is 'outgoing'; anyone else, or an unnamed author, is 'incoming'", () => {
    const own = normaliseYouTubeComment(ACCT, raw(comment('c1', '2026-12-02T00:00:00Z', { authorChannelId: { value: CHANNEL } })));
    const other = normaliseYouTubeComment(ACCT, raw(comment('c2', '2026-12-02T00:00:00Z')));
    const unnamed = normaliseYouTubeComment(ACCT, raw(comment('c3', '2026-12-02T00:00:00Z', { authorChannelId: undefined })));
    expect(own!.direction).toBe('outgoing');
    expect(other!.direction).toBe('incoming');
    expect(unnamed!.direction).toBe('incoming');
  });

  it("G F4: the connected channel's own REPLY (inlined and from the sweep) is 'outgoing'; a viewer's reply is 'incoming'", async () => {
    const own = { authorChannelId: { value: CHANNEL }, parentId: 'c1' };
    const s = seam({
      commentThreads: [{ items: [thread('c1', '2026-12-02T00:00:00Z', { total: 2, inline: [comment('c1.own', '2026-12-02T01:00:00Z', own), comment('c1.v', '2026-12-02T02:00:00Z', { parentId: 'c1' })] })] }],
      comments: [{ items: [comment('c1.own2', '2026-12-02T03:00:00Z', own)] }],
    });
    const t = await listYouTubeChannelComments(ACCT, 'tok', { since: SINCE, pageCap: 1, read: s.read });
    const r = await fetchYouTubeCommentReplies('co-1', 'tok', { parentId: 'c1', videoId: 'vid-1', since: SINCE, pageCap: 1, read: s.read });
    const rows = [...t.rows, ...r.rows].map((raw) => normaliseYouTubeComment(ACCT, raw)!);
    const by = Object.fromEntries(rows.map((x) => [x.platform_message_id, x]));
    expect(by['c1.own']).toEqual(expect.objectContaining({ message_type: 'reply', platform_parent_id: 'c1', direction: 'outgoing' }));
    expect(by['c1.own2']).toEqual(expect.objectContaining({ message_type: 'reply', platform_parent_id: 'c1', direction: 'outgoing' }));
    expect(by['c1.v']).toEqual(expect.objectContaining({ message_type: 'reply', direction: 'incoming' }));
    expect(by['c1']).toEqual(expect.objectContaining({ message_type: 'comment', direction: 'incoming' }));
  });

  it('CRITICAL: a count YouTube did not send is null, never 0; a sent 0 stays 0', () => {
    const noCounts = normaliseYouTubeComment(ACCT, raw(comment('c1', '2026-12-02T00:00:00Z', { likeCount: undefined }), null, null));
    expect([noCounts!.like_count, noCounts!.reply_count]).toEqual([null, null]);
    const zero = normaliseYouTubeComment(ACCT, raw(comment('c2', '2026-12-02T00:00:00Z', { likeCount: 0 }), null, 0));
    expect([zero!.like_count, zero!.reply_count]).toEqual([0, 0]);
    const some = normaliseYouTubeComment(ACCT, raw(comment('c3', '2026-12-02T00:00:00Z', { likeCount: 7 }), null, 5));
    expect([some!.like_count, some!.reply_count]).toEqual([7, 5]);
  });

  it('a top-level comment and a reply map to the contract row', () => {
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
      raw_payload: { youtube_comment_id: 'c1', video_id: 'vid-1', parent_id: null },
    });
    const reply = normaliseYouTubeComment(ACCT, raw(comment('c1.r1', '2026-12-02T11:00:00Z', { parentId: 'c1' }), 'c1'));
    expect(reply).toEqual(expect.objectContaining({ platform_message_id: 'c1.r1', platform_parent_id: 'c1', message_type: 'reply', reply_count: null }));
  });

  it('no id or no text => null (skipped), never an empty row', () => {
    expect(normaliseYouTubeComment(ACCT, { ...raw(comment('c1', '2026-12-02T00:00:00Z')), platformCommentId: '', resource: { comment: { snippet: {} }, threadTotalReplyCount: null } })).toBeNull();
    expect(normaliseYouTubeComment(ACCT, raw(comment('c2', '2026-12-02T00:00:00Z', { textDisplay: undefined })))).toBeNull();
  });
});

describe('nativeSources/youtube.ts (the source) over the DEFAULT read path (stubbed fetch)', () => {
  const realFetch = global.fetch;
  let requests: URL[] = [];
  function serve(bodies: Record<string, unknown[]>) {
    requests = [];
    (global as any).fetch = jest.fn(async (u: string) => {
      const url = new URL(u);
      requests.push(url);
      const resource = url.pathname.split('/').pop()!;
      const body = JSON.stringify((bodies[resource] ?? []).shift() ?? { items: [] });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    });
  }
  afterEach(() => { (global as any).fetch = realFetch; });

  it('is the youtube source with every contract method, including the channel-wide reader and the reply sweep', () => {
    expect(youtubeNativeSource.platform).toBe('youtube');
    for (const m of ['listRecentPosts', 'listComments', 'listChannelComments', 'listReplies', 'normalise'] as const) {
      expect(typeof youtubeNativeSource[m]).toBe('function');
    }
    expect(youtubeNativeSource.listMentions).toBeUndefined();
  });

  it('listChannelComments passes since / pageCap / pageToken through and returns the contract listing', async () => {
    serve({ commentThreads: [{ items: [thread('c1', '2026-12-03T00:00:00Z')], nextPageToken: 'n2' }] });
    const r = await youtubeNativeSource.listChannelComments!(ACCT, 'tok', { since: SINCE, pageCap: 1, pageToken: 'p1' });
    expect(requests[0].searchParams.get('allThreadsRelatedToChannelId')).toBe(CHANNEL);
    expect(requests[0].searchParams.get('pageToken')).toBe('p1');
    expect(r).toEqual({ rows: [expect.objectContaining({ platformCommentId: 'c1', platformPostId: 'vid-1' })], exhausted: false, nextPageToken: 'n2' });
    assertListingShape(r);
  });

  it('listReplies reads the parent\'s replies and keeps the parent\'s post', async () => {
    serve({ comments: [{ items: [comment('c9.r1', '2026-12-03T00:00:00Z', { parentId: 'c9', videoId: 'other' })] }] });
    const r = await youtubeNativeSource.listReplies!(ACCT, 'tok', { platformCommentId: 'c9', platformPostId: 'vid-9' }, { since: null, pageCap: 1 });
    expect(requests[0].searchParams.get('parentId')).toBe('c9');
    expect(r.rows).toEqual([expect.objectContaining({ platformCommentId: 'c9.r1', parentPlatformId: 'c9', platformPostId: 'vid-9' })]);
    expect(r).toEqual(expect.objectContaining({ exhausted: true, nextPageToken: null }));
  });

  it('listComments reads one named video; listRecentPosts the uploads playlist', async () => {
    serve({
      commentThreads: [{ items: [thread('c1', '2026-12-03T00:00:00Z')] }],
      channels: [{ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU_own' } } }] }],
      playlistItems: [{ items: [upload('v1', '2026-12-05T00:00:00Z')] }],
    });
    const c = await youtubeNativeSource.listComments(ACCT, 'tok', POST, { since: SINCE, pageCap: 1 });
    expect(requests[0].searchParams.get('videoId')).toBe('vid-1');
    assertListingShape(c);
    const p = await youtubeNativeSource.listRecentPosts(ACCT, 'tok', { since: SINCE, pageCap: 1 });
    expect(p).toEqual({ posts: [expect.objectContaining({ platformPostId: 'v1' })], exhausted: true });
    assertListingShape(p);
  });
});
