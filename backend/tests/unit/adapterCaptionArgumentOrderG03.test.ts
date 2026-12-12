/**
 * G-03: formatContentForPlatform(content, platform) was called as (platform, content)
 * by five adapters since the first commit, so a pin description / TikTok caption was
 * the literal platform name. Production had published nothing through them yet
 * (count-only read, 2026-12-08) and one Pinterest account is live.
 *
 * Also G-04 (Pinterest): a multi-image post pinned only the first image and reused
 * the SECOND media URL as the pin's destination link. It is now refused before
 * anything is sent.
 */
import * as fs from 'fs';
import * as path from 'path';

const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: unknown[]) => mockPost(...a), get: (...a: unknown[]) => mockGet(...a) } }));
jest.mock('@/config', () => ({ config: { USE_MOCK_PLATFORMS: false } }));

import { publishToPinterest } from '../../adapters/pinterestAdapter';
import { publishToTikTok } from '../../adapters/tiktokAdapter';

const ROOT = path.resolve(__dirname, '../../..');

/** Every call whose FIRST argument is a string literal (a platform name in the wrong slot). */
export function findLiteralFirstArgCalls(source: string): string[] {
  const hits: string[] = [];
  const re = /formatContentForPlatform\(\s*(['"`])([^'"`]*)\1\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) hits.push(m[2]);
  return hits;
}

function walk(dir: string, out: string[]): void {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === 'tests' || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
}

describe('population pin: every formatContentForPlatform call passes (content, platform)', () => {
  it('CONTROL: the scanner flags the old wrong-order spelling', () => {
    expect(findLiteralFirstArgCalls("formatContentForPlatform('pinterest', post.content, {")).toEqual(['pinterest']);
    expect(findLiteralFirstArgCalls("formatContentForPlatform(post.content, 'pinterest', {")).toEqual([]);
  });

  it('no production call site passes a literal as the content argument', () => {
    const files: string[] = [];
    for (const top of ['backend', 'pages', 'lib', 'components']) {
      const d = path.join(ROOT, top);
      if (fs.existsSync(d)) walk(d, files);
    }
    const offenders = files.flatMap((f) =>
      findLiteralFirstArgCalls(fs.readFileSync(f, 'utf8')).map((lit) => `${path.relative(ROOT, f)}: '${lit}'`));
    expect(files.length).toBeGreaterThan(100); // CONTROL: the walk found the code
    expect(offenders).toEqual([]);
  });
});

const account = { id: 'sa-1', platform: 'pinterest', platform_user_id: 'u1', username: 'brand' } as any;
const token = { access_token: 'fake-token' } as any;

describe('Pinterest pin content', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockGet.mockReset();
    mockGet.mockResolvedValue({ data: { items: [{ id: 'board-1', name: 'Marketing' }] } });
    mockPost.mockResolvedValue({ data: { id: 'pin-1' } });
  });

  it('the description is the post text (not the word "pinterest")', async () => {
    const r = await publishToPinterest({ content: 'Spring launch is here', hashtags: [], media_urls: ['https://cdn.example/a.jpg'], title: 'Spring' } as any, account, token);
    expect(r.success).toBe(true);
    const pinCall = mockPost.mock.calls.find((c) => c[0] === 'https://api.pinterest.com/v5/pins')!;
    expect(pinCall[1].description).toContain('Spring launch is here');
    expect(pinCall[1].description).not.toBe('pinterest');
    expect(pinCall[1].media_source.url).toBe('https://cdn.example/a.jpg');
  });

  it('no destination link unless one is configured; a configured link is used', async () => {
    await publishToPinterest({ content: 'x', hashtags: [], media_urls: ['https://cdn.example/a.jpg'] } as any, account, token);
    let pin = mockPost.mock.calls.find((c) => c[0] === 'https://api.pinterest.com/v5/pins')!;
    expect('link' in pin[1]).toBe(false);
    mockPost.mockClear();
    await publishToPinterest({ content: 'x', hashtags: [], media_urls: ['https://cdn.example/a.jpg'], publish_settings: { pinterest: { link: 'https://brand.example/spring' } } } as any, account, token);
    pin = mockPost.mock.calls.find((c) => c[0] === 'https://api.pinterest.com/v5/pins')!;
    expect(pin[1].link).toBe('https://brand.example/spring');
  });

  it('a multi-image post is refused before anything is sent (never first-image-only)', async () => {
    const r = await publishToPinterest({ content: 'x', hashtags: [], media_urls: ['https://cdn.example/a.jpg', 'https://cdn.example/b.jpg'] } as any, account, token);
    expect(r.success).toBe(false);
    expect(r.error).toMatchObject({ code: 'PINTEREST_MULTI_IMAGE_UNSUPPORTED', retryable: false, delivery: 'not_sent' });
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('TikTok caption', () => {
  it('the caption sent to TikTok is the post text (not the word "tiktok")', async () => {
    mockPost.mockReset();
    mockPost.mockRejectedValueOnce(Object.assign(new Error('stop after init'), { response: { status: 400, data: {} } }));
    await publishToTikTok({ content: 'Behind the scenes of our shoot', hashtags: [], media_urls: ['https://cdn.example/v.mp4'] } as any, { ...account, platform: 'tiktok' }, token);
    const init = mockPost.mock.calls[0];
    expect(init[1].post_info.title).toContain('Behind the scenes of our shoot');
    expect(init[1].post_info.title).not.toBe('tiktok');
  });
});
