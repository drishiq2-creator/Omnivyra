/**
 * YT-01 / YT-1: YouTube video upload is streamed in fixed-size resumable chunks,
 * and every failure reports an outcome the publish queue can trust.
 *
 * WHY THIS EXISTS
 * ---------------
 * The adapter downloaded the whole video into one Buffer (up to 1 GiB per
 * publish, in the worker) and sent it as ONE PUT. A dropped connection on that
 * PUT could not be resumed, and a 5xx after YouTube had in fact created the
 * video was reported as a retryable generic error: a second upload, a duplicate
 * video. A failed media DOWNLOAD (the CDN's status) was classified as if YouTube
 * had answered, so a CDN 403 read as "check the youtube.upload scope" and a CDN
 * 5xx read as "the post may exist".
 *
 * Every test is MOCKED: axios (YouTube) and safeFetch (the media download) are
 * replaced, nothing reaches YouTube, Google or any media host, and no credential
 * is used. The redirect re-validation itself is pinned with the REAL safeFetch in
 * youtubeMediaSsrf.test.ts. Provider behaviour encoded here
 * (308 + Range, Content-Range: bytes * /total status queries) is the documented
 * resumable-upload protocol, not an observation of a live call.
 */

export {};

import { Readable } from 'stream';

jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));
jest.mock('../../adapters/mediaCover', () => ({ resolveCoverBrand: jest.fn(async () => ({})) }));
jest.mock('../../adapters/youtubeThumbnail', () => ({
  generateBrandedYouTubeThumbnail: jest.fn(async () => null),
  setYouTubeThumbnail: jest.fn(async () => undefined),
}));
const mockSafeFetch = jest.fn();
const mockBufferedRead = jest.fn(async () => { throw new Error('the video must be streamed, never buffered'); });
jest.mock('../../../lib/security/safeFetch', () => ({
  safeFetch: (...a: any[]) => mockSafeFetch(...a),
  readCapped: (...a: any[]) => (mockBufferedRead as any)(...a),
  safeFetchBuffer: (...a: any[]) => (mockBufferedRead as any)(...a),
  assertUrlSafe: jest.fn(async () => undefined),
  outboundBreakerFor: () => ({ call: (fn: any) => fn() }),
}));

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => mockGet(...a),
    post: (...a: any[]) => mockPost(...a),
    put: (...a: any[]) => mockPut(...a),
  },
}));

const ACCOUNT = { id: 'a1', platform: 'youtube', platform_user_id: 'UC-channel' };
const TOKEN = { access_token: 'tok' };
const SESSION = 'https://upload.googleapis.com/resumable/session-1';
const CHUNK = 8;

const basePost = () => ({
  id: 'p1',
  platform: 'youtube',
  title: 'A title',
  content: 'A title\n\nA description body',
  media_urls: ['https://cdn.example.com/clip.mp4'],
  scheduled_for: new Date().toISOString(),
});

async function loadModule() {
  const mod = await import('../../adapters/youtubeAdapter');
  mod.youtubeUploadTuning.chunkBytes = CHUNK;
  mod.youtubeUploadTuning.retryDelaysMs = [0, 0];
  return mod;
}

/** A safeFetch Response stand-in: status, headers, and a streamed body. */
function mediaResponse(status: number, body: AsyncIterable<unknown> | null, headers: Record<string, string> = { 'content-type': 'video/mp4' }) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, ok: status >= 200 && status < 300, url: '', headers: { get: (k: string) => h.get(k.toLowerCase()) ?? null }, body };
}

/** The media host streams `bytes` in pieces of `piece` bytes. */
function stubMedia(bytes: number, piece = 5, headers: Record<string, string> = { 'content-type': 'video/mp4' }) {
  mockSafeFetch.mockImplementation(async () => {
    const pieces: Buffer[] = [];
    for (let i = 0; i < bytes; i += piece) pieces.push(Buffer.alloc(Math.min(piece, bytes - i), i % 251));
    return mediaResponse(200, Readable.from(pieces), headers);
  });
}

function stubSession() {
  mockPost.mockResolvedValue({ status: 200, headers: { location: SESSION }, data: {} });
}

const ranges = () => mockPut.mock.calls.map(([, , cfg]) => cfg?.headers?.['Content-Range']);
const bodies = () => mockPut.mock.calls.map(([, body]) => (Buffer.isBuffer(body) ? body.length : -1));

beforeEach(() => {
  jest.clearAllMocks();
  jest.resetModules();
});

describe('YT-1 streamed, chunked upload (mocked)', () => {
  it('CRITICAL: the video is downloaded as a STREAM, never buffered whole', async () => {
    const mod = await loadModule();
    stubMedia(20);
    stubSession();
    mockPut
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-7' } })
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-15' } })
      .mockResolvedValueOnce({ status: 200, data: { id: 'vid-1' } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.success).toBe(true);
    expect(r.platform_post_id).toBe('vid-1');
    // Downloaded through safeFetch (every redirect hop re-validated) with the
    // byte cap, and read as a stream: no buffered read, no raw axios download.
    expect(mockSafeFetch).toHaveBeenCalledTimes(1);
    expect(mockSafeFetch.mock.calls[0][0]).toBe('https://cdn.example.com/clip.mp4');
    expect(mockSafeFetch.mock.calls[0][2]).toEqual(expect.objectContaining({ maxBytes: mod.youtubeUploadTuning.maxVideoBytes }));
    expect(mockBufferedRead).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('CRITICAL: each PUT carries at most one chunk, with the total only on the last', async () => {
    const mod = await loadModule();
    stubMedia(20);
    stubSession();
    mockPut
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-7' } })
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-15' } })
      .mockResolvedValueOnce({ status: 201, data: { id: 'vid-1' } });

    await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(bodies()).toEqual([8, 8, 4]);
    expect(ranges()).toEqual(['bytes 0-7/*', 'bytes 8-15/*', 'bytes 16-19/20']);
    expect(mockPut.mock.calls.every(([url]) => url === SESSION)).toBe(true);
  });

  it('a file of exactly one chunk is sent once, as the final chunk', async () => {
    const mod = await loadModule();
    stubMedia(CHUNK);
    stubSession();
    mockPut.mockResolvedValueOnce({ status: 200, data: { id: 'vid-1' } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.platform_post_id).toBe('vid-1');
    expect(ranges()).toEqual(['bytes 0-7/8']);
  });

  it('a 308 that holds only part of a chunk resumes from the confirmed byte', async () => {
    const mod = await loadModule();
    stubMedia(12);
    stubSession();
    mockPut
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-4' } }) // only 5 of 8 held
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-7' } })
      .mockResolvedValueOnce({ status: 200, data: { id: 'vid-1' } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.platform_post_id).toBe('vid-1');
    expect(ranges()).toEqual(['bytes 0-7/*', 'bytes 5-7/*', 'bytes 8-11/12']);
    expect(bodies()).toEqual([8, 3, 4]);
  });

  it('an interrupted chunk is resumed after querying the session (no blind re-send)', async () => {
    const mod = await loadModule();
    stubMedia(12);
    stubSession();
    mockPut
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-7' } }) // status query: all held
      .mockResolvedValueOnce({ status: 200, data: { id: 'vid-1' } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.platform_post_id).toBe('vid-1');
    expect(ranges()).toEqual(['bytes 0-7/*', 'bytes */*', 'bytes 8-11/12']);
  });
});

describe('publish outcomes (mocked)', () => {
  it('CRITICAL: a final chunk YouTube completed despite a dropped reply is collected, not uploaded twice', async () => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ status: 201, data: { id: 'vid-done' } }); // status query: complete

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.success).toBe(true);
    expect(r.platform_post_id).toBe('vid-done');
    expect(ranges()).toEqual(['bytes 0-3/4', 'bytes */4']);
    // Exactly one PUT carried the media.
    expect(bodies().filter((n) => n > 0)).toEqual([4]);
  });

  it('CRITICAL: a final chunk whose result YouTube never confirms is outcome-unknown (never re-sent)', async () => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut.mockRejectedValue(new Error('ETIMEDOUT'));

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
    expect(r.error?.delivery).toBeUndefined();
    const { classifyPublishAttempt } = await import('../../queue/publishOutcome');
    expect(classifyPublishAttempt(r as any)).toBe('ambiguous');
    // Only the first PUT carried media; every later one was a status query.
    expect(bodies().filter((n) => n > 0)).toEqual([4]);
  });

  // G B1 (7463eaf16): after an ambiguous final send, a readable 4xx on the
  // session QUERY says nothing about whether the earlier send completed. It
  // was mapped to a NO_POST_CREATED code, so the publisher re-published and
  // opened a new session: a duplicate video.
  it.each([
    [401, { error: { message: 'Invalid Credentials' } }],
    [403, { error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } }],
    [429, { error: { message: 'slow down' } }],
    [400, { error: { message: 'bad request' } }],
  ])('CRITICAL B1: final send lost, then the query answers %i -> outcome-unknown (ambiguous)', async (status, data) => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ status, data });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
    expect(r.error?.delivery).toBeUndefined();
    expect(r.error?.retryable).toBe(false);
    const { classifyPublishAttempt } = await import('../../queue/publishOutcome');
    expect(classifyPublishAttempt(r as any)).toBe('ambiguous');
  });

  it('CRITICAL B1: once the final chunk may have been sent, a later 4xx stays outcome-unknown (sticky)', async () => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-1' } }) // query: 2 bytes missing
      .mockResolvedValueOnce({ status: 401, data: { error: { message: 'Invalid Credentials' } } }); // resend refused

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(ranges()).toEqual(['bytes 0-3/4', 'bytes */4', 'bytes 2-3/4']);
    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
  });

  it('a 4xx on the FIRST final send (nothing ambiguous before it) is still a definite refusal', async () => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut.mockResolvedValueOnce({ status: 401, data: { error: { message: 'Invalid Credentials' } } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UNAUTHORIZED');
  });

  // G B2: YouTube holding every byte yet answering 308 is contradictory; the
  // session may still finalize. Never "not_sent", never "no video was created".
  it('CRITICAL B2: a final 308 holding the full range is outcome-unknown (direct send)', async () => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut.mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-3' } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
    expect(r.error?.delivery).toBeUndefined();
    expect(r.error?.message).not.toMatch(/no video was created/i);
    const { classifyPublishAttempt } = await import('../../queue/publishOutcome');
    expect(classifyPublishAttempt(r as any)).toBe('ambiguous');
  });

  it('CRITICAL B2: a final 308 holding the full range is outcome-unknown (after a lost send)', async () => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-3' } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
    const { classifyPublishAttempt } = await import('../../queue/publishOutcome');
    expect(classifyPublishAttempt(r as any)).toBe('ambiguous');
  });

  // G 14ee9f7a8 item 1: the "unusable 308 position after a possibly-sent final"
  // branch. Without it these fall back to INTERRUPTED/not_sent: the duplicate path.
  // 12 bytes, CHUNK 8: chunk 1 = bytes 0-7 (confirmed), FINAL chunk = bytes 8-11.
  it.each([
    ['no Range header (would mean 0 held, before the final chunk even starts)', {}],
    ['a Range before the final chunk (bytes=0-2)', { range: 'bytes=0-2' }],
    ['an unparseable Range', { range: 'bytes=garbage' }],
  ])('CRITICAL: final send lost, then the query 308 has %s -> outcome-unknown (ambiguous)', async (_label, headers) => {
    const mod = await loadModule();
    stubMedia(12);
    stubSession();
    mockPut
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-7' } }) // chunk 1 held
      .mockRejectedValueOnce(new Error('ECONNRESET')) // final send lost
      .mockResolvedValueOnce({ status: 308, headers }); // query: position unusable

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(ranges()).toEqual(['bytes 0-7/*', 'bytes 8-11/12', 'bytes */12']);
    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
    expect(r.error?.delivery).toBeUndefined();
    expect(r.error?.message).not.toMatch(/no video was created/i);
    const { classifyPublishAttempt } = await import('../../queue/publishOutcome');
    expect(classifyPublishAttempt(r as any)).toBe('ambiguous');
  });

  it('the same unusable 308 on a FIRST final send (nothing ambiguous before it) stays a definite not_sent', async () => {
    const mod = await loadModule();
    stubMedia(12);
    stubSession();
    mockPut
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-7' } })
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-2' } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_INTERRUPTED');
    expect(r.error?.delivery).toBe('not_sent');
  });

  it.each([
    ['5xx', () => ({ status: 503, data: {} })],
    ['network errors', () => { throw new Error('ECONNRESET'); }],
  ])('CRITICAL: final send lost, then every query fails (%s) until the retries run out -> outcome-unknown', async (_label, answer) => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))
      .mockImplementation(async () => answer());

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
    expect(r.error?.delivery).toBeUndefined();
    const { classifyPublishAttempt } = await import('../../queue/publishOutcome');
    expect(classifyPublishAttempt(r as any)).toBe('ambiguous');
    // Only the first PUT carried media; the rest were status queries.
    expect(bodies().filter((n) => n > 0)).toEqual([4]);
    expect(ranges().slice(1).every((h) => h === 'bytes */4')).toBe(true);
  });

  it.each([404, 410])('CRITICAL: final send lost, then the query answers %i (session gone) -> outcome-unknown', async (status) => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ status, data: { error: { message: 'Not Found' } } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
    expect(r.error?.delivery).toBeUndefined();
    const { classifyPublishAttempt } = await import('../../queue/publishOutcome');
    expect(classifyPublishAttempt(r as any)).toBe('ambiguous');
  });

  it('a 2xx without a video id on the final chunk is outcome-unknown, not success', async () => {
    const mod = await loadModule();
    stubMedia(4);
    stubSession();
    mockPut.mockResolvedValueOnce({ status: 200, data: {} });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
  });

  it('an interruption BEFORE the final chunk is definite: no video can exist', async () => {
    const mod = await loadModule();
    stubMedia(20);
    stubSession();
    mockPut.mockResolvedValue({ status: 503, data: {} });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_INTERRUPTED');
    expect(r.error?.delivery).toBe('not_sent');
    const { classifyPublishAttempt } = await import('../../queue/publishOutcome');
    expect(classifyPublishAttempt(r as any)).toBe('not_created');
    // The final chunk was never sent.
    expect(ranges().some((x) => /\/20$/.test(String(x)))).toBe(false);
  });

  it('a 401 mid-upload keeps its auth code (reconnect), not a generic error', async () => {
    const mod = await loadModule();
    stubMedia(20);
    stubSession();
    mockPut
      .mockResolvedValueOnce({ status: 308, headers: { range: 'bytes=0-7' } })
      .mockResolvedValueOnce({ status: 401, data: { error: { message: 'Invalid Credentials' } } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_UNAUTHORIZED');
    expect(r.error?.retryable).toBe(false);
  });

  it('CRITICAL: a media-host failure is YOUTUBE_MEDIA_FETCH_FAILED and not_sent, with no YouTube request', async () => {
    const mod = await loadModule();
    mockSafeFetch.mockResolvedValue(mediaResponse(503, null));

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_MEDIA_FETCH_FAILED');
    expect(r.error?.delivery).toBe('not_sent');
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("a media host's 403 is not reported as a YouTube permission problem", async () => {
    const mod = await loadModule();
    mockSafeFetch.mockResolvedValue(mediaResponse(403, null));

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_MEDIA_FETCH_FAILED');
    expect(r.error?.message).not.toMatch(/youtube\.upload scope/);
  });

  it('a transport failure on the download is YOUTUBE_MEDIA_FETCH_FAILED, retryable, not_sent, with no YouTube request', async () => {
    const mod = await loadModule();
    mockSafeFetch.mockRejectedValue(new Error('ECONNRESET'));

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_MEDIA_FETCH_FAILED');
    expect(r.error?.retryable).toBe(true);
    expect(r.error?.delivery).toBe('not_sent');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('CRITICAL: a URL safeFetch refuses (SSRF) is not_sent and NOT retryable, with no YouTube request', async () => {
    const mod = await loadModule();
    mockSafeFetch.mockRejectedValue(Object.assign(new Error('SSRF blocked (private_ip) for https://169.254.169.254/'), { name: 'SsrfBlockedError', reason: 'private_ip' }));

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_MEDIA_FETCH_FAILED');
    expect(r.error?.message).toMatch(/Video URL refused/);
    expect(r.error?.retryable).toBe(false);
    expect(r.error?.delivery).toBe('not_sent');
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("safeFetch's declared-size refusal is YOUTUBE_MEDIA_TOO_LARGE, not a refused URL", async () => {
    const mod = await loadModule();
    mockSafeFetch.mockRejectedValue(Object.assign(new Error('SSRF blocked (response_too_large)'), { name: 'SsrfBlockedError', reason: 'response_too_large' }));

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_MEDIA_TOO_LARGE');
    expect(r.error?.retryable).toBe(false);
    expect(r.error?.delivery).toBe('not_sent');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('a stream that breaks mid-download stops before the final chunk: not_sent', async () => {
    const mod = await loadModule();
    stubSession();
    mockSafeFetch.mockImplementation(async () => mediaResponse(200, Readable.from((async function* () {
      yield Buffer.alloc(8);
      yield Buffer.alloc(8);
      throw new Error('connection reset by media host');
    })())));
    mockPut.mockResolvedValue({ status: 308, headers: { range: 'bytes=0-7' } });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.success).toBe(false);
    expect(r.error?.delivery).toBe('not_sent');
    expect(ranges().every((x) => /\/\*$/.test(String(x)))).toBe(true);
  });

  it('a declared size over the limit is refused before any YouTube request', async () => {
    const mod = await loadModule();
    mod.youtubeUploadTuning.maxVideoBytes = 10;
    stubMedia(4, 5, { 'content-type': 'video/mp4', 'content-length': '11' });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_MEDIA_TOO_LARGE');
    expect(r.error?.delivery).toBe('not_sent');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('an undeclared size over the limit stops while streaming, before the final chunk', async () => {
    const mod = await loadModule();
    mod.youtubeUploadTuning.maxVideoBytes = 18;
    stubMedia(30);
    stubSession();
    mockPut.mockImplementation(async (_u: string, _b: unknown, cfg: any) => {
      const m = /bytes (\d+)-(\d+)/.exec(cfg.headers['Content-Range']);
      return { status: 308, headers: { range: `bytes=0-${m![2]}` } };
    });

    const r = await mod.publishToYouTube(basePost() as any, ACCOUNT as any, TOKEN);

    expect(r.error?.code).toBe('YOUTUBE_MEDIA_TOO_LARGE');
    expect(r.error?.delivery).toBe('not_sent');
    expect(ranges().every((x) => /\/\*$/.test(String(x)))).toBe(true);
  });
});

describe('fixedSizeChunks (pure)', () => {
  const collect = async (pieces: number[], size: number) => {
    const { fixedSizeChunks } = await import('../../adapters/youtubeAdapter');
    const out: Array<[number, boolean]> = [];
    for await (const c of fixedSizeChunks(Readable.from(pieces.map((n) => Buffer.alloc(n))), size, 1e9)) {
      out.push([c.data.length, c.last]);
    }
    return out;
  };

  it('splits on chunk boundaries and flags only the last', async () => {
    expect(await collect([3, 3, 3, 3, 3], 4)).toEqual([[4, false], [4, false], [4, false], [3, true]]);
  });

  it('an exact multiple ends with a full last chunk', async () => {
    expect(await collect([8, 8], 4)).toEqual([[4, false], [4, false], [4, false], [4, true]]);
  });

  it('an empty file is refused', async () => {
    await expect(collect([], 4)).rejects.toThrow(/empty/);
  });
});
