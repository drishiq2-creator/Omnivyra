/**
 * X webhook (/api/x/webhook): CRC with the OAuth 2.0 client secret, signature verified
 * over the raw body (header shape pre-checked before the body is read), DM / mention
 * events → one coalesced targeted ingest job per connected company-bound account, and
 * the worker dispatch. Mocked provider + DB: code paths, not live X. Fixtures only.
 */
import { EventEmitter } from 'events';
import { createHmac } from 'crypto';

const SECRET = 'fake-x-oauth2-client-secret';
let mockSecret: string | null = SECRET;
let mockSecretThrows = false;
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: jest.fn(async (p: string) => {
    if (mockSecretThrows) throw new Error('read failed');
    return p === 'x' && mockSecret ? { client_id: 'cid', client_secret: mockSecret, source: 'test' } : null;
  }),
}));
let mockAccounts: any[] = [];
let mockAccountsFail = false;
let mockSingle: any = null;
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: () => {
      const b: any = {};
      for (const m of ['select', 'in', 'eq', 'not']) b[m] = () => b;
      b.maybeSingle = async () => ({ data: mockSingle, error: null });
      b.then = (ok: any, ko: any) => Promise.resolve(mockAccountsFail ? { data: null, error: { message: 'x' } } : { data: mockAccounts, error: null }).then(ok, ko);
      return b;
    },
  },
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
let mockQueueThrows = false;
jest.mock('../../queue/bullmqClient', () => ({ getEngagementPollingQueue: () => { if (mockQueueThrows) throw new Error('redis config'); return { name: 'engagement-polling' }; } }));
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
const mockTriggered = jest.fn(async (..._a: unknown[]) => ({ mentions: 1, dms: 2, skipped: null, stopped: null }));
jest.mock('../../services/engagement/xEngagementIngestion', () => ({
  ingestXForTriggeredAccount: (...a: unknown[]) => mockTriggered(...a),
  ingestXEngagement: jest.fn(async () => ({})),
}));
jest.mock('../../queue/jobProcessors/engagementPollingProcessor', () => ({ processEngagementPollingJob: jest.fn(async () => ({})) }));
jest.mock('../../services/engagementIngestionService', () => ({ ingestComments: jest.fn(), createRefreshBudget: jest.fn() }));
jest.mock('../../services/jobRunner', () => ({ runJob: jest.fn() }));

import { xCrcResponseToken, extractXWebhookTriggers, xWebhookJobId, X_WEBHOOK_COALESCE_WINDOW_MS } from '../../services/xWebhook';
import { processEngagementPollingQueueJob } from '../../queue/jobProcessors/engagementWebhookIngestProcessor';

const ACC = '11111111-1111-4111-8111-111111111111';
const sign = (body: string, secret = SECRET) => 'sha256=' + createHmac('sha256', secret).update(body).digest('base64');
const load = () => { let h: any; jest.isolateModules(() => { h = require('../../../pages/api/x/webhook').default; }); return h; };

async function call(h: any, init: { method: string; query?: any; headers?: any; body?: string }) {
  const req: any = new EventEmitter();
  Object.assign(req, { method: init.method, query: init.query ?? {}, headers: init.headers ?? {}, url: '/api/x/webhook' });
  const out = { status: 0, body: undefined as any };
  const res: any = { status(c: number) { out.status = c; return this; }, json(b: any) { out.body = b; return this; }, send(b: any) { out.body = b; return this; }, setHeader() { return this; } };
  const p = h(req, res);
  setImmediate(() => { if (init.body !== undefined) req.emit('data', Buffer.from(init.body)); req.emit('end'); });
  await p;
  return { out, req };
}
const post = (h: any, payload: unknown, secret: string | null = SECRET) => {
  const body = JSON.stringify(payload);
  return call(h, { method: 'POST', body, headers: secret ? { 'x-twitter-webhooks-signature-oauth2': sign(body, secret) } : {} });
};
const dmEvent = (userId: string) => ({ data: { event_type: 'dm.received', filter: { user_id: userId }, payload: { text: 'PII-DM-TEXT' } } });

beforeEach(() => {
  mockSecret = SECRET; mockSecretThrows = false;
  mockAccounts = [{ id: ACC, platform_user_id: '1001', company_id: 'co-a' }]; mockAccountsFail = false; mockSingle = null;
  mockEnqueue.mockReset().mockImplementation(async () => ({ id: 'j' }));
  mockTriggered.mockClear();
});

describe('CRC', () => {
  it('answers response_token = sha256=base64(HMAC-SHA256(crc_token, OAuth 2.0 client secret))', async () => {
    const { out } = await call(load(), { method: 'GET', query: { crc_token: 'abc123' } });
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ response_token: 'sha256=' + createHmac('sha256', SECRET).update('abc123').digest('base64') });
    expect(out.body.response_token).toBe(xCrcResponseToken('abc123', SECRET));
  });
  it('fails closed: no secret → 401; lookup failure → 503; missing token → 400', async () => {
    const h = load();
    mockSecret = null;
    expect((await call(h, { method: 'GET', query: { crc_token: 'abc' } })).out.status).toBe(401);
    mockSecretThrows = true;
    expect((await call(h, { method: 'GET', query: { crc_token: 'abc' } })).out.status).toBe(503);
    mockSecretThrows = false; mockSecret = SECRET;
    expect((await call(h, { method: 'GET', query: {} })).out.status).toBe(400);
  });
});

describe('deliveries', () => {
  it('CONTROL: a signed DM event for a connected account enqueues ONE coalesced, delayed x-webhook-ingest job', async () => {
    const { out } = await post(load(), dmEvent('1001'));
    expect(out.status).toBe(200);
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    const [, q, name, data, opts] = mockEnqueue.mock.calls[0] as any[];
    expect([q, name]).toEqual(['engagement-polling', 'x-webhook-ingest']);
    expect(data).toEqual({ source: 'x-webhook', socialAccountId: ACC, kinds: ['dm'] });
    expect(opts.jobId).toMatch(/^xwh-[0-9a-f]{40}$/);
    expect(opts.delay).toBeGreaterThan(0);
  });

  it('refused before the body is read: missing / malformed / legacy-only signature header', async () => {
    const h = load();
    for (const headers of [{}, { 'x-twitter-webhooks-signature-oauth2': 'sha256=zz' }, { 'x-twitter-webhooks-signature': sign('{}') }]) {
      const { out, req } = await call(h, { method: 'POST', headers });
      expect(out.status).toBe(401);
      expect(req.listenerCount('data')).toBe(0);
    }
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('a wrong key, or no secret configured → 401, nothing enqueued', async () => {
    const h = load();
    expect((await post(h, dmEvent('1001'), 'other-secret')).out.status).toBe(401);
    mockSecret = null;
    expect((await post(h, dmEvent('1001'), SECRET)).out.status).toBe(401);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('unknown X users, other event types and unknown shapes → 200 without a job', async () => {
    const h = load();
    mockAccounts = [];
    expect((await post(h, dmEvent('9999'))).out.status).toBe(200);
    mockAccounts = [{ id: ACC, platform_user_id: '1001', company_id: 'co-a' }];
    expect((await post(h, { data: { event_type: 'profile.update.bio', filter: { user_id: '1001' } } })).out.status).toBe(200);
    expect((await post(h, { hello: 'world' })).out.status).toBe(200);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('a failed account lookup or a refused enqueue → 503 (X redelivers)', async () => {
    const h = load();
    mockAccountsFail = true;
    expect((await post(h, dmEvent('1001'))).out.status).toBe(503);
    mockAccountsFail = false;
    mockEnqueue.mockImplementationOnce(async () => null);
    expect((await post(h, dmEvent('1001'))).out.status).toBe(503);
  });

  it('deduplicated into a parked identical job = accepted (200); a failure obtaining the queue = 503, not 500', async () => {
    const h = load();
    mockEnqueue.mockImplementationOnce(async () => ({ status: 'deduplicated', id: 'xwh-1' }));
    expect((await post(h, dmEvent('1001'))).out.status).toBe(200);
    mockQueueThrows = true;
    try { expect((await post(h, dmEvent('1001'))).out.status).toBe(503); } finally { mockQueueThrows = false; }
  });

  it('a burst of 500 deliveries for one account in a window is ONE pending job', async () => {
    const h = load();
    const pending = new Set<string>();
    mockEnqueue.mockImplementation(async (..._a: unknown[]) => { pending.add((_a[4] as any).jobId); return { id: 'j' }; });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(40 * X_WEBHOOK_COALESCE_WINDOW_MS + 5);
    for (let i = 0; i < 500; i++) await post(h, dmEvent('1001'));
    clock.mockRestore();
    expect(pending.size).toBe(1);
  });

  it('logs carry no DM text', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    await post(load(), dmEvent('1001'));
    const logged = JSON.stringify(spies.map((s) => s.mock.calls));
    expect(logged).toContain('x-webhook');
    expect(logged).not.toContain('PII-DM-TEXT');
    spies.forEach((s) => s.mockRestore());
  });
});

describe('trigger extraction (tolerant of documented shapes)', () => {
  it('X Activity API: dm.* / chat.* → dm; post.mention.create → mention; others ignored', () => {
    const r = extractXWebhookTriggers({ data: [
      { event_type: 'dm.received', filter: { user_id: '1' } },
      { event_type: 'chat.received', filter: { user_id: '1' } },
      { event_type: 'post.mention.create', filter: { user_id: '2' } },
      { event_type: 'follow.follow', filter: { user_id: '3' } },
    ] });
    expect(r.triggers).toEqual(expect.arrayContaining([{ xUserId: '1', kind: 'dm' }, { xUserId: '2', kind: 'mention' }]));
    expect(r.triggers).toHaveLength(2);
  });
  it('Account Activity shape: for_user_id + direct_message_events / tweet_create_events', () => {
    const r = extractXWebhookTriggers({ for_user_id: '5', direct_message_events: [{}], tweet_create_events: [{}] });
    expect(r.triggers).toEqual(expect.arrayContaining([{ xUserId: '5', kind: 'dm' }, { xUserId: '5', kind: 'mention' }]));
  });
  it('job id: same account+kinds+window → same id; next window → new id', () => {
    const a = { socialAccountId: ACC, kinds: ['dm' as const] };
    const t = 50 * X_WEBHOOK_COALESCE_WINDOW_MS;
    expect(xWebhookJobId(a, t)).toBe(xWebhookJobId(a, t + 59_000));
    expect(xWebhookJobId(a, t)).not.toBe(xWebhookJobId(a, t + 60_000));
  });
});

describe('worker dispatch', () => {
  it('x-webhook-ingest runs the targeted ingest for that account only', async () => {
    await processEngagementPollingQueueJob({ id: 'xwh-1', name: 'x-webhook-ingest', data: { socialAccountId: ACC, kinds: ['dm', 'mention', 'bogus'] } });
    // G (c) N-2: plus the job id and attempt (no attemptsMade on the job = first attempt).
    expect(mockTriggered).toHaveBeenCalledWith(ACC, ['dm', 'mention'], undefined, { jobId: 'xwh-1', attempt: 1 });
  });
  it('malformed x-webhook-ingest data does nothing', async () => {
    await processEngagementPollingQueueJob({ id: 'x', name: 'x-webhook-ingest', data: { socialAccountId: 'not-a-uuid', kinds: ['dm'] } });
    await processEngagementPollingQueueJob({ id: 'x', name: 'x-webhook-ingest', data: { socialAccountId: ACC, kinds: [] } });
    expect(mockTriggered).not.toHaveBeenCalled();
  });
});
