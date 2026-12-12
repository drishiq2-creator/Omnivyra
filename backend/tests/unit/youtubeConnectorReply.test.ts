/**
 * YT-01: YouTube comment replies (the only supported engagement action).
 *
 * - comments.insert accepts only a TOP-LEVEL comment id as parentId. Replying
 *   to a reply (id `<top>.<reply>`) used to send the reply's id, which the
 *   provider refuses.
 * - An empty suggested_text was sent as an empty comment.
 * - Like / DM / follow / share have no YouTube Data API endpoint; they stay
 *   refused before any request.
 *
 * MOCKED: `fetch` is replaced; nothing reaches Google; no credential is used. Since 5b-pre every reply is metered
 * first (meterYouTubeReplyWrite, pinned in youtubeNativeMeter*.test.ts): the shared Redis client is an admitting stub,
 * and each action carries the organization it is metered under.
 */

jest.mock('../../queue/bullmqClient', () => ({
  getSharedRedisClient: () => ({ eval: async () => 1, set: async () => 'OK' }),
}));

import { executeAction, youTubeReplyParentId } from '../../services/platformConnectors/youtubeConnector';

const realFetch = global.fetch;
afterEach(() => { (global as any).fetch = realFetch; });

function stubFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; body: any }> = [];
  (global as any).fetch = jest.fn(async (url: string, init: any) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    const text = body === '' ? '' : JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  });
  return calls;
}

const action = (over: Record<string, unknown> = {}) => ({
  action_type: 'reply',
  target_id: 'UgxTOP',
  suggested_text: 'Thanks for watching!',
  tenant_id: 'org-1',
  organization_id: 'org-1',
  ...over,
}) as any;

describe('youTubeReplyParentId (pure)', () => {
  it('a top-level id is used unchanged', () => {
    expect(youTubeReplyParentId('UgxTOP')).toBe('UgxTOP');
  });
  it('a reply id resolves to its thread', () => {
    expect(youTubeReplyParentId('UgxTOP.8abcDEF')).toBe('UgxTOP');
  });
  it('blank input yields blank', () => {
    expect(youTubeReplyParentId('  ')).toBe('');
  });
});

describe('executeAction reply (mocked)', () => {
  it('CRITICAL: a reply to a reply is posted to the top-level thread', async () => {
    const calls = stubFetch(200, { id: 'UgxTOP.new1' });
    const r = await executeAction(action({ target_id: 'UgxTOP.8abcDEF' }), 'tok');
    expect(r.success).toBe(true);
    expect(r.platform_id).toBe('UgxTOP.new1');
    expect(calls[0].body.snippet.parentId).toBe('UgxTOP');
  });

  it('a reply to a top-level comment is unchanged', async () => {
    const calls = stubFetch(200, { id: 'UgxTOP.new1' });
    await executeAction(action(), 'tok');
    expect(calls[0].url).toBe('https://www.googleapis.com/youtube/v3/comments?part=snippet');
    expect(calls[0].body.snippet).toEqual({ parentId: 'UgxTOP', textOriginal: 'Thanks for watching!' });
  });

  it('CRITICAL: an empty reply is refused before any request (definite, not outcome_unknown)', async () => {
    const calls = stubFetch(200, { id: 'x' });
    const r = await executeAction(action({ suggested_text: '   ' }), 'tok');
    expect(r.success).toBe(false);
    expect(r.error).toBe('YOUTUBE_REPLY_TEXT_EMPTY');
    expect(r.outcome_unknown).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('a missing target is refused before any request', async () => {
    const calls = stubFetch(200, { id: 'x' });
    const r = await executeAction(action({ target_id: '' }), 'tok');
    expect(r.error).toBe('YOUTUBE_REPLY_TARGET_MISSING');
    expect(calls).toHaveLength(0);
  });

  it('like stays refused before any request (no YouTube API for it)', async () => {
    const calls = stubFetch(200, {});
    const r = await executeAction(action({ action_type: 'like' }), 'tok');
    expect(r.success).toBe(false);
    expect(r.outcome_unknown).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('a readable 4xx is a definite refusal; a 5xx is outcome_unknown (never resent)', async () => {
    stubFetch(400, { error: { message: 'Invalid parent' } });
    const refused = await executeAction(action(), 'tok');
    expect(refused.success).toBe(false);
    expect(refused.outcome_unknown).toBeUndefined();
    expect(refused.http_status).toBe(400);

    stubFetch(503, { error: { message: 'Backend Error' } });
    const unknown = await executeAction(action(), 'tok');
    expect(unknown.outcome_unknown).toBe(true);
  });
});
