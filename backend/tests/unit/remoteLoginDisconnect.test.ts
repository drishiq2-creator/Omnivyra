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
  let op: 'select' | 'update' | 'insert' | 'upsert' | 'delete' = 'select';
  let onConflict = '';
  let payload: Row | null = null;
  let single = false;
  let limitN = Infinity;
  const rows = () => (mockTables[table] ??= []);
  const run = () => {
    if (op === 'insert') {
      if (table === 'salesnav_member_owner' && rows().some((r) => r.member_id === payload!.member_id)) return { data: null, error: { code: '23505' } };
      if (table === 'salesnav_member_bindings' && rows().some((r) => r.organization_id === payload!.organization_id
        && r.user_id === payload!.user_id && r.transport === payload!.transport)) return { data: null, error: { code: '23505' } };
      rows().push({ created_at: new Date().toISOString(), ...JSON.parse(JSON.stringify(payload)) });
      return { data: null, error: null };
    }
    if (op === 'upsert') {
      const keys = onConflict.split(',').map((k) => k.trim());
      const hit = rows().find((r) => keys.every((k) => r[k] === payload![k]));
      if (hit) Object.assign(hit, JSON.parse(JSON.stringify(payload))); else rows().push(JSON.parse(JSON.stringify(payload)));
      return { data: null, error: null };
    }
    if (op === 'delete') {
      const removed = rows().filter((r) => filters.every((f) => f(r)));
      mockTables[table] = rows().filter((r) => !filters.every((f) => f(r)));
      return { data: removed.map((r) => JSON.parse(JSON.stringify(r))), error: null, status: 200 };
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
    neq(k: string, v: unknown) { filters.push((r) => r[k] !== v); return q; },
    gte(k: string, v: string) { filters.push((r) => r[k] != null && String(r[k]) >= v); return q; },
    limit(n: number) { limitN = n; return q; },
    is(k: string, v: unknown) { filters.push((r) => (r[k] ?? null) === v); return q; },
    order() { return q; },
    update(p: Row) { op = 'update'; payload = p; return q; },
    insert(p: Row) { op = 'insert'; payload = p; return Promise.resolve(run()); },
    upsert(p: Row, o?: { onConflict?: string }) { op = 'upsert'; payload = p; onConflict = o?.onConflict ?? ''; return q; },
    delete() { op = 'delete'; return q; },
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
const OWNER = '00000000-0000-4000-8000-0000000000a1'; const OTHER = '00000000-0000-4000-8000-0000000000a2'; const ADMIN = '00000000-0000-4000-8000-0000000000a3';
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

async function call(caller: { userId: string; role: string } | null, body: Row = {}, companyId = ORG, extra: Row = {}) {
  const res: any = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  const requireTenant = async (_q: unknown, r: any, cid: string, opts: unknown) => {
    expect(opts).toEqual({ noPlatformBypass: true });
    if (!caller) { r.status(403).json({ error: 'TENANT_ACCESS_DENIED' }); return null; }
    return { userId: caller.userId, supabaseUid: 'x', organizationId: cid, role: caller.role, bypass: false, isPlatformSuperAdmin: false };
  };
  await remoteLoginDisconnectHandler({ method: 'POST', query: { companyId }, body, headers: {} }, res,
    { requireTenant, rateLimit: async () => true, isMember: async () => true, ...extra });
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
      stillAllowed: (p: unknown) => stillAllowedFor(p, { gate: async () => ({ allowed: true, reason: 'cleared' }), admin: async () => true }),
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
    const hooks = hooksForToken(p, { table: (t: string) => mockFrom(t), admin: async () => true });
    expect(await hooks.beforeSave(M)).toEqual({ ok: true });
    await call({ userId: OWNER, role: 'CONTENT_PUBLISHER' });
    expect(await hooks.beforeSave(M)).toEqual({ ok: false, code: 'revoke_requested' });
    // a request for ANOTHER company does not affect this one
    const pB = { ...p, organization_id: ORG_B };
    expect(await hooksForToken(pB, { table: (t: string) => mockFrom(t), admin: async () => true }).beforeSave(M)).toEqual({ ok: true });
  });
});

// ── review fixes (G-SEC F3/F4/F6/F7/F8, G-FLOW N-3/N-9) ───────────────────────────────────────────────────────────
describe('review fixes: the sign-in save window, roles and the disconnect route', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { startRemoteLogin } = require('../../services/browserSecurity/remoteLoginSession');
  const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
  function signIn(opts: { save?: (...a: any[]) => Promise<unknown>; admin?: () => Promise<boolean | 'unreadable'>; userId?: string; registry?: unknown; holdBeforeSave?: Promise<void>; ls?: string } = {}) {
    let url = 'about:blank';
    const page = { url: () => url, goto: async (u: string) => { url = u; },
      content: async () => (url.endsWith('/sales/home') ? `<html><body>${meCode(`urn:li:fsd_profile:${M}`)}</body></html>` : '<html></html>') };
    const d = secureBrowserDouble(page, { storageState: () => ({ cookies: [
      { name: 'li_at', value: 'SYNTHETIC-DISC-COOKIE', domain: '.linkedin.com', path: '/' },
      { name: 'arkose', value: 'THIRD-PARTY', domain: '.arkoselabs.com', path: '/' }], origins: [] }),
      cdpMethods: { 'Page.startScreencast': () => ({}), 'Page.stopScreencast': () => ({}), 'Page.screencastFrameAck': () => ({}) } });
    const user = opts.userId ?? OWNER;
    const p = { organization_id: ORG, user_id: user, login_session_id: opts.ls ?? 'ls-f', issued_at: Date.now() - 1_000 };
    const hooks = hooksForToken(p, { table: (t: string) => mockFrom(t), admin: opts.admin ?? (async () => true) });
    const wrapped = opts.holdBeforeSave
      ? { ...hooks, beforeSave: async (m: string) => { await opts.holdBeforeSave; return hooks.beforeSave(m); } } : hooks;
    const states: Array<[string, string | undefined]> = [];
    const save = jest.fn(opts.save ?? ((k: any, s: any, md: any, a: any) => store.saveRpaSession(k, s, md, a)));
    return {
      save, states, finish: () => { url = 'https://www.linkedin.com/feed/'; },
      start: () => startRemoteLogin({ organizationId: ORG, userId: user, loginSessionId: p.login_session_id, onFrame: () => undefined,
        onState: (s: string, c?: string) => states.push([s, c]), hooks: wrapped, pollMs: 5, deps: { launch: async () => d.browser, save } },
        opts.registry ?? createRemoteLoginRegistry(2)),
    };
  }

  it('CONTROL: a full sign-in saves an ACTIVE salesnav_read session (only LinkedIn cookies sealed - F9) and binds it', async () => {
    const s = signIn();
    const r = await s.start(); s.finish();
    expect(await r.handle.done).toEqual({ code: 'saved', memberId: M });
    expect(rowOf()!.session_state).toBe('active');
    const restored = await store.restoreRpaSession(KEY(ORG, 'salesnav_read'));
    expect(restored.ok && restored.state.cookies.map((c: Row) => c.domain)).toEqual(['.linkedin.com']);
    expect(mockTables.salesnav_member_bindings).toEqual([expect.objectContaining({ user_id: OWNER, transport: 'rpa', member_id: M })]);
  });
  it('F4: a disconnect landing between beforeSave and the save -> the sealed row is revoked at once, nothing usable; finish revoked; UI state and audit say revoked', async () => {
    const s = signIn({ save: async (k: any, st: any, md: any, a: any) => {
      // the user presses Disconnect while the save is in flight: the row does not exist yet
      expect((await call({ userId: OWNER, role: 'COMPANY_ADMIN' })).body).toMatchObject({ live_revoke_requested: true });
      return store.saveRpaSession(k, st, md, a);
    } });
    const r = await s.start(); s.finish();
    expect(await r.handle.done).toMatchObject({ code: 'revoked', memberId: M });
    expect(rowOf()!.session_state).toBe('revoked');
    expect(await store.restoreRpaSession(KEY(ORG, 'salesnav_read'))).toEqual({ ok: false, reason: 'revoked' });
    expect(s.states).toContainEqual(['failed', 'revoked']);
    expect(audits().map((a) => a.action)).toContain('salesnav_login.revoked');
    expect(mockTables.salesnav_member_bindings).toEqual([]);                          // the bind was skipped
  });
  it('F4: /disconnect revokes a salesnav_read row the user saved since the mint even before it is bound (never stored:none while one exists)', async () => {
    const sealed = store.sealRpaSession(KEY(ORG, 'salesnav_read'), STATE);
    mockTables.rpa_sessions.push({ organization_id: ORG, platform: 'linkedin', provider_account_id: M, session_state: 'active', storage_state: sealed.envelope,
      encryption_key_id: sealed.keyId, expires_at: null, revoked_at: null, updated_at: '2026-12-07T10:00:00.000Z', bound_by_user_id: OWNER });
    const res = await call({ userId: OWNER, role: 'COMPANY_ADMIN' });
    expect(res.body).toEqual({ live_revoke_requested: true, stored: 'revoked', credentials_deleted: true });
    expect(rowOf()!.session_state).toBe('revoked');
  });
  it('F3: demoted (no longer Company Admin) before the save -> nothing saved; CONTROL: admin saves (first test)', async () => {
    const s = signIn({ admin: async () => false });
    const r = await s.start(); s.finish();
    expect(await r.handle.done).toEqual({ code: 'binding_refused', memberId: M, detail: 'not_company_admin' });
    expect(s.save).not.toHaveBeenCalled();
    expect(mockTables.rpa_sessions).toEqual([]);
  });
  it('F3: the 15 s re-check closes on demotion, removal or an unreadable membership; CONTROL: an active admin stays', async () => {
    const p = { organization_id: ORG, user_id: OWNER, login_session_id: 'l', issued_at: Date.now() } as never;
    const gate = async () => ({ allowed: true, reason: 'cleared' });
    expect(await stillAllowedFor(p, { gate, admin: async () => true })).toBe(true);
    expect(await stillAllowedFor(p, { gate, admin: async () => false })).toBe(false);          // demoted / removed
    expect(await stillAllowedFor(p, { gate, admin: async () => 'unreadable' })).toBe(false);   // read error
    expect(await stillAllowedFor(p, { gate, admin: async () => { throw new Error('x'); } })).toBe(false);
  });
  it('N-3: a member another company already owns -> refused before the save; nothing saved', async () => {
    mockTables.salesnav_member_owner = [{ member_id: M, organization_id: ORG_B }];
    const s = signIn();
    const r = await s.start(); s.finish();
    expect(await r.handle.done).toEqual({ code: 'binding_refused', memberId: M, detail: 'member_owned_by_another_company' });
    expect(s.save).not.toHaveBeenCalled();
  });
  it('N-9: a second admin signing in as the SAME member while another admin\'s sign-in is live -> refused (control: the first one saves)', async () => {
    const registry = createRemoteLoginRegistry(3);
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    const first = signIn({ registry, holdBeforeSave: hold, ls: 'ls-1' });
    const r1 = await first.start(); first.finish();
    await new Promise((r) => setTimeout(r, 60));                                       // first holds the member
    const second = signIn({ registry, userId: ADMIN, ls: 'ls-2' });
    const r2 = await second.start(); second.finish();
    expect(await r2.handle.done).toEqual({ code: 'binding_refused', memberId: M, detail: 'member_signin_in_progress' });
    release();
    expect(await r1.handle.done).toEqual({ code: 'saved', memberId: M });
  });
  it('F6: the live-revoke signal is a CHECKED write: when it fails -> 503 live_revoke_requested:false, never 200', async () => {
    const failing = (t: string) => (t === 'audit_events' ? { insert: async () => ({ error: { message: 'down' } }) } : mockFrom(t));
    const res = await call({ userId: OWNER, role: 'COMPANY_ADMIN' }, {}, ORG, { table: failing });
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'REVOKE_SIGNAL_NOT_RECORDED', live_revoke_requested: false });
  });
  it('F7/F8: an admin target must be a UUID and belong to the company; the route is rate-limited per (company, caller)', async () => {
    expect((await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { userId: 'not-a-uuid' })).statusCode).toBe(400);
    const stranger = '00000000-0000-4000-8000-0000000000ff';
    expect((await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { userId: stranger }, ORG, { isMember: async () => false })).statusCode).toBe(404);
    expect(audits('salesnav_login.revoke_requested')).toEqual([]);                    // nothing written for a stranger
    expect((await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { userId: stranger }, ORG, { isMember: async () => true })).statusCode).toBe(200);
    const limited = await call({ userId: OWNER, role: 'COMPANY_ADMIN' }, {}, ORG, { rateLimit: async () => false });
    expect(limited.statusCode).toBe(429);
  });
  it('F7: the live-revoke poll reads by company_id (the indexed column), not the metadata alone', async () => {
    mockTables.audit_events.push({ company_id: ORG_B, action: 'salesnav_login.revoke_requested', resource_id: OWNER,
      created_at: new Date().toISOString(), metadata: { organization_id: ORG } });    // a forged / misfiled row in ANOTHER company
    const p = { organization_id: ORG, user_id: OWNER, login_session_id: 'l', issued_at: Date.now() - 5_000 } as never;
    expect(await stillAllowedFor(p, { gate: async () => ({ allowed: true, reason: 'cleared' }), admin: async () => true, table: (t: string) => mockFrom(t) })).toBe(true);
  });
});

/**
 * CT 12-08 (a): an explicit, opt-in UNLINK on the disconnect route. After a successful disconnect, { unlink: true } removes
 * the target's server-login binding (transport 'rpa') with ONE conditional DELETE, then releases the company's ownership of
 * the member through the 090 RPC - only when no binding of it remains in the company (the extension binding is never
 * touched). Audited: salesnav_member.unlinked and, when released, salesnav_member.owner_released.
 * The RPC is faked faithfully here (lock + check + delete is one step); the SQL, incl. the two-session race and
 * other_company, is proven on PG17 in the 090 replay and the realschema pin.
 */
describe('CT (a): disconnect { unlink: true } removes the binding and releases the owner when nothing else rests on it', () => {
  const ORG_OWNER = (org = ORG, member = M) => ({ member_id: member, organization_id: org });
  const rpcCalls: Array<Record<string, unknown>> = [];
  const fakeRelease = async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, ...args });
    if (fn === 'revoke_salesnav_usage_grants') {
      if (!['owner_unlinked', 'admin_revoked', 'grantee_removed', 'owner_revoked'].includes(String(args.p_reason))) return { data: null, error: { code: '22023' }, status: 400 };
      let n = 0;
      for (const g of (mockTables.salesnav_account_usage_grants ?? [])) {
        if (g.revoked_at !== null || g.organization_id !== args.p_organization_id) continue;
        if (g.member_id !== args.p_member_id) continue;
        if (args.p_owner_user_id != null && g.owner_user_id !== args.p_owner_user_id) continue;
        if (args.p_grant_id != null && g.id !== args.p_grant_id) continue;
        Object.assign(g, { revoked_at: new Date().toISOString(), revoked_by: args.p_actor, revoke_reason: args.p_reason }); n += 1;
      }
      return { data: n, error: null, status: 200 };
    }
    if (fn !== 'salesnav_release_member_owner') return { data: null, error: { code: 'PGRST202' }, status: 404 };
    const owners = mockTables.salesnav_member_owner;
    const o = owners.find((r) => r.member_id === args.p_member);
    if (!o) return { data: 'absent', error: null, status: 200 };
    if (o.organization_id !== args.p_org) return { data: 'other_company', error: null, status: 200 };
    if (mockTables.salesnav_member_bindings.some((b) => b.member_id === args.p_member && b.organization_id === args.p_org)) return { data: 'in_use', error: null, status: 200 };
    mockTables.salesnav_member_owner = owners.filter((r) => r !== o);
    return { data: 'released', error: null, status: 200 };
  };
  beforeEach(() => { rpcCalls.length = 0; mockTables.salesnav_member_owner = [ORG_OWNER()]; });
  /** 080 not applied: the grants table is missing too (PostgREST PGRST205) - G NB-3's only "not_applied" condition. */
  const noGrantsTable = (n: string) => {
    if (n !== 'salesnav_account_usage_grants') return mockFrom(n);
    const c: any = { select: () => c, eq: () => c, limit: () => c,
      then: (r: any, j: any) => Promise.resolve({ data: null, error: { code: 'PGRST205', message: 'Could not find the table' }, status: 404 }).then(r, j) };
    return c;
  };
  const rpaBinding = (user = OWNER, org = ORG) => mockTables.salesnav_member_bindings.find((b) => b.user_id === user && b.organization_id === org && b.transport === 'rpa');

  it('the owner unlinks: session revoked, rpa binding removed, owner released, both audits; answer says so', async () => {
    seed();
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ live_revoke_requested: true, stored: 'revoked', unlinked: true, owner: 'released' });
    expect(rpaBinding()).toBeUndefined();
    expect(mockTables.salesnav_member_owner).toEqual([]);
    expect(rpcCalls.filter((c) => c.fn === 'salesnav_release_member_owner')).toEqual([{ fn: 'salesnav_release_member_owner', p_member: M, p_org: ORG }]);
    expect(audits('salesnav_member.unlinked')).toEqual([expect.objectContaining({ actor_user_id: OWNER, resource_id: OWNER,
      metadata: expect.objectContaining({ member_id: M, organization_id: ORG, target_user_id: OWNER }) })]);
    expect(audits('salesnav_member.owner_released')).toEqual([expect.objectContaining({ actor_user_id: OWNER,
      metadata: expect.objectContaining({ member_id: M, organization_id: ORG, reason: 'unlink' }) })]);
  });

  it('CONTROL: a plain disconnect (no unlink) keeps the binding and the owner row, calls no release, writes no unlink audit', async () => {
    seed();
    const res = await call({ userId: OWNER, role: 'USER' }, {}, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(200);
    expect(res.body.unlinked).toBeUndefined();
    expect(rpaBinding()).toBeDefined();
    expect(mockTables.salesnav_member_owner).toEqual([ORG_OWNER()]);
    expect(rpcCalls).toEqual([]);
    expect(audits('salesnav_member.unlinked')).toEqual([]);
  });

  it('unlink only when the flag is literally true ("true", 1 -> plain disconnect)', async () => {
    for (const v of ['true', 1, 'yes']) {
      mockTables.rpa_sessions = []; mockTables.salesnav_member_bindings = []; mockTables.audit_events = [];
      seed();
      const res = await call({ userId: OWNER, role: 'USER' }, { unlink: v }, ORG, { rpc: fakeRelease });
      expect(res.statusCode).toBe(200);
      expect(rpaBinding()).toBeDefined();
    }
    expect(rpcCalls).toEqual([]);
  });

  it('another user\'s EXTENSION binding of the member keeps the owner (in_use) and is never touched; no owner_released audit', async () => {
    seed();
    mockTables.salesnav_member_bindings.push({ organization_id: ORG, user_id: OTHER, transport: 'extension', member_id: M });
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true, owner: 'in_use' });
    expect(rpaBinding()).toBeUndefined();
    expect(mockTables.salesnav_member_bindings).toEqual([{ organization_id: ORG, user_id: OTHER, transport: 'extension', member_id: M }]);
    expect(mockTables.salesnav_member_owner).toEqual([ORG_OWNER()]);
    expect(audits('salesnav_member.unlinked')).toHaveLength(1);
    expect(audits('salesnav_member.owner_released')).toEqual([]);
  });

  it('a member who is NOT a Company Admin cannot unlink another user: 403, nothing removed; CONTROL: a Company Admin can', async () => {
    seed();
    const refused = await call({ userId: OTHER, role: 'USER' }, { unlink: true, userId: OWNER }, ORG, { rpc: fakeRelease });
    expect(refused.statusCode).toBe(403);
    expect(rpaBinding()).toBeDefined();
    expect(mockTables.salesnav_member_owner).toEqual([ORG_OWNER()]);
    expect(rpcCalls).toEqual([]);
    const ok = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { unlink: true, userId: OWNER }, ORG, { rpc: fakeRelease });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toMatchObject({ unlinked: true, owner: 'released' });
    expect(audits('salesnav_member.unlinked')[0]).toMatchObject({ actor_user_id: ADMIN, resource_id: OWNER });
  });

  it('cross-tenant: an unlink in company A never touches company B (B\'s owner row and bindings); the release is asked for A only', async () => {
    const MB = 'ACoAAAdiscMemberBBBB1';
    seed();
    mockTables.salesnav_member_owner.push(ORG_OWNER(ORG_B, MB));
    mockTables.salesnav_member_bindings.push({ organization_id: ORG_B, user_id: OWNER, transport: 'rpa', member_id: MB });
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(200);
    expect(mockTables.salesnav_member_owner).toEqual([ORG_OWNER(ORG_B, MB)]);
    expect(mockTables.salesnav_member_bindings).toEqual([{ organization_id: ORG_B, user_id: OWNER, transport: 'rpa', member_id: MB }]);
    expect(rpcCalls.filter((c) => c.fn === 'salesnav_release_member_owner')).toEqual([{ fn: 'salesnav_release_member_owner', p_member: M, p_org: ORG }]);
    // and the function itself refuses another company's row (the SQL check is pinned in the 090 replay)
    expect((await fakeRelease('salesnav_release_member_owner', { p_member: MB, p_org: ORG })).data).toBe('other_company');
    expect(mockTables.salesnav_member_owner).toEqual([ORG_OWNER(ORG_B, MB)]);
  });

  it('the release unavailable (090 not applied / error) -> 200 unlinked, owner:"unavailable", the owner row KEPT, no owner_released audit', async () => {
    seed();
    // G NB-3: every function missing (re-checked once each) and the grants table missing too (080 + 090 not applied)
    const sleeps: number[] = [];
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: async () => ({ data: null, error: { code: 'PGRST202' }, status: 404 }),
      table: noGrantsTable, sleep: async (ms: number) => { sleeps.push(ms); } });
    expect(sleeps).toEqual([750, 750]);                                          // the revoke and the release each re-checked once
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true, owner: 'unavailable' });
    expect(rpaBinding()).toBeUndefined();
    expect(mockTables.salesnav_member_owner).toEqual([ORG_OWNER()]);
    expect(audits('salesnav_member.owner_released')).toEqual([]);
  });

  it('the stored session NOT proven deleted -> 503 as before and NOTHING is unlinked (the binding and owner stay)', async () => {
    seed();
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, {
      rpc: fakeRelease, revoke: async () => ({ credentials_deleted: false, credentials_reason: 'read_back_mismatch' }) });
    expect(res.statusCode).toBe(503);
    expect(rpaBinding()).toBeDefined();
    expect(mockTables.salesnav_member_owner).toEqual([ORG_OWNER()]);
    expect(rpcCalls).toEqual([]);
  });

  it('the binding DELETE fails -> 503 UNLINK_NOT_DONE (the disconnect itself is reported done); no release, no unlink audit', async () => {
    seed();
    const failingDelete = (n: string) => {
      const q = mockFrom(n);
      if (n === 'salesnav_member_bindings') q.delete = () => { const c: any = { eq: () => c, select: () => c, then: (r: any) => Promise.resolve({ data: null, error: { code: '42501' }, status: 403 }).then(r) }; return c; };
      return q;
    };
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease, table: failingDelete });
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'UNLINK_NOT_DONE', live_revoke_requested: true, stored: 'revoked' });
    expect(rpaBinding()).toBeDefined();
    expect(rpcCalls.filter((c) => c.fn === 'salesnav_release_member_owner')).toEqual([]);
    expect(audits('salesnav_member.unlinked')).toEqual([]);
  });

  it('080 NB-1 (ii): the unlinked owner\'s unrevoked grants of THIS member are revoked + audited; other owners, members, companies and already-revoked rows untouched', async () => {
    seed();
    const G = (id: string, over: Row = {}) => ({ id, organization_id: ORG, member_id: M, grantee_user_id: OTHER, owner_user_id: OWNER,
      owner_consented_at: '2026-12-01T00:00:00Z', revoked_at: null, revoked_by: null, revoke_reason: null, ...over });
    mockTables.salesnav_account_usage_grants = [
      G('g-mine'),
      G('g-other-owner', { owner_user_id: ADMIN }),
      G('g-other-member', { member_id: 'ACoAAAdiscMemberZZZZ9' }),
      G('g-other-company', { organization_id: ORG_B }),
      G('g-already', { revoked_at: '2026-12-02T00:00:00Z', revoked_by: ADMIN, revoke_reason: 'admin' }),
    ];
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true, grants_revoked: 1 });
    const byId = (id: string) => mockTables.salesnav_account_usage_grants.find((g) => g.id === id)!;
    expect(byId('g-mine')).toMatchObject({ revoked_by: OWNER, revoke_reason: 'owner_unlinked' });
    expect(byId('g-mine').revoked_at).toEqual(expect.any(String));
    for (const id of ['g-other-owner', 'g-other-member', 'g-other-company']) expect(byId(id).revoked_at).toBeNull();
    expect(byId('g-already')).toMatchObject({ revoked_by: ADMIN, revoke_reason: 'admin' });
    expect(audits('salesnav_usage_grant.revoked')).toEqual([expect.objectContaining({
      metadata: expect.objectContaining({ member_id: M, owner_user_id: OWNER, count: 1, reason: 'owner_unlinked' }) })]);
  });

  it('080 delta (un-revoke impossible): unlink revokes grants ONLY via revoke_salesnav_usage_grants (org + member + owner, reason owner_unlinked) - never a direct UPDATE', async () => {
    seed();
    mockTables.salesnav_account_usage_grants = [{ id: 'g1', organization_id: ORG, member_id: M, grantee_user_id: OTHER, owner_user_id: OWNER,
      owner_consented_at: '2026-12-01T00:00:00Z', revoked_at: null, revoked_by: null, revoke_reason: null }];
    const grantWrites: string[] = [];
    const spyTable = (n: string) => {
      const q = mockFrom(n);
      if (n === 'salesnav_account_usage_grants') {
        const u = q.update; q.update = (...a: unknown[]) => { grantWrites.push('update'); return u(...a); };
        const i = q.insert; q.insert = (...a: unknown[]) => { grantWrites.push('insert'); return i(...a); };
      }
      return q;
    };
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease, table: spyTable });
    expect(res.statusCode).toBe(200);
    expect(grantWrites).toEqual([]);
    // G NB-4: the same call twice - before the binding DELETE and once more after it (idempotent)
    const revokeArgs = { fn: 'revoke_salesnav_usage_grants',
      p_organization_id: ORG, p_member_id: M, p_owner_user_id: OWNER, p_grant_id: null, p_actor: OWNER, p_reason: 'owner_unlinked' };
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toEqual([revokeArgs, revokeArgs]);
    expect(res.body).toMatchObject({ grants_revoked: 1 });
    expect(mockTables.salesnav_account_usage_grants[0]).toMatchObject({ revoked_by: OWNER, revoke_reason: 'owner_unlinked' });
  });

  it('080 NB-1 (ii): the grants write failing never undoes the unlink (usability already needs the live binding): grants_revoked "unavailable"', async () => {
    seed();
    const revokeFails = async (fn: string, args: Record<string, unknown>) =>
      (fn === 'revoke_salesnav_usage_grants' ? { data: null, error: { code: 'PGRST202' }, status: 404 } : fakeRelease(fn, args));
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: revokeFails, table: noGrantsTable, sleep: async () => undefined });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true, owner: 'released', grants_revoked: 'not_applied' });
    expect(rpaBinding()).toBeUndefined();
    expect(audits('salesnav_usage_grant.revoked')).toEqual([]);
  });

  const deleteAnswering = (answer: () => Promise<unknown>) => (n: string) => {
    const q = mockFrom(n);
    if (n === 'salesnav_member_bindings') q.delete = () => { const c: any = { eq: () => c, select: () => c, then: (r: any, j: any) => answer().then(r, j) }; return c; };
    return q;
  };

  it('G N-2: the unlink DELETE response is LOST -> 200 unlinked:"unknown", audited unlink_unknown; NO release, NOT "not done" (the revoke ran first - 080 NB-3)', async () => {
    seed();
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG,
      { rpc: fakeRelease, table: deleteAnswering(async () => { throw new Error('socket hang up'); }) });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ live_revoke_requested: true, unlinked: 'unknown' });
    expect(res.body.error).toBeUndefined();
    expect(audits('salesnav_member.unlink_unknown')).toHaveLength(1);
    expect(audits('salesnav_member.unlinked')).toEqual([]);
    expect(rpcCalls.filter((c) => c.fn === 'salesnav_release_member_owner')).toEqual([]);
  });

  it('G N-2: the DELETE removes 0 rows (the binding went meanwhile) -> unlinked:false, NO unlinked audit, no revoke/release', async () => {
    seed();
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG,
      { rpc: fakeRelease, table: deleteAnswering(async () => ({ data: [], error: null, status: 200 })) });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: false });
    expect(audits('salesnav_member.unlinked')).toEqual([]);
    expect(audits('salesnav_member.unlink_unknown')).toEqual([]);
    expect(rpcCalls.filter((c) => c.fn === 'salesnav_release_member_owner')).toEqual([]);
  });

  it('G N-1 (M3 pin): the owner release THROWS -> owner:"unknown" + audit owner_release_unknown (a throw is never "released" nor "kept")', async () => {
    seed();
    const releaseThrows = async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'salesnav_release_member_owner') { rpcCalls.push({ fn, ...args }); throw new Error('lost'); }
      return fakeRelease(fn, args);
    };
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: releaseThrows });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true, owner: 'unknown' });
    expect(audits('salesnav_member.owner_release_unknown')).toEqual([expect.objectContaining({
      metadata: expect.objectContaining({ member_id: M, organization_id: ORG, reason: 'unlink' }) })]);
    expect(audits('salesnav_member.owner_released')).toEqual([]);
  });

  it('080 NB-3 RED-FIRST: the consents are revoked BEFORE the binding is removed (revoke, then delete, then release)', async () => {
    seed();
    const order: string[] = [];
    const tracking = (n: string) => {
      const q = mockFrom(n);
      if (n === 'salesnav_member_bindings') { const d = q.delete; q.delete = (...a: unknown[]) => { order.push('delete_binding'); return d(...a); }; }
      return q;
    };
    const rpc = async (fn: string, args: Record<string, unknown>) => { order.push(fn); return fakeRelease(fn, args); };
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc, table: tracking });
    expect(res.statusCode).toBe(200);
    // G NB-4: and once more after the delete (a grant consented in between), before the release
    expect(order).toEqual(['revoke_salesnav_usage_grants', 'delete_binding', 'revoke_salesnav_usage_grants', 'salesnav_release_member_owner']);
  });

  it('G NB-2 (M5/M6 pin): the unlink\'s ONE binding DELETE carries EXACTLY (organization_id, user_id, transport rpa, member_id)', async () => {
    seed();
    const deletes: Array<{ table: string; filters: Array<[string, unknown]> }> = [];
    const spy = (n: string) => {
      const q = mockFrom(n);
      const d = q.delete;
      q.delete = (...a: unknown[]) => {
        const rec = { table: n, filters: [] as Array<[string, unknown]> };
        deletes.push(rec);
        const inner = d(...a);
        const e = inner.eq;
        inner.eq = (c: string, v: unknown) => { rec.filters.push([c, v]); return e(c, v); };
        for (const k of ['neq', 'in', 'is', 'gte', 'lt', 'gt', 'like', 'match', 'or']) {
          if (typeof inner[k] === 'function') { const f = inner[k]; inner[k] = (...x: unknown[]) => { rec.filters.push([`${k}:${String(x[0])}`, x[1]]); return f(...x); }; }
        }
        return inner;
      };
      return q;
    };
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease, table: spy });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true });                          // the scenario: the DELETE ran and removed the row
    expect(deletes.map((d) => d.table)).toEqual(['salesnav_member_bindings']);
    expect(deletes[0].filters).toHaveLength(4);
    expect(Object.fromEntries(deletes[0].filters)).toEqual({ organization_id: ORG, user_id: OWNER, transport: 'rpa', member_id: M });
  });

  it('080 NB-3 RED-FIRST: the revoke answer is LOST -> 503 UNLINK_NOT_DONE, the binding KEPT, audited revoke_unknown, no release', async () => {
    seed();
    const revokeLost = async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'revoke_salesnav_usage_grants') { rpcCalls.push({ fn, ...args }); throw new Error('lost'); }
      return fakeRelease(fn, args);
    };
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: revokeLost });
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'UNLINK_NOT_DONE', grants_revoked: 'unknown', live_revoke_requested: true });
    expect(rpaBinding()).toBeDefined();
    expect(audits('salesnav_usage_grant.revoke_unknown')).toHaveLength(1);
    expect(audits('salesnav_member.unlinked')).toEqual([]);
    expect(rpcCalls.filter((c) => c.fn === 'salesnav_release_member_owner')).toEqual([]);
  });

  it('080 NB-3 RED-FIRST: the revoke REFUSED (080 applied, e.g. 42501) -> 503 UNLINK_NOT_DONE, the binding KEPT, logged; CONTROL: function MISSING (080 absent) -> proceeds, not_applied', async () => {
    seed();
    const warn = jest.spyOn(console, 'warn');
    const refused = async (fn: string, args: Record<string, unknown>) =>
      (fn === 'revoke_salesnav_usage_grants' ? { data: null, error: { code: '42501' }, status: 403 } : fakeRelease(fn, args));
    const r1 = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: refused });
    expect(r1.statusCode).toBe(503);
    expect(r1.body).toMatchObject({ error: 'UNLINK_NOT_DONE', grants_revoked: 'refused' });
    expect(rpaBinding()).toBeDefined();
    expect(warn).toHaveBeenCalledWith('[salesnav] unlink: usage-grant revoke refused - binding kept', expect.objectContaining({ member_id: M }));
    const missing = async (fn: string, args: Record<string, unknown>) =>
      (fn === 'revoke_salesnav_usage_grants' ? { data: null, error: { code: 'PGRST202' }, status: 404 } : fakeRelease(fn, args));
    const r2 = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: missing, table: noGrantsTable, sleep: async () => undefined });
    expect(r2.statusCode).toBe(200);
    expect(r2.body).toMatchObject({ unlinked: true, grants_revoked: 'not_applied' });
    expect(rpaBinding()).toBeUndefined();
  });

  // G NB-3 (round 2): a "function not found" may be a STALE PostgREST schema cache while 080 IS applied. It is re-checked
  // once after QUOTA_FUNCTION_RECHECK_MS; "not applied" is believed only when the retry is STILL missing AND the grants
  // TABLE is missing too (PGRST205 / 42P01). Anything else keeps the binding (503 UNLINK_NOT_DONE).
  const missingAnswer = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 };
  const grantsTable = (answer: (() => Promise<unknown>) | null, reads: string[] = []) => (n: string) => {
    if (n !== 'salesnav_account_usage_grants') return mockFrom(n);
    reads.push(n);
    if (!answer) return mockFrom(n);
    const c: any = { select: () => c, eq: () => c, limit: () => c, then: (r: any, j: any) => answer().then(r, j) };
    return c;
  };
  const tableMissing = (code: 'PGRST205' | '42P01') => async () => ({ data: null, error: { code, message: 'relation does not exist' }, status: 404 });
  const revokeAnswers = (answers: Array<() => Promise<unknown>>) => {
    let i = 0;
    return async (fn: string, args: Record<string, unknown>) => {
      if (fn !== 'revoke_salesnav_usage_grants') return fakeRelease(fn, args);
      rpcCalls.push({ fn, ...args });
      const a = answers[Math.min(i, answers.length - 1)]; i += 1;
      return a();
    };
  };
  const G1 = () => ({ id: 'g1', organization_id: ORG, member_id: M, grantee_user_id: OTHER, owner_user_id: OWNER,
    owner_consented_at: '2026-12-01T00:00:00Z', revoked_at: null, revoked_by: null, revoke_reason: null });

  it('G NB-3 RED-FIRST: a STALE schema cache (missing, then found on the retry) -> the grant IS revoked, then the binding deleted', async () => {
    seed();
    mockTables.salesnav_account_usage_grants = [G1()];
    const sleeps: number[] = [];
    const rpc = revokeAnswers([async () => missingAnswer, async () => fakeRelease('revoke_salesnav_usage_grants', {
      p_organization_id: ORG, p_member_id: M, p_owner_user_id: OWNER, p_grant_id: null, p_actor: OWNER, p_reason: 'owner_unlinked' })]);
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc, sleep: async (ms: number) => { sleeps.push(ms); } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true, grants_revoked: 1 });
    expect(sleeps).toEqual([750]);                                              // QUOTA_FUNCTION_RECHECK_MS, once
    expect(mockTables.salesnav_account_usage_grants[0]).toMatchObject({ revoke_reason: 'owner_unlinked' });
    expect(mockTables.salesnav_account_usage_grants[0].revoked_at).toEqual(expect.any(String));
    expect(rpaBinding()).toBeUndefined();
  });

  it('G NB-3 RED-FIRST: missing TWICE but the grants TABLE exists (a read answers) -> 503 UNLINK_NOT_DONE, the binding KEPT, no release', async () => {
    seed();
    const reads: string[] = [];
    const sleeps: number[] = [];
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, {
      rpc: revokeAnswers([async () => missingAnswer]), table: grantsTable(null, reads), sleep: async (ms: number) => { sleeps.push(ms); } });
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toHaveLength(2);   // the scenario: missing, retried, missing
    expect(reads).toEqual(['salesnav_account_usage_grants']);                                 // and the table read ANSWERED (exists)
    expect(sleeps).toEqual([750]);
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'UNLINK_NOT_DONE', grants_revoked: 'unavailable', live_revoke_requested: true });
    expect(rpaBinding()).toBeDefined();
    expect(mockTables.salesnav_member_owner).toEqual([ORG_OWNER()]);
    expect(rpcCalls.filter((c) => c.fn === 'salesnav_release_member_owner')).toEqual([]);
    expect(audits('salesnav_member.unlinked')).toEqual([]);
  });

  it('G NB-3 CONTROL: missing twice AND the grants table missing (PGRST205 / 42P01) -> not_applied, the unlink proceeds', async () => {
    for (const code of ['PGRST205', '42P01'] as const) {
      mockTables.rpa_sessions = []; mockTables.salesnav_member_bindings = []; mockTables.audit_events = []; rpcCalls.length = 0;
      mockTables.salesnav_member_owner = [ORG_OWNER()];
      seed();
      const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, {
        rpc: revokeAnswers([async () => missingAnswer]), table: grantsTable(tableMissing(code)), sleep: async () => undefined });
      expect([code, res.statusCode]).toEqual([code, 200]);
      expect(res.body).toMatchObject({ unlinked: true, grants_revoked: 'not_applied', owner: 'released' });
      expect(rpaBinding()).toBeUndefined();
      expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toHaveLength(2);
    }
  });

  it('G NB-3 RED-FIRST: missing twice and the grants-table read ERRORS otherwise (refused / lost / throw) -> 503, the binding KEPT', async () => {
    const answers: Array<[string, () => Promise<unknown>]> = [
      ['timeout 57014', async () => ({ data: null, error: { code: '57014' }, status: 500 })],
      ['permission 42501', async () => ({ data: null, error: { code: '42501' }, status: 403 })],
      ['missing code but status 0', async () => ({ data: null, error: { code: 'PGRST205' }, status: 0 })],
      ['thrown', async () => { throw new Error('socket hang up'); }],
      ['non-array answer', async () => ({ data: null, error: null, status: 200 })],
    ];
    for (const [name, a] of answers) {
      mockTables.rpa_sessions = []; mockTables.salesnav_member_bindings = []; mockTables.audit_events = []; rpcCalls.length = 0;
      seed();
      const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, {
        rpc: revokeAnswers([async () => missingAnswer]), table: grantsTable(a), sleep: async () => undefined });
      expect([name, res.statusCode, res.body.error]).toEqual([name, 503, 'UNLINK_NOT_DONE']);
      expect([name, !!rpaBinding()]).toEqual([name, true]);
    }
  });

  it('G round-2 N-3 (NB3a pin): a REFUSED revoke (42501, not "missing") makes EXACTLY ONE call and no sleep; CONTROL: PGRST202 makes exactly two, one sleep', async () => {
    seed();
    const sleeps: number[] = [];
    const r1 = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, {
      rpc: revokeAnswers([async () => ({ data: null, error: { code: '42501' }, status: 403 })]), sleep: async (ms: number) => { sleeps.push(ms); } });
    expect(r1.statusCode).toBe(503);                                             // the scenario: refused, binding kept
    expect(rpaBinding()).toBeDefined();
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toHaveLength(1);
    expect(sleeps).toEqual([]);
    rpcCalls.length = 0;
    const r2 = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, {
      rpc: revokeAnswers([async () => missingAnswer]), sleep: async (ms: number) => { sleeps.push(ms); } });
    expect(r2.statusCode).toBe(503);
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toHaveLength(2);
    expect(sleeps).toEqual([750]);
  });

  it('G NB-3: missing, then the retry REFUSED (42501) -> 503 refused, kept; missing, then the retry LOST -> 503 unknown + audited revoke_unknown, kept', async () => {
    seed();
    const r1 = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, {
      rpc: revokeAnswers([async () => missingAnswer, async () => ({ data: null, error: { code: '42501' }, status: 403 })]), sleep: async () => undefined });
    expect(r1.statusCode).toBe(503);
    expect(r1.body).toMatchObject({ error: 'UNLINK_NOT_DONE', grants_revoked: 'refused' });
    expect(rpaBinding()).toBeDefined();
    const r2 = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, {
      rpc: revokeAnswers([async () => missingAnswer, async () => { throw new Error('lost'); }]), sleep: async () => undefined });
    expect(r2.statusCode).toBe(503);
    expect(r2.body).toMatchObject({ error: 'UNLINK_NOT_DONE', grants_revoked: 'unknown' });
    expect(audits('salesnav_usage_grant.revoke_unknown')).toHaveLength(1);
    expect(rpaBinding()).toBeDefined();
  });

  // G NB-4: a grant consented in the window between the first revoke and the binding DELETE is revoked by a second,
  // idempotent revoke after a SUCCESSFUL delete. Its failure never undoes the unlink (the binding is already gone).
  const deleteHook = (before: () => void) => (n: string) => {
    const q = mockFrom(n);
    if (n === 'salesnav_member_bindings') { const d = q.delete; q.delete = (...a: unknown[]) => { before(); return d(...a); }; }
    return q;
  };
  it('G NB-4 RED-FIRST: a grant consented between the first revoke and the DELETE is ALSO revoked (second revoke after the delete); CONTROL: without it, 0', async () => {
    seed();
    mockTables.salesnav_account_usage_grants = [];
    let injected = false;
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease, table: deleteHook(() => {
      mockTables.salesnav_account_usage_grants.push(G1()); injected = true; }) });
    expect(injected).toBe(true);                                                 // the scenario: the window grant exists before the delete
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true, grants_revoked: 1 });
    expect(mockTables.salesnav_account_usage_grants[0]).toMatchObject({ revoked_by: OWNER, revoke_reason: 'owner_unlinked' });
    expect(mockTables.salesnav_account_usage_grants[0].revoked_at).toEqual(expect.any(String));
    expect(audits('salesnav_usage_grant.revoked')).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ count: 1, owner_user_id: OWNER }) })]);
    // CONTROL: no window grant -> both revokes count 0, nothing audited as revoked
    mockTables.rpa_sessions = []; mockTables.salesnav_member_bindings = []; mockTables.audit_events = []; rpcCalls.length = 0;
    mockTables.salesnav_member_owner = [ORG_OWNER()]; mockTables.salesnav_account_usage_grants = [];
    seed();
    const ctl = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(ctl.body).toMatchObject({ unlinked: true, grants_revoked: 0 });
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toHaveLength(2);
    expect(audits('salesnav_usage_grant.revoked')).toEqual([]);
  });

  it('G NB-4: the second revoke REFUSED -> logged, the unlink stands (200, binding gone, released); LOST -> audited revoke_unknown, the unlink stands', async () => {
    const second = (answer: () => Promise<unknown>) => { let n = 0;
      return async (fn: string, args: Record<string, unknown>) => {
        if (fn === 'revoke_salesnav_usage_grants') { n += 1; if (n === 2) { rpcCalls.push({ fn, second: true }); return answer(); } }
        return fakeRelease(fn, args);
      }; };
    const warn = jest.spyOn(console, 'warn');
    seed();
    const r1 = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: second(async () => ({ data: null, error: { code: '42501' }, status: 403 })) });
    expect(rpcCalls.filter((c) => c.second)).toHaveLength(1);                   // the scenario: the second revoke ran
    expect(r1.statusCode).toBe(200);
    expect(r1.body).toMatchObject({ unlinked: true, owner: 'released', grants_revoked: 0, grants_recheck: 'refused' });
    expect(rpaBinding()).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[salesnav] unlink: post-delete usage-grant revoke refused', expect.objectContaining({ member_id: M }));
    expect(audits('salesnav_usage_grant.revoke_unknown')).toEqual([]);
    mockTables.rpa_sessions = []; mockTables.salesnav_member_bindings = []; mockTables.audit_events = []; rpcCalls.length = 0;
    mockTables.salesnav_member_owner = [ORG_OWNER()];
    seed();
    const r2 = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: second(async () => { throw new Error('lost'); }) });
    expect(rpcCalls.filter((c) => c.second)).toHaveLength(1);
    expect(r2.statusCode).toBe(200);
    expect(r2.body).toMatchObject({ unlinked: true, owner: 'released', grants_revoked: 0, grants_recheck: 'unknown' });
    expect(rpaBinding()).toBeUndefined();
    expect(audits('salesnav_usage_grant.revoke_unknown')).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ member_id: M, owner_user_id: OWNER, phase: 'after_unlink' }) })]);
  });

  it('G NB-4: no second revoke when nothing was removed, when the DELETE answer is lost, or when the consents rest on another binding', async () => {
    seed();
    await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG,
      { rpc: fakeRelease, table: deleteAnswering(async () => ({ data: [], error: null, status: 200 })) });
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toHaveLength(1);
    rpcCalls.length = 0;
    await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG,
      { rpc: fakeRelease, table: deleteAnswering(async () => { throw new Error('socket hang up'); }) });
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toHaveLength(1);
    rpcCalls.length = 0;
    mockTables.salesnav_member_bindings.push({ organization_id: ORG, user_id: OWNER, transport: 'extension', member_id: M });
    const kept = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(kept.body).toMatchObject({ unlinked: true, grants_revoked: 'kept_other_binding' });
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toEqual([]);
  });

  it('080 NB-3: the target keeps its EXTENSION binding of the member -> its consents are NOT revoked (kept_other_binding); the rpa binding is removed; the owner stays (in_use)', async () => {
    seed();
    mockTables.salesnav_member_bindings.push({ organization_id: ORG, user_id: OWNER, transport: 'extension', member_id: M });
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: true, grants_revoked: 'kept_other_binding', owner: 'in_use' });
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toEqual([]);
    expect(rpaBinding()).toBeUndefined();
    expect(mockTables.salesnav_member_bindings).toEqual([{ organization_id: ORG, user_id: OWNER, transport: 'extension', member_id: M }]);
  });

  it('080 NB-3: ANOTHER user\'s extension binding of the member does not stop the target\'s consents being revoked (only the TARGET\'s other bindings count)', async () => {
    seed();
    mockTables.salesnav_member_bindings.push({ organization_id: ORG, user_id: OTHER, transport: 'extension', member_id: M });
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(200);
    expect(rpcCalls.filter((c) => c.fn === 'revoke_salesnav_usage_grants')).toHaveLength(2);   // before + after the delete (G NB-4)
  });

  it('080 NB-3: the other-binding read FAILS -> 503 STORE_UNREADABLE, nothing revoked, nothing removed', async () => {
    seed();
    const failingRead = (n: string) => {
      const q = mockFrom(n);
      if (n === 'salesnav_member_bindings') q.neq = () => { const c: any = { limit: async () => ({ data: null, error: { code: '57014' }, status: 500 }) }; return c; };
      return q;
    };
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease, table: failingRead });
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'STORE_UNREADABLE' });
    expect(rpaBinding()).toBeDefined();
    expect(rpcCalls).toEqual([]);
  });

  it('G N-6 (M4 pin): a NON-admin naming another user who holds a binding but NO session rows -> 403 at the role guard; nothing signalled, nothing removed', async () => {
    mockTables.salesnav_member_bindings.push({ organization_id: ORG, user_id: OWNER, transport: 'rpa', member_id: M });
    expect(mockTables.rpa_sessions).toEqual([]);                                // the scenario: no session row the later check could catch
    const res = await call({ userId: OTHER, role: 'USER' }, { userId: OWNER, unlink: true }, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(403);
    expect(rpaBinding()).toBeDefined();
    expect(audits()).toEqual([]);
    expect(rpcCalls).toEqual([]);
    // CONTROL: a Company Admin naming the same user proceeds and unlinks
    const ok = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { userId: OWNER, unlink: true }, ORG, { rpc: fakeRelease });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toMatchObject({ unlinked: true });
  });

  it('no server-login binding to unlink -> 200 unlinked:false, no release asked', async () => {
    const res = await call({ userId: OWNER, role: 'USER' }, { unlink: true }, ORG, { rpc: fakeRelease });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ unlinked: false });
    expect(rpcCalls).toEqual([]);
  });
});
