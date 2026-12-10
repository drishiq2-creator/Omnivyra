/**
 * Permanent pins for guards of the server-browser sign-in that a mutation would otherwise survive (G-SEC review of
 * 8a0025835, N1 / N2 / N4 / N5). Each has a failing control: remove the guard and the named test turns red.
 *   N1a  the `ended` check right before the save (a close during storageState() saves nothing)
 *   N1b  isActiveCompanyAdmin maps TENANT_LOOKUP_ERROR -> 'unreadable' (the REAL mapping; the guard module is mocked)
 *   N2   an after-save undo whose wipe is NOT proven finishes 'revoke_not_proven' (state + audit), never 'revoked'
 *   N4   a slow admin read times out -> unreadable -> the re-check closes
 *   N5   while the viewer's buffer is full only the latest frame is kept and it is sent once the buffer drains
 * No browser (secureBrowserDouble), no network beyond loopback, no LinkedIn.
 */
const mockTenant: { result: unknown; throws: boolean } = { result: null, throws: false };
jest.mock('../../security/TenantGuard', () => ({
  assertTenantAccess: jest.fn(async () => { if (mockTenant.throws) throw new Error('x'); return mockTenant.result; }),
  requireTenantAccess: jest.fn(),
}));

import { isActiveCompanyAdmin, stillAllowedFor, withAdminTimeout } from '../../workers/remoteLoginWiring';
import { createRemoteLoginRegistry, startRemoteLogin } from '../../services/browserSecurity/remoteLoginSession';
import { createRemoteLoginGateway, REMOTE_LOGIN_WS_PATH, REMOTE_LOGIN_WS_PROTOCOL } from '../../workers/remoteLoginGateway';
import { secureBrowserDouble } from '../helpers/secureBrowserDouble';

const ORG = 'org-pin'; const USER = 'user-pin';
const M = 'ACoAAApinGuards000001';
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
let spies: jest.SpyInstance[] = [];
beforeEach(() => { spies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined)); mockTenant.throws = false; });
afterEach(() => spies.forEach((s) => s.mockRestore()));

function double(storageState: () => unknown) {
  let url = 'about:blank';
  const page = { url: () => url, goto: async (u: string) => { url = u; },
    content: async () => (url.endsWith('/sales/home') ? `<html><body>${meCode(`urn:li:fsd_profile:${M}`)}</body></html>` : '<html></html>') };
  const d = secureBrowserDouble(page, { storageState,
    cdpMethods: { 'Page.startScreencast': () => ({}), 'Page.stopScreencast': () => ({}), 'Page.screencastFrameAck': () => ({}) } });
  return { d, finish: () => { url = 'https://www.linkedin.com/feed/'; } };
}

describe('N1a: the `ended` check right before the save', () => {
  it('a close that lands while the storage state is being read -> nothing is saved; CONTROL: without a close it saves', async () => {
    let releaseState!: () => void;
    const held = new Promise<void>((r) => { releaseState = r; });
    const { d, finish } = double(async () => { await held; return { cookies: [{ name: 'li_at', value: 'v', domain: '.linkedin.com' }], origins: [] }; });
    const save = jest.fn(async () => ({ keyId: 'k' }));
    const r = await startRemoteLogin({ organizationId: ORG, userId: USER, loginSessionId: 'ls-a', onFrame: () => undefined,
      hooks: { beforeSave: async () => ({ ok: true }) }, pollMs: 5, deps: { launch: async () => d.browser as never, save } }, createRemoteLoginRegistry(2));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    finish();
    await new Promise((res) => setTimeout(res, 80));                         // verifying -> waiting on storageState()
    await r.handle.close('revoked');
    releaseState();
    expect(await r.handle.done).toEqual({ code: 'revoked', memberId: null });
    await new Promise((res) => setTimeout(res, 20));
    expect(save).not.toHaveBeenCalled();
    // CONTROL
    const c = double(() => ({ cookies: [], origins: [] }));
    const save2 = jest.fn(async () => ({ keyId: 'k' }));
    const r2 = await startRemoteLogin({ organizationId: ORG, userId: 'user-2', loginSessionId: 'ls-b', onFrame: () => undefined,
      hooks: { beforeSave: async () => ({ ok: true }) }, pollMs: 5, deps: { launch: async () => c.d.browser as never, save: save2 } }, createRemoteLoginRegistry(2));
    if (!r2.ok) throw new Error(String((r2 as { code?: unknown }).code));
    c.finish();
    expect(await r2.handle.done).toEqual({ code: 'saved', memberId: M });
    expect(save2).toHaveBeenCalledTimes(1);
  });
});

describe('N1b: isActiveCompanyAdmin - the REAL mapping of the tenant guard answers', () => {
  it.each([
    [{ ok: false, reason: 'TENANT_LOOKUP_ERROR' }, 'unreadable'],
    [{ ok: false, reason: 'NOT_A_MEMBER' }, false],
    [{ ok: true, access: { bypass: false, role: 'CONTENT_PUBLISHER' } }, false],
    [{ ok: true, access: { bypass: true, role: 'COMPANY_ADMIN' } }, false],
    [{ ok: true, access: { bypass: false, role: 'COMPANY_ADMIN' } }, true],
  ])('%j -> %p', async (result, want) => {
    mockTenant.result = result;
    expect(await isActiveCompanyAdmin(ORG, USER)).toBe(want);
  });
  it('a throwing guard -> unreadable', async () => {
    mockTenant.throws = true;
    expect(await isActiveCompanyAdmin(ORG, USER)).toBe('unreadable');
  });
  it('through the re-check: TENANT_LOOKUP_ERROR closes; CONTROL: an active admin stays', async () => {
    const quiet = () => { const q: any = {}; for (const m of ['select', 'eq', 'is', 'gte', 'order']) q[m] = () => q; q.limit = async () => ({ data: [], error: null }); return q; };
    const p = { organization_id: ORG, user_id: USER, login_session_id: 'l', issued_at: Date.now() } as never;
    const gate = async () => ({ allowed: true, reason: 'cleared' }) as never;
    mockTenant.result = { ok: false, reason: 'TENANT_LOOKUP_ERROR' };
    expect(await stillAllowedFor(p, { gate, table: quiet })).toBe(false);
    mockTenant.result = { ok: true, access: { bypass: false, role: 'COMPANY_ADMIN' } };
    expect(await stillAllowedFor(p, { gate, table: quiet })).toBe(true);
  });
});

describe('N4: the admin read is bounded', () => {
  it('a read slower than the timeout -> unreadable (closes); CONTROL: a fast read answers', async () => {
    const slow = withAdminTimeout(() => new Promise(() => undefined), 30);
    const t0 = Date.now();
    expect(await slow(ORG, USER)).toBe('unreadable');
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(await withAdminTimeout(async () => true, 30)(ORG, USER)).toBe(true);
  });
});

describe('N2: an after-save undo whose wipe is not proven', () => {
  it('finishes revoke_not_proven - the state and the audit say so, never a clean "revoked"', async () => {
    const { d, finish } = double(() => ({ cookies: [], origins: [] }));
    const states: Array<[string, string | undefined]> = [];
    const audit = jest.fn();
    const r = await startRemoteLogin({ organizationId: ORG, userId: USER, loginSessionId: 'ls-n2', onFrame: () => undefined,
      onState: (s, c) => states.push([s, c]),
      hooks: { beforeSave: async () => ({ ok: true }), afterSave: async () => ({ ok: false, code: 'revoke_not_proven' }), audit },
      pollMs: 5, deps: { launch: async () => d.browser as never, save: async () => ({ keyId: 'k' }) } }, createRemoteLoginRegistry(2));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    finish();
    expect(await r.handle.done).toEqual({ code: 'revoke_not_proven', memberId: M, detail: 'revoke_not_proven' });
    expect(states).toContainEqual(['failed', 'revoke_not_proven']);
    expect(audit.mock.calls.map((c) => c[0])).toContainEqual({ action: 'failed', code: 'revoke_not_proven', memberId: M });
  });
});

describe('N5: the latest frame is sent once a stalled viewer drains', () => {
  it('frames dropped while buffered > 4 MB; the LAST one is sent after the buffer drains', async () => {
    let onFrame: ((f: { data: string; width: number; height: number }) => void) | null = null;
    const start = jest.fn(async (i: any) => { onFrame = i.onFrame; return { ok: true, handle: { loginSessionId: i.loginSessionId, input: async () => 'accepted', close: async () => undefined, done: new Promise(() => undefined) } }; });
    const fakeWs = { bufferedAmount: 64 * 1024 * 1024, send: jest.fn(), on: jest.fn(), close: jest.fn() };
    const gw = createRemoteLoginGateway({
      env: { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS: 'https://a.example' },
      start: start as never, log: () => undefined,
      consumeToken: () => ({ ok: true, payload: { kind: 'remote_login', organization_id: 'o', user_id: 'u', login_session_id: 'l', platform: 'linkedin', purpose: 'salesnav_read', nonce: 'n', issued_at: 0, expires_at: 1 } as never }),
      wsServer: { handleUpgrade: (_q, _s, _h, cb) => cb(fakeWs) },
    });
    gw.onUpgrade({ url: REMOTE_LOGIN_WS_PATH, headers: { origin: 'https://a.example', 'sec-websocket-protocol': `${REMOTE_LOGIN_WS_PROTOCOL}, ${'A'.repeat(20)}.${'B'.repeat(20)}` }, socket: { remoteAddress: '1.2.3.4' } } as never,
      { write: jest.fn(), destroy: jest.fn(), once: jest.fn(), removeListener: jest.fn() } as never, Buffer.alloc(0));
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 5; i += 1) onFrame!({ data: Buffer.from(`frame-${i}`).toString('base64'), width: 1, height: 1 });
    expect(fakeWs.send.mock.calls.filter((c) => Buffer.isBuffer(c[0]))).toHaveLength(0);       // all held back
    fakeWs.bufferedAmount = 0;                                                                   // the viewer drained
    await new Promise((r) => setTimeout(r, 450));
    const sent = fakeWs.send.mock.calls.filter((c) => Buffer.isBuffer(c[0])).map((c) => (c[0] as Buffer).toString());
    expect(sent).toEqual(['frame-4']);                                                           // only the latest
  });
});
