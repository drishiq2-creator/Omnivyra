/**
 * YT-01: YouTube comment ingestion reads every thread page and every reply,
 * and a failure carries its real HTTP status.
 *
 * WHY THIS EXISTS
 * ---------------
 * - fetchComments threw a plain `Error(statusText)`. ingestion's
 *   fetchCommentsWithAdapterFallback only re-throws a ProviderRequestError, so
 *   a 401 fell through to the legacy fetcher, the status was lost, and an
 *   expired YouTube token never became `needs_reauth`.
 * - Only the first 100 threads were read (no pageToken), and replies beyond
 *   the few YouTube inlines in a thread were never read at all.
 * - YouTube sends 403 for `commentsDisabled` (one video) and `quotaExceeded`.
 *   A default 403 -> 'auth' would park the whole channel for reconnection.
 *
 * Every test is MOCKED: `fetch` is replaced, nothing reaches Google, and no
 * credential is used. Response shapes follow the YouTube Data API v3 resource
 * documentation; they are fixtures, not observed live responses.
 */

import { youtubeAdapter, YOUTUBE_COMMENT_LIMITS } from '../../services/platformAdapters/youtubeAdapter';
import { ProviderRequestError } from '../../services/engagement/providerRequestError';

const realFetch = global.fetch;
afterEach(() => { (global as any).fetch = realFetch; });

type Route = (url: URL) => { status: number; body: unknown };

function stubFetch(route: Route) {
  const urls: URL[] = [];
  (global as any).fetch = jest.fn(async (u: string) => {
    const url = new URL(u);
    urls.push(url);
    const { status, body } = route(url);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: `S${status}`,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  });
  return urls;
}

const googleError = (status: number, reason: string, message = 'msg') => ({
  status,
  body: { error: { code: status, message, errors: [{ reason, domain: 'youtube' }] } },
});

const thread = (id: string, totalReplyCount = 0, inline: string[] = []) => ({
  kind: 'youtube#commentThread',
  id,
  snippet: {
    videoId: 'vid',
    totalReplyCount,
    topLevelComment: { kind: 'youtube#comment', id, snippet: { textDisplay: `top ${id}`, authorDisplayName: 'A' } },
  },
  ...(inline.length
    ? { replies: { comments: inline.map((r) => ({ kind: 'youtube#comment', id: r, snippet: { parentId: id, textDisplay: `reply ${r}` } })) } }
    : {}),
});

const fetchRaw = (): Promise<any> => youtubeAdapter.fetchComments({ platformPostId: 'vid', accessToken: 'tok' });

describe('typed provider errors (mocked)', () => {
  it('CRITICAL: a 401 throws ProviderRequestError(auth, 401), not a plain Error', async () => {
    stubFetch(() => googleError(401, 'authError', 'Invalid Credentials'));
    const err = await fetchRaw().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err.status).toBe(401);
    expect(err.kind).toBe('auth');
    expect(err.provider).toBe('youtube');
  });

  it('CRITICAL: 403 commentsDisabled is NOT an auth failure (one video must not park the channel)', async () => {
    stubFetch(() => googleError(403, 'commentsDisabled'));
    const err = await fetchRaw().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err.status).toBe(403);
    expect(err.kind).toBe('provider');
    expect(err.providerCode).toBe('commentsDisabled');
  });

  it('CRITICAL: 403 quotaExceeded is rate_limited, not auth', async () => {
    stubFetch(() => googleError(403, 'quotaExceeded'));
    const err = await fetchRaw().catch((e) => e);
    expect(err.kind).toBe('rate_limited');
  });

  it('a 403 with another reason (insufficient permissions) stays auth', async () => {
    stubFetch(() => googleError(403, 'insufficientPermissions'));
    const err = await fetchRaw().catch((e) => e);
    expect(err.kind).toBe('auth');
  });

  it('a 404 videoNotFound is not_found', async () => {
    stubFetch(() => googleError(404, 'videoNotFound'));
    const err = await fetchRaw().catch((e) => e);
    expect(err.kind).toBe('not_found');
  });

  it('a failure while reading replies is thrown too, never returned as "no replies"', async () => {
    stubFetch((url) => (url.pathname.endsWith('/commentThreads')
      ? { status: 200, body: { items: [thread('t1', 9, ['t1.a'])] } }
      : { status: 500, body: 'boom' }));
    const err = await fetchRaw().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect(err.status).toBe(500);
    expect(err.endpointCategory).toBe('replies');
  });
});

describe('pagination (mocked)', () => {
  it('CRITICAL: thread pages are followed via nextPageToken', async () => {
    const urls = stubFetch((url) => (url.searchParams.get('pageToken') === 'P2'
      ? { status: 200, body: { items: [thread('t3')] } }
      : { status: 200, body: { items: [thread('t1'), thread('t2')], nextPageToken: 'P2' } }));
    const raw = await fetchRaw();
    expect(raw.items.map((t: any) => t.id)).toEqual(['t1', 't2', 't3']);
    expect(urls).toHaveLength(2);
    expect(raw.pagination.truncated).toBe(false);
    expect(raw.nextPageToken).toBeUndefined();
  });

  it('the walk stops at the page cap and says so (a capped read is not "complete")', async () => {
    let n = 0;
    stubFetch(() => ({ status: 200, body: { items: [thread(`t${n += 1}`)], nextPageToken: `P${n}` } }));
    const raw = await fetchRaw();
    expect(raw.items).toHaveLength(YOUTUBE_COMMENT_LIMITS.maxThreadPages);
    expect(raw.pagination.truncated).toBe(true);
  });

  it('the first request keeps the existing query (videoId, snippet+replies, newest first, 100)', async () => {
    const urls = stubFetch(() => ({ status: 200, body: { items: [] } }));
    await fetchRaw();
    const q = urls[0].searchParams;
    expect(urls[0].pathname).toBe('/youtube/v3/commentThreads');
    expect(q.get('videoId')).toBe('vid');
    expect(q.get('part')).toBe('snippet,replies');
    expect(q.get('order')).toBe('time');
    expect(q.get('maxResults')).toBe('100');
  });
});

describe('nested replies (mocked)', () => {
  it('CRITICAL: replies beyond the inline ones are read from comments.list?parentId', async () => {
    const urls = stubFetch((url) => {
      if (url.pathname.endsWith('/commentThreads')) return { status: 200, body: { items: [thread('t1', 4, ['t1.a', 't1.b'])] } };
      if (url.searchParams.get('pageToken') === 'R2') return { status: 200, body: { items: [{ id: 't1.d', snippet: { parentId: 't1', textDisplay: 'd' } }] } };
      return {
        status: 200,
        body: {
          items: [{ id: 't1.a', snippet: { parentId: 't1', textDisplay: 'a' } }, { id: 't1.c', snippet: { parentId: 't1', textDisplay: 'c' } }],
          nextPageToken: 'R2',
        },
      };
    });
    const raw = await fetchRaw();
    const replyCalls = urls.filter((u) => u.pathname.endsWith('/comments'));
    expect(replyCalls).toHaveLength(2);
    expect(replyCalls[0].searchParams.get('parentId')).toBe('t1');
    // Inline + paged, de-duplicated by id.
    expect(raw.replies.map((r: any) => r.id).sort()).toEqual(['t1.a', 't1.b', 't1.c', 't1.d']);
  });

  it('every reply row carries parentId and videoId (the row shape agreed with SOCIAL-3E)', async () => {
    stubFetch(() => ({ status: 200, body: { items: [thread('t1', 1, ['t1.a'])] } }));
    const raw = await fetchRaw();
    expect(raw.replies).toEqual([
      expect.objectContaining({ id: 't1.a', snippet: expect.objectContaining({ parentId: 't1', videoId: 'vid' }) }),
    ]);
  });

  it('no extra request when every reply is already inline', async () => {
    const urls = stubFetch(() => ({ status: 200, body: { items: [thread('t1', 2, ['t1.a', 't1.b'])] } }));
    await fetchRaw();
    expect(urls).toHaveLength(1);
  });

  it('CRITICAL: replies are NOT mixed into items, so today\'s normaliser does not show them as top-level comments', async () => {
    stubFetch(() => ({ status: 200, body: { items: [thread('t1', 1, ['t1.a'])] } }));
    const raw = await fetchRaw();
    expect(raw.items.map((t: any) => t.id)).toEqual(['t1']);
  });

  it('the total request count is capped across threads and replies', async () => {
    const many = Array.from({ length: 40 }, (_, i) => thread(`t${i}`, 5, [`t${i}.x`]));
    const urls = stubFetch((url) => (url.pathname.endsWith('/commentThreads')
      ? { status: 200, body: { items: many } }
      : { status: 200, body: { items: [] } }));
    const raw = await fetchRaw();
    expect(urls.length).toBeLessThanOrEqual(YOUTUBE_COMMENT_LIMITS.maxRequestsPerCall);
    expect(raw.pagination.truncated).toBe(true);
  });
});
