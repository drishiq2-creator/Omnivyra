/**
 * Disconnect (the notice: "You can disconnect it at any time, and it is then deleted"):
 *   1. POST /api/salesnav/remote-login/disconnect revokes and DESTROYS the stored salesnav_read session (owner or Company
 *      Admin only; tenant-scoped; never an engagement-purpose session), audited; a revoked session cannot be restored;
 *   2. the same request closes a LIVE sign-in within one worker re-check (audit salesnav_login.revoke_requested read by
 *      remoteLoginWiring.stillAllowedFor) - proven end to end with the REAL gateway + REAL remoteLoginSession over the
 *      secureBrowserDouble and a real loopback WebSocket; a requested revoke also refuses the save (beforeSave).
 * In-memory PostgREST fake for every table; synthetic keys. No network beyond loopback, no browser, no LinkedIn.
 */
import http from 'http';
import type { AddressInfo } from 'net';

const mockConfig: { ENCRYPTION_KEY: string | undefined; ENCRYPTION_KEY_PREVIOUS: string | undefined } = { ENCRYPTION_KEY: 'c'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined };
jest.mock('@/config', () => ({ config: mockConfig }));

type Row = Record<string, any>;
const mockTables: Record<string, Row[]> = {};
function mockFrom(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'update' | 'insert' = 'select';
  let payload: Row | null = null;
  let single = false;
  let limitN = Infinity;
  const rows = () => (mockTables[table] ??= []);
  const run = () => {
    if (op === 'insert') {
      rows().push({ created_at: new Date().toISOString(), ...JSON.parse(JSON.stringify(payload)) });
      return { data: null, error: null };
    }
    if (op === 'update') {
      const hit = rows().filter((r) => filters.every((f) => f(r)));
      for (const r of hit) Object.assign(r, JSON.parse(JSON.stringify(payload)));
      const out = hit.map((r) => ({ ...r }));
      return { data: single ? out[0] ?? null : out, error: null };
    }
    const out = rows().filter((r) => filters.every((f) => f(r))).slice(0, limitN).map((r) => JSON.parse(JSON.stringify(r)));
    return { data: single ? out[0] ?? null : out, error: null, status: 200 };
  };
  const q: any = {
    select() { return q; },
    eq(k: string, v: unknown) { filters.push((r) => r[k] === v); return q; },
    gte(k: string, v: string) { filters.push((r) => r[k] != null && String(r[k]) >= v); return q; },
    limit(n: number) { limitN = n; return q; },
    update(p: Row) { op = 'update'; payload = p; return q; },
    insert(p: Row) { op = 'insert'; payload = p; return Promise.resolve(run()); },
    maybeSingle() { single = true; return Promise.resolve(run()); },
    then(res: any, rej: any) { return Promise.resolve(run()).then(res, rej); },
  };
  return q;
}
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));

/* eslint-disable @typescript-eslint/no-var-requires */
const store = require('../../services/rpaWorker/rpaSessionStore');
const { remoteLoginDisconnectHandler } = require('../../apiHandlers/salesNav/remoteLoginDisconnect');
const { createRemoteLoginGateway, REMOTE_LOGIN_WS_PATH, REMOTE_LOGIN_WS_PROTOCOL } = require('../../workers/remoteLoginGateway');
const { stillAllowedFor, hooksForToken, loginAuditHook } = require('../../workers/remoteLoginWiring');
const { issueRemoteLoginToken, __resetConsumedRemoteLoginTokensForTests } = require('../../services/rpaWorker/rpaAuthTokens');
const { createRemoteLoginRegistry } = require('../../services/browserSecurity/remoteLoginSession');
const { secureBrowserDouble } = require('../helpers/secureBrowserDouble');
const WebSocket = require('ws');
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG = 'org-disc'; const ORG_B = 'org-disc-b';
const OWNER = 'user-owner'; const OTHER = 'user-other'; const ADMIN = 'user-admin';
const M = 'ACoAAAdiscMember00001';
const STATE = { cookies: [{ name: 'li_at', value: 'SYNTHETIC-DISC-COOKIE', domain: '.linkedin.com', path: '/' }], origins: [] };
const KEY = (org = ORG, purpose?: string) => ({ organizationId: org, platform: 'linkedin', providerAccountId: M, ...(purpose ? { purpose } : {}) });

function seed(opts: { org?: string; purpose?: 'salesnav_read' | 'rpa_linkedin_action'; boundBy?: string; bindUser?: string } = {}) {
  const org = opts.org ?? ORG;
  const sealed = store.sealRpaSession(KEY(org, opts.purpose ?? 'salesnav_read'), STATE);
  mockTables.rpa_sessions.push({
    organization_id: org, platform: 'linkedin', provider_account_id: M, session_state: 'active', storage_state: sealed.envelope,
    encryption_key_id: sealed.keyId, expires_at: null, revoked_at: null, updated_at: '2026-12-07T10:00:00.000Z', bound_by_user_id: opts.boundBy ?? OWNER,
  });
  mockTables.salesnav_member_bindings.push({ organization_id: org, user_id: opts.bindUser ?? OWNER, transport: 'rpa', member_id: M });
}
const rowOf = (org = ORG) => mockTables.rpa_sessions.find((r) => r.organization_id === org);
const audits = (action?: string) => mockTables.audit_events.filter((a) => !action || a.action === action);

async function call(caller: { userId: string; role: string } | null, body: Row = {}, companyId = ORG) {
  const res: any = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  const requireTenant = async (_q: unknown, r: any, cid: string, opts: unknown) => {
    expect(opts).toEqual({ noPlatformBypass: true });
    if (!caller) { r.status(403).json({ error: 'TENANT_ACCESS_DENIED' }); return null; }
    return { userId: caller.userId, supabaseUid: 'x', organizationId: cid, role: caller.role, bypass: false, isPlatformSuperAdmin: false };
  };
  await remoteLoginDisconnectHandler({ method: 'POST', query: { companyId }, body, headers: {} }, res, { requireTenant });
  return res;
}

beforeEach(() => {
  for (const k of Object.keys(mockTables)) delete mockTables[k];
  mockTables.rpa_sessions = []; mockTables.salesnav_member_bindings = []; mockTables.audit_events = [];
  mockTables.companies = [{ id: ORG }, { id: ORG_B }];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('disconnect: the stored salesnav_read session', () => {
  it('the OWNER disconnects: ciphertext replaced by a marker, revoked + revoked_at, audited; it can never be restored again', async () => {
    seed();
    expect((await store.restoreRpaSession(KEY(ORG, 'salesnav_read'))).ok).toBe(true);                // control: restorable before
    const res = await call({ userId: OWNER, role: 'CONTENT_PUBLISHER' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ live_revoke_requested: true, stored: 'revoked', credentials_deleted: true });
    const row = rowOf()!;
    expect(row.session_state).toBe('revoked');
    expect(typeof row.revoked_at).toBe('string');
    expect(row.encryption_key_id).toBeNull();
    expect(Object.keys(row.storage_state).sort()).toEqual(['format', 'reason', 'revoked_at']);
    expect(JSON.stringify(row)).not.toContain('ciphertext');
    expect(await store.restoreRpaSession(KEY(ORG, 'salesnav_read'))).toEqual({ ok: false, reason: 'revoked' });
    expect(audits().map((a) => a.action)).toEqual(['salesnav_login.revoke_requested', 'rpa_session.revoked', 'salesnav_login.revoked']);
    expect(audits('salesnav_login.revoked')[0]).toMatchObject({ actor_user_id: OWNER, metadata: expect.objectContaining({ member_id: M, organization_id: ORG }) });
    expect(JSON.stringify(mockTables.audit_events)).not.toContain('SYNTHETIC-DISC-COOKIE');
  });
  it('another user who is NOT a Company Admin is refused (for the owner, or via their own binding to the same member); nothing changes', async () => {
    seed();
    const asked = await call({ userId: OTHER, role: 'CONTENT_PUBLISHER' }, { userId: OWNER });
    expect(asked.statusCode).toBe(403);
    mockTables.salesnav_member_bindings.push({ organization_id: ORG, user_id: OTHER, transport: 'rpa', member_id: M });
    expect((await call({ userId: OTHER, role: 'CONTENT_PUBLISHER' })).statusCode).toBe(403);
    expect(rowOf()!.session_state).toBe('active');
    expect((await store.restoreRpaSession(KEY(ORG, 'salesnav_read'))).ok).toBe(true);
  });
  it('CONTROL: a Company Admin may disconnect another user\'s session', async () => {
    seed();
    const res = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { userId: OWNER });
    expect(res.statusCode).toBe(200);
    expect(rowOf()!.session_state).toBe('revoked');
  });
  it('cross-tenant: a caller outside the company is refused by the tenant guard; an admin of ANOTHER company never reaches this company\'s row', async () => {
    seed({ org: ORG_B });
    expect((await call(null, {}, ORG_B)).statusCode).toBe(403);
    const res = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { userId: OWNER }, ORG);
    expect(res.body).toEqual({ live_revoke_requested: true, stored: 'none' });
    expect(rowOf(ORG_B)!.session_state).toBe('active');
  });
  it('an ENGAGEMENT-purpose session is never touched (409, row unchanged); CONTROL: the salesnav_read session is revoked (first test)', async () => {
    seed({ purpose: 'rpa_linkedin_action' });
    const before = JSON.stringify(rowOf());
    const res = await call({ userId: OWNER, role: 'COMPANY_ADMIN' });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'NOT_A_SALESNAV_SESSION' });
    expect(JSON.stringify(rowOf())).toBe(before);
    expect(audits('rpa_session.revoked')).toEqual([]);
  });
  it('no stored session -> 200 none, but the live-revoke request is still recorded', async () => {
    const res = await call({ userId: OWNER, role: 'CONTENT_PUBLISHER' });
    expect(res.body).toEqual({ live_revoke_requested: true, stored: 'none' });
    expect(audits('salesnav_login.revoke_requested')).toHaveLength(1);
  });
});

describe('disconnect: a LIVE sign-in is closed within one worker re-check', () => {
  beforeAll(() => { process.env.RPA_AUTH_SECRET = 'synthetic-disc-secret'.padEnd(48, 'x'); });
  const ORIGIN = 'https://app.example.invalid';

  it('the web disconnect -> the worker\'s next re-check closes the WebSocket (4001) and the browser; nothing saved. CONTROL: no request, stays open', async () => {
    __resetConsumedRemoteLoginTokensForTests();
    let url = 'about:blank';
    const page = { url: () => url, goto: async (u: string) => { url = u; }, content: async () => '<html></html>' };
    const d = secureBrowserDouble(page, {
      storageState: () => STATE,
      cdpMethods: { 'Page.startScreencast': () => ({}), 'Page.stopScreencast': () => ({}), 'Page.screencastFrameAck': () => ({}), 'Input.insertText': () => ({}) },
    });
    const save = jest.fn();
    const gw = createRemoteLoginGateway({
      env: { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS: ORIGIN },
      registry: createRemoteLoginRegistry(2),
      // the PRODUCTION re-check, with the gate stubbed open (the revoke signal is the real audit_events read)
      stillAllowed: (p: unknown) => stillAllowedFor(p, { gate: async () => ({ allowed: true, reason: 'cleared' }) }),
      regateMs: 40,
      hooksFor: (p: unknown) => ({ audit: loginAuditHook(p) }),
      startOptions: { pollMs: 5, deps: { launch: async () => d.browser, save } },
      log: () => undefined,
    });
    const server = http.createServer();
    server.on('upgrade', gw.onUpgrade);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const token = issueRemoteLoginToken({ organization_id: ORG, user_id: OWNER, login_session_id: 'ls-live' }).token;
    const ws = new WebSocket(`ws://127.0.0.1:${port}${REMOTE_LOGIN_WS_PATH}`, [REMOTE_LOGIN_WS_PROTOCOL, token], { headers: { Origin: ORIGIN } });
    const closed = new Promise<number>((r) => ws.on('close', (c: number) => r(c)));
    await new Promise<void>((r) => ws.on('open', () => r()));
    await new Promise((r) => setTimeout(r, 150));                          // several re-checks: CONTROL, still open
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(gw.openCount()).toBe(1);
    expect((await call({ userId: OWNER, role: 'CONTENT_PUBLISHER' })).statusCode).toBe(200);   // the web disconnect
    expect(await closed).toBe(4001);
    await new Promise((r) => setTimeout(r, 20));
    expect(gw.openCount()).toBe(0);
    expect(d.cdpCalls.map((c: { method: string }) => c.method)).toContain('Page.stopScreencast');
    expect(save).not.toHaveBeenCalled();
    expect(mockTables.audit_events.map((a) => a.action)).toContain('salesnav_login.revoked');   // the session's own revoke audit
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('a revoke requested before the save step refuses the save (beforeSave); CONTROL: without one the binding check runs', async () => {
    const p = { organization_id: ORG, user_id: OWNER, login_session_id: 'ls-x', issued_at: Date.now() - 5_000 };
    const hooks = hooksForToken(p, { table: (t: string) => mockFrom(t) });
    expect(await hooks.beforeSave(M)).toEqual({ ok: true });
    await call({ userId: OWNER, role: 'CONTENT_PUBLISHER' });
    expect(await hooks.beforeSave(M)).toEqual({ ok: false, code: 'revoke_requested' });
    // a request for ANOTHER company does not affect this one
    const pB = { ...p, organization_id: ORG_B };
    expect(await hooksForToken(pB, { table: (t: string) => mockFrom(t) }).beforeSave(M)).toEqual({ ok: true });
  });
});
