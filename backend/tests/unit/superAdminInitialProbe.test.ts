/**
 * PL-256 Step 1 (G F1 + F3 on PL-241):
 *   - GET /api/super-admin/analytics-summary?probe=1 runs the SAME super-admin auth and answers 204 with an EMPTY
 *     body and NO content_analytics read (the page's mount probe was a second whole-table scan per load);
 *   - probe mode still refuses a non-super-admin exactly like the full GET;
 *   - the page reads its probe through interpretInitialProbe: a server error (>= 500) is not an auth outcome (no
 *     banner), a 401 still redirects to login, a 403 still shows the inline banner;
 *   - the page really calls the probe URL through that helper (wiring).
 * Mocked: a fake PostgREST builder that counts reads; nothing touches a database.
 */
import fs from 'fs';
import path from 'path';

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (handler: unknown) => handler }));
const mockAuth = { legacy: true as boolean, user: null as null | { id: string }, admin: false };
jest.mock('@/backend/services/superAdminSession', () => ({ getLegacySuperAdminSession: () => (mockAuth.legacy ? { ok: true } : null) }));
jest.mock('../../../backend/services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: jest.fn(async () => (mockAuth.user ? { user: mockAuth.user, error: null } : { user: null, error: 'no session' })),
}));
jest.mock('../../../backend/services/rbacService', () => ({ isPlatformSuperAdmin: jest.fn(async () => mockAuth.admin) }));
const mockReads = { count: 0 };
jest.mock('../../../backend/db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      mockReads.count += 1;
      if (table !== 'content_analytics') throw new Error(`unexpected table ${table}`);
      const b: Record<string, unknown> = {
        select: () => b, order: () => b, gt: () => b, limit: () => b,
        then: (resolve: (v: unknown) => void) => Promise.resolve({ data: [], error: null }).then(resolve),
      };
      return b;
    },
  },
}));

import handler from '../../../pages/api/super-admin/analytics-summary';
import { interpretInitialProbe, INITIAL_PROBE_URL } from '../../../lib/superAdmin/initialProbe';

type Answer = { status: number; body: unknown; ended: boolean; endArgs: unknown[]; jsonCalled: boolean };
function call(query: Record<string, string>): Promise<Answer> {
  return new Promise((resolve) => {
    const a: Answer = { status: 200, body: undefined, ended: false, endArgs: [], jsonCalled: false };
    const res: any = {};
    res.status = (s: number) => { a.status = s; return res; };
    res.json = (b: unknown) => { a.jsonCalled = true; a.body = b; resolve(a); return res; };
    res.end = (...args: unknown[]) => { a.ended = true; a.endArgs = args; resolve(a); return res; };
    res.setHeader = () => res;
    void (handler as any)({ method: 'GET', headers: {}, query, url: '/api/super-admin/analytics-summary' }, res);
  });
}

beforeEach(() => { mockAuth.legacy = true; mockAuth.user = null; mockAuth.admin = false; mockReads.count = 0; });

describe('PL-256: analytics-summary ?probe=1', () => {
  it('a super-admin probe → 204, EMPTY body, and NO content_analytics read', async () => {
    const a = await call({ probe: '1' });
    expect(a.status).toBe(204);
    expect(a.ended).toBe(true);
    expect(a.endArgs).toEqual([]); // no body at all
    expect(a.jsonCalled).toBe(false); // no analytics data in any shape
    expect(mockReads.count).toBe(0);
  });

  it('CONTROL: the full GET (no probe) still reads the table and answers the summary', async () => {
    const a = await call({});
    expect(a.status).toBe(200);
    expect(mockReads.count).toBeGreaterThan(0);
    expect(a.body).toEqual(expect.objectContaining({ total_posts: 0 }));
  });

  it.each([
    ['no session at all', () => { mockAuth.legacy = false; mockAuth.user = null; }, 'NOT_AUTHORIZED'],
    ['a signed-in user who is not a platform super-admin', () => { mockAuth.legacy = false; mockAuth.user = { id: 'u1' }; mockAuth.admin = false; }, 'FORBIDDEN_ROLE'],
  ])('probe mode still refuses %s (403 %s), with no table read', async (_label, setup, code) => {
    setup();
    // the scenario is real: the same caller is refused on the full GET too
    expect(await call({})).toEqual(expect.objectContaining({ status: 403, body: { error: code } }));
    mockReads.count = 0;
    const a = await call({ probe: '1' });
    expect(a.status).toBe(403);
    expect(a.body).toEqual({ error: code });
    expect(mockReads.count).toBe(0);
  });
});

const resp = (status: number, body: unknown = {}): Response =>
  ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body, clone() { return resp(status, body); } }) as unknown as Response;

describe('PL-256: the page reads its probe through interpretInitialProbe', () => {
  it.each([500, 502, 503])('a server error %i is NOT an auth outcome: no banner, no redirect', async (status) => {
    expect(await interpretInitialProbe(resp(status, { error: 'ANALYTICS_UNREADABLE' }))).toEqual({ action: 'ignore_server_error', status });
  });
  it('CONTROL: a 401 NOT_AUTHENTICATED still redirects to login', async () => {
    expect((await interpretInitialProbe(resp(401, { error: 'NOT_AUTHENTICATED' }))).action).toBe('redirect_login');
  });
  it('CONTROL: a 403 refusal still shows the inline banner', async () => {
    const p = await interpretInitialProbe(resp(403, { error: 'FORBIDDEN_ROLE' }));
    expect(p.action).toBe('banner');
    expect((p as { message: string }).message).toMatch(/^Initial super-admin probe denied \(/);
  });
  it('a 204 probe answer is ok', async () => {
    expect(await interpretInitialProbe(resp(204))).toEqual({ action: 'ok' });
  });
});

describe('PL-256: wiring', () => {
  const page = fs.readFileSync(path.resolve(__dirname, '../../../pages/super-admin.tsx'), 'utf8');
  it('the probe URL is the no-read probe of the same handler', () => {
    expect(INITIAL_PROBE_URL).toBe('/api/super-admin/analytics-summary?probe=1');
  });
  it('the page fetches INITIAL_PROBE_URL and acts on interpretInitialProbe(r) - once each, in the mount effect', () => {
    expect(page.match(/await fetchWithAuth\(INITIAL_PROBE_URL\)/g) ?? []).toHaveLength(1);
    expect(page.match(/await interpretInitialProbe\(r\)/g) ?? []).toHaveLength(1);
    expect(page).not.toMatch(/classifyAuthFailure\(/);
  });
});
