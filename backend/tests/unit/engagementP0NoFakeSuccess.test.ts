/**
 * P0 (owner, 2026-12-09): no fake engagement success.
 *  - POST /api/engagement/message/bulk-like used execution_mode 'manual'. The executor answers 'manual' with a
 *    SIMULATION (ok:true, status 'sent_unverified', simulated:true) and no provider call, and the route skipped
 *    the capability gate, so it counted likes that never happened, on any platform.
 *  - /api/engagement/sync answered success:true ("extension_driven") while browser ingestion is suspended.
 * Mocked executor / DB (fixtures only; not live provider evidence).
 */
type Row = Record<string, any>;
const mockExec = jest.fn();
let mockMessages: Row[] = [];
let mockThreads: Row[] = [];
/** Tables whose next read answers an error (G pass b B-1: a read failure is never "not found"). */
let mockReadFails = new Set<string>();
/** G (b) round 2 item 5: fail ONLY the n-th read of one table (1-based), not the whole table. */
let mockFailNthRead: { table: string; n: number } | null = null;
const mockReadCounts: Record<string, number> = {};
const mockReadFailsNow = (table: string): boolean => {
  mockReadCounts[table] = (mockReadCounts[table] ?? 0) + 1;
  return mockReadFails.has(table) || (!!mockFailNthRead && mockFailNthRead.table === table && mockFailNthRead.n === mockReadCounts[table]);
};

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/userContextService', () => ({
  resolveUserContext: jest.fn(async () => ({ userId: 'u-1', defaultCompanyId: 'org-1' })),
  enforceCompanyAccess: jest.fn(async () => true),
}));
jest.mock('../../services/supabaseAuthService', () => ({ getSupabaseUserFromRequest: jest.fn(async () => ({ user: { id: 'u-1' } })) }));
jest.mock('../../services/rbacService', () => ({
  ...jest.requireActual('../../services/rbacService'),   // keeps the Role enum the capability list imports
  enforceRole: jest.fn(async () => ({ userId: 'u-1' })),
}));
jest.mock('../../services/communityAiActionExecutor', () => ({ executeAction: (...a: unknown[]) => mockExec(...a) }));
jest.mock('../../services/playbooks/playbookService', () => ({ listPlaybooks: jest.fn(async () => [{ id: 'pb-1', status: 'active' }]) }));
jest.mock('../../services/responsePerformanceService', () => ({ incrementReplyLike: jest.fn(async () => undefined) }));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: jest.fn(async () => undefined) }));
jest.mock('../../db/supabaseClient', () => {
  const chain = (table: string) => {
    const filters: Row = {};
    const b: any = {
      select: () => b, order: () => b,
      eq: (k: string, v: unknown) => { filters[k] = v; return b; },
      in: (k: string, v: unknown[]) => { filters[`in:${k}`] = v; return b; },
      upsert: async () => ({ error: null }),
      maybeSingle: async () => {
        if (mockReadFailsNow(table)) return { data: null, error: { message: 'read failed' } };
        const rows = table === 'engagement_messages' ? mockMessages : mockThreads;
        return { data: rows.find((r) => r.id === filters.id) ?? null, error: null };
      },
      then: (ok: any, ko: any) => {
        if (mockReadFailsNow(table)) return Promise.resolve({ data: null, error: { message: 'read failed' } }).then(ok, ko);
        let data: Row[] = [];
        if (table === 'engagement_messages') data = mockMessages.filter((m) => (!filters['in:id'] || filters['in:id'].includes(m.id)) && (!filters['in:thread_id'] || filters['in:thread_id'].includes(m.thread_id)));
        if (table === 'engagement_threads') data = mockThreads.filter((t) => !filters['in:id'] || filters['in:id'].includes(t.id));
        return Promise.resolve({ data, error: null }).then(ok, ko);
      },
    };
    return b;
  };
  return { supabase: { from: (t: string) => chain(t) } };
});

import bulkLike from '../../../pages/api/engagement/message/bulk-like';
import sync from '../../../pages/api/engagement/sync';
import likeOne from '../../../pages/api/engagement/like';

function call(handler: any, body: Row, method = 'POST') {
  return new Promise<{ status: number; body: Row }>((resolve) => {
    const res: any = {
      statusCode: 200, headers: {} as Row,
      setHeader: (k: string, v: unknown) => { res.headers[k] = v; },
      status: (c: number) => { res.statusCode = c; return res; },
      json: (b: Row) => { resolve({ status: res.statusCode, body: b }); return res; },
    };
    void handler({ method, body, query: {}, headers: {} }, res);
  });
}

const msg = (id: string, platform: string | null, extra: Row = {}) => ({ id, thread_id: `t-${id}`, platform, platform_message_id: `pm-${id}`, post_comment_id: null, raw_payload: null, ...extra });
beforeEach(() => {
  mockExec.mockReset();
  mockMessages = [];
  mockThreads = [];
  mockReadFails = new Set();
  mockFailNthRead = null;
  for (const k of Object.keys(mockReadCounts)) delete mockReadCounts[k];
});
const seed = (...rows: Row[]) => { mockMessages = rows; mockThreads = rows.map((r) => ({ id: r.thread_id, organization_id: 'org-1' })); };

describe('bulk-like: only a provider-confirmed like counts', () => {
  it('CRITICAL: a platform whose like is unsupported (instagram) is refused and NEVER executed', async () => {
    seed(msg('m1', 'instagram'));
    mockExec.mockResolvedValue({ ok: true, status: 'sent_unverified', response: { simulated: true } });
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1'] });
    expect(mockExec).not.toHaveBeenCalled();
    expect(r.body).toMatchObject({ success: false, liked: 0, requested: 1 });
    expect(r.body.results[0]).toMatchObject({ message_id: 'm1', outcome: 'refused', code: 'ACTION_NOT_SUPPORTED' });
  });

  it("CRITICAL: never 'manual' (simulation) mode; a simulated/unverified result is NOT a like but 'unconfirmed' (G b B-2)", async () => {
    seed(msg('m2', 'linkedin'));
    mockExec.mockResolvedValue({ ok: true, status: 'sent_unverified', response: { simulated: true } });
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m2'] });
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(mockExec.mock.calls[0][0].execution_mode).not.toBe('manual');
    expect(r.body).toMatchObject({ success: false, liked: 0 });
    // It may have been applied: never labelled 'failed' (which reads as "safe to try again"), never retryable.
    expect(r.body.results[0]).toMatchObject({ outcome: 'unconfirmed', status: 'sent_unverified', code: 'LIKE_OUTCOME_UNCONFIRMED', retryable: false });
  });

  it('CRITICAL: a message with no stored platform is refused, never liked as LinkedIn', async () => {
    seed(msg('m3', null));
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m3'] });
    expect(mockExec).not.toHaveBeenCalled();
    expect(r.body.results[0]).toMatchObject({ outcome: 'refused', code: 'ACTION_NOT_SUPPORTED' });
  });

  it('CONTROL: an executed like on a supported platform counts, via the api mode', async () => {
    seed(msg('m4', 'linkedin'));
    mockExec.mockResolvedValue({ ok: true, status: 'executed', platform_id: 'urn:li:like:1' });
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m4'] });
    expect(mockExec.mock.calls[0][0].execution_mode).toBe('api');
    expect(r.body).toMatchObject({ success: true, liked: 1, requested: 1 });
    expect(r.body.results[0]).toMatchObject({ outcome: 'liked', platform_id: 'urn:li:like:1' });
  });
});

describe('/api/engagement/sync: no claimed sync while browser ingestion is suspended', () => {
  it('CRITICAL: answers the suspension refusal, not success', async () => {
    const r = await call(sync, { organization_id: 'org-1' });
    expect(r.status).toBe(410);
    expect(r.body).toMatchObject({ success: false, error: 'BROWSER_SYNC_SUSPENDED' });
  });
});

// ── G pass (b) 2026-12-09 ──
const OUTCOME_UNKNOWN_RESULT = { ok: false, status: 'skipped', reason: 'OUTCOME_UNKNOWN', error: { code: 'OUTCOME_UNKNOWN', cause: 'API_EXECUTION_TIMEOUT' }, response: { outcome_unknown: true, provider_call_started: true, execution_mode: 'api' } };

describe('G b B-2: a like whose outcome is unknown is unconfirmed, never failed', () => {
  it('CRITICAL: OUTCOME_UNKNOWN (provider call started) -> unconfirmed, not retryable', async () => {
    seed(msg('m5', 'linkedin'));
    mockExec.mockResolvedValue(OUTCOME_UNKNOWN_RESULT);
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m5'] });
    expect(r.body.results[0]).toMatchObject({ outcome: 'unconfirmed', retryable: false });
    expect(r.body).toMatchObject({ success: false, liked: 0, unconfirmed: 1 });
  });
  it('CONTROL: a definite provider refusal stays failed', async () => {
    seed(msg('m6', 'linkedin'));
    mockExec.mockResolvedValue({ ok: false, status: 'failed', error: 'LinkedIn like failed: 403' });
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m6'] });
    expect(r.body.results[0]).toMatchObject({ outcome: 'failed', error: 'LinkedIn like failed: 403' });
  });
});

describe('G b B-1: bulk-like never reports a fake result', () => {
  it.each(['engagement_messages', 'engagement_threads'])('CRITICAL: a %s read failure answers 503, nothing executed', async (table) => {
    seed(msg('m1', 'linkedin'));
    mockReadFails = new Set([table]);
    const viaMessages = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1'] });
    const viaThreads = await call(bulkLike, { organization_id: 'org-1', thread_ids: ['t-m1'] });
    for (const r of [viaMessages, viaThreads]) {
      expect(r.status).toBe(503);
      expect(r.body).toMatchObject({ success: false, error: 'ENGAGEMENT_READ_FAILED' });
    }
    expect(mockExec).not.toHaveBeenCalled();
  });
  it('CRITICAL: no thread found is NOT success (was success:true, liked:0)', async () => {
    const r = await call(bulkLike, { organization_id: 'org-1', thread_ids: ['t-nope'] });
    expect(r.body).toMatchObject({ success: false, liked: 0, requested: 1 });
    expect(r.body.results).toEqual([expect.objectContaining({ thread_id: 't-nope', message_id: null, outcome: 'refused', code: 'NOT_FOUND' })]);
  });
  it('CRITICAL: every client id gets an outcome: unknown ids NOT_FOUND, ids past the batch NOT_IN_BATCH; requested = ids sent', async () => {
    seed(msg('m1', 'linkedin'));
    mockExec.mockResolvedValue({ ok: true, status: 'executed', platform_id: 'urn:li:like:1' });
    const ids = ['m1', 'ghost', ...Array.from({ length: 20 }, (_, i) => `x${i}`)];
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ids });
    expect(r.body.requested).toBe(22);
    expect(r.body.results.map((o: Row) => o.message_id)).toEqual(ids);
    expect(r.body.results[0]).toMatchObject({ outcome: 'liked' });
    expect(r.body.results[1]).toMatchObject({ outcome: 'refused', code: 'NOT_FOUND' });
    expect(r.body.results.slice(20).map((o: Row) => o.code)).toEqual(['NOT_IN_BATCH', 'NOT_IN_BATCH']);
    expect(r.body).toMatchObject({ success: false, liked: 1 });
  });
  it('thread mode likes the latest message of each found thread and names the thread (red at the base: new thread_id field)', async () => {
    seed(msg('m1', 'linkedin'));
    mockExec.mockResolvedValue({ ok: true, status: 'executed', platform_id: 'urn:li:like:1' });
    const r = await call(bulkLike, { organization_id: 'org-1', thread_ids: ['t-m1'] });
    expect(r.body).toMatchObject({ success: true, liked: 1, requested: 1 });
    expect(r.body.results[0]).toMatchObject({ thread_id: 't-m1', message_id: 'm1', outcome: 'liked' });
  });
});

describe('G b item 9: /api/engagement/like uses the same contract', () => {
  const likeBody = { organizationId: 'org-1', organization_id: 'org-1', messageId: 'm7', message_id: 'm7', platform: 'linkedin' };
  it('CRITICAL: sent_unverified / OUTCOME_UNKNOWN -> 202 unconfirmed (not 502 "failed"), not retryable', async () => {
    seed(msg('m7', 'linkedin'));
    for (const result of [{ ok: true, status: 'sent_unverified', response: {} }, OUTCOME_UNKNOWN_RESULT]) {
      mockExec.mockResolvedValueOnce(result);
      const r = await call(likeOne, likeBody);
      expect(r.status).toBe(202);
      expect(r.body).toMatchObject({ success: false, outcome: 'unconfirmed', code: 'LIKE_OUTCOME_UNCONFIRMED', retryable: false });
    }
  });
  it('CRITICAL: a message read failure is 503, not 404; nothing executed', async () => {
    seed(msg('m7', 'linkedin'));
    mockReadFails = new Set(['engagement_messages']);
    const r = await call(likeOne, likeBody);
    expect(r.status).toBe(503);
    expect(mockExec).not.toHaveBeenCalled();
  });
  it('CONTROL: a definite refusal stays 502 PLATFORM_EXECUTION_FAILED; an executed like is 200', async () => {
    seed(msg('m7', 'linkedin'));
    mockExec.mockResolvedValueOnce({ ok: false, status: 'failed', error: 'refused' });
    expect((await call(likeOne, likeBody)).status).toBe(502);
    mockExec.mockResolvedValueOnce({ ok: true, status: 'executed', platform_id: 'urn:li:like:9' });
    const ok = await call(likeOne, likeBody);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ success: true, status: 'executed' });
  });
});

// ── G pass (b) round 2 (2026-12-09) ──
describe('G (b) round 2: one classifier, no lost outcomes, no silent drops, single-read failures', () => {
  it('item 1: a result shape the old classifier did not know is UNCONFIRMED, never failed (fail-closed)', async () => {
    seed(msg('m1', 'linkedin'));
    mockExec.mockResolvedValue({ ok: false, status: 'something_new' });
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1'] });
    expect(r.body.results[0]).toMatchObject({ outcome: 'unconfirmed', retryable: false });
  });
  it('item 1 CONTROL: a pre-provider refusal (status failed, no provider id) is failed', async () => {
    seed(msg('m1', 'linkedin'));
    mockExec.mockResolvedValue({ ok: false, status: 'failed', error: 'PLATFORM_NOT_CONNECTED' });
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1'] });
    expect(r.body.results[0]).toMatchObject({ outcome: 'failed' });
  });
  it('CRITICAL item 2: an executor THROW on one item -> that item unconfirmed; the confirmed like is kept; 200, not 500', async () => {
    seed(msg('m1', 'linkedin'), msg('m2', 'linkedin'));
    mockExec.mockResolvedValueOnce({ ok: true, status: 'executed', platform_id: 'urn:li:like:1' }).mockRejectedValueOnce(new Error('socket hang up'));
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1', 'm2'] });
    expect(r.status).toBe(200);
    expect(r.body.results).toEqual([
      expect.objectContaining({ message_id: 'm1', outcome: 'liked' }),
      expect.objectContaining({ message_id: 'm2', outcome: 'unconfirmed', retryable: false }),
    ]);
    expect(r.body).toMatchObject({ success: false, liked: 1, unconfirmed: 1 });
  });
  it('item 3: a non-string or empty id is a 400 (never silently dropped); nothing executed', async () => {
    seed(msg('m1', 'linkedin'));
    for (const bad of [['m1', 42], ['m1', ''], 'm1']) {
      const r = await call(bulkLike, { organization_id: 'org-1', message_ids: bad });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: 'INVALID_IDS' });
    }
    expect(mockExec).not.toHaveBeenCalled();
  });
  it('item 3: requested = DISTINCT ids sent (a repeated id gets one outcome)', async () => {
    seed(msg('m1', 'linkedin'));
    mockExec.mockResolvedValue({ ok: true, status: 'executed', platform_id: 'urn:li:like:1' });
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1', 'm1'] });
    expect(r.body).toMatchObject({ requested: 1, liked: 1, success: true });
    expect(mockExec).toHaveBeenCalledTimes(1);
  });
  it('CRITICAL item 5: the playbook read alone fails -> 503, nothing executed', async () => {
    seed(msg('m1', 'linkedin'));
    const { listPlaybooks } = require('../../services/playbooks/playbookService');
    (listPlaybooks as jest.Mock).mockRejectedValueOnce(new Error('read failed'));
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1'] });
    expect(r.status).toBe(503);
    expect(mockExec).not.toHaveBeenCalled();
  });
  it('CRITICAL item 5: ONLY the full-row prefetch fails (the id lookup succeeded) -> 503, nothing executed', async () => {
    seed(msg('m1', 'linkedin'));
    mockFailNthRead = { table: 'engagement_messages', n: 2 };
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1'] });
    expect(r.status).toBe(503);
    expect(mockExec).not.toHaveBeenCalled();
  });
  it('CRITICAL item 5: like.ts — ONLY the thread read fails -> 503 (not 403), nothing executed', async () => {
    seed(msg('m7', 'linkedin'));
    mockFailNthRead = { table: 'engagement_threads', n: 1 };
    const r = await call(likeOne, { organization_id: 'org-1', message_id: 'm7', platform: 'linkedin' });
    expect(r.status).toBe(503);
    expect(mockExec).not.toHaveBeenCalled();
  });
  it('item 5: a found thread with no message -> refused NO_MESSAGE (named), not success', async () => {
    mockThreads = [{ id: 't-empty', organization_id: 'org-1' }];
    const r = await call(bulkLike, { organization_id: 'org-1', thread_ids: ['t-empty'] });
    expect(r.body).toMatchObject({ success: false, liked: 0, requested: 1 });
    expect(r.body.results).toEqual([expect.objectContaining({ thread_id: 't-empty', message_id: null, outcome: 'refused', code: 'NO_MESSAGE' })]);
  });
});

describe('G (b)(c) round 3 NB-4: bulk-like never echoes a raw error', () => {
  it('an unexpected throw -> 500 with fixed text (BULK_LIKE_FAILED), the raw message is not returned', async () => {
    const { resolveUserContext } = require('../../services/userContextService');
    (resolveUserContext as jest.Mock).mockRejectedValueOnce(new Error('relation "secret_table" does not exist'));
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m1'] });
    expect(r.status).toBe(500);
    expect(r.body).toMatchObject({ success: false, error: 'BULK_LIKE_FAILED' });
    expect(JSON.stringify(r.body)).not.toContain('secret_table');
  });
});
