/**
 * Workstream B - /api/rpa/auth/save-session and /complete no longer trust the client's provider_account_id where a
 * server-side source exists (rpaWorker/rpaLoginAccount.ts): for LinkedIn the account is the user's bound member
 * (salesnav_member_bindings through THE binding port); a differing claim is refused, a missing binding is refused, an
 * unreadable binding is 503. Other platforms (no server-side source yet) keep the client claim, unverified.
 *
 * The REAL routes + REAL store + binding over an in-memory table double whose eq filters APPLY; the login block is
 * lifted in this test only (the production constant stays true - rpaLoginBlock410.test.ts). Synthetic values only.
 */
export {};

const mockConfig = { ENCRYPTION_KEY: 'd'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined as string | undefined };
jest.mock('@/config', () => ({ config: mockConfig }));

type Row = Record<string, any>;
const mockTables: Record<string, Row[]> = {};
const mockFail = { bindings: false };
function mockFrom(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'upsert' | 'insert' = 'select';
  let payload: Row | null = null;
  let onConflict = '';
  const rows = () => (mockTables[table] ??= []);
  const run = (single: boolean) => {
    if (op === 'insert') { rows().push(JSON.parse(JSON.stringify(payload))); return { data: null, error: null }; }
    if (op === 'upsert') {
      const keys = onConflict.split(',').map((k) => k.trim());
      const hit = rows().find((r) => keys.every((k) => r[k] === payload![k]));
      if (hit) Object.assign(hit, JSON.parse(JSON.stringify(payload)));
      else rows().push(JSON.parse(JSON.stringify(payload)));
      return { data: null, error: null };
    }
    if (mockFail.bindings && table === 'salesnav_member_bindings') return { data: null, error: { message: 'synthetic read failure' } };
    const out = rows().filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r }));
    return { data: single ? out[0] ?? null : out, error: null, status: 200 };
  };
  const q: any = {
    select: () => q,
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    limit: () => q,
    upsert: (p: Row, o?: { onConflict?: string }) => { op = 'upsert'; payload = p; onConflict = o?.onConflict ?? ''; return q; },
    insert: (p: Row) => { op = 'insert'; payload = p; return q; },
    maybeSingle: () => Promise.resolve(run(true)),
    then: (res: any, rej: any) => Promise.resolve(run(false)).then(res, rej),
  };
  return q;
}
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));
jest.mock('../../services/rpaWorker/rpaLoginBlock', () => ({ RPA_LOGIN_DISABLED: false, rejectRpaLogin: () => undefined }));
let mockTokenPlatform = 'linkedin';
jest.mock('../../services/rpaWorker/rpaAuthTokens', () => ({
  verifyRpaAuthToken: () => ({ ok: true, payload: { organization_id: '00000000-0000-0000-0000-0000000000c1', platform: mockTokenPlatform, user_id: 'user-1' } }),
}));
jest.mock('../../services/rbacService', () => ({ getUserRole: async () => ({ role: null, error: null }) }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

/* eslint-disable @typescript-eslint/no-var-requires */
const saveRoute = require('../../../pages/api/rpa/auth/save-session').default;
const completeRoute = require('../../../pages/api/rpa/auth/complete').default;
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG = '00000000-0000-0000-0000-0000000000c1';
const MEMBER = 'ACoAAAserverBound00001';
const CLAIMED_OTHER = 'ACoAAAclientClaim00002';
const COOKIE = { name: 'synthetic', value: 'SYNTHETIC-LOGIN-VALUE', domain: '.example.invalid', path: '/' };

async function call(route: (req: unknown, res: unknown) => Promise<unknown>, body: Row) {
  const res: any = { statusCode: 0 };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await route({ method: 'POST', headers: {}, query: {}, body }, res);
  return res;
}
const routes: Array<[string, (req: unknown, res: unknown) => Promise<unknown>, (claim?: string) => Row]> = [
  ['save-session', saveRoute, (claim) => ({ session_token: 'tok', storage_state: { cookies: [COOKIE], origins: [] }, ...(claim !== undefined ? { provider_account_id: claim } : {}) })],
  ['complete', completeRoute, (claim) => ({ session_token: 'tok', capture: { cookies: [COOKIE] }, ...(claim !== undefined ? { provider_account_id: claim } : {}) })],
];
const sessions = () => mockTables.rpa_sessions ?? [];

beforeEach(() => {
  for (const k of Object.keys(mockTables)) delete mockTables[k];
  mockTables.salesnav_member_bindings = [{ organization_id: ORG, user_id: 'user-1', transport: 'extension', member_id: MEMBER }];
  mockFail.bindings = false;
  mockTokenPlatform = 'linkedin';
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe.each(routes)('/api/rpa/auth/%s (login block lifted in this test only)', (_name, route, body) => {
  it('a client claim naming ANOTHER member than the user\'s server-side binding -> 409, nothing saved', async () => {
    const res = await call(route, body(CLAIMED_OTHER));
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'RPA_LOGIN_ACCOUNT_CLAIM_MISMATCH' });
    expect(sessions()).toEqual([]);
  });
  it('CONTROL: the claim of the bound member (bare or urn) saves under the SERVER member; last_verified_at is NOT stamped', async () => {
    const res = await call(route, body(`urn:li:fsd_profile:${MEMBER}`));
    expect(res.statusCode).toBe(200);
    expect(sessions()).toEqual([expect.objectContaining({ organization_id: ORG, platform: 'linkedin', provider_account_id: MEMBER, bound_by_user_id: 'user-1', last_verified_at: null })]);
  });
  it('no claim at all: the server member is used (the client need not say)', async () => {
    expect((await call(route, body()))?.statusCode).toBe(200);
    expect(sessions().map((r) => r.provider_account_id)).toEqual([MEMBER]);
  });
  it('the user has no member binding -> 409 unbound, nothing saved, even with a claim', async () => {
    mockTables.salesnav_member_bindings = [];
    const res = await call(route, body(MEMBER));
    expect(res.body).toEqual({ error: 'RPA_LOGIN_ACCOUNT_UNBOUND' });
    expect(res.statusCode).toBe(409);
    expect(sessions()).toEqual([]);
  });
  it('an unreadable binding -> 503, never "unbound" and never the claim', async () => {
    mockFail.bindings = true;
    const res = await call(route, body(MEMBER));
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'RPA_LOGIN_ACCOUNT_UNREADABLE' });
    expect(sessions()).toEqual([]);
  });
  it('a platform with no server-side source keeps the client claim (unverified) and still requires one', async () => {
    mockTokenPlatform = 'twitter';
    expect((await call(route, body())).body).toEqual({ error: 'RPA_LOGIN_ACCOUNT_REQUIRED' });
    expect((await call(route, body('acct-x'))).statusCode).toBe(200);
    expect(sessions()).toEqual([expect.objectContaining({ platform: 'twitter', provider_account_id: 'acct-x' })]);
  });
});
