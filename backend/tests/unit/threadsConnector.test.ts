/**
 * TH-01 (HP-3) Threads engagement connector. MOCKED: global fetch replaced,
 * provider bodies are fixtures. Not registered in the executor yet (SOCIAL-3E
 * seam), so these tests call the module directly; nothing here proves the
 * executor reaches it or that live Threads accepts the reply.
 */
import { executeThreadsAction, executeAction } from '../../services/platformConnectors/threadsConnector';

type Reply = { status: number; body?: unknown; throws?: string };
const calls: Array<{ url: string; body: string }> = [];
let queue: Reply[] = [];

beforeEach(() => {
  calls.length = 0;
  queue = [];
  (global as any).fetch = jest.fn((url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') });
    const r = queue.shift();
    if (!r) throw new Error(`unexpected fetch ${url}`);
    if (r.throws) return Promise.reject(new Error(r.throws));
    const text = r.body === undefined ? '' : JSON.stringify(r.body);
    return Promise.resolve({ ok: r.status < 300, status: r.status, text: async () => text } as unknown as Response);
  });
});

const action = (over: Record<string, unknown> = {}) =>
  ({ action_type: 'reply', target_id: '18000000000000101', suggested_text: 'Thanks!', execution_mode: 'api', ...over }) as any;
const GRANTED = { grantedScopes: ['threads_basic', 'threads_content_publish', 'threads_manage_replies'] };

describe('threadsConnector (mocked)', () => {
  it('replies via container(reply_to_id) -> threads_publish and returns the provider id', async () => {
    queue = [
      { status: 200, body: { id: 'c-9' } },
      { status: 200, body: { id: '18000000000000202' } },
      { status: 200, body: { permalink: 'https://www.threads.com/@me/post/R' } },
    ];
    const r = await executeThreadsAction(action(), 'TH-token', GRANTED);
    expect(r).toEqual({
      success: true,
      platform_id: '18000000000000202',
      platform_response: { id: '18000000000000202', permalink: 'https://www.threads.com/@me/post/R' },
    });
    expect(calls[0].url).toBe('https://graph.threads.net/v1.0/me/threads');
    expect(calls[0].body).toContain('reply_to_id=18000000000000101');
    expect(calls[0].body).toContain('media_type=TEXT');
    expect(calls[1].body).toBe('creation_id=c-9');
  });

  it('refuses without scope context (registered executor path today) and with FB/IG scopes only; no call', async () => {
    expect(await executeAction(action(), 'tok')).toEqual({ success: false, error: 'THREADS_SCOPES_UNVERIFIED' });
    const r = await executeThreadsAction(action(), 'tok', { grantedScopes: ['pages_manage_engagement', 'instagram_manage_comments'] });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^THREADS_SCOPE_MISSING: threads_basic, threads_content_publish, threads_manage_replies$/);
    expect(r.outcome_unknown).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('control: threads_content_publish without threads_manage_replies is still refused', async () => {
    const r = await executeThreadsAction(action(), 'tok', { grantedScopes: ['threads_basic', 'threads_content_publish'] });
    expect(r.error).toBe('THREADS_SCOPE_MISSING: threads_manage_replies');
  });

  it('like is refused with a named code; other action types unsupported; browser mode refused', async () => {
    expect(await executeThreadsAction(action({ action_type: 'like' }), 'tok', GRANTED)).toEqual({ success: false, error: 'THREADS_LIKE_NOT_SUPPORTED' });
    expect((await executeThreadsAction(action({ action_type: 'follow' }), 'tok', GRANTED)).error).toBe('ACTION_TYPE_NOT_SUPPORTED');
    expect((await executeThreadsAction(action({ execution_mode: 'browser' }), 'tok', GRANTED)).error).toBe('EXECUTION_MODE_NOT_ALLOWED');
    expect(calls).toHaveLength(0);
  });

  it('over-length reply is refused, never truncated', async () => {
    const r = await executeThreadsAction(action({ suggested_text: 'y'.repeat(501) }), 'tok', GRANTED);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^THREADS_TEXT_TOO_LONG/);
    expect(r.outcome_unknown).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('container failure (even 5xx) is a definite refusal: threads_publish never sent', async () => {
    queue = [{ status: 500, body: {} }];
    const r = await executeThreadsAction(action(), 'tok', GRANTED);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^THREADS_CONTAINER_FAILED/);
    expect(r.outcome_unknown).toBeUndefined();
  });

  it('a readable 4xx on threads_publish is a definite refusal', async () => {
    queue = [{ status: 200, body: { id: 'c' } }, { status: 400, body: { error: { code: 100, message: 'nope' } } }];
    const r = await executeThreadsAction(action(), 'tok', GRANTED);
    expect(r.error).toMatch(/^THREADS_PUBLISH_REJECTED_VALIDATION/);
    expect(r.outcome_unknown).toBeUndefined();
  });

  it('ambiguous threads_publish that reconciliation cannot settle -> outcome_unknown, sent once', async () => {
    queue = [{ status: 200, body: { id: 'c' } }, { status: 0, throws: 'ECONNRESET' }, { status: 200, body: { status: 'IN_PROGRESS' } }];
    const r = await executeThreadsAction(action(), 'tok', GRANTED);
    expect(r).toMatchObject({ success: false, outcome_unknown: true });
    expect(r.error).toMatch(/^THREADS_PUBLISH_OUTCOME_UNKNOWN/);
    expect(r.platform_id).toBeUndefined();
    expect(calls.filter((c) => c.url.endsWith('threads_publish'))).toHaveLength(1);
  });
});
