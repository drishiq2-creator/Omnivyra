/**
 * TH-01 (HP-3) Threads adapter: publish outcomes, scope refusal, reply fetch errors.
 * MOCKED: global fetch is replaced; every provider body is a fixture shaped on
 * developers.facebook.com/documentation/threads (read 2026-12-09). Nothing here
 * proves live Threads behaviour, and no request leaves the process.
 *
 * Red-first controls (run against origin/main 69db03aae's threadsAdapter.ts):
 *   - "publishContent refuses over-length text" failed: the old adapter sliced to 500 and published;
 *   - "fetchComments throws ProviderRequestError on 401" failed: the old adapter returned { data: [] }.
 */
jest.mock('../../services/platformRateLimitService', () => ({ checkRateLimit: jest.fn() }));

import {
  threadsAdapter,
  publishToThreads,
  publishThreadsCore,
  threadsTextLength,
  missingThreadsScopes,
  fetchThreadsReplies,
  THREADS_SCOPES_FOR,
} from '../../services/platformAdapters/threadsAdapter';
import { isProviderRequestError } from '../../services/engagement/providerRequestError';

type Reply = { status: number; body?: unknown; throws?: string };
const calls: Array<{ url: string; method: string; body: string }> = [];
let queue: Reply[] = [];

const respond = (r: Reply) => {
  if (r.throws) return Promise.reject(new Error(r.throws));
  const text = r.body === undefined ? '' : JSON.stringify(r.body);
  return Promise.resolve({
    ok: r.status >= 200 && r.status < 300,
    status: r.status,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response);
};

beforeEach(() => {
  calls.length = 0;
  queue = [];
  (global as any).fetch = jest.fn((url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: String(init?.body ?? '') });
    const next = queue.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return respond(next);
  });
  delete process.env.USE_MOCK_PLATFORMS;
});

const SCOPED = { granted_scopes: ['threads_basic', 'threads_content_publish', 'threads_manage_replies', 'threads_read_replies'] };
const TOKEN = { access_token: 'TH-test-token' };
const noSleep = { sleep: async () => undefined, mediaPollIntervalMs: 0, mediaPollMaxAttempts: 3 };
const publishedOk = (id = '1790001') => [
  { status: 200, body: { id: 'c-1' } }, // container
  { status: 200, body: { id } }, // threads_publish
  { status: 200, body: { permalink: 'https://www.threads.com/@me/post/AbC' } }, // permalink
];

describe('scope check (granted threads_* scopes, never FB/IG scopes)', () => {
  it('refuses with THREADS_SCOPE_MISSING, not_sent, and makes no provider call when only Meta FB scopes are granted', async () => {
    const r = await publishToThreads({ content: 'hi' }, { granted_scopes: ['pages_manage_posts', 'instagram_content_publish', 'instagram_basic'] }, TOKEN);
    expect(r.success).toBe(false);
    expect(r.error).toMatchObject({ code: 'THREADS_SCOPE_MISSING', delivery: 'not_sent', retryable: false });
    expect(calls).toHaveLength(0);
  });

  it('treats absent / unreadable scopes as missing; reads legacy comma strings', () => {
    expect(missingThreadsScopes(undefined, THREADS_SCOPES_FOR.publish)).toEqual(['threads_basic', 'threads_content_publish']);
    expect(missingThreadsScopes(42, THREADS_SCOPES_FOR.publish)).toHaveLength(2);
    expect(missingThreadsScopes('threads_basic,threads_content_publish', THREADS_SCOPES_FOR.publish)).toEqual([]);
    expect(missingThreadsScopes(['threads_basic threads_content_publish'], THREADS_SCOPES_FOR.reply)).toEqual(['threads_manage_replies']);
  });

  it('control: with the threads scopes it publishes', async () => {
    queue = publishedOk();
    const r = await publishToThreads({ content: 'hi' }, SCOPED, TOKEN);
    expect(r).toMatchObject({ success: true, platform_post_id: '1790001', post_url: 'https://www.threads.com/@me/post/AbC' });
    expect(calls.map((c) => c.url)).toEqual([
      'https://graph.threads.net/v1.0/me/threads',
      'https://graph.threads.net/v1.0/me/threads_publish',
      'https://graph.threads.net/v1.0/1790001?fields=permalink',
    ]);
    expect(calls[1].body).toBe('creation_id=c-1');
  });
});

describe('pre-send refusals (never truncate, nothing sent)', () => {
  it('publishContent refuses over-length text instead of truncating (red-first control)', async () => {
    queue = publishedOk();
    const r = await threadsAdapter.publishContent({ content: 'x'.repeat(501) }, TOKEN);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/THREADS_TEXT_TOO_LONG/);
    expect(calls).toHaveLength(0);
  });

  it('counts emoji as UTF-8 bytes (docs): 125 four-byte emoji = 500, 126 = 504', async () => {
    expect(threadsTextLength('a'.repeat(500))).toBe(500);
    expect(threadsTextLength('😀'.repeat(125))).toBe(500);
    expect(threadsTextLength('😀'.repeat(126))).toBe(504);
    expect(threadsTextLength('é'.repeat(500))).toBe(500); // non-emoji multibyte is one character
    const r = await publishThreadsCore({ text: '😀'.repeat(126) }, 't');
    expect(r.error).toMatchObject({ code: 'THREADS_TEXT_TOO_LONG', delivery: 'not_sent' });
  });

  it('refuses >5 links, more than one media item, and an empty post', async () => {
    const links = Array.from({ length: 6 }, (_, i) => `https://e.com/${i}`).join(' ');
    expect((await publishThreadsCore({ text: links }, 't')).error?.code).toBe('THREADS_TOO_MANY_LINKS');
    expect((await publishThreadsCore({ text: 'a', mediaUrls: ['https://e.com/1.jpg', 'https://e.com/2.jpg'] }, 't')).error)
      .toMatchObject({ code: 'MEDIA_WOULD_BE_STRIPPED', delivery: 'not_sent' });
    expect((await publishThreadsCore({ text: '  ' }, 't')).error?.code).toBe('THREADS_EMPTY_POST');
    expect(calls).toHaveLength(0);
  });
});

describe('container + media steps: a failure before threads_publish is not_sent', () => {
  it.each([
    [{ status: 401, body: { error: { code: 190, message: 'Invalid OAuth access token' } } }, 'THREADS_UNAUTHORIZED', false],
    [{ status: 400, body: { error: { code: 190, message: 'expired' } } }, 'THREADS_UNAUTHORIZED', false],
    [{ status: 403, body: { error: { code: 10, message: 'perm' } } }, 'THREADS_PERMISSION_DENIED', false],
    [{ status: 400, body: { error: { code: 4, message: 'rate' } } }, 'THREADS_RATE_LIMIT', true],
    [{ status: 400, body: { error: { code: 100, message: 'Invalid parameter' } } }, 'THREADS_VALIDATION_ERROR', false],
    [{ status: 503, body: {} }, 'THREADS_CONTAINER_FAILED', true],
    [{ status: 0, throws: 'ECONNRESET' }, 'THREADS_CONTAINER_FAILED', true],
    [{ status: 200, body: {} }, 'THREADS_CONTAINER_FAILED', true],
  ])('container answer %j -> %s', async (reply, code, retryable) => {
    queue = [reply as Reply];
    const r = await publishThreadsCore({ text: 'hi' }, 't', noSleep);
    expect(r.error).toMatchObject({ code, retryable, delivery: 'not_sent' });
    expect(calls).toHaveLength(1); // threads_publish never sent
  });

  it('polls image media until FINISHED, then publishes', async () => {
    queue = [
      { status: 200, body: { id: 'c-1' } },
      { status: 200, body: { status: 'IN_PROGRESS' } },
      { status: 200, body: { status: 'FINISHED' } },
      { status: 200, body: { id: '9' } },
      { status: 200, body: {} }, // permalink absent -> post_url undefined, never invented
    ];
    const r = await publishThreadsCore({ text: 'pic', mediaUrls: ['https://cdn.e.com/a.png'] }, 't', noSleep);
    expect(r).toMatchObject({ success: true, platform_post_id: '9' });
    expect(r.post_url).toBeUndefined();
    expect(calls[0].body).toContain('media_type=IMAGE');
  });

  it('media ERROR / EXPIRED / timeout are not_sent', async () => {
    queue = [{ status: 200, body: { id: 'c' } }, { status: 200, body: { status: 'ERROR', error_message: 'INVALID_DURATION' } }];
    expect((await publishThreadsCore({ text: 'v', mediaUrls: ['https://e.com/v.mp4'] }, 't', noSleep)).error)
      .toMatchObject({ code: 'THREADS_MEDIA_PROCESSING_FAILED', delivery: 'not_sent' });
    queue = [{ status: 200, body: { id: 'c' } }, { status: 200, body: { status: 'EXPIRED' } }];
    expect((await publishThreadsCore({ text: 'v', mediaUrls: ['https://e.com/v.mp4'] }, 't', noSleep)).error?.code).toBe('THREADS_CONTAINER_EXPIRED');
    queue = [{ status: 200, body: { id: 'c' } }, ...Array(3).fill({ status: 200, body: { status: 'IN_PROGRESS' } })];
    const r = await publishThreadsCore({ text: 'v', mediaUrls: ['https://e.com/v.mp4'] }, 't', noSleep);
    expect(r.error).toMatchObject({ code: 'THREADS_MEDIA_PROCESSING_TIMEOUT', delivery: 'not_sent' });
    expect(calls.some((c) => c.url.endsWith('threads_publish'))).toBe(false);
  });
});

describe('threads_publish step: never success without an id, unknown never resent', () => {
  it('a readable 4xx is a named rejection WITHOUT delivery tag (definite only once CT lists the code)', async () => {
    queue = [{ status: 200, body: { id: 'c' } }, { status: 400, body: { error: { code: 100, message: 'bad' } } }];
    const r = await publishThreadsCore({ text: 'hi' }, 't', noSleep);
    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('THREADS_PUBLISH_REJECTED_VALIDATION');
    expect(r.error?.delivery).toBeUndefined();
  });

  it('5xx then container PUBLISHED: the idempotent re-publish recovers the real id', async () => {
    queue = [
      { status: 200, body: { id: 'c' } },
      { status: 502, body: {} },
      { status: 200, body: { status: 'PUBLISHED' } },
      { status: 200, body: { id: '777' } },
      { status: 200, body: { permalink: 'https://www.threads.net/@me/post/X' } },
    ];
    const r = await publishThreadsCore({ text: 'hi' }, 't', noSleep);
    expect(r).toMatchObject({ success: true, platform_post_id: '777' });
    expect(calls.filter((c) => c.url.endsWith('threads_publish')).every((c) => c.body === 'creation_id=c')).toBe(true);
  });

  it.each([
    ['transport failure', { status: 0, throws: 'socket hang up' }],
    ['2xx with no id', { status: 200, body: {} }],
    ['504', { status: 504, body: {} }],
  ])('%s, container not PUBLISHED -> THREADS_PUBLISH_OUTCOME_UNKNOWN, no second publish', async (_n, reply) => {
    queue = [{ status: 200, body: { id: 'c' } }, reply as Reply, { status: 200, body: { status: 'FINISHED' } }];
    const r = await publishThreadsCore({ text: 'hi' }, 't', noSleep);
    expect(r.success).toBe(false);
    expect(r.error).toMatchObject({ code: 'THREADS_PUBLISH_OUTCOME_UNKNOWN', retryable: false });
    expect(r.error?.delivery).toBeUndefined();
    expect(calls.filter((c) => c.url.endsWith('threads_publish'))).toHaveLength(1);
  });
});

describe('reply fetch: provider failures are never "no replies"', () => {
  it('fetchComments throws ProviderRequestError(auth) on 401 (red-first control)', async () => {
    queue = [{ status: 401, body: { error: { code: 190, message: 'Invalid OAuth access token' } } }];
    let thrown: unknown = null;
    try {
      await threadsAdapter.fetchComments({ platformPostId: 'p1', accessToken: 't' });
    } catch (e) {
      thrown = e;
    }
    expect(isProviderRequestError(thrown)).toBe(true);
    expect((thrown as any).kind).toBe('auth');
  });

  it('a 200 with an unreadable body throws; it is not an empty list', async () => {
    queue = [{ status: 200, body: { unexpected: true } }];
    await expect(fetchThreadsReplies({ platformPostId: 'p1', accessToken: 't' })).rejects.toThrow(/unreadable replies body/);
  });

  it('paginates with the after cursor up to the page cap and requests the normaliser fields', async () => {
    queue = [
      { status: 200, body: { data: [{ id: '1' }], paging: { cursors: { after: 'A' }, next: 'https://x' } } },
      { status: 200, body: { data: [{ id: '2' }], paging: { cursors: { after: 'B' } } } },
    ];
    const r = await fetchThreadsReplies({ platformPostId: 'p1', accessToken: 't' });
    expect(r.data).toEqual([{ id: '1' }, { id: '2' }]);
    expect(calls[0].url).toContain('/p1/replies?fields=id%2Ctext%2Cusername');
    expect(calls[1].url).toContain('after=A');
    queue = Array(10).fill({ status: 200, body: { data: [{ id: 'x' }], paging: { cursors: { after: 'N' }, next: 'n' } } });
    calls.length = 0;
    await fetchThreadsReplies({ platformPostId: 'p1', accessToken: 't', maxPages: 2 });
    expect(calls).toHaveLength(2);
  });
});

describe('like', () => {
  it('is refused with a named code and makes no call (Threads API has no like endpoint)', async () => {
    expect(await threadsAdapter.likeComment('x', TOKEN)).toEqual({ success: false, error: 'THREADS_LIKE_NOT_SUPPORTED' });
    expect(calls).toHaveLength(0);
  });
});

// ---- CT G review 2026-12-10 (NB-1, NB-7, NB-9, NB-10) ----

describe('NB-1: a Meta transient error after threads_publish is ambiguous, never a rejection', () => {
  it.each([
    ['code 2 (service unavailable)', { status: 400, body: { error: { code: 2, message: 'Service temporarily unavailable' } } }],
    ['code 1 (unknown error)', { status: 400, body: { error: { code: 1, message: 'An unknown error occurred' } } }],
    ['is_transient', { status: 400, body: { error: { code: 100, is_transient: true, message: 'transient' } } }],
  ])('%s -> one reconcile, then THREADS_PUBLISH_OUTCOME_UNKNOWN (not REJECTED_VALIDATION)', async (_n, reply) => {
    queue = [{ status: 200, body: { id: 'c' } }, reply as Reply, { status: 200, body: { status: 'FINISHED' } }];
    const r = await publishThreadsCore({ text: 'hi' }, 't', noSleep);
    expect(r.error).toMatchObject({ code: 'THREADS_PUBLISH_OUTCOME_UNKNOWN', retryable: false });
    expect(calls.filter((c) => c.url.endsWith('threads_publish'))).toHaveLength(1);
    expect(calls[2].url).toContain('/c?fields=status');
  });

  it('control: a plain validation 400 (code 100, not transient) is still REJECTED_VALIDATION', async () => {
    queue = [{ status: 200, body: { id: 'c' } }, { status: 400, body: { error: { code: 100, message: 'Invalid parameter' } } }];
    const r = await publishThreadsCore({ text: 'hi' }, 't', noSleep);
    expect(r.error?.code).toBe('THREADS_PUBLISH_REJECTED_VALIDATION');
  });

  it('a transient error at the CONTAINER step is not_sent and retryable (threads_publish never sent)', async () => {
    queue = [{ status: 400, body: { error: { code: 2, message: 'unavailable' } } }];
    const r = await publishThreadsCore({ text: 'hi' }, 't', noSleep);
    expect(r.error).toMatchObject({ code: 'THREADS_CONTAINER_FAILED', delivery: 'not_sent', retryable: true });
  });
});

describe('NB-7: the legacy shapes keep an unknown outcome distinct', () => {
  const unknownPublish = () => [{ status: 200, body: { id: 'c' } }, { status: 503, body: {} }, { status: 200, body: { status: 'FINISHED' } }];

  it('publishContent: outcome_unknown flag + code prefix; a refusal carries no flag', async () => {
    queue = unknownPublish();
    const r: any = await threadsAdapter.publishContent({ content: 'hi' } as any, TOKEN as any);
    expect(r).toMatchObject({ success: false, outcome_unknown: true });
    expect(r.error).toMatch(/^THREADS_PUBLISH_OUTCOME_UNKNOWN: outcome unknown, do not retry;/);
    queue = [{ status: 400, body: { error: { code: 100, message: 'bad' } } }];
    const refused: any = await threadsAdapter.publishContent({ content: 'hi' } as any, TOKEN as any);
    expect(refused.error).toMatch(/^THREADS_VALIDATION_ERROR:/);
    expect(refused.outcome_unknown).toBeUndefined();
  });

  it('replyToComment: same distinction', async () => {
    queue = unknownPublish();
    const r: any = await threadsAdapter.replyToComment('18000000000000101', 'hi', TOKEN as any);
    expect(r).toMatchObject({ success: false, outcome_unknown: true });
    expect(r.error).toMatch(/^THREADS_PUBLISH_OUTCOME_UNKNOWN:/);
  });
});

describe('NB-9: behaviour the old adapter got wrong (red-first against 69db03aae)', () => {
  it('replyToComment refuses over-length text and sends nothing (old: sliced to 500 and replied)', async () => {
    const r: any = await threadsAdapter.replyToComment('18000000000000101', 'x'.repeat(501), TOKEN as any);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^THREADS_TEXT_TOO_LONG:/);
    expect(calls).toHaveLength(0);
  });

  it('fetchComments on a 500 throws; it never reports "no replies" (old: { data: [] })', async () => {
    queue = [{ status: 500, body: { error: { message: 'oops' } } }];
    let thrown: unknown = null;
    try { await threadsAdapter.fetchComments({ platformPostId: 'p1', accessToken: 't' }); } catch (e) { thrown = e; }
    expect(isProviderRequestError(thrown)).toBe(true);
  });

  it('fetchComments on a network error throws; it never reports "no replies" (old: { data: [] })', async () => {
    queue = [{ status: 0, throws: 'getaddrinfo ENOTFOUND graph.threads.net' }];
    let thrown: unknown = null;
    try { await threadsAdapter.fetchComments({ platformPostId: 'p1', accessToken: 't' }); } catch (e) { thrown = e; }
    expect(thrown).not.toBeNull();
  });
});

describe('NB-10: a network error is a provider-request failure, so ingestion never falls back to the legacy fetcher', () => {
  it('non-timeout network error -> ProviderRequestError (status 0, no raw message carried)', async () => {
    queue = [{ status: 0, throws: 'connect ECONNREFUSED https://graph.threads.net/v1.0/p1/replies?access_token=SECRET' }];
    let thrown: any = null;
    try { await fetchThreadsReplies({ platformPostId: 'p1', accessToken: 't' }); } catch (e) { thrown = e; }
    expect(isProviderRequestError(thrown)).toBe(true);
    expect(thrown.status).toBe(0);
    expect(String(thrown.message)).not.toContain('SECRET');
  });

  it('a timeout keeps its TimeoutError name (ingestion: asked, not answered; no legacy re-issue either)', async () => {
    (global as any).fetch = jest.fn(() => Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })));
    let thrown: any = null;
    try { await fetchThreadsReplies({ platformPostId: 'p1', accessToken: 't' }); } catch (e) { thrown = e; }
    expect(thrown?.name).toBe('TimeoutError');
    expect(isProviderRequestError(thrown)).toBe(false);
  });
});
