/**
 * T-10 (E2-B4, owner-approved 2026-11-29) — POST /api/engagement/message/bulk-like
 * enforces the engagement capability authority per item.
 *
 * THE GAP: bulk-like called executeAction(action_type 'like') with no capability
 * check, and the executor does not consult the matrix, so an Instagram like
 * (no provider endpoint) or an X like (app approval unverified, D-E2-1) was
 * dispatched. Now every item whose (platform, 'like') is not executable is
 * refused per item — outcome 'skipped_capability' plus the matrix reason_code /
 * reason, the same outcome bulkEngagementService uses — BEFORE any provider
 * call or action row (executeAction persists the row).
 *
 * The real capability map is used. The DB is an in-memory fake that applies
 * the route's own .eq/.in filters, so tenant scoping is exercised, not assumed.
 * Every refusal is paired with a LinkedIn control through the same harness.
 */

export {};

type Row = Record<string, any>;
const db: Record<string, Row[]> = {};

function builder(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  const api: any = {
    select() { return api; },
    eq(c: string, v: unknown) { filters.push((r) => r[c] === v); return api; },
    in(c: string, v: unknown[]) { filters.push((r) => v.includes(r[c])); return api; },
    order() { return api; },
    limit() { return api; },
    then(ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) {
      const hits = (db[table] ?? []).filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r }));
      return Promise.resolve({ data: hits, error: null }).then(ok, ko);
    },
  };
  return api;
}

jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => builder(t) } }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

const ORG_A = 'org_a';
const ORG_B = 'org_b';
jest.mock('../../services/userContextService', () => ({
  resolveUserContext: async () => ({ userId: 'user_a', defaultCompanyId: 'org_a' }),
  enforceCompanyAccess: async () => ({ userId: 'user_a' }),
}));
jest.mock('../../services/rbacService', () => ({ enforceRole: async () => ({ userId: 'user_a' }) }));
jest.mock('../../services/rbac/communityAiCapabilities', () => ({
  COMMUNITY_AI_CAPABILITIES: { EXECUTE_ACTIONS: ['SUPER_ADMIN'] },
}));
jest.mock('../../services/playbooks/playbookService', () => ({
  listPlaybooks: async () => [{ id: 'pb-1', status: 'active' }],
}));
jest.mock('../../services/responsePerformanceService', () => ({ incrementReplyLike: async () => undefined }));
const auditMock = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: (...a: unknown[]) => auditMock(...a) }));
const executeActionMock = jest.fn(async (..._a: unknown[]) => ({ ok: true, status: 'executed', platform_id: 'native-1' }));
jest.mock('../../services/communityAiActionExecutor', () => ({
  executeAction: (...a: unknown[]) => executeActionMock(...a),
}));

import bulkLikeHandler from '../../../pages/api/engagement/message/bulk-like';

function mockRes() {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = () => res;
  return res;
}

function seed(id: string, platform: string, org = ORG_A) {
  (db.engagement_messages ??= []).push({
    id, organization_id: org, thread_id: `t_${id}`, platform, platform_message_id: `native:${id}`, post_comment_id: null,
    platform_created_at: '2026-11-01T00:00:00Z',
  });
  (db.engagement_threads ??= []).push({ id: `t_${id}`, organization_id: org });
}

async function post(body: Row) {
  const res = mockRes();
  await (bulkLikeHandler as any)({ method: 'POST', headers: {}, body: { organization_id: ORG_A, ...body } }, res);
  return res;
}

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k];
  executeActionMock.mockClear();
  auditMock.mockClear();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('T-10 bulk-like refuses non-executable likes per item, before dispatch', () => {
  it('Instagram like: refused skipped_capability with its reason_code; executor never called', async () => {
    seed('m_ig', 'instagram');
    const res = await post({ message_ids: ['m_ig'] });
    expect(res.statusCode).toBe(200);
    expect(executeActionMock).not.toHaveBeenCalled();
    expect(res.body.liked).toBe(0);
    expect(res.body.outcomes.skipped_capability).toBe(1);
    expect(res.body.refused).toEqual([
      expect.objectContaining({ message_id: 'm_ig', platform: 'instagram', outcome: 'skipped_capability', reason_code: 'PROVIDER_CAPABILITY_BLOCKED' }),
    ]);
    expect(res.body.refused[0].error).toMatch(/like_count/);
  });

  it('X like (app approval unverified, D-E2-1): refused APP_APPROVAL_UNVERIFIED; executor never called', async () => {
    seed('m_x', 'x');
    const res = await post({ message_ids: ['m_x'] });
    expect(executeActionMock).not.toHaveBeenCalled();
    expect(res.body.refused).toEqual([
      expect.objectContaining({ message_id: 'm_x', outcome: 'skipped_capability', reason_code: 'APP_APPROVAL_UNVERIFIED' }),
    ]);
  });

  it('control: a LinkedIn like in the same batch dispatches exactly once; the refusals do not', async () => {
    seed('m_li', 'linkedin');
    seed('m_ig', 'instagram');
    seed('m_fb', 'facebook');
    const res = await post({ message_ids: ['m_li', 'm_ig', 'm_fb'] });
    expect(executeActionMock).toHaveBeenCalledTimes(1);
    expect((executeActionMock.mock.calls[0][0] as Row).platform).toBe('linkedin');
    expect((executeActionMock.mock.calls[0][0] as Row).action_type).toBe('like');
    expect(res.body.success).toBe(true);
    expect(res.body.liked).toBe(1);
    expect(res.body.outcomes).toMatchObject({ sent: 1, skipped_capability: 2 });
    expect(res.body.refused.map((r: Row) => r.message_id).sort()).toEqual(['m_fb', 'm_ig']);
    // Each refusal is audited like the bulk reply path does.
    expect(auditMock).toHaveBeenCalledTimes(2);
  });

  it('thread_ids path is gated the same way (Instagram refused, LinkedIn control dispatched)', async () => {
    seed('m_li', 'linkedin');
    seed('m_ig', 'instagram');
    const res = await post({ thread_ids: ['t_m_li', 't_m_ig'] });
    expect(executeActionMock).toHaveBeenCalledTimes(1);
    expect((executeActionMock.mock.calls[0][0] as Row).platform).toBe('linkedin');
    expect(res.body.refused).toEqual([expect.objectContaining({ message_id: 'm_ig', reason_code: 'PROVIDER_CAPABILITY_BLOCKED' })]);
  });
});

describe('T-10 bulk-like tenant isolation', () => {
  it('an ORG_B message id in an ORG_A request is not found and nothing is executed', async () => {
    seed('m_b', 'linkedin', ORG_B);
    const res = await post({ message_ids: ['m_b'] });
    expect(res.statusCode).toBe(200);
    expect(executeActionMock).not.toHaveBeenCalled();
    expect(res.body.liked).toBe(0);
    // Not even a capability refusal leaks the foreign message's existence.
    expect(res.body.refused).toEqual([]);
  });

  it('an ORG_B thread id in an ORG_A request is not found and nothing is executed', async () => {
    seed('m_b', 'linkedin', ORG_B);
    const res = await post({ thread_ids: ['t_m_b'] });
    expect(executeActionMock).not.toHaveBeenCalled();
    expect(res.body.liked).toBe(0);
  });

  it('control: the same LinkedIn message seeded in ORG_A is liked', async () => {
    seed('m_a', 'linkedin', ORG_A);
    const res = await post({ message_ids: ['m_a'] });
    expect(executeActionMock).toHaveBeenCalledTimes(1);
    expect((executeActionMock.mock.calls[0][0] as Row).organization_id).toBe(ORG_A);
    expect(res.body.liked).toBe(1);
  });
});

describe('T-10 follow-up — missing platform fails closed; outcome counts add up', () => {
  function seedRaw(id: string, platform: unknown) {
    (db.engagement_messages ??= []).push({
      id, organization_id: ORG_A, thread_id: `t_${id}`, platform, platform_message_id: `native:${id}`, post_comment_id: null,
      platform_created_at: '2026-11-01T00:00:00Z',
    });
    (db.engagement_threads ??= []).push({ id: `t_${id}`, organization_id: ORG_A });
  }

  it.each([['null', null], ['empty', ''], ['blank', '   ']])('%s platform: refused skipped_capability PLATFORM_UNKNOWN; executor never called', async (_label, platform) => {
    seedRaw('m_np', platform);
    const res = await post({ message_ids: ['m_np'] });
    expect(executeActionMock).not.toHaveBeenCalled();
    expect(res.body.liked).toBe(0);
    expect(res.body.refused).toEqual([
      expect.objectContaining({ message_id: 'm_np', outcome: 'skipped_capability', reason_code: 'PLATFORM_UNKNOWN' }),
    ]);
    expect(res.body.refused[0].error).toMatch(/no platform/i);
  });

  it('an unrecognised platform is refused PLATFORM_UNKNOWN too', async () => {
    seedRaw('m_ms', 'myspace');
    const res = await post({ message_ids: ['m_ms'] });
    expect(executeActionMock).not.toHaveBeenCalled();
    expect(res.body.refused).toEqual([expect.objectContaining({ message_id: 'm_ms', reason_code: 'PLATFORM_UNKNOWN' })]);
  });

  it('mixed batch: sent + skipped_capability + failed equals the batch size', async () => {
    seedRaw('m_li', 'linkedin');
    seedRaw('m_fail', 'linkedin');
    seedRaw('m_ig', 'instagram');
    seedRaw('m_np', null);
    executeActionMock.mockImplementation(async (action: any) =>
      action.target_id === 'native:m_fail'
        ? ({ ok: false, status: 'failed', error: 'provider said no' } as any)
        : ({ ok: true, status: 'executed', platform_id: 'native-1' } as any));
    const res = await post({ message_ids: ['m_li', 'm_fail', 'm_ig', 'm_np'] });
    expect(res.body.outcomes).toEqual({ sent: 1, skipped_capability: 2, failed: 1 });
    const { sent, skipped_capability, failed } = res.body.outcomes;
    expect(sent + skipped_capability + failed).toBe(4);
    expect(res.body.liked).toBe(1);
    expect(executeActionMock).toHaveBeenCalledTimes(2); // only the two LinkedIn items reach the executor
    executeActionMock.mockImplementation(async () => ({ ok: true, status: 'executed', platform_id: 'native-1' }) as any);
  });

  it('control: a LinkedIn item is still liked, counted as sent', async () => {
    seedRaw('m_li', 'linkedin');
    const res = await post({ message_ids: ['m_li'] });
    expect(executeActionMock).toHaveBeenCalledTimes(1);
    expect(res.body).toMatchObject({ success: true, liked: 1, outcomes: { sent: 1, skipped_capability: 0, failed: 0 }, refused: [] });
  });
});

