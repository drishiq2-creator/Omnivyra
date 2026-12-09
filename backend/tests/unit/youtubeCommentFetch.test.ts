/**
 * YT-01: YouTube comment ingestion reads every thread page, exposes replies,
 * and a failure carries its real HTTP status.
 *
 * WHY THIS EXISTS
 * ---------------
 * - fetchComments threw a plain `Error(statusText)`. ingestion's
 *   fetchCommentsWithAdapterFallback only re-throws a ProviderRequestError, so
 *   a 401 fell through to the legacy fetcher, the status was lost, and an
 *   expired YouTube token never became `needs_reauth`.
 * - Only the first 100 threads were read (no pageToken).
 * - YouTube sends 403 for `commentsDisabled` (one video) and `quotaExceeded`.
 *   A default 403 -> 'auth' would park the whole channel for reconnection.
 *   Only a 401, or a 403 whose reason names the credential, is 'auth' (G 12-09).
 * - Replies beyond the few YouTube inlines are NOT paged here (G 12-09): each
 *   page costs a quota unit and nothing ingests replies until SOCIAL-3E's hook
 *   lands. The threads that have more are listed instead.
 * - A video with comments disabled is not re-requested every cycle (backoff).
 *
 * Every test is MOCKED: `fetch` is replaced, nothing reaches Google, and no
 * credential is used. Response shapes follow the YouTube Data API v3 resource
 * documentation; they are fixtures, not observed live responses.
 */

import {
  youtubeAdapter,
  YOUTUBE_COMMENT_LIMITS,
  youtubeCommentsDisabledBackoff,
} from '../../services/platformAdapters/youtubeAdapter';
import { ProviderRequestError } from '../../services/engagement/providerRequestError';

const realFetch = global.fetch;
beforeEach(() => youtubeCommentsDisabledBackoff.clear());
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

const googleError = (status: number, reasons: string | string[], message = 'msg') => ({
  status,
  body: { error: { code: status, message, errors: [reasons].flat().map((reason) => ({ reason, domain: 'youtube' })) } },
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

const fetchRaw = (videoId = 'vid'): Promise<any> => youtubeAdapter.fetchComments({ platformPostId: videoId, accessToken: 'tok' });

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

  it('a quota reason anywhere in errors[] is found (.some, not errors[0] only)', async () => {
    stubFetch(() => googleError(403, ['forbidden', 'quotaExceeded']));
    const err = await fetchRaw().catch((e) => e);
    expect(err.kind).toBe('rate_limited');
    expect(err.providerCode).toBe('quotaExceeded');
  });

  it('a 403 naming the credential (insufficientPermissions) stays auth', async () => {
    stubFetch(() => googleError(403, 'insufficientPermissions'));
    const err = await fetchRaw().catch((e) => e);
    expect(err.kind).toBe('auth');
  });

  it('CRITICAL: a 403 with any OTHER reason (e.g. forbidden) does not park the channel', async () => {
    stubFetch(() => googleError(403, 'forbidden'));
    const err = await fetchRaw().catch((e) => e);
    expect(err.status).toBe(403);
    expect(err.kind).toBe('provider');
  });

  it('a 403 with no readable reason does not park the channel either', async () => {
    stubFetch(() => ({ status: 403, body: '<html>Forbidden</html>' }));
    const err = await fetchRaw().catch((e) => e);
    expect(err.kind).toBe('provider');
  });

  it('a 404 videoNotFound is not_found', async () => {
    stubFetch(() => googleError(404, 'videoNotFound'));
    const err = await fetchRaw().catch((e) => e);
    expect(err.kind).toBe('not_found');
  });
});

describe('commentsDisabled backoff (mocked)', () => {
  it('CRITICAL: a video with comments disabled is not re-requested on the next cycle', async () => {
    const urls = stubFetch(() => googleError(403, 'commentsDisabled'));
    const first = await fetchRaw().catch((e) => e);
    const second = await fetchRaw().catch((e) => e);
    expect(urls).toHaveLength(1);
    // The same typed, non-auth answer, marked as not re-requested.
    expect(second).toBeInstanceOf(ProviderRequestError);
    expect(second.kind).toBe('provider');
    expect(second.providerCode).toBe('commentsDisabled');
    expect(second.providerMessage).toMatch(/not re-requested/);
    expect(first.providerMessage ?? '').not.toMatch(/not re-requested/);
  });

  it('another video is still fetched', async () => {
    const urls = stubFetch((url) => (url.searchParams.get('videoId') === 'vid'
      ? googleError(403, 'commentsDisabled')
      : { status: 200, body: { items: [] } }));
    await fetchRaw('vid').catch(() => undefined);
    await expect(fetchRaw('other')).resolves.toBeTruthy();
    expect(urls).toHaveLength(2);
  });

  it('the backoff expires', async () => {
    const urls = stubFetch(() => googleError(403, 'commentsDisabled'));
    const t0 = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(t0);
    await fetchRaw().catch(() => undefined);
    spy.mockReturnValue(t0 + YOUTUBE_COMMENT_LIMITS.commentsDisabledBackoffMs + 1);
    await fetchRaw().catch(() => undefined);
    spy.mockRestore();
    expect(urls).toHaveLength(2);
  });

  it('other failures are never backed off', async () => {
    const urls = stubFetch(() => googleError(401, 'authError'));
    await fetchRaw().catch(() => undefined);
    await fetchRaw().catch(() => undefined);
    expect(urls).toHaveLength(2);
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
  it('every inline reply row carries parentId and videoId (the row shape agreed with SOCIAL-3E)', async () => {
    stubFetch(() => ({ status: 200, body: { items: [thread('t1', 1, ['t1.a'])] } }));
    const raw = await fetchRaw();
    expect(raw.replies).toEqual([
      expect.objectContaining({ id: 't1.a', snippet: expect.objectContaining({ parentId: 't1', videoId: 'vid' }) }),
    ]);
  });

  it('CRITICAL (G 12-09): replies beyond the inline ones are NOT paged (no quota spent while nothing ingests them)', async () => {
    const many = Array.from({ length: 40 }, (_, i) => thread(`t${i}`, 5, [`t${i}.x`]));
    const urls = stubFetch(() => ({ status: 200, body: { items: many } }));
    const raw = await fetchRaw();
    expect(urls).toHaveLength(1);
    expect(urls.some((u) => u.pathname.endsWith('/comments'))).toBe(false);
    // The threads with more replies are named, so the hook can page them later.
    expect(raw.replies_incomplete_thread_ids).toHaveLength(40);
    expect(raw.replies_incomplete_thread_ids[0]).toBe('t0');
  });

  it('a thread whose replies are all inline is not listed as incomplete', async () => {
    stubFetch(() => ({ status: 200, body: { items: [thread('t1', 2, ['t1.a', 't1.b'])] } }));
    const raw = await fetchRaw();
    expect(raw.replies_incomplete_thread_ids).toEqual([]);
    expect(raw.replies.map((r: any) => r.id)).toEqual(['t1.a', 't1.b']);
  });

  it('CRITICAL: replies are NOT mixed into items, so today\'s normaliser does not show them as top-level comments', async () => {
    stubFetch(() => ({ status: 200, body: { items: [thread('t1', 1, ['t1.a'])] } }));
    const raw = await fetchRaw();
    expect(raw.items.map((t: any) => t.id)).toEqual(['t1']);
  });
});
