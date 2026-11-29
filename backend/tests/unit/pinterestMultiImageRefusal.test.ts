/**
 * EXT01 E1-b — Pinterest multi-image posts are refused, not half-published.
 *
 * THE DEFECT: publishToPinterest took media_urls[0], created ONE image pin and
 * returned success:true, dropping every other image; it also fell back to
 * media_urls[1] as the pin's destination LINK, so a two-image post published
 * one image linking to the second image's URL. It also created a board first,
 * a side effect before any refusal could happen.
 *
 * NOW: 2+ media items are refused non-retryably with MEDIA_WOULD_BE_STRIPPED
 * BEFORE any Pinterest API call (no board lookup/create, no pin), and no media
 * URL is ever used as the pin link. No OAuth scope is requested or changed.
 * No network access and no credential is used.
 */

export {};

jest.mock('@/config', () => ({ config: {} }));

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => mockGet(...a),
    post: (...a: any[]) => mockPost(...a),
  },
}));

import { publishToPinterest } from '../../adapters/pinterestAdapter';
import { PipelineErrorCode } from '../../../lib/shared/pipelineErrorCodes';

const account = { id: 'sa-1', platform: 'pinterest', platform_user_id: 'pin-user' };
const token = { access_token: 'pin-token' };
const post = (media_urls: string[], publish_settings: Record<string, any> | null = null) => ({
  id: 'post-1',
  platform: 'pinterest',
  content: 'A pin description',
  title: 'Pin title',
  media_urls,
  scheduled_for: new Date().toISOString(),
  publish_settings,
});

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  mockGet.mockResolvedValue({ data: { items: [{ id: 'board-1', name: 'Marketing' }] } });
  mockPost.mockImplementation(async (url: string) =>
    url.endsWith('/v5/pins') ? { data: { id: 'pin-1' } } : { data: { id: 'board-new' } });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); });

const pinCalls = () => mockPost.mock.calls.filter((c) => String(c[0]).endsWith('/v5/pins'));

describe('multi-image refusal', () => {
  it.each([2, 3])('CRITICAL: %i images are refused non-retryably before ANY Pinterest API call', async (n) => {
    const urls = Array.from({ length: n }, (_, i) => `https://cdn.example/img-${i}.jpg`);
    const r = await publishToPinterest(post(urls) as any, account, token);
    expect(r.success).toBe(false);
    expect(r.error?.code).toBe(PipelineErrorCode.MEDIA_WOULD_BE_STRIPPED);
    expect(r.error?.retryable).toBe(false);
    expect(r.error?.message).toContain(`${n} media items`);
    expect(r.error?.message).toMatch(/Nothing was published/);
    expect(mockGet).not.toHaveBeenCalled();   // no board lookup
    expect(mockPost).not.toHaveBeenCalled();  // no board create, no pin create
  });

  it('blank entries do not count as media (one real image + blanks still publishes)', async () => {
    const r = await publishToPinterest(post(['https://cdn.example/only.jpg', '', '   ']) as any, account, token);
    expect(r.success).toBe(true);
    expect(pinCalls()).toHaveLength(1);
  });
});

describe('CONTROL: a single image still publishes', () => {
  it('one image creates exactly one pin with that image and succeeds', async () => {
    const r = await publishToPinterest(post(['https://cdn.example/one.jpg']) as any, account, token);
    expect(r).toMatchObject({ success: true, platform_post_id: 'pin-1' });
    expect(pinCalls()).toHaveLength(1);
    const body = pinCalls()[0][1];
    expect(body.media_source).toEqual({ source_type: 'image_url', url: 'https://cdn.example/one.jpg' });
    expect(body.board_id).toBe('board-1');
  });

  it('the configured link is used as the pin link', async () => {
    await publishToPinterest(post(['https://cdn.example/one.jpg'], { pinterest: { link: 'https://brand.example/landing' } }) as any, account, token);
    expect(pinCalls()[0][1].link).toBe('https://brand.example/landing');
  });

  it('with no configured link the pin link is empty, never a media URL', async () => {
    // A whitespace second slot: old code used media_urls[1] verbatim as the link.
    await publishToPinterest(post(['https://cdn.example/one.jpg', '   ']) as any, account, token);
    const link = pinCalls()[0][1].link;
    expect(link).toBe('');
  });
});

describe('source pins', () => {
  it('the media_urls[1] link fallback is gone and no scope is requested here', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '../../adapters/pinterestAdapter.ts'), 'utf8');
    expect(src).not.toMatch(/media_urls\[1\]/);
    expect(src).not.toMatch(/scope\s*[:=]/);
  });
});
