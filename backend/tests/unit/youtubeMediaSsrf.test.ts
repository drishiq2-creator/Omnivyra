/**
 * YT-01 SSRF (CT 12-10): the video download must re-validate EVERY redirect hop.
 *
 * The defect (origin/main and 3b492db19): `assertUrlSafe(videoUrl)` checked only
 * the FIRST URL, then `axios.get(videoUrl)` followed redirects on its own. A
 * public URL answering 302 → an internal address (cloud metadata, loopback, a
 * private host) was fetched and its bytes uploaded to YouTube: SSRF with
 * exfiltration.
 *
 * MOCKED, local only. Nothing here touches the network:
 *   - `dns` and `undici` are mocked exactly like safeFetch.test.ts, and the REAL
 *     lib/security/safeFetch runs on top of them (its hop re-validation is the
 *     thing under test, so it is NOT mocked here);
 *   - `axios` is a fake that follows redirects the way axios does by default
 *     (follow-redirects), so the pre-fix code path is exercised faithfully;
 *   - both transports read the SAME fake network table below.
 *
 * FAILING CONTROL: at 3b492db19 the three "refused" cases go red (the internal
 * URL is requested and its bytes are PUT to YouTube); the public controls pass
 * on both.
 */
export {};

import { Readable } from 'stream';

jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }));
jest.mock('../../adapters/mediaCover', () => ({ resolveCoverBrand: jest.fn(async () => ({})) }));
jest.mock('../../adapters/youtubeThumbnail', () => ({
  generateBrandedYouTubeThumbnail: jest.fn(async () => null),
  setYouTubeThumbnail: jest.fn(async () => undefined),
}));

/** host → resolved address. Anything unlisted resolves to a public address. */
const DNS: Record<string, string> = { 'internal.example': '10.0.0.5' };
const mockLookup = jest.fn(async (host: string) => [{ address: DNS[host] ?? '93.184.216.34', family: 4 }]);
jest.mock('dns', () => ({ promises: { lookup: (...a: unknown[]) => (mockLookup as any)(...a) } }));

type Route = { status: number; headers?: Record<string, string>; body?: Buffer };
const NET = new Map<string, Route>();
const requested: string[] = [];

function webResponse(url: string): Response {
  requested.push(url);
  const route = NET.get(url) ?? { status: 404 };
  const h = new Map(Object.entries(route.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const body = Readable.from(route.body ? [route.body] : []);
  (body as any).cancel = async () => { body.destroy(); };
  return {
    status: route.status,
    ok: route.status >= 200 && route.status < 300,
    url,
    headers: { get: (k: string) => h.get(k.toLowerCase()) ?? null },
    body,
  } as unknown as Response;
}

jest.mock('undici', () => ({
  Agent: jest.fn().mockImplementation(() => ({ close: jest.fn() })),
  fetch: async (url: URL | string) => webResponse(String(url)),
}));

const mockPost = jest.fn();
const mockPut = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    // axios's default: follow redirects (follow-redirects, up to 21 hops), no re-validation.
    get: async (url: string) => {
      let current = url;
      for (let hop = 0; hop <= 21; hop += 1) {
        requested.push(current);
        const route = NET.get(current) ?? { status: 404 };
        const location = route.headers?.location;
        if (route.status >= 300 && route.status < 400 && location) {
          current = new URL(location, current).href;
          continue;
        }
        if (route.status >= 400) throw Object.assign(new Error(`HTTP ${route.status}`), { response: { status: route.status } });
        return { data: Readable.from(route.body ? [route.body] : []), headers: route.headers ?? {} };
      }
      throw new Error('too many redirects');
    },
    post: (...a: any[]) => mockPost(...a),
    put: (...a: any[]) => mockPut(...a),
  },
}));

const ACCOUNT = { id: 'a1', platform: 'youtube', platform_user_id: 'UC-channel' };
const TOKEN = { access_token: 'tok' };
const SESSION = 'https://upload.googleapis.com/resumable/session-1';
const PUBLIC_URL = 'https://cdn.example.com/clip.mp4';
const PUBLIC_VIDEO = Buffer.from('PUBLIC-VIDEO-BYTES');
const SECRET = Buffer.from('INTERNAL-SECRET-BYTES');

const post = () => ({
  id: 'p1',
  platform: 'youtube',
  title: 'A title',
  content: 'A title\n\nA description body',
  media_urls: [PUBLIC_URL],
  scheduled_for: new Date().toISOString(),
});

const uploadedBytes = () => mockPut.mock.calls.map(([, body]) => (Buffer.isBuffer(body) ? body.toString() : ''));

beforeEach(() => {
  jest.clearAllMocks();
  jest.resetModules();
  NET.clear();
  requested.length = 0;
  mockPost.mockResolvedValue({ status: 200, headers: { location: SESSION }, data: {} });
  mockPut.mockResolvedValue({ status: 200, data: { id: 'vid-1' } });
});

const publish = async () => (await import('../../adapters/youtubeAdapter')).publishToYouTube(post() as any, ACCOUNT as any, TOKEN);

describe('YT-01 SSRF: a redirect to an internal address is refused (mocked)', () => {
  it.each([
    ['cloud metadata (link-local literal)', 'https://169.254.169.254/latest/meta-data/iam/security-credentials/'],
    ['loopback literal', 'https://127.0.0.1/admin/export'],
    ['a public-looking host that resolves to a private address', 'https://internal.example/secret.mp4'],
  ])('CRITICAL: 302 to %s: refused, the internal URL is never fetched, nothing reaches YouTube', async (_label, internalUrl) => {
    NET.set(PUBLIC_URL, { status: 302, headers: { location: internalUrl } });
    NET.set(internalUrl, { status: 200, headers: { 'content-type': 'video/mp4' }, body: SECRET });

    const r = await publish();

    expect(requested[0]).toBe(PUBLIC_URL);            // scenario exists: the public URL was asked and answered 302
    expect(requested).not.toContain(internalUrl);      // the internal hop is never requested
    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('YOUTUBE_MEDIA_FETCH_FAILED');
    expect(r.error?.delivery).toBe('not_sent');
    expect(r.error?.retryable).toBe(false);            // a refused URL stays refused
    expect(mockPost).not.toHaveBeenCalled();           // no upload session opened
    expect(mockPut).not.toHaveBeenCalled();            // no byte uploaded
    expect(uploadedBytes().join('')).not.toContain(SECRET.toString());
  });
});

describe('YT-01 SSRF: public controls still upload (mocked)', () => {
  it('a public URL with no redirect uploads its bytes', async () => {
    NET.set(PUBLIC_URL, { status: 200, headers: { 'content-type': 'video/mp4' }, body: PUBLIC_VIDEO });

    const r = await publish();

    expect(r.success).toBe(true);
    expect(r.platform_post_id).toBe('vid-1');
    expect(uploadedBytes()).toEqual([PUBLIC_VIDEO.toString()]);
  });

  it('a 302 to another PUBLIC host is followed and uploads that host\'s bytes', async () => {
    const other = 'https://media2.example.com/clip.mp4';
    NET.set(PUBLIC_URL, { status: 302, headers: { location: other } });
    NET.set(other, { status: 200, headers: { 'content-type': 'video/mp4' }, body: PUBLIC_VIDEO });

    const r = await publish();

    expect(requested).toEqual([PUBLIC_URL, other]);
    expect(r.success).toBe(true);
    expect(uploadedBytes()).toEqual([PUBLIC_VIDEO.toString()]);
  });
});
