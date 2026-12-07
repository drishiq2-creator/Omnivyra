/**
 * PERMANENT security pins for the Sales Navigator server-browser sign-in, adopted from the independent G-SEC review of
 * cafeb12f4 (probe file gsec-cafeb12f4-zzGSecProbes.test.ts, P5 adapted to the full writer-set pin). Each pin states the
 * SAFE expectation and has a passing control; a red pin is a security regression. Starts real LOOPBACK http servers
 * (127.0.0.1, ephemeral ports) - every one is closed in afterAll. No external network, no browser, no LinkedIn.
 */
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const WebSocket = require('ws');
import { createRemoteLoginGateway, REMOTE_LOGIN_WS_PATH, REMOTE_LOGIN_WS_PROTOCOL } from '../../workers/remoteLoginGateway';
import { __resetConsumedRemoteLoginTokensForTests, issueRemoteLoginToken } from '../../services/rpaWorker/rpaAuthTokens';
import { createRemoteLoginRegistry, validateLoginInput } from '../../services/browserSecurity/remoteLoginSession';
import { stillAllowedFor, hooksForToken } from '../../workers/remoteLoginWiring';
import { isAllowedNavigation } from '../../services/browserSecurity/navigationPolicy';

const ORIGIN = 'https://app.omnivyra.example';
const ON_ENV = { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS: ORIGIN };
beforeAll(() => { process.env.RPA_AUTH_SECRET = 'synthetic-test-secret-gsec-'.padEnd(48, 'x'); });
beforeEach(() => __resetConsumedRemoteLoginTokensForTests());
let spies: jest.SpyInstance[] = [];
beforeEach(() => { spies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined)); });
afterEach(() => spies.forEach((s) => s.mockRestore()));

const openServers: http.Server[] = [];
afterAll(async () => {
  for (const s of openServers) {
    try { (s as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); } catch { /* closed */ }
    await new Promise<void>((r) => s.close(() => r()));
  }
});

const mint = (ls: string) => issueRemoteLoginToken({ organization_id: 'org-g', user_id: 'user-g', login_session_id: ls }).token;

function stubStart() {
  return jest.fn(async (i: any) => ({ ok: true, handle: {
    loginSessionId: i.loginSessionId, input: async () => 'accepted', close: async () => undefined, done: new Promise(() => undefined),
  } }));
}

describe('G-SEC P1: an aborted ws handshake leaks the gateway slot (user + IP locked out until restart)', () => {
  async function serve() {
    const gw = createRemoteLoginGateway({ env: ON_ENV, start: stubStart() as never, registry: createRemoteLoginRegistry(5), log: () => undefined });
    const server = http.createServer((_q, r) => { r.writeHead(404); r.end(); });
    openServers.push(server);
    server.on('upgrade', gw.onUpgrade);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return { gw, server, port: (server.address() as AddressInfo).port };
  }
  function rawUpgrade(port: number, token: string, key: string): Promise<string> {
    return new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write(`GET ${REMOTE_LOGIN_WS_PATH} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: ${ORIGIN}\r\n`
          + `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Protocol: ${REMOTE_LOGIN_WS_PROTOCOL}, ${token}\r\n\r\n`);
      });
      let buf = '';
      s.on('data', (d) => { buf += d.toString(); });
      s.on('close', () => resolve(buf.split('\r\n')[0]));
      s.on('error', () => resolve(buf.split('\r\n')[0]));
      setTimeout(() => { s.destroy(); }, 500);
    });
  }
  it('CONTROL: a valid key upgrades (101)', async () => {
    const { server, port } = await serve();
    const line = await rawUpgrade(port, mint('ls-ok'), 'dGhlIHNhbXBsZSBub25jZQ==');
    expect(line).toMatch(/101/);
  });
  it('PROBE: a malformed Sec-WebSocket-Key (ws answers 400) must not leave the session reserved', async () => {
    const { gw, server, port } = await serve();
    const line = await rawUpgrade(port, mint('ls-bad'), 'not-a-valid-key');
    expect(line).toMatch(/400/);
    expect(gw.openCount()).toBe(0);                       // SAFE expectation
  });
});

describe('G-SEC P2: frame backpressure (a viewer that stops reading)', () => {
  it('PROBE: frames are not queued without bound when the socket buffer is already large', async () => {
    let onFrame: ((f: { data: string; width: number; height: number }) => void) | null = null;
    const start = jest.fn(async (i: any) => { onFrame = i.onFrame; return { ok: true, handle: { loginSessionId: i.loginSessionId, input: async () => 'accepted', close: async () => undefined, done: new Promise(() => undefined) } }; });
    const fakeWs = { bufferedAmount: 512 * 1024 * 1024, send: jest.fn(), on: jest.fn(), close: jest.fn() };
    const gw = createRemoteLoginGateway({
      env: ON_ENV, start: start as never, log: () => undefined,
      consumeToken: () => ({ ok: true, payload: { kind: 'remote_login', organization_id: 'o', user_id: 'u', login_session_id: 'l', platform: 'linkedin', purpose: 'salesnav_read', nonce: 'n', issued_at: 0, expires_at: 1 } as any }),
      wsServer: { handleUpgrade: (_q, _s, _h, cb) => cb(fakeWs) },
    });
    const req: any = { url: REMOTE_LOGIN_WS_PATH, headers: { origin: ORIGIN, 'sec-websocket-protocol': `${REMOTE_LOGIN_WS_PROTOCOL}, ${'A'.repeat(20)}.${'B'.repeat(20)}` }, socket: { remoteAddress: '1.2.3.4' } };
    gw.onUpgrade(req, { write: jest.fn(), destroy: jest.fn() } as any, Buffer.alloc(0));
    await new Promise((r) => setTimeout(r, 10));
    expect(onFrame).not.toBeNull();
    for (let i = 0; i < 50; i++) onFrame!({ data: Buffer.alloc(100_000).toString('base64'), width: 1, height: 1 });
    const binarySends = fakeWs.send.mock.calls.filter((c) => Buffer.isBuffer(c[0])).length;
    expect(binarySends).toBeLessThan(50);                 // SAFE expectation: drop frames while bufferedAmount is high
  });
});

describe('G-SEC P3: the 15 s re-check never re-reads membership or the Company Admin role', () => {
  const p: any = { organization_id: 'org-g', user_id: 'user-removed', login_session_id: 'l', issued_at: Date.now(), expires_at: Date.now() + 60_000 };
  // a table where EVERY read answers "no rows": no revoke requested, AND no membership / no role row for this user
  const empty = () => { const q: any = {}; for (const m of ['select', 'eq', 'gte', 'in', 'limit', 'order']) q[m] = () => q; q.maybeSingle = async () => ({ data: null, error: null }); q.single = async () => ({ data: null, error: null }); q.then = (res: any) => res({ data: [], error: null }); return q; };
  it('CONTROL: a revoke row closes it', async () => {
    const withRevoke = () => { const q: any = {}; for (const m of ['select', 'eq', 'gte', 'limit']) q[m] = () => q; q.then = (res: any) => res({ data: [{ metadata: { organization_id: 'org-g' } }], error: null }); return q; };
    expect(await stillAllowedFor(p, { gate: async () => ({ allowed: true, reason: 'cleared' }) as any, table: withRevoke })).toBe(false);
  });
  it('PROBE: a user who is no longer a member / no longer a Company Admin is NOT still allowed', async () => {
    expect(await stillAllowedFor(p, { gate: async () => ({ allowed: true, reason: 'cleared' }) as any, table: empty })).toBe(false);
  });
});

describe('G-SEC P4: a disconnect landing between beforeSave and the save', () => {
  it('PROBE: afterSave re-reads the revoke signal (a revoke during the save window must not leave a live, bound session)', async () => {
    const p: any = { organization_id: 'org-g', user_id: 'user-g', login_session_id: 'l', issued_at: Date.now(), expires_at: Date.now() + 60_000 };
    const reads: string[] = [];
    const table = (name: string) => { reads.push(name); const q: any = {}; for (const m of ['select', 'eq', 'gte', 'limit', 'in', 'order', 'upsert', 'insert', 'update']) q[m] = () => q; q.maybeSingle = async () => ({ data: null, error: null }); q.then = (res: any) => res({ data: [], error: null }); return q; };
    const hooks = hooksForToken(p, { table } as any);
    reads.length = 0;
    try { await hooks.afterSave!('ACoAAAgsecProbe00001'); } catch { /* binding store stub */ }
    expect(reads).toContain('audit_events');             // SAFE expectation
  });
});

describe('G-SEC P5: the "only remoteLoginSession seals salesnav_read" source pin is literal-keyed', () => {
  // fixed (G-SEC F5): the pin is now on the FULL SET of files calling saveRpaSession( / sealRpaSession(, whatever the
  // purpose form (salesNavServerLoginUnblockC11.test.ts) - this copy exercises that rule
  const pinMatches = (s: string) => /saveRpaSession\(|sealRpaSession\(/.test(s);
  it('CONTROL: the literal form is caught', () => { expect(pinMatches(`saveRpaSession({ purpose: 'salesnav_read' })`)).toBe(true); });
  it('PROBE: double quotes / a constant / a spread are caught too', () => {
    expect(pinMatches(`saveRpaSession({ purpose: "salesnav_read" })`)).toBe(true);
    expect(pinMatches(`const P = 'salesnav_read' as const; saveRpaSession({ ...k, purpose: P })`)).toBe(true);
  });
});

describe('G-SEC P6: input whitelist (control, expected green)', () => {
  it('no modifier other than Shift; no F-keys; no right/middle button; no control chars', () => {
    expect(validateLoginInput({ t: 'key', type: 'keyDown', key: 'Enter', modifiers: 0 })).not.toBeNull();
    for (const m of [1, 2, 4, 2 | 8, 4 | 8, 1 | 8]) expect(validateLoginInput({ t: 'key', type: 'keyDown', key: 'Enter', modifiers: m })).toBeNull();
    for (const k of ['F12', 'F5', 'l', 'L', 'Meta', 'Control', 'Alt', 'BrowserBack', 'PrintScreen', 'ContextMenu']) expect(validateLoginInput({ t: 'key', type: 'keyDown', key: k, modifiers: 0 })).toBeNull();
    expect(validateLoginInput({ t: 'mouse', type: 'mousePressed', x: 1, y: 1, button: 'right', clickCount: 1 })).toBeNull();
    expect(validateLoginInput({ t: 'mouse', type: 'mousePressed', x: 1, y: 1, button: 'left', clickCount: 1, modifiers: 2 })).toBeNull();
    expect(validateLoginInput({ t: 'text', text: 'a\nb' })).toBeNull();
    expect(validateLoginInput({ t: 'text', text: 'x'.repeat(257) })).toBeNull();
    expect(validateLoginInput({ t: 'key', type: 'char', key: 'Enter' })).toBeNull();
    expect(isAllowedNavigation('linkedin_login', 'https://www.linkedin.com/redir/redirect?url=https%3A%2F%2Fevil.example')).toBe(false);
    expect(isAllowedNavigation('linkedin_login', 'https://www.linkedin.com/in/someone')).toBe(false);
    expect(isAllowedNavigation('linkedin_login', 'https://evil.example/login')).toBe(false);
  });
});
