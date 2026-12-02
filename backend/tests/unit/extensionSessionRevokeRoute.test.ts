/**
 * POST /api/extension-sessions/revoke: who may revoke what (self / one user / whole company), within their own
 * company only, a failed store never reported as revoked, and every revocation audited.
 */
const mockTenant: { result: any; seenOptions: any } = { result: null, seenOptions: null };
jest.mock('../../security/TenantGuard', () => ({
  requireTenantAccess: async (_req: any, res: any, org: string, options: any) => {
    mockTenant.seenOptions = { org, ...options };
    if (!mockTenant.result) { res.status(403).json({ error: 'Forbidden' }); return null; }
    if (options?.requireRoleIn && !options.requireRoleIn.includes(mockTenant.result.role)) { res.status(403).json({ error: 'role' }); return null; }
    return { ...mockTenant.result, organizationId: org };
  },
}));
const mockRpc = { calls: [] as any[], answer: { data: '2026-12-02T12:00:00.000Z', error: null } as any };
jest.mock('../../db/supabaseClient', () => ({ supabase: { rpc: async (fn: string, a: any) => { mockRpc.calls.push({ fn, a }); return mockRpc.answer; } } }));
const mockAudit: any[] = [];
jest.mock('../../services/auditEventService', () => ({ recordAuditEvent: async (e: any) => { mockAudit.push(e); } }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/extension-sessions/revoke';

const ORG = '00000000-0000-4000-8000-00000000000a';
const ME = '00000000-0000-4000-8000-0000000000e1';
const COLLEAGUE = '00000000-0000-4000-8000-0000000000e2';
async function post(body: Record<string, unknown>, method = 'POST') {
  const out = { status: 0, body: undefined as any };
  const res: any = { status: (c: number) => { out.status = c; return res; }, json: (b: unknown) => { out.body = b; return res; }, setHeader: () => res };
  await (handler as any)({ method, body, query: {}, headers: {} }, res);
  return out;
}
beforeEach(() => {
  mockTenant.result = { userId: ME, role: 'MEMBER', bypass: false };
  mockRpc.calls = []; mockRpc.answer = { data: '2026-12-02T12:00:00.000Z', error: null }; mockAudit.length = 0;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('POST /api/extension-sessions/revoke', () => {
  it('self: any member revokes their OWN sessions (optionally one product); audited', async () => {
    const r = await post({ organization_id: ORG, scope: 'self', product: 'salesnav' });
    expect(r).toMatchObject({ status: 200, body: { success: true, scope: 'self' } });
    expect(mockRpc.calls[0]).toMatchObject({ fn: 'revoke_extension_sessions', a: { p_organization_id: ORG, p_user_id: ME, p_product: 'salesnav', p_revoked_by: ME } });
    expect(mockAudit[0]).toMatchObject({ companyId: ORG, actorUserId: ME, action: 'extension_sessions.revoked', resourceId: ME });
    expect(mockTenant.seenOptions).toMatchObject({ noPlatformBypass: true });
    expect(mockTenant.seenOptions.requireRoleIn).toBeUndefined();
  });
  it('a NON-admin cannot revoke another user or the company (403, nothing written)', async () => {
    expect((await post({ organization_id: ORG, scope: 'user', user_id: COLLEAGUE })).status).toBe(403);
    expect((await post({ organization_id: ORG, scope: 'company' })).status).toBe(403);
    expect(mockRpc.calls).toHaveLength(0);
  });
  it('CONTROL: a Company Admin revokes one user, and the whole company (NULL user)', async () => {
    mockTenant.result = { userId: ME, role: 'COMPANY_ADMIN', bypass: false };
    expect((await post({ organization_id: ORG, scope: 'user', user_id: COLLEAGUE })).status).toBe(200);
    expect(mockRpc.calls[0].a).toMatchObject({ p_user_id: COLLEAGUE, p_revoked_by: ME });
    expect((await post({ organization_id: ORG, scope: 'company', reason: 'suspected leak' })).status).toBe(200);
    expect(mockRpc.calls[1].a).toMatchObject({ p_user_id: null, p_product: null, p_reason: 'suspected leak' });
    expect(mockAudit[1]).toMatchObject({ severity: 'warning' });
    // G-7a: admin scopes require an admin role AND refuse the platform super-admin cross-tenant bypass
    expect(mockTenant.seenOptions).toMatchObject({ noPlatformBypass: true, requireRoleIn: expect.arrayContaining(['COMPANY_ADMIN']) });
  });
  it('another company: refused by the tenant guard (no cross-tenant revocation, no platform bypass)', async () => {
    mockTenant.result = null;
    expect((await post({ organization_id: ORG, scope: 'self' })).status).toBe(403);
    expect(mockRpc.calls).toHaveLength(0);
  });
  it.each([
    ['no organization', { scope: 'self' }],
    ['a bad scope', { organization_id: ORG, scope: 'everyone' }],
    ['an unknown product', { organization_id: ORG, scope: 'self', product: 'mystery' }],
  ])('%s -> 400, nothing written', async (_n, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mockRpc.calls).toHaveLength(0);
  });
  it('a user revocation without a user id -> 400', async () => {
    mockTenant.result = { userId: ME, role: 'COMPANY_ADMIN', bypass: false };
    expect((await post({ organization_id: ORG, scope: 'user' })).status).toBe(400);
  });
  it('a failed store write is NEVER reported as revoked (503, retryable, no audit of a revocation that did not land)', async () => {
    mockRpc.answer = { data: null, error: { message: 'down' } };
    expect(await post({ organization_id: ORG, scope: 'self' })).toMatchObject({ status: 503, body: { retryable: true } });
    expect(mockAudit).toHaveLength(0);
  });
  it('GET is not allowed', async () => {
    expect((await post({}, 'GET')).status).toBe(405);
  });
});
