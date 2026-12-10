/**
 * Instagram webhook receiver (pages/api/instagram/webhook) + its intake, the Meta
 * verification primitives, and the targeted ingest dispatcher on `engagement-polling`.
 *
 * Every refusal is paired with the acceptance it must not block (a refusal test
 * that also refuses the legitimate case proves nothing). All values are fake fixtures.
 */
import { EventEmitter } from 'events';
import { createHmac } from 'crypto';

// ── shared mocks ──────────────────────────────────────────────────────────────
type Result = { data: unknown; error: unknown };
const mockTables: Record<string, Result> = {};
const mockCalls: Array<{ table: string; ops: Array<[string, unknown[]]> }> = [];
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      const rec = { table, ops: [] as Array<[string, unknown[]]> };
      mockCalls.push(rec);
      const b: any = {};
      for (const m of ['select', 'in', 'eq', 'ilike', 'not', 'order', 'limit']) {
        b[m] = (...a: unknown[]) => { rec.ops.push([m, a]); return b; };
      }
      b.then = (ok: (r: Result) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve(mockTables[table] ?? { data: [], error: null }).then(ok, ko);
      return b;
    },
  },
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
const mockQueue = { name: 'engagement-polling' };
// OQ-1: the ONE signing key comes from the credential resolver (instagram → the Facebook app).
let mockSigningSecret: string | null = 'fake-facebook-app-secret';
let mockResolverThrows = false;
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: jest.fn(async (platform: string) => {
    if (mockResolverThrows) throw new Error('platform_oauth_configs read failed');
    if (platform !== 'instagram' || !mockSigningSecret) return null;
    return { client_id: 'cid', client_secret: mockSigningSecret, source: 'test' };
  }),
}));
let mockQueueThrows = false;
jest.mock('../../queue/bullmqClient', () => ({ getEngagementPollingQueue: jest.fn(() => { if (mockQueueThrows) throw new Error('redis config'); return mockQueue; }) }));
const mockEnqueue = jest.fn(async (..._a: unknown[]): Promise<unknown> => ({ id: 'j' }));
// G pass (b) items 2-3: the route uses enqueueWithOutcome + the REAL isEnqueuePending. mockEnqueue keeps its old
// meaning: a job object = enqueued, null = not accepted, a throw = unavailable; or it may return an outcome itself.
const mockOutcome = async (...a: unknown[]): Promise<any> => {
  try {
    const r: any = await mockEnqueue(...a);
    if (r && typeof r === 'object' && 'status' in r) return r;
    return r ? { status: 'enqueued', id: r.id ?? null } : { status: 'rejected_redis_critical' };
  } catch (e) {
    return { status: 'unavailable', errorName: (e as Error)?.name ?? 'Error', cause: e };
  }
};
jest.mock('../../middleware/queueBackpressure', () => ({
  enqueueWithOutcome: (...a: unknown[]) => mockOutcome(...a),
  isEnqueuePending: jest.requireActual('../../middleware/queueBackpressure').isEnqueuePending,
  // The real safeEnqueue contract over the same fixtures (enqueued -> job, unavailable -> rethrow, anything else
  // incl. deduplicated -> null), so the pre-fix route can run under these tests.
  safeEnqueue: async (...a: unknown[]) => {
    const o = await mockOutcome(...a);
    if (o.status === 'enqueued') return { id: o.id };
    if (o.status === 'unavailable') throw o.cause;
    return null;
  },
}));
const mockIngest = jest.fn(async (..._a: unknown[]) => ({ success: true, ingested: 2 }));
jest.mock('../../services/engagementIngestionService', () => ({
  ingestComments: (...a: unknown[]) => mockIngest(...a),
  createRefreshBudget: () => ({ remainingMs: 1, reserveMs: 0, deferred: 0, backedOff: 0 }),
}));
let mockRunJobStatus: 'completed' | 'pressure_rejected' | 'tenant_invalid' = 'completed';
const mockRunJob = jest.fn(async (spec: any, fn: () => Promise<unknown>) => {
  if (mockRunJobStatus !== 'completed') return { status: mockRunJobStatus, reason: 'x', key: spec.concurrency?.key };
  return { status: 'completed', result: await fn() };
});
jest.mock('../../services/jobRunner', () => ({ runJob: (spec: any, fn: any) => mockRunJob(spec, fn) }));
const mockPoll = jest.fn(async () => ({ total_processed: 0 }));
jest.mock('../../queue/jobProcessors/engagementPollingProcessor', () => ({ processEngagementPollingJob: () => mockPoll() }));

import {
  verifyHubHandshake,
  verifyHubSignature256,
} from '../../services/metaWebhookVerification';
import {
  extractInstagramCommentEvents,
  resolveOwnedInstagramPosts,
  instagramWebhookJobId,
  instagramWebhookJobDelayMs,
  WEBHOOK_COALESCE_WINDOW_MS,
  MAX_EVENTS_PER_DELIVERY,
} from '../../services/instagramWebhookIntake';
import {
  processEngagementPollingQueueJob,
  readWebhookIngestPostIds,
} from '../../queue/jobProcessors/engagementWebhookIngestProcessor';

const SECRET_IG = 'fake-facebook-app-secret';
const SECRET_META = 'fake-meta-app-secret';
const VERIFY = 'fake-verify-token-123';
const sign = (body: string, secret: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

const ACC_A = '17841400000000001'; // IG professional account of company A
const ACC_B = '17841400000000002'; // IG professional account of company B
const SA_A = 'sa-a';
const SA_B = 'sa-b';
const POST_A = '11111111-1111-4111-8111-111111111111';
const POST_B = '22222222-2222-4222-8222-222222222222';
const MEDIA_A = '18000000000000001';
const MEDIA_B = '18000000000000002';

const commentChange = (mediaId: string, commentId: string) => ({
  field: 'comments',
  value: { id: commentId, text: 'PII-COMMENT-TEXT', from: { id: '999', username: 'pii_user' }, media: { id: mediaId, media_product_type: 'FEED' } },
});
const delivery = (entries: Array<{ id: string; changes?: unknown[]; messaging?: unknown[] }>) =>
  ({ object: 'instagram', entry: entries.map((e) => ({ time: 1, ...e })) });

function setOwnership() {
  mockTables.social_accounts = { data: [{ id: SA_A, platform_user_id: ACC_A }, { id: SA_B, platform_user_id: ACC_B }], error: null };
  mockTables.scheduled_posts = {
    data: [
      { id: POST_A, platform_post_id: MEDIA_A, social_account_id: SA_A },
      { id: POST_B, platform_post_id: MEDIA_B, social_account_id: SA_B },
    ],
    error: null,
  };
}

beforeEach(() => {
  for (const k of Object.keys(mockTables)) delete mockTables[k];
  mockCalls.length = 0;
  mockEnqueue.mockReset().mockImplementation(async () => ({ id: 'j' }));
  mockIngest.mockClear();
  mockRunJob.mockClear();
  mockPoll.mockClear();
  mockRunJobStatus = 'completed';
});

// ── verification primitives ──────────────────────────────────────────────────
describe('verifyHubHandshake', () => {
  const q = (token?: string, challenge = '1158201444', mode = 'subscribe') =>
    ({ 'hub.mode': mode, ...(token === undefined ? {} : { 'hub.verify_token': token }), 'hub.challenge': challenge });
  it('LEGITIMATE: matching token echoes the challenge', () => {
    expect(verifyHubHandshake(q(VERIFY), VERIFY)).toEqual({ ok: true, challenge: '1158201444' });
  });
  it('refuses when the configured token is unset or blank, even for an empty presented token', () => {
    expect(verifyHubHandshake(q(''), undefined).ok).toBe(false);
    expect(verifyHubHandshake(q(''), '').ok).toBe(false);
    expect(verifyHubHandshake(q(undefined), '   ').ok).toBe(false);
  });
  it('refuses a wrong token, a wrong mode and a non-plain challenge', () => {
    expect(verifyHubHandshake(q('nope'), VERIFY).ok).toBe(false);
    expect(verifyHubHandshake(q(VERIFY, '1', 'unsubscribe'), VERIFY).ok).toBe(false);
    expect(verifyHubHandshake(q(VERIFY, '<script>'), VERIFY).ok).toBe(false);
  });
});

describe('verifyHubSignature256', () => {
  const body = Buffer.from('{"object":"instagram"}');
  it('LEGITIMATE: accepts a signature under either configured secret', () => {
    expect(verifyHubSignature256(body, sign(body.toString(), SECRET_IG), [SECRET_IG, SECRET_META])).toBe(true);
    expect(verifyHubSignature256(body, sign(body.toString(), SECRET_META), [SECRET_IG, SECRET_META])).toBe(true);
    expect(verifyHubSignature256(body, sign(body.toString(), SECRET_META), [undefined, SECRET_META])).toBe(true);
  });
  it('fails closed with no secret configured, whatever is presented', () => {
    expect(verifyHubSignature256(body, sign(body.toString(), ''), [undefined, ''])).toBe(false);
    expect(verifyHubSignature256(body, sign(body.toString(), SECRET_IG), [])).toBe(false);
  });
  it('refuses a wrong secret, a tampered body and malformed headers', () => {
    expect(verifyHubSignature256(body, sign(body.toString(), 'other'), [SECRET_IG])).toBe(false);
    expect(verifyHubSignature256(Buffer.from('{"object":"instagram" }'), sign(body.toString(), SECRET_IG), [SECRET_IG])).toBe(false);
    expect(verifyHubSignature256(body, undefined, [SECRET_IG])).toBe(false);
    expect(verifyHubSignature256(body, [sign(body.toString(), SECRET_IG)], [SECRET_IG])).toBe(false);
    expect(verifyHubSignature256(body, 'sha1=abc', [SECRET_IG])).toBe(false);
  });
});

// ── intake ───────────────────────────────────────────────────────────────────
describe('extractInstagramCommentEvents', () => {
  it('reads comments changes and counts every other field without reading it', () => {
    const s = extractInstagramCommentEvents(delivery([
      { id: ACC_A, changes: [commentChange(MEDIA_A, '1'), { field: 'mentions', value: { media_id: MEDIA_A, comment_id: '2' } }, { field: 'live_comments', value: {} }] },
      { id: ACC_A, messaging: [{ sender: { id: '9' } }] },
    ]));
    expect(s.events).toEqual([{ accountId: ACC_A, mediaId: MEDIA_A, commentId: '1' }]);
    expect(s.ignored).toEqual({ mentions: 1, live_comments: 1, messaging: 1 });
  });
  it('yields nothing for a non-instagram object and counts malformed ids', () => {
    expect(extractInstagramCommentEvents({ object: 'page', entry: [{ id: ACC_A, changes: [commentChange(MEDIA_A, '1')] }] }).events).toEqual([]);
    const s = extractInstagramCommentEvents(delivery([{ id: 'abc', changes: [commentChange(MEDIA_A, '1')] }, { id: ACC_A, changes: [commentChange('x', '1')] }]));
    expect(s.events).toEqual([]);
    expect(s.ignored._malformed).toBe(2);
  });
  it('caps the events read from one delivery', () => {
    const changes = Array.from({ length: MAX_EVENTS_PER_DELIVERY + 3 }, (_v, i) => commentChange(MEDIA_A, String(i + 1)));
    const s = extractInstagramCommentEvents(delivery([{ id: ACC_A, changes }]));
    expect(s.events).toHaveLength(MAX_EVENTS_PER_DELIVERY);
    expect(s.truncated).toBe(true);
  });
});

describe('resolveOwnedInstagramPosts — tenant binding from Omnivyra rows only', () => {
  it('LEGITIMATE: the receiving account owns the media → that post', async () => {
    setOwnership();
    await expect(resolveOwnedInstagramPosts([{ accountId: ACC_A, mediaId: MEDIA_A, commentId: '7' }]))
      .resolves.toEqual([{ scheduledPostId: POST_A, commentIds: ['7'] }]);
  });
  it("CRITICAL: an event naming account A with company B's media id selects nothing", async () => {
    setOwnership();
    // Both accounts and both posts exist; only the cross pairing is presented.
    const out = await resolveOwnedInstagramPosts([
      { accountId: ACC_A, mediaId: MEDIA_B, commentId: '7' },
      { accountId: ACC_B, mediaId: MEDIA_A, commentId: '8' },
    ]);
    expect(out).toEqual([]);
  });
  it('unknown account → no post read at all; native media → nothing', async () => {
    mockTables.social_accounts = { data: [], error: null };
    await expect(resolveOwnedInstagramPosts([{ accountId: ACC_A, mediaId: MEDIA_A, commentId: '7' }])).resolves.toEqual([]);
    expect(mockCalls.map((c) => c.table)).toEqual(['social_accounts']);
    setOwnership();
    mockTables.scheduled_posts = { data: [], error: null };
    await expect(resolveOwnedInstagramPosts([{ accountId: ACC_A, mediaId: '18999999999999999', commentId: '7' }])).resolves.toEqual([]);
  });
  it('queries only published posts of the matched instagram accounts', async () => {
    setOwnership();
    await resolveOwnedInstagramPosts([{ accountId: ACC_A, mediaId: MEDIA_A, commentId: '7' }]);
    const acc = mockCalls.find((c) => c.table === 'social_accounts')!.ops;
    expect(acc).toContainEqual(['ilike', ['platform', 'instagram']]);
    const posts = mockCalls.find((c) => c.table === 'scheduled_posts')!.ops;
    expect(posts).toContainEqual(['eq', ['status', 'published']]);
    expect(posts).toContainEqual(['in', ['social_account_id', [SA_A, SA_B]]]);
  });
  it('a failed read throws (it is not "unowned")', async () => {
    mockTables.social_accounts = { data: null, error: { message: 'boom' } };
    await expect(resolveOwnedInstagramPosts([{ accountId: ACC_A, mediaId: MEDIA_A, commentId: '7' }])).rejects.toThrow(/lookup failed/);
    setOwnership();
    mockTables.scheduled_posts = { data: null, error: { message: 'boom' } };
    await expect(resolveOwnedInstagramPosts([{ accountId: ACC_A, mediaId: MEDIA_A, commentId: '7' }])).rejects.toThrow(/lookup failed/);
  });
  it('NB-1: one job id per post per window; delayed to the window end', () => {
    const t0 = 10 * WEBHOOK_COALESCE_WINDOW_MS + 5_000;
    const a = instagramWebhookJobId(POST_A, t0);
    expect(a).toBe(instagramWebhookJobId(POST_A, t0 + 50_000)); // same window, any comments
    expect(a).not.toBe(instagramWebhookJobId(POST_A, t0 + WEBHOOK_COALESCE_WINDOW_MS)); // next window
    expect(a).not.toBe(instagramWebhookJobId(POST_B, t0)); // other post
    expect(a).toMatch(/^igwh-[0-9a-f]{40}$/);
    const d = instagramWebhookJobDelayMs(t0);
    expect(d).toBeGreaterThan(WEBHOOK_COALESCE_WINDOW_MS - 5_000);
    expect(d).toBeLessThanOrEqual(WEBHOOK_COALESCE_WINDOW_MS + 2_000);
  });
});

// ── route ────────────────────────────────────────────────────────────────────
describe('pages/api/instagram/webhook', () => {
  const saved = { ...process.env };
  afterAll(() => { process.env = saved; });
  beforeEach(() => {
    process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN = VERIFY;
    mockSigningSecret = SECRET_IG;
    mockResolverThrows = false;
  });
  const load = () => {
    let h: any;
    jest.isolateModules(() => { h = require('../../../pages/api/instagram/webhook').default; });
    return h;
  };
  const call = async (h: any, init: { method: string; query?: any; headers?: any; body?: string | Buffer }) => {
    const req: any = new EventEmitter();
    Object.assign(req, { method: init.method, query: init.query ?? {}, headers: init.headers ?? {}, url: '/api/instagram/webhook' });
    const out = { status: 0, body: undefined as unknown, headers: {} as Record<string, unknown> };
    const res: any = {
      status(c: number) { out.status = c; return this; },
      json(b: unknown) { out.body = b; return this; },
      send(b: unknown) { out.body = b; return this; },
      setHeader(k: string, v: unknown) { out.headers[k] = v; return this; },
    };
    const p = h(req, res);
    setImmediate(() => { if (init.body !== undefined) req.emit('data', Buffer.from(init.body)); req.emit('end'); });
    await p;
    return out;
  };
  const post = (h: any, payload: unknown, secret: string | null = SECRET_IG) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return call(h, { method: 'POST', body, headers: secret ? { 'x-hub-signature-256': sign(body, secret) } : {} });
  };

  it('GET: echoes the challenge as text/plain for the configured token; 403 otherwise; 403 when unset', async () => {
    const h = load();
    const ok = await call(h, { method: 'GET', query: { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '42' } });
    expect([ok.status, ok.body, String(ok.headers['Content-Type'])]).toEqual([200, '42', 'text/plain; charset=utf-8']);
    expect((await call(h, { method: 'GET', query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'x', 'hub.challenge': '42' } })).status).toBe(403);
    delete process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN;
    expect((await call(h, { method: 'GET', query: { 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '42' } })).status).toBe(403);
  });

  it('POST: owned media → one targeted job with the deterministic id, then 200; redelivery reuses the id', async () => {
    setOwnership();
    const h = load();
    const payload = delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, '7')] }]);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(30 * WEBHOOK_COALESCE_WINDOW_MS + 1_000);
    const r1 = await post(h, payload);
    const r2 = await post(h, payload);
    clock.mockRestore();
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(mockEnqueue).toHaveBeenCalledTimes(2);
    const [queue, queueName, jobName, data, opts] = mockEnqueue.mock.calls[0] as any[];
    expect([queue, queueName, jobName]).toEqual([mockQueue, 'engagement-polling', 'webhook-ingest']);
    expect(data).toEqual({ source: 'instagram-webhook', scheduledPostIds: [POST_A] });
    expect(opts.jobId).toMatch(/^igwh-[0-9a-f]{40}$/);
    expect((mockEnqueue.mock.calls[1] as any[])[4].jobId).toBe(opts.jobId);
    expect(opts.delay).toBeGreaterThan(0);
  });

  it('NB-1: 1,000 deliveries for one viral post leave at most ONE pending job', async () => {
    setOwnership();
    const pending = new Set<string>();
    mockEnqueue.mockImplementation(async (..._a: unknown[]) => {
      const opts = _a[4] as { jobId: string };
      pending.add(opts.jobId); // BullMQ ignores a duplicate id while it is delayed/waiting
      return { id: opts.jobId };
    });
    const h = load();
    const now = jest.spyOn(Date, 'now').mockReturnValue(20 * WEBHOOK_COALESCE_WINDOW_MS + 1_000);
    for (let i = 0; i < 1000; i++) {
      const r = await post(h, delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, String(1000 + i))] }]));
      expect(r.status).toBe(200);
    }
    now.mockRestore();
    expect(mockEnqueue).toHaveBeenCalledTimes(1000);
    expect(pending.size).toBe(1);
  });

  it('POST: unsigned, wrongly signed, signed with another key, or no secret configured → 401; nothing read or enqueued', async () => {
    setOwnership();
    const h = load();
    const payload = delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, '7')] }]);
    expect((await post(h, payload, null)).status).toBe(401);
    expect((await post(h, payload, 'wrong-secret')).status).toBe(401);
    // OQ-1: no second key. Env names that used to be accepted are ignored.
    process.env.INSTAGRAM_APP_SECRET = SECRET_META;
    process.env.META_APP_SECRET = SECRET_META;
    expect((await post(h, payload, SECRET_META)).status).toBe(401);
    delete process.env.INSTAGRAM_APP_SECRET;
    delete process.env.META_APP_SECRET;
    mockSigningSecret = null;
    expect((await post(h, payload, SECRET_IG)).status).toBe(401);
    expect(mockCalls).toHaveLength(0);
    expect(mockEnqueue).not.toHaveBeenCalled();
    // Control: the Facebook app secret from the resolver verifies.
    mockSigningSecret = SECRET_IG;
    expect((await post(h, payload, SECRET_IG)).status).toBe(200);
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });

  it('NB-3: a missing or malformed signature header is refused BEFORE the body is read', async () => {
    const h = load();
    for (const headers of [{}, { 'x-hub-signature-256': 'sha256=zz' }, { 'x-hub-signature-256': 'sha1=' + 'a'.repeat(40) }]) {
      const req: any = new EventEmitter();
      Object.assign(req, { method: 'POST', query: {}, headers, url: '/api/instagram/webhook' });
      const out = { status: 0 };
      const res: any = { status(c: number) { out.status = c; return this; }, json() { return this; }, send() { return this; }, setHeader() { return this; } };
      await h(req, res);
      expect(out.status).toBe(401);
      expect(req.listenerCount('data')).toBe(0); // the body was never read
    }
  });

  it('OQ-1: a failed signing-secret lookup is 503 (Meta redelivers), not 401 and not accepted', async () => {
    setOwnership();
    const h = load();
    mockResolverThrows = true;
    const r = await post(h, delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, '7')] }]), SECRET_IG);
    expect(r.status).toBe(503);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('POST: unowned media, other fields and non-instagram objects → 200 without a job', async () => {
    setOwnership();
    mockTables.scheduled_posts = { data: [], error: null };
    const h = load();
    expect((await post(h, delivery([{ id: ACC_A, changes: [commentChange('18999999999999999', '7')] }]))).status).toBe(200);
    expect((await post(h, delivery([{ id: ACC_A, changes: [{ field: 'mentions', value: {} }], messaging: [{}] }]))).status).toBe(200);
    expect((await post(h, { object: 'page', entry: [] })).status).toBe(200);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('POST: a failed ownership read or a refused enqueue → 503 (Meta redelivers)', async () => {
    const h = load();
    const payload = delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, '7')] }]);
    mockTables.social_accounts = { data: null, error: { message: 'boom' } };
    expect((await post(h, payload)).status).toBe(503);
    setOwnership();
    mockEnqueue.mockImplementationOnce(async () => null);
    expect((await post(h, payload)).status).toBe(503);
    mockEnqueue.mockImplementationOnce(async () => { throw new Error('redis down'); });
    expect((await post(h, payload)).status).toBe(503);
    expect((await post(h, payload)).status).toBe(200); // control: healthy path
  });

  it('G (b) item 2: a delivery DEDUPLICATED into an identical parked job is accepted (200), not 503', async () => {
    const h = load();
    setOwnership();
    mockEnqueue.mockImplementationOnce(async () => ({ status: 'deduplicated', id: 'xyz' }));
    expect((await post(h, delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, '7')] }]))).status).toBe(200);
  });

  it('G (b) item 3: a failure obtaining the queue is 503 (Meta redelivers), not 500', async () => {
    const h = load();
    setOwnership();
    mockQueueThrows = true;
    try {
      expect((await post(h, delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, '7')] }]))).status).toBe(503);
    } finally { mockQueueThrows = false; }
  });

  it('POST: oversize body → 413; invalid JSON (validly signed) → 400; other methods → 405', async () => {
    const h = load();
    const big = 'x'.repeat(1024 * 1024 + 1);
    expect((await call(h, { method: 'POST', body: big, headers: { 'x-hub-signature-256': sign(big, SECRET_IG) } })).status).toBe(413);
    expect((await post(h, '{not json')).status).toBe(400);
    expect((await call(h, { method: 'PUT' })).status).toBe(405);
  });

  it('logs carry no comment text, username or commenter id', async () => {
    setOwnership();
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    const h = load();
    await post(h, delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, '7')] }]));
    mockTables.social_accounts = { data: null, error: { message: 'boom' } };
    await post(h, delivery([{ id: ACC_A, changes: [commentChange(MEDIA_A, '7')] }]));
    const logged = JSON.stringify(spies.map((s) => s.mock.calls));
    expect(logged).toContain('instagram-webhook'); // control: something was logged
    for (const pii of ['PII-COMMENT-TEXT', 'pii_user', '"999"']) expect(logged).not.toContain(pii);
    spies.forEach((s) => s.mockRestore());
  });
});

// ── worker dispatch ──────────────────────────────────────────────────────────
describe('engagement-polling dispatcher', () => {
  it("the batch poll job ('poll', no data) still runs the batch poll", async () => {
    await processEngagementPollingQueueJob({ id: 'engagement-poll-1', name: 'poll', data: {} });
    expect(mockPoll).toHaveBeenCalledTimes(1);
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it('webhook-ingest: ingests exactly the named post inside runJob for its own company', async () => {
    mockTables.scheduled_posts = { data: [{ id: POST_A, social_accounts: { company_id: 'co-a' } }], error: null };
    const r: any = await processEngagementPollingQueueJob({ id: 'igwh-1', name: 'webhook-ingest', data: { scheduledPostIds: [POST_A] } });
    expect(mockPoll).not.toHaveBeenCalled();
    expect(mockIngest).toHaveBeenCalledTimes(1);
    expect(mockIngest.mock.calls[0][0]).toBe(POST_A);
    const spec = mockRunJob.mock.calls[0][0];
    expect(spec.tenantId).toBe('co-a');
    expect(spec.concurrency.key).toBe('tenant:co-a:queue:engagement-polling'); // shared with the batch poll
    expect(r.ingested_comments).toBe(2);
    const ops = mockCalls.find((c) => c.table === 'scheduled_posts')!.ops;
    expect(ops).toContainEqual(['in', ['id', [POST_A]]]);
    expect(ops).toContainEqual(['eq', ['status', 'published']]);
  });

  it('webhook-ingest: a post with no company is skipped, never ingested', async () => {
    mockTables.scheduled_posts = { data: [{ id: POST_A, social_accounts: { company_id: null } }], error: null };
    const r: any = await processEngagementPollingQueueJob({ id: 'igwh-1', name: 'webhook-ingest', data: { scheduledPostIds: [POST_A] } });
    expect(mockIngest).not.toHaveBeenCalled();
    expect(r.skipped_no_company).toBe(1);
  });

  it('webhook-ingest: malformed data does nothing (never widened into a batch poll)', async () => {
    for (const data of [{}, { scheduledPostIds: [] }, { scheduledPostIds: ['not-a-uuid'] }, { scheduledPostIds: Array(21).fill(POST_A) }]) {
      await processEngagementPollingQueueJob({ id: 'x', name: 'webhook-ingest', data });
    }
    expect(mockPoll).not.toHaveBeenCalled();
    expect(mockIngest).not.toHaveBeenCalled();
    expect(readWebhookIngestPostIds({ scheduledPostIds: [POST_A, POST_A] })).toEqual([POST_A]); // control
  });

  it('webhook-ingest: a busy tenant slot throws so BullMQ retries; a lookup failure throws', async () => {
    mockTables.scheduled_posts = { data: [{ id: POST_A, social_accounts: [{ company_id: 'co-a' }] }], error: null };
    mockRunJobStatus = 'pressure_rejected';
    await expect(processEngagementPollingQueueJob({ id: 'i', name: 'webhook-ingest', data: { scheduledPostIds: [POST_A] } })).rejects.toThrow(/busy/);
    mockRunJobStatus = 'completed';
    mockTables.scheduled_posts = { data: null, error: { message: 'boom' } };
    await expect(processEngagementPollingQueueJob({ id: 'i', name: 'webhook-ingest', data: { scheduledPostIds: [POST_A] } })).rejects.toThrow(/lookup failed/);
  });
});
