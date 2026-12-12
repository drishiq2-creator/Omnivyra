/**
 * 3E matrix (CT 12-12): Instagram metrics called graph.instagram.com with a Facebook-Login token, used invalid media
 * insight names (likes_count, comments_count; impressions deprecated for media created after 2024-07-02), put the
 * token in the URL, and read growth `following_count` (the IG User field is `follows_count`).
 * Meta docs (read 2026-12-12, instagram-media/insights + ig-user): the Facebook Login host is graph.facebook.com;
 * metrics valid for BOTH FEED and REELS: reach, likes, comments, saved, shares, total_interactions, views.
 * Pinned here:
 *   - post + growth calls go to graph.facebook.com/v22.0, with the token ONLY as the bearer (never in the URL);
 *   - the post call requests exactly the FEED+REELS-valid metrics (no impressions, no *_count names);
 *   - mapping: likes <- likes, comments <- comments, saves <- saved, shares, reach, views <- views; impressions unset;
 *   - growth: followers <- followers_count, following <- follows_count;
 *   - a read failure is never "no metrics": an empty insights body still rejects (SH-9 rule kept).
 */
const calls: Array<{ url: string; token: string }> = [];
let respond: (url: string) => unknown = () => ({});
jest.mock('../../services/platformAdapters/baseAdapter', () => ({
  fetchJsonWithBearer: jest.fn(async (url: string, token: string) => { calls.push({ url, token }); return respond(url); }),
}));
import { ingestInstagramPost, ingestInstagramGrowth, META_GRAPH_BASE } from '../../services/platformAnalyticsIngester';

const TOKEN = 'FB-LOGIN-PAGE-TOKEN-SECRET';

describe('G F4: the ingester Graph version is pinned to metaAuthService.META_GRAPH_VERSION', () => {
  it('META_GRAPH_BASE uses the same version (both read as text: metaAuthService loads the DB)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs'); const path = require('path');
    const auth = fs.readFileSync(path.join(__dirname, '..', '..', 'auth', 'metaAuthService.ts'), 'utf8');
    const m = /export const META_GRAPH_VERSION = '(v\d+\.\d+)'/.exec(auth);
    expect(m).not.toBeNull();
    expect(META_GRAPH_BASE).toBe(`https://graph.facebook.com/${m![1]}`);
  });
  it('no hard-coded graph.facebook.com/vNN.N URL is left in the ingester (every Meta URL goes through META_GRAPH_BASE)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'services', 'platformAnalyticsIngester.ts'), 'utf8');
    const hardCoded = src.split('\n').filter((l: string) => /graph\.facebook\.com\/v\d+\.\d+\//.test(l));
    expect(hardCoded).toEqual([]);
  });
});
const insights = (pairs: Record<string, number>) => ({ data: Object.entries(pairs).map(([name, value]) => ({ name, values: [{ value }] })) });

beforeEach(() => { calls.length = 0; respond = () => ({}); });

describe('Instagram post metrics', () => {
  it('graph.facebook.com/v22.0/<media>/insights, token only as the bearer, exactly the FEED+REELS-valid metrics', async () => {
    respond = () => insights({ reach: 1 });
    await ingestInstagramPost('ig-media-1', TOKEN);
    expect(calls).toHaveLength(1);
    const u = new URL(calls[0].url);
    expect(u.origin + u.pathname).toBe('https://graph.facebook.com/v22.0/ig-media-1/insights');
    expect(calls[0].url).not.toContain(TOKEN);
    expect(u.searchParams.has('access_token')).toBe(false);
    expect(calls[0].token).toBe(TOKEN);
    expect((u.searchParams.get('metric') ?? '').split(',').sort()).toEqual(['comments', 'likes', 'reach', 'saved', 'shares', 'total_interactions', 'views']);
    expect(calls[0].url).not.toMatch(/impressions|likes_count|comments_count|graph\.instagram\.com/);
  });

  it('maps the valid metric names onto the stored fields; plays go to VIEWS and impressions stays unset (not measured)', async () => {
    respond = () => insights({ reach: 10, likes: 3, comments: 2, saved: 1, shares: 4, total_interactions: 10, views: 55 });
    const r = await ingestInstagramPost('ig-media-1', TOKEN);
    expect(r).toMatchObject({ reach: 10, likes: 3, comments: 2, saves: 1, shares: 4, views: 55 });
    // never relabelled as impressions (dashboards total "Impressions" across platforms), and never a fake 0
    expect(r.impressions).toBeUndefined();
  });

  it('a read failure is never "no metrics": {data:[]} rejects; control: one valid metric resolves', async () => {
    respond = () => ({ data: [] });
    await expect(ingestInstagramPost('ig-media-1', TOKEN)).rejects.toThrow(/not returned/);
    respond = () => insights({ likes: 7 });
    await expect(ingestInstagramPost('ig-media-1', TOKEN)).resolves.toMatchObject({ likes: 7, comments: 0 });
  });

  it('CONTROL: the old names alone (likes_count) are NOT read as metrics any more', async () => {
    respond = () => insights({ likes_count: 9, impressions: 99 });
    await expect(ingestInstagramPost('ig-media-1', TOKEN)).rejects.toThrow(/not returned/);
  });
});

describe('Instagram growth', () => {
  it('graph.facebook.com/v22.0/<ig-user>?fields=followers_count,follows_count, token only as the bearer', async () => {
    respond = () => ({ followers_count: 120, follows_count: 30 });
    await ingestInstagramGrowth('ig-user-1', TOKEN, 100);
    const u = new URL(calls[0].url);
    expect(u.origin + u.pathname).toBe('https://graph.facebook.com/v22.0/ig-user-1');
    expect((u.searchParams.get('fields') ?? '').split(',').sort()).toEqual(['followers_count', 'follows_count']);
    expect(u.searchParams.has('access_token')).toBe(false);
    expect(calls[0].url).not.toContain(TOKEN);
    expect(calls[0].token).toBe(TOKEN);
  });

  it('following <- follows_count; follower_gain from the previous snapshot; no followers_count rejects', async () => {
    respond = () => ({ followers_count: 120, follows_count: 30 });
    await expect(ingestInstagramGrowth('ig-user-1', TOKEN, 100)).resolves.toMatchObject({ followers: 120, following: 30, follower_gain: 20 });
    respond = () => ({ follows_count: 30 });
    await expect(ingestInstagramGrowth('ig-user-1', TOKEN, 100)).rejects.toThrow(/not returned/);
  });
});
