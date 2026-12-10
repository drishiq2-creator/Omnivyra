/**
 * A2 G N6 (2026-12-10): POST /api/super-admin/prospect-import-access through the REAL guard chain
 * (route -> requireCapability -> resolvePrincipal -> resolveUserCapabilities -> step-up decision). Only I/O is
 * replaced: database rows, the identity/session lookup, the legacy bridge, the security-audit sink and rate limiting.
 * The A2 commit e8fa6ace6 said its route tests covered the guard; they mocked requireSuperAdminUser. This file is the
 * real-guard proof that a Company Admin (and a Super Admin without step-up) cannot change CSV import access.
 *
 * Every refusal first ASSERTS its scenario exists (the principal's role row is present and active), so a refusal can
 * never pass because the principal was never set up.
 */

const mockTables: Record<string, Record<string, unknown>[]> = {};
const mockWrites: { table: string; op: string }[] = [];
const mockReads: string[] = [];
function mockBuilder(table: string) {
  mockReads.push(table);
  let rows = [...(mockTables[table] ?? [])];
  const b: Record<string, unknown> = {};
  const chain = () => b;
  Object.assign(b, {
    select: chain, order: chain, gt: chain, lt: chain, gte: chain, lte: chain, neq: chain, range: chain, not: chain,
    contains: chain, or: chain, ilike: chain, like: chain, match: chain, filter: chain, returns: chain,
    eq: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return b; },
    is: (c: string, v: unknown) => { rows = rows.filter((r) => (r[c] ?? null) === v); return b; },
    in: (c: string, vs: unknown[]) => { rows = rows.filter((r) => vs.includes(r[c])); return b; },
    limit: (n: number) => { rows = rows.slice(0, n); return b; },
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    single: async () => ({ data: rows[0] ?? null, error: rows[0] ? null : { message: 'no rows' } }),
    update: () => { mockWrites.push({ table, op: 'update' }); return b; },
    delete: () => { mockWrites.push({ table, op: 'delete' }); return b; },
    insert: () => { mockWrites.push({ table, op: 'insert' }); return b; },
    upsert: () => { mockWrites.push({ table, op: 'upsert' }); return b; },
    then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve({ data: rows, error: null, status: 200, count: rows.length }).then(res, rej),
  });
  return b;
}
const mockSupabase = {
  from: (t: string) => mockBuilder(t),
  rpc: async () => ({ data: null, error: { message: 'rpc refused in test' } }),
};
jest.mock('../../db/supabaseClient', () => ({ supabase: mockSupabase, default: mockSupabase }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockBuilder(t) }));
jest.mock('../../services/authResolver', () => ({
  resolveAuthenticatedUser: async (req: { headers: Record<string, string> }) => {
    const id = req.headers['x-test-user'];
    return id
      ? { user: { id, supabaseUid: `sb-${id}`, email: `${id}@example.test`, emailVerified: true }, error: null }
      : { user: null, error: 'NO_TOKEN' };
  },
  extractAccessToken: () => 'tok',
}));
jest.mock('../../security/SessionAuthorityService', () => ({
  resolveSessionFromRequest: async (req: { headers: Record<string, string> }) => {
    const user = req.headers['x-test-user'];
    if (!user) return { ok: false, reason: 'NO_SESSION' };
    const now = new Date().toISOString();
    return { ok: true, session: { id: `sess-${user}`, user_id: user, created_at: now, last_seen_at: now } };
  },
  touchSession: async () => undefined,
}));
jest.mock('../../security/legacyCookieSuperAdminBridge', () => ({ resolveLegacyCookieSuperAdminPrincipal: async () => null }));
const mockSecurityAudit: Record<string, unknown>[] = [];
jest.mock('../../security/audit/SecurityAuditService', () => ({
  logSecurityEvent: async (e: Record<string, unknown>) => { mockSecurityAudit.push(e); },
  snapshotFromPrincipal: () => ({}),
}));
jest.mock('../../services/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../services/userColumnProjection', () => ({ tolerantUserSelect: jest.fn() }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/requestAccessService', () => ({
  ...jest.requireActual('../../services/requestAccessService'),
  requireAdminRateLimit: async () => true,
}));

import handler from '../../../pages/api/super-admin/prospect-import-access';

const A = '11111111-1111-4111-8111-111111111111';
const P = '44444444-4444-4444-8444-444444444444';
const COMPANY_ADMIN = 'u-company-admin';
const SUPER_NO_STEPUP = 'u-super-nostep';
const SUPER = 'u-super';
const FUTURE = () => new Date(Date.now() + 5 * 60_000).toISOString();
function fingerprintForBareRequest(): string {
  let h = 5381;
  const input = '||';
  for (let i = 0; i < input.length; i++) h = ((h << 5) + h + input.charCodeAt(i)) >>> 0;
  return `dj2-${h.toString(36)}`;
}
const stepUp = (u: string) => ({ id: `su-${u}`, user_id: u, auth_session_id: `sess-${u}`, factor: 'webauthn', expires_at: FUTURE(), consumed_at: null, revoked_at: null });
const device = (u: string) => ({ id: `dev-${u}`, user_id: u, fingerprint: fingerprintForBareRequest(), expires_at: FUTURE(), revoked_at: null });

beforeEach(() => {
  for (const k of Object.keys(mockTables)) delete mockTables[k];
  mockWrites.length = 0; mockReads.length = 0; mockSecurityAudit.length = 0;
  mockTables.user_company_roles = [
    { user_id: COMPANY_ADMIN, company_id: A, role: 'COMPANY_ADMIN', status: 'active' },
    { user_id: SUPER_NO_STEPUP, company_id: P, role: 'SUPER_ADMIN', status: 'active' },
    { user_id: SUPER, company_id: P, role: 'SUPER_ADMIN', status: 'active' },
  ];
  mockTables.capability_assignments = [];
  // Step-up and a trusted device for the Company Admin too: its refusal must not be a missing step-up.
  mockTables.stepup_sessions = [stepUp(COMPANY_ADMIN), stepUp(SUPER)];
  mockTables.trusted_devices = [device(COMPANY_ADMIN), device(SUPER)];
  mockTables.users = [];
  mockTables.companies = [{ id: A, name: 'Acme Ltd' }];
  mockTables.feature_flags = [];
});

type Res = { statusCode: number; body: any; headers: Record<string, unknown> } & Record<string, unknown>;
function fakeRes(): Res {
  const r = { statusCode: 200, body: undefined, headers: {} } as Res;
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  r.setHeader = (k: string, v: unknown) => { r.headers[k] = v; return r; };
  r.getHeader = (k: string) => r.headers[k];
  r.end = () => r;
  return r;
}
async function post(user: string | null, body: Record<string, unknown>) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (user) headers['x-test-user'] = user;
  const req = { headers, method: 'POST', url: '/api/super-admin/prospect-import-access', socket: {}, cookies: {}, query: {}, body };
  const res = fakeRes();
  await (handler as unknown as (q: unknown, s: unknown) => Promise<unknown>)(req, res);
  return res;
}
const BUSINESS = ['companies', 'feature_flags', 'super_admin_audit_logs'];
function expectNothingHappened() {
  expect(mockWrites.filter((w) => BUSINESS.includes(w.table))).toEqual([]);
  expect(mockReads.filter((t) => BUSINESS.includes(t))).toEqual([]);
}
function expectRole(user: string, company: string, role: string) {
  expect(mockTables.user_company_roles).toContainEqual({ user_id: user, company_id: company, role, status: 'active' });
}

describe('POST through the real guard', () => {
  it('a Company Admin (with step-up on a trusted device) is refused; nothing is read or written', async () => {
    expectRole(COMPANY_ADMIN, A, 'COMPANY_ADMIN');
    const r = await post(COMPANY_ADMIN, { companyId: A, action: 'grant' });
    expect(r.statusCode).toBe(403);
    // G2 item 4: refused because it does not HOLD the capability, not for any other reason (e.g. a missing step-up).
    expect(r.body).toMatchObject({ code: 'CAPABILITY_NOT_HELD' });
    expectNothingHappened();
    expect(mockSecurityAudit.some((e) => e.decision === 'allowed' || e.decision === 'elevated_route_accessed')).toBe(false);
  });

  it('a platform Super Admin WITHOUT step-up is refused; nothing is read or written', async () => {
    expectRole(SUPER_NO_STEPUP, P, 'SUPER_ADMIN');
    expect(mockTables.stepup_sessions.some((s) => s.user_id === SUPER_NO_STEPUP)).toBe(false);
    const r = await post(SUPER_NO_STEPUP, { companyId: A, action: 'grant' });
    expect([401, 403]).toContain(r.statusCode);
    expect(JSON.stringify(r.body)).toMatch(/STEP_UP/i);
    expectNothingHappened();
  });

  it('signed out is refused; nothing is read or written', async () => {
    const r = await post(null, { companyId: A, action: 'grant' });
    expect(r.statusCode).toBe(401);
    expectNothingHappened();
  });

  it('CONTROL: a platform Super Admin with step-up passes the guard (reaches input validation)', async () => {
    expectRole(SUPER, P, 'SUPER_ADMIN');
    const r = await post(SUPER, { companyId: A, action: 'delete_all' });
    expect(r.statusCode).toBe(400);
    expect(r.body).toMatchObject({ error: 'action must be grant, suspend or clear' });
    expectNothingHappened();
  });
});
