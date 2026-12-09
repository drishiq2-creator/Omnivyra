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
jest.mock('../../db/supabaseClient', () => {
  const chain = (table: string) => {
    const filters: Row = {};
    const b: any = {
      select: () => b, order: () => b,
      eq: (k: string, v: unknown) => { filters[k] = v; return b; },
      in: (k: string, v: unknown[]) => { filters[`in:${k}`] = v; return b; },
      then: (ok: any, ko: any) => {
        let data: Row[] = [];
        if (table === 'engagement_messages') data = mockMessages.filter((m) => !filters['in:id'] || filters['in:id'].includes(m.id));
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

  it("CRITICAL: never 'manual' (simulation) mode; a simulated/unverified result is NOT a like", async () => {
    seed(msg('m2', 'linkedin'));
    mockExec.mockResolvedValue({ ok: true, status: 'sent_unverified', response: { simulated: true } });
    const r = await call(bulkLike, { organization_id: 'org-1', message_ids: ['m2'] });
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(mockExec.mock.calls[0][0].execution_mode).not.toBe('manual');
    expect(r.body).toMatchObject({ success: false, liked: 0 });
    expect(r.body.results[0]).toMatchObject({ outcome: 'failed', status: 'sent_unverified' });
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
