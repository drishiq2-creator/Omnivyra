/**
 * Review2 S3-4: /api/rpa/auth/save-session and /complete take provider_account_id
 * FROM THE CLIENT. Login stays disabled (RPA_LOGIN_DISABLED, owner #17), but the
 * store must already refuse, fail closed:
 *   - binding a provider account that another organization holds (non-revoked);
 *   - overwriting, within the organization, a row bound by a DIFFERENT user unless
 *     the caller has the org admin role (COMPANY_ADMIN / SUPER_ADMIN);
 *   - an unreadable binding state.
 * The REAL store + binding over an in-memory rpa_sessions fake; the route test
 * lifts the login block in the test only (the production constant stays true).
 */
const mockConfig = { ENCRYPTION_KEY: 'c'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined as string | undefined };
jest.mock('@/config', () => ({ config: mockConfig }));

type Row = Record<string, any>;
const mockTables: Record<string, Row[]> = { rpa_sessions: [], audit_events: [], companies: [] };
const mockFail = { select: false };
function mockFrom(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'upsert' | 'insert' | 'update' = 'select';
  let payload: Row | null = null;
  let onConflict = '';
  const rows = () => (mockTables[table] ??= []);
  const run = (single: boolean) => {
    if (op === 'insert') { rows().push(JSON.parse(JSON.stringify(payload))); return { data: null, error: null }; }
    if (op === 'upsert') {
      const keys = onConflict.split(',').map((k) => k.trim());
      const hit = rows().find((r) => keys.every((k) => r[k] === payload![k]));
      if (hit) Object.assign(hit, JSON.parse(JSON.stringify(payload)));
      else rows().push({ id: `row-${rows().length + 1}`, ...JSON.parse(JSON.stringify(payload)) });
      return { data: null, error: null };
    }
    if (op === 'update') {
      const hits = rows().filter((r) => filters.every((f) => f(r)));
      for (const h of hits) Object.assign(h, JSON.parse(JSON.stringify(payload)));
      return { data: single ? hits[0] ?? null : hits, error: null };
    }
    if (mockFail.select && table === 'rpa_sessions') return { data: null, error: { message: 'synthetic read failure' } };
    const out = rows().filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r }));
    return { data: single ? out[0] ?? null : out, error: null };
  };
  const q: any = {
    select: () => q,
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    upsert: (p: Row, o?: { onConflict?: string }) => { op = 'upsert'; payload = p; onConflict = o?.onConflict ?? ''; return q; },
    insert: (p: Row) => { op = 'insert'; payload = p; return q; },
    update: (p: Row) => { op = 'update'; payload = p; return q; },
    maybeSingle: () => Promise.resolve(run(true)),
    then: (res: any, rej: any) => Promise.resolve(run(false)).then(res, rej),
  };
  return q;
}
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));
jest.mock('../../services/rpaWorker/rpaLoginBlock', () => ({ RPA_LOGIN_DISABLED: false, rejectRpaLogin: () => undefined }));
let tokenUser: string | null = 'user-1';
jest.mock('../../services/rpaWorker/rpaAuthTokens', () => ({
  verifyRpaAuthToken: () => ({ ok: true, payload: { organization_id: ORG_A, platform: 'linkedin', user_id: tokenUser } }),
}));
const roles: Record<string, string> = {};
jest.mock('../../services/rbacService', () => ({ getUserRole: async (u: string) => ({ role: roles[u] ?? null, error: null }) }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

/* eslint-disable @typescript-eslint/no-var-requires */
const store = require('../../services/rpaWorker/rpaSessionStore');
const saveRoute = require('../../../pages/api/rpa/auth/save-session').default;
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG_A = '00000000-0000-0000-0000-0000000000a1';
const ORG_B = '00000000-0000-0000-0000-0000000000b2';
const ACCT = 'urn:li:member:fake-binding-1';
const STATE = { cookies: [{ name: 'fake', value: 'FAKE-BINDING-COOKIE', domain: '.example.invalid', path: '/' }], origins: [] };
const K = (org: string) => ({ organizationId: org, platform: 'linkedin', providerAccountId: ACCT });
const as = (userId: string, admin = false) => ({ actorUserId: userId, actorIsAdmin: admin, source: 'unit_test' });
const rowOf = (org: string) => mockTables.rpa_sessions.find((r) => r.organization_id === org && r.provider_account_id === ACCT);

beforeEach(() => {
  mockTables.rpa_sessions = [];
  mockTables.audit_events = [];
  mockTables.companies = [{ id: ORG_A }, { id: ORG_B }];
  mockFail.select = false;
  tokenUser = 'user-1';
  for (const k of Object.keys(roles)) delete roles[k];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('S3-4 store: cross-organization binding is refused', () => {
  it('the scenario exists: org A binds the account (active, bound_by recorded)', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    expect(rowOf(ORG_A)).toMatchObject({ session_state: 'active', bound_by_user_id: 'user-1' });
  });

  it('REFUSED: org B binding the same provider account -> RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG, nothing written for B', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await expect(store.saveRpaSession(K(ORG_B), STATE, undefined, as('user-9', true))).rejects.toThrow('RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG');
    expect(rowOf(ORG_B)).toBeUndefined();
  });

  it('REFUSED also while org A\'s row is reauth_required (still bound)', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.markRpaSessionReauthRequired(K(ORG_A), 'expired', { source: 'unit_test' });
    await expect(store.saveRpaSession(K(ORG_B), STATE, undefined, as('user-9'))).rejects.toThrow('RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG');
  });

  it('CONTROL: once org A revoked it, org B may bind it', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.revokeRpaSession(K(ORG_A), { source: 'unit_test' });
    await store.saveRpaSession(K(ORG_B), STATE, undefined, as('user-9'));
    expect(rowOf(ORG_B)).toMatchObject({ session_state: 'active', bound_by_user_id: 'user-9' });
  });

  it('REFUSED: an unreadable binding state fails closed (nothing written)', async () => {
    mockFail.select = true;
    await expect(store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'))).rejects.toThrow('RPA_SESSION_BINDING_UNREADABLE');
    expect(mockTables.rpa_sessions).toHaveLength(0);
  });
});

describe('S3-4 store: another user\'s binding within the organization', () => {
  it('REFUSED: a different non-admin user overwriting user-1\'s binding -> RPA_SESSION_BOUND_BY_OTHER_USER, row unchanged', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    const before = JSON.parse(JSON.stringify(rowOf(ORG_A)));
    await expect(store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-2'))).rejects.toThrow('RPA_SESSION_BOUND_BY_OTHER_USER');
    expect(rowOf(ORG_A)).toEqual(before);
  });

  it('CONTROL: the same user re-logs in; an org admin may overwrite (binding moves to the admin)', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('admin-1', true));
    expect(rowOf(ORG_A)).toMatchObject({ bound_by_user_id: 'admin-1' });
  });
});

describe('S3-4 route: /api/rpa/auth/save-session maps the refusals (login block lifted in this test only)', () => {
  const call = async (body: Row) => {
    const res: any = { statusCode: 0 };
    res.setHeader = () => res;
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (p: any) => { res.body = p; return res; };
    await saveRoute({ method: 'POST', headers: {}, query: {}, body }, res);
    return res;
  };
  const body = { session_token: 'tok', storage_state: STATE, provider_account_id: ACCT };

  it('CONTROL: an unbound account saves (200) bound to the token\'s user', async () => {
    const res = await call(body);
    expect(res.statusCode).toBe(200);
    expect(rowOf(ORG_A)).toMatchObject({ bound_by_user_id: 'user-1' });
  });

  it('account bound to another organization -> 409, nothing written for this org', async () => {
    await store.saveRpaSession(K(ORG_B), STATE, undefined, as('user-9'));
    const res = await call(body);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG' });
    expect(rowOf(ORG_A)).toBeUndefined();
  });

  it('another user\'s binding: 403 for a member, 200 for a COMPANY_ADMIN', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    tokenUser = 'user-2';
    roles['user-2'] = 'CONTENT_CREATOR';
    expect((await call(body)).statusCode).toBe(403);
    roles['user-2'] = 'COMPANY_ADMIN';
    expect((await call(body)).statusCode).toBe(200);
    expect(rowOf(ORG_A)).toMatchObject({ bound_by_user_id: 'user-2' });
  });
});
