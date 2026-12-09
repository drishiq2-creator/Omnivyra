/**
 * TH-01 (HP-3) Threads engagement connector. MOCKED: global fetch replaced,
 * provider bodies are fixtures. Not registered in the executor yet (SOCIAL-3E
 * seam), so these tests call the module directly; nothing here proves the
 * executor reaches it or that live Threads accepts the reply.
 */
import { seed, failTable, consumeRefusals } from '../helpers/routeAuthHarness';

jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../db/writeOwner', () => require('../helpers/routeAuthHarness').writeOwnerModule());

import { executeThreadsAction, executeAction } from '../../services/platformConnectors/threadsConnector';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const INBOUND_REPLY = '18000000000000101'; // a reply someone sent to ORG, stored inbound
const OWN_POST = '18000000000000500'; // a post ORG published
const OTHER_POST = '18000000000000600'; // a post another company published
const STRANGER_POST = '18000000000000999'; // any public post: nothing stored

/** Engagement storage as ingestion writes it (engagement_threads / engagement_messages / scheduled_posts). */
function seedEngagement(): void {
  seed({
    engagement_threads: [
      { id: 'th-org', platform: 'threads', platform_thread_id: OWN_POST, organization_id: ORG },
      { id: 'th-other', platform: 'threads', platform_thread_id: OTHER_POST, organization_id: OTHER_ORG },
    ],
    engagement_messages: [
      { id: 'm1', thread_id: 'th-org', platform: 'threads', platform_message_id: INBOUND_REPLY, direction: 'incoming' },
      { id: 'm2', thread_id: 'th-other', platform: 'threads', platform_message_id: '18000000000000102', direction: 'incoming' },
      { id: 'm3', thread_id: 'th-org', platform: 'threads', platform_message_id: '18000000000000103', direction: 'outgoing' },
      { id: 'm4', thread_id: 'th-org', platform: 'instagram', platform_message_id: '18000000000000104', direction: 'incoming' },
    ],
    scheduled_posts: [
      { id: 'sp1', platform: 'threads', platform_post_id: OWN_POST, social_account_id: 'sa-org' },
      { id: 'sp2', platform: 'threads', platform_post_id: OTHER_POST, social_account_id: 'sa-other' },
    ],
    social_accounts: [
      { id: 'sa-org', platform: 'threads', company_id: ORG },
      { id: 'sa-other', platform: 'threads', company_id: OTHER_ORG },
    ],
  });
}

type Reply = { status: number; body?: unknown; throws?: string };
const calls: Array<{ url: string; body: string }> = [];
let queue: Reply[] = [];

beforeEach(() => {
  seedEngagement();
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
  ({ action_type: 'reply', organization_id: ORG, target_id: INBOUND_REPLY, suggested_text: 'Thanks!', execution_mode: 'api', ...over }) as any;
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

describe('B-2: no cold replies (CT G review 2026-12-10)', () => {
  const ok = () => [
    { status: 200, body: { id: 'c-1' } },
    { status: 200, body: { id: '18000000000000777' } },
    { status: 200, body: { permalink: 'https://www.threads.com/@me/post/Z' } },
  ];

  it('RED-FIRST: a public post nobody sent us is refused before anything is sent', async () => {
    const r = await executeThreadsAction(action({ target_id: STRANGER_POST }), 'tok', GRANTED);
    expect(r).toEqual({ success: false, error: 'THREADS_REPLY_TARGET_NOT_INBOUND' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['an inbound reply stored in ANOTHER company\'s thread', '18000000000000102'],
    ['our own outgoing message (not inbound)', '18000000000000103'],
    ['an inbound message on another platform with the same id', '18000000000000104'],
    ['a post ANOTHER company published', OTHER_POST],
  ])('refused: %s', async (_n, target) => {
    const r = await executeThreadsAction(action({ target_id: target }), 'tok', GRANTED);
    expect(r.error).toBe('THREADS_REPLY_TARGET_NOT_INBOUND');
    expect(calls).toHaveLength(0);
  });

  it('allowed: an inbound reply to this company (column-default direction \'inbound\' too)', async () => {
    queue = ok();
    expect((await executeThreadsAction(action(), 'tok', GRANTED)).success).toBe(true);
    seed({
      engagement_threads: [{ id: 'th-org', platform: 'threads', platform_thread_id: OWN_POST, organization_id: ORG }],
      engagement_messages: [{ id: 'm9', thread_id: 'th-org', platform: 'threads', platform_message_id: '18000000000000109', direction: 'inbound' }],
      scheduled_posts: [], social_accounts: [],
    });
    queue = ok();
    expect((await executeThreadsAction(action({ target_id: '18000000000000109' }), 'tok', GRANTED)).success).toBe(true);
  });

  it('allowed: a post this company published', async () => {
    queue = ok();
    const r = await executeThreadsAction(action({ target_id: OWN_POST }), 'tok', GRANTED);
    expect(r.success).toBe(true);
    expect(calls[0].body).toContain(`reply_to_id=${OWN_POST}`);
  });

  it.each(['engagement_messages', 'engagement_threads', 'scheduled_posts', 'social_accounts'])(
    'a failed %s read refuses pre-send (never "allowed")',
    async (table) => {
      failTable(table, 'select');
      const target = table === 'engagement_messages' || table === 'engagement_threads' ? INBOUND_REPLY : OWN_POST;
      // For the post path the message lookup must come back empty first.
      const r = await executeThreadsAction(action({ target_id: target }), 'tok', GRANTED);
      expect(r).toEqual({ success: false, error: 'THREADS_REPLY_TARGET_CHECK_UNAVAILABLE' });
      expect(r.outcome_unknown).toBeUndefined();
      expect(calls).toHaveLength(0);
      consumeRefusals();
    },
  );

  it('no organisation (or not a UUID) -> refused, no lookup trusted, nothing sent', async () => {
    for (const org of [undefined, '', 'not-a-uuid']) {
      const r = await executeThreadsAction(action({ organization_id: org }), 'tok', GRANTED);
      expect(r.error).toBe('THREADS_REPLY_TARGET_UNVERIFIED');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('NB-1 through the connector: a transient error after threads_publish is outcome_unknown', () => {
  it('code 2 on threads_publish, container not PUBLISHED -> outcome_unknown, sent once', async () => {
    queue = [{ status: 200, body: { id: 'c' } }, { status: 400, body: { error: { code: 2, message: 'unavailable' } } }, { status: 200, body: { status: 'FINISHED' } }];
    const r = await executeThreadsAction(action(), 'tok', GRANTED);
    expect(r).toMatchObject({ success: false, outcome_unknown: true });
    expect(r.error).toMatch(/^THREADS_PUBLISH_OUTCOME_UNKNOWN/);
    expect(calls.filter((c) => c.url.endsWith('threads_publish'))).toHaveLength(1);
  });
});
