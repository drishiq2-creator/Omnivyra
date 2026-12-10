/**
 * YouTube Data API v3 adapter — provider errors must be classified honestly.
 *
 * SCOPE: error handling only. The API stays on v3 and no request shape,
 * endpoint or auth flow is changed here. Nothing in this file demonstrates that
 * live YouTube publishing works — every call is mocked.
 *
 * WHY THIS EXISTS
 * ---------------
 * 1. THE QUOTA BRANCH WAS DEAD CODE. YouTube reports quota exhaustion as HTTP
 *    403. The adapter's generic 403 branch returned first, so the quota branch
 *    written below it could never run. A temporary, self-healing condition was
 *    therefore reported as YOUTUBE_PERMISSION_DENIED with retryable: false —
 *    the post was never retried — under a message telling the operator to check
 *    a youtube.upload scope that was not missing.
 *
 * 2. THE UPLOAD PATH THREW AWAY THE PROVIDER STATUS. uploadVideoToYouTube uses
 *    `validateStatus: () => true`, so axios never throws; failures were
 *    re-raised as a bare `new Error(message)` with no `.response`. The
 *    classifier reads `error.response?.status`, so EVERY upload failure — 401
 *    auth, 403 quota, 400 validation — collapsed into YOUTUBE_API_ERROR with
 *    retryable: true. A revoked token was retried forever.
 */

export {};

jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));
jest.mock('../../adapters/mediaCover', () => ({ resolveCoverBrand: jest.fn(async () => ({})) }));
jest.mock('../../adapters/youtubeThumbnail', () => ({
  generateBrandedYouTubeThumbnail: jest.fn(async () => null),
  setYouTubeThumbnail: jest.fn(async () => undefined),
}));
const mockSafeFetch = jest.fn();
jest.mock('../../../lib/security/safeFetch', () => ({
  safeFetch: (...a: any[]) => mockSafeFetch(...a),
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

const basePost = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  platform: 'youtube',
  title: 'A title',
  content: 'A title\n\nA description body',
  media_urls: ['https://cdn.example.com/clip.mp4'],
  scheduled_for: new Date().toISOString(),
  ...over,
});

const quotaBody = {
  error: {
    message: 'The request cannot be completed because you have exceeded your quota.',
    errors: [{ reason: 'quotaExceeded', domain: 'youtube.quota' }],
  },
};

const load = async () => (await import('../../adapters/youtubeAdapter')).publishToYouTube;

/** The video download that precedes any upload. */
function stubDownload() {
  // The adapter streams the download through safeFetch; a Readable body stands in.
  mockSafeFetch.mockImplementation(async () => ({
    status: 200,
    ok: true,
    url: '',
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'video/mp4' : null) },
    body: require('stream').Readable.from([Buffer.alloc(16)]),
  }));
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.resetModules();
});

/* ──────────────────────────────────────────────────────────────────────────
 * 1. Quota is no longer dead code
 * ────────────────────────────────────────────────────────────────────────── */
describe('quota exhaustion', () => {
  it('CRITICAL: a 403/quotaExceeded is YOUTUBE_QUOTA_EXCEEDED and retryable, not a permission failure', async () => {
    stubDownload();
    mockPost.mockResolvedValue({ status: 403, headers: {}, data: quotaBody });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('YOUTUBE_QUOTA_EXCEEDED');
    expect(r.error?.retryable).toBe(true);
  });

  it('CRITICAL: the message no longer blames a missing youtube.upload scope', async () => {
    stubDownload();
    mockPost.mockResolvedValue({ status: 403, headers: {}, data: quotaBody });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.error?.message).toMatch(/quota/i);
    expect(r.error?.message).not.toMatch(/youtube\.upload scope/);
  });

  it('a 403 that is NOT a quota reason is still a permission failure', async () => {
    stubDownload();
    mockPost.mockResolvedValue({
      status: 403,
      headers: {},
      data: { error: { message: 'Insufficient permission', errors: [{ reason: 'insufficientPermissions' }] } },
    });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.error?.code).toBe('YOUTUBE_PERMISSION_DENIED');
    expect(r.error?.retryable).toBe(false);
  });

  it('a 403 with no reasons array at all is still a permission failure', async () => {
    stubDownload();
    mockPost.mockResolvedValue({ status: 403, headers: {}, data: { error: { message: 'Forbidden' } } });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.error?.code).toBe('YOUTUBE_PERMISSION_DENIED');
  });
});

/* ──────────────────────────────────────────────────────────────────────────
 * 2. The upload path keeps the provider status
 * ────────────────────────────────────────────────────────────────────────── */
describe('resumable upload failures keep their status', () => {
  it('CRITICAL: a 401 on upload INIT is an auth failure, not a retryable generic error', async () => {
    stubDownload();
    mockPost.mockResolvedValue({
      status: 401,
      headers: {},
      data: { error: { message: 'Invalid Credentials' } },
    });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.error?.code).toBe('YOUTUBE_UNAUTHORIZED');
    // The point: a revoked token must stop, not be retried forever.
    expect(r.error?.retryable).toBe(false);
  });

  it('CRITICAL: a 403/quota on the upload PUT reaches the quota branch', async () => {
    stubDownload();
    mockPost.mockResolvedValue({ status: 200, headers: { location: 'https://upload.example/session' }, data: {} });
    mockPut.mockResolvedValue({ status: 403, data: quotaBody });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.error?.code).toBe('YOUTUBE_QUOTA_EXCEEDED');
    expect(r.error?.retryable).toBe(true);
  });

  it('CRITICAL: a 400 on the upload PUT is a non-retryable validation failure', async () => {
    stubDownload();
    mockPost.mockResolvedValue({ status: 200, headers: { location: 'https://upload.example/session' }, data: {} });
    mockPut.mockResolvedValue({ status: 400, data: { error: { message: 'Invalid video format' } } });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.error?.code).toBe('YOUTUBE_VALIDATION_ERROR');
    expect(r.error?.retryable).toBe(false);
  });

  it('a 5xx on the FINAL upload PUT that YouTube never resolves is outcome-unknown, never retried (YT-01)', async () => {
    // Changed by YT-01: the final chunk may have completed before the 5xx, so
    // this is no longer a "retryable generic error" that would upload a second
    // copy. The session is queried; with no answer the outcome is unknown.
    (await import('../../adapters/youtubeAdapter')).youtubeUploadTuning.retryDelaysMs = [0, 0];
    stubDownload();
    mockPost.mockResolvedValue({ status: 200, headers: { location: 'https://upload.example/session' }, data: {} });
    mockPut.mockResolvedValue({ status: 503, data: { error: { message: 'Backend Error' } } });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.error?.code).toBe('YOUTUBE_UPLOAD_OUTCOME_UNKNOWN');
    expect(r.error?.retryable).toBe(false);
    expect((r.error as any)?.delivery).toBeUndefined();
  });

  it('a successful upload is still reported as published (happy path preserved)', async () => {
    stubDownload();
    mockPost.mockResolvedValue({ status: 200, headers: { location: 'https://upload.example/session' }, data: {} });
    mockPut.mockResolvedValue({ status: 200, data: { id: 'vid-123' } });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.success).toBe(true);
    expect(r.platform_post_id).toBe('vid-123');
    expect(r.post_url).toBe('https://www.youtube.com/watch?v=vid-123');
  });
});

/* ──────────────────────────────────────────────────────────────────────────
 * 3. API version and the other classifications are untouched
 * ────────────────────────────────────────────────────────────────────────── */
describe('scope protection', () => {
  it('the adapter still targets YouTube Data API v3 only', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../adapters/youtubeAdapter.ts'),
      'utf8',
    );
    expect(src).toContain('https://www.googleapis.com/upload/youtube/v3/videos');
    expect(src).not.toMatch(/youtube\/v[^3]/);
    // YT-01 / YT-3: the non-upload videos endpoint was used ONLY to rewrite an
    // existing video's metadata. That path is removed, so the URL must not return.
    // Any spelling of the URL (quotes, template, concatenated params) except
    // the /upload/ endpoint the resumable upload uses.
    // G item 5: the pattern forbids the whole NON-upload v3 base, so a base
    // constant + `/videos` (`${YT_API}/videos`) is caught too. This file needs
    // no other v3 endpoint (thumbnails live in youtubeThumbnail.ts). Limit: a
    // URL assembled from fragments ('googleapis' + '.com/...') is not caught.
    const nonUploadV3 = /googleapis\.com(?!\/upload)\/youtube\/v3/;
    expect(src).not.toMatch(nonUploadV3);
    // Controls: the pattern catches the removed call's URL and a base constant,
    // and does not catch the upload endpoint.
    expect('axios.put(`https://www.googleapis.com/youtube/v3/videos`').toMatch(nonUploadV3);
    expect("const YT_API = 'https://www.googleapis.com/youtube/v3';").toMatch(nonUploadV3);
    expect("'https://www.googleapis.com/upload/youtube/v3/videos'").not.toMatch(nonUploadV3);
  });

  // G 12-10 item 4: the ENGAGEMENT adapter defines YOUTUBE_API = the v3 base,
  // so `${YOUTUBE_API}/videos` with PUT/PATCH there would rewrite an existing
  // video and escape the pin above. Any `videos` path in that file may only be
  // read (GET): a write method near it fails the pin.
  const WRITE_NEAR_VIDEOS_WINDOW = 400;
  const writeMethod = /method\s*:\s*['"`](PUT|PATCH|POST|DELETE)['"`]|axios\s*\.\s*(put|patch|post|delete)\s*\(|\.\s*(put|patch|delete)\s*\(/i;
  const videosPath = /\/videos\b|['"`]videos['"`]/g;
  function videosWrites(src: string): string[] {
    const hits: string[] = [];
    for (const m of src.matchAll(videosPath)) {
      const at = m.index ?? 0;
      const near = src.slice(Math.max(0, at - WRITE_NEAR_VIDEOS_WINDOW), at + WRITE_NEAR_VIDEOS_WINDOW);
      if (writeMethod.test(near)) hits.push(near.replace(/\s+/g, ' ').slice(0, 160));
    }
    return hits;
  }

  it('the engagement adapter never writes to a videos path (only GET may touch /videos)', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../services/platformAdapters/youtubeAdapter.ts'),
      'utf8',
    );
    expect(videosWrites(src)).toEqual([]);
  });

  it('videos-write pin controls: write forms are caught, reads and other paths are not', () => {
    // Positive controls (must be caught).
    expect(videosWrites("fetch(`${YOUTUBE_API}/videos?part=snippet`, { method: 'PUT', body })")).toHaveLength(1);
    expect(videosWrites("await fetchJsonWithBearer(`${YOUTUBE_API}/videos`, token, { method: \"PATCH\" })")).toHaveLength(1);
    expect(videosWrites("axios.put(`${YOUTUBE_API}/videos`, body)")).toHaveLength(1);
    expect(videosWrites("youTubeGet('videos', q, token, signal, 'x'); http.delete(u)")).toHaveLength(1);
    // Negative controls (must not be caught).
    expect(videosWrites("fetch(`${YOUTUBE_API}/videos?part=snippet&id=x`, { headers })")).toEqual([]);
    expect(videosWrites("youTubeGet('videos', { part: 'snippet', id }, token, signal, 'videos')")).toEqual([]);
    expect(videosWrites("fetch(`${YOUTUBE_API}/comments?part=snippet`, { method: 'POST' })")).toEqual([]);
  });

  it('a missing title is still rejected before any network call', async () => {
    const r = await (await load())(
      basePost({ title: '', content: '' }) as any,
      ACCOUNT as any,
      TOKEN as any,
    );

    expect(r.error?.code).toBe('YOUTUBE_NO_TITLE');
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockSafeFetch).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('a 429 is still the retryable rate-limit failure', async () => {
    // YT-01: the 429 now comes from YouTube (upload INIT). It used to be
    // simulated on the media DOWNLOAD, i.e. a CDN's 429 was reported as a
    // YouTube rate limit; that is now YOUTUBE_MEDIA_FETCH_FAILED (see
    // youtubeChunkedUpload.test.ts).
    stubDownload();
    mockPost.mockResolvedValue({ status: 429, headers: {}, data: { error: { message: 'slow down' } } });

    const r = await (await load())(basePost() as any, ACCOUNT as any, TOKEN as any);

    expect(r.error?.code).toBe('YOUTUBE_RATE_LIMIT');
    expect(r.error?.retryable).toBe(true);
  });
});
