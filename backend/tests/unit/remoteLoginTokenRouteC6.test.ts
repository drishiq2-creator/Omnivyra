/**
 * C6: POST /api/salesnav/remote-login/token (backend/apiHandlers/salesNav/remoteLoginToken.ts) mints the single-use
 * sign-in token ONLY behind the web switch, tenant membership + role, the RPA route gate (legal switch, flags, final
 * notice, ack) and a configured wss:// endpoint. Plus the worker wiring: not mounted while the switch is off.
 * Every refusal is paired with the control that differs in that one input.
 */
import http from 'http';
import { remoteLoginTokenHandler, sessionStoreReady } from '../../apiHandlers/salesNav/remoteLoginToken';
import { verifyRemoteLoginToken } from '../../services/rpaWorker/rpaAuthTokens';
import { mountRemoteLoginGateway } from '../../workers/remoteLoginWiring';

beforeAll(() => { process.env.RPA_AUTH_SECRET = 'synthetic-test-secret-c6-route'.padEnd(48, 'x'); });

const ENV = { SALESNAV_REMOTE_LOGIN_ENABLED: 'true', SALESNAV_REMOTE_LOGIN_WS_URL: 'wss://worker.example.invalid/salesnav/remote-login' };
const TENANT = { userId: 'user-1', supabaseUid: 'u', organizationId: 'org-1', role: 'COMPANY_ADMIN', bypass: false, isPlatformSuperAdmin: false };
const OPEN = jest.fn(async () => ({ allowed: true, reason: 'cleared' }));

function call(over: { env?: Record<string, string | undefined>; method?: string; role?: string | null; gate?: unknown; tenant?: unknown; storeReady?: 'ready' | 'not_ready' | 'unreadable'; storeReadyFn?: () => Promise<any> } = {}) {
  const res: any = { statusCode: 0, body: undefined, headers: {} as Record<string, string> };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  const requireTenant = jest.fn(async (_q: unknown, r: any, _c: unknown, opts: unknown) => {
    (requireTenant as any).opts = opts;
    if (over.tenant === null) { r.status(401).json({ error: 'Not authenticated' }); return null; }
    return { ...TENANT, role: over.role === undefined ? TENANT.role : over.role };
  });
  const gate = jest.fn(async () => (over.gate ?? { allowed: true, reason: 'cleared' }));
  const req: any = { method: over.method ?? 'POST', query: { companyId: 'org-1' }, headers: {} };
  return remoteLoginTokenHandler(req, res, { env: over.env ?? ENV, requireTenant: requireTenant as never, gate: gate as never, newId: () => 'ls-fixed',
    storeReady: over.storeReadyFn ?? (async () => over.storeReady ?? 'ready') })
    .then(() => ({ res, gate, requireTenant }));
}

describe('C6 token route', () => {
  it('CONTROL: switch on, member with an allowed role, gate open, endpoint configured -> a bound, verifiable token (no-store)', async () => {
    const { res, gate, requireTenant } = await call();
    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toMatchObject({ loginSessionId: 'ls-fixed', wsUrl: ENV.SALESNAV_REMOTE_LOGIN_WS_URL, protocol: 'omnivyra.remote-login.v1' });
    expect(verifyRemoteLoginToken(res.body.token)).toMatchObject({ ok: true, payload: { organization_id: 'org-1', user_id: 'user-1', login_session_id: 'ls-fixed', purpose: 'salesnav_read' } });
    expect(gate).toHaveBeenCalledWith({ organizationId: 'org-1', initiatedBy: 'user-1' }, 'rpa');
    expect((requireTenant as any).opts).toEqual({ noPlatformBypass: true });
  });
  it.each([undefined, 'false', 'TRUE'])('web switch %p -> 404 and nothing read', async (v) => {
    const { res, requireTenant } = await call({ env: { ...ENV, SALESNAV_REMOTE_LOGIN_ENABLED: v } });
    expect(res.statusCode).toBe(404);
    expect(requireTenant).not.toHaveBeenCalled();
  });
  it('GET -> 405', async () => {
    expect((await call({ method: 'GET' })).res.statusCode).toBe(405);
  });
  it('not a member -> 401 (the tenant guard answers), no token', async () => {
    const { res } = await call({ tenant: null });
    expect(res.statusCode).toBe(401);
    expect(res.body?.token).toBeUndefined();
  });
  // owner 2026-12-07: Company Admin only (CONTENT_PUBLISHER removed); CONTROL: COMPANY_ADMIN is the first test
  it.each(['CONTENT_PUBLISHER', 'VIEW_ONLY', 'CONTENT_CREATOR', null])('role %p -> 403 ROLE_NOT_ALLOWED; gate never asked', async (role) => {
    const { res, gate } = await call({ role });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'ROLE_NOT_ALLOWED' });
    expect(gate).not.toHaveBeenCalled();
  });
  it.each(['legal_not_cleared', 'tenant_flag_off:salesnav_transport_rpa', 'notice_not_final', 'ack_missing'])('gate closed (%s) -> 403 GATE_CLOSED, no token', async (reason) => {
    const { res } = await call({ gate: { allowed: false, reason } });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'GATE_CLOSED', reason });
  });
  it.each([undefined, '', 'ws://worker.example.invalid/x', 'https://worker.example.invalid/x', 'wss://worker.example.invalid/x?t=1'])('endpoint %p not configured as wss -> 503', async (url) => {
    const { res } = await call({ env: { ...ENV, SALESNAV_REMOTE_LOGIN_WS_URL: url } });
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'NOT_CONFIGURED' });
  });
});

describe('G-FLOW N-7: store-readiness preflight', () => {
  it('the session store is not ready (e.g. 20270315000010 not applied) -> 503 STORE_NOT_READY, no token; CONTROL: ready -> 200 (first test)', async () => {
    const { res } = await call({ storeReady: 'not_ready' });
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'STORE_NOT_READY' });
  });

  it('CI static gate (dropped-supabase-error, shape B): a store read that FAILS is "unreadable", never "not ready" -> 503 STORE_UNREADABLE, no token', async () => {
    const { res } = await call({ storeReady: 'unreadable' });
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'STORE_UNREADABLE' });
  });

  it('G round-3 NB-5: the store preflight REJECTS (the .catch path) -> 503 STORE_UNREADABLE, no token; CONTROL: resolving ready -> 200', async () => {
    let rejected = false;
    const { res } = await call({ storeReadyFn: () => { rejected = true; return Promise.reject(new Error('socket hang up')); } });
    expect(rejected).toBe(true);                                               // the scenario: the preflight rejected
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'STORE_UNREADABLE' });
    const ok = await call({ storeReadyFn: async () => 'ready' });
    expect(ok.res.statusCode).toBe(200);
  });

  it('sessionStoreReady: answered -> ready; a missing table/column (the migration not applied) -> not_ready; any other error, or a throw -> unreadable', async () => {
    jest.resetModules();
    const answer: { v: unknown } = { v: { data: [], error: null, status: 200 } };
    jest.doMock('../../db/writeOwner', () => ({
      ownedDbTable: () => {
        const q: any = { select: () => q, eq: () => q, limit: async () => { if (answer.v instanceof Error) throw answer.v; return answer.v; } };
        return q;
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { sessionStoreReady: ready } = require('../../apiHandlers/salesNav/remoteLoginToken');
    expect(await ready('org-1')).toBe('ready');
    for (const code of ['42703', '42P01', 'PGRST204', 'PGRST205']) {
      answer.v = { data: null, error: { code }, status: 400 };
      expect([code, await ready('org-1')]).toEqual([code, 'not_ready']);
    }
    // G round-3 NB-6: a null error is not an answer - {data:null, error:null} (or a non-array) is 'unreadable', never 'ready'
    for (const v of [{ data: null, error: null, status: 204 }, { data: { x: 1 }, error: null, status: 200 }]) {
      answer.v = v;
      expect([v, await ready('org-1')]).toEqual([v, 'unreadable']);
    }
    for (const v of [{ data: null, error: { code: '57014' }, status: 500 }, { data: null, error: { message: 'fetch failed', code: '' }, status: 0 }, new Error('socket hang up')]) {
      answer.v = v;
      expect(await ready('org-1')).toBe('unreadable');
    }
    jest.dontMock('../../db/writeOwner');
    expect(typeof sessionStoreReady).toBe('function');
  });
});

describe('C6 worker wiring: mounted only when the switch is on', () => {
  it('switch off -> nothing mounted (no upgrade listener); CONTROL: on -> one listener', () => {
    const server = http.createServer();
    expect(mountRemoteLoginGateway(server, undefined, { OMNIVYRA_BROWSER_RUNTIME: 'worker' })).toBeNull();
    expect(server.listenerCount('upgrade')).toBe(0);
    expect(mountRemoteLoginGateway(server, undefined, { OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true' })).not.toBeNull();
    expect(server.listenerCount('upgrade')).toBe(1);
  });
  it('G-SEC F9: DEBUG with Playwright protocol logging -> never mounted (it would log typed text and cookies)', () => {
    for (const DEBUG of ['pw:protocol', 'pw:*', '*', 'x,pw:protocol']) {
      const server = http.createServer();
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(mountRemoteLoginGateway(server, undefined, { OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', DEBUG })).toBeNull();
      expect(server.listenerCount('upgrade')).toBe(0);
    }
    const ok = http.createServer();
    expect(mountRemoteLoginGateway(ok, undefined, { OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', DEBUG: 'pw:browser' })).not.toBeNull();
  });
});
void OPEN;
