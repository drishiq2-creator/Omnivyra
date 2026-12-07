/**
 * C6 option A1: the worker WebSocket for the server-browser sign-in (backend/workers/remoteLoginGateway.ts) and its
 * single-use token (rpaAuthTokens.issue/verify/consumeRemoteLoginToken). Threat model with the control -> test map:
 * docs/automation-control-plane/REMOTE-LOGIN-THREAT-MODEL.md. A REAL http server on loopback and a REAL `ws` client;
 * the browser session is a stub (startRemoteLogin is injected) - no browser, no LinkedIn.
 * Every refusal is paired with a control that differs in exactly that input and connects.
 */
import http from 'http';
import type { AddressInfo } from 'net';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const WebSocket = require('ws');
import {
  createRemoteLoginGateway, remoteLoginWsEnabled, tokenFromProtocols, REMOTE_LOGIN_WS_PATH, REMOTE_LOGIN_WS_PROTOCOL, RATE,
} from '../../workers/remoteLoginGateway';
import {
  __resetConsumedRemoteLoginTokensForTests, consumeRemoteLoginToken, issueRemoteLoginToken, issueRpaAuthToken,
  verifyRemoteLoginToken, verifyRpaAuthToken, REMOTE_LOGIN_TOKEN_TTL_MS,
} from '../../services/rpaWorker/rpaAuthTokens';
import { createRemoteLoginRegistry } from '../../services/browserSecurity/remoteLoginSession';

const ORIGIN = 'https://app.omnivyra.example';
const ON_ENV = { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS: ORIGIN };
const ORG = 'org-c6'; const USER = 'user-c6';
const SECRET_TEXT = 'SYNTHETIC-PASSWORD-C6-DO-NOT-LOG';

beforeAll(() => { process.env.RPA_AUTH_SECRET = 'synthetic-test-secret-c6-'.padEnd(48, 'x'); });
beforeEach(() => __resetConsumedRemoteLoginTokensForTests());

const mint = (over: Partial<{ organization_id: string; user_id: string; login_session_id: string }> = {}, now?: number) =>
  issueRemoteLoginToken({ organization_id: ORG, user_id: USER, login_session_id: 'ls-1', ...over }, now).token;

function stubStart() {
  const inputs: unknown[] = [];
  const closes: string[] = [];
  let resolveDone!: (o: { code: string; memberId: null }) => void;
  const start = jest.fn(async (i: any) => {
    setTimeout(() => i.onFrame({ data: Buffer.from('JPEGFRAME').toString('base64'), width: 1, height: 1 }), 5);
    return { ok: true, handle: {
      loginSessionId: i.loginSessionId,
      input: async (m: unknown) => { inputs.push(m); return (m as any)?.t === 'text' ? 'accepted' : 'refused'; },
      close: async (code: string) => { closes.push(code); resolveDone({ code, memberId: null }); },
      done: new Promise((r) => { resolveDone = r as never; }),
    } };
  });
  return { start, inputs, closes };
}

async function serve(env: Record<string, string | undefined>, extra: Record<string, unknown> = {}) {
  const s = stubStart();
  const logs: string[] = [];
  const gw = createRemoteLoginGateway({ env, start: s.start as never, registry: createRemoteLoginRegistry(5), log: (m, meta) => logs.push(`${m} ${JSON.stringify(meta ?? {})}`), ...extra });
  const server = http.createServer((_q, r) => { r.writeHead(404); r.end(); });
  server.on('upgrade', gw.onUpgrade);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return { ...s, gw, server, logs, url: `ws://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Connect; resolves 'open' with the socket, or the HTTP status of the refused upgrade. */
function connect(url: string, opts: { path?: string; origin?: string | null; protocols?: string[] | null } = {}): Promise<{ status: number; ws?: any }> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.Origin = opts.origin ?? ORIGIN;
    const ws = new WebSocket(`${url}${opts.path ?? REMOTE_LOGIN_WS_PATH}`, opts.protocols === null ? undefined : opts.protocols, { headers });
    ws.on('open', () => resolve({ status: 101, ws }));
    ws.on('unexpected-response', (_req: unknown, res: http.IncomingMessage) => { resolve({ status: res.statusCode ?? 0 }); ws.terminate(); });
    ws.on('error', () => resolve({ status: -1 }));
  });
}
const protos = (t: string) => [REMOTE_LOGIN_WS_PROTOCOL, t];

describe('C6 token: single-use, short TTL, bound, domain-separated', () => {
  it('verifies with every binding field; purpose salesnav_read; 60 s', () => {
    const now = 1_000_000;
    const v = verifyRemoteLoginToken(mint({}, now), now);
    expect(v).toMatchObject({ ok: true, payload: { organization_id: ORG, user_id: USER, login_session_id: 'ls-1', purpose: 'salesnav_read', platform: 'linkedin', kind: 'remote_login' } });
    expect(REMOTE_LOGIN_TOKEN_TTL_MS).toBe(60_000);
  });
  it('expired -> TOKEN_EXPIRED, judged on the worker clock with a 5 s skew (control: at the skew edge, ok)', () => {
    const t = mint({}, 0);
    expect(verifyRemoteLoginToken(t, REMOTE_LOGIN_TOKEN_TTL_MS + 5_000)).toMatchObject({ ok: true });
    expect(verifyRemoteLoginToken(t, REMOTE_LOGIN_TOKEN_TTL_MS + 5_001)).toEqual({ ok: false, reason: 'TOKEN_EXPIRED' });
  });
  it('G-SEC F9: a token minted more than the skew in the worker clock future -> TOKEN_NOT_YET_VALID (control: within the skew, ok)', () => {
    const t = mint({}, 100_000);
    expect(verifyRemoteLoginToken(t, 100_000 - 5_000)).toMatchObject({ ok: true });
    expect(verifyRemoteLoginToken(t, 100_000 - 5_001)).toEqual({ ok: false, reason: 'TOKEN_NOT_YET_VALID' });
  });
  it('tampered payload / signature -> BAD_TOKEN_SIGNATURE', () => {
    const [p, s] = mint().split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), organization_id: 'org-evil' })).toString('base64url');
    expect(verifyRemoteLoginToken(`${forged}.${s}`)).toEqual({ ok: false, reason: 'BAD_TOKEN_SIGNATURE' });
    expect(verifyRemoteLoginToken(`${p}.${s.slice(0, -2)}AA`)).toEqual({ ok: false, reason: 'BAD_TOKEN_SIGNATURE' });
  });
  it('replay -> TOKEN_REPLAYED (control: the first presentation consumes it)', () => {
    const t = mint();
    expect(consumeRemoteLoginToken(t)).toMatchObject({ ok: true });
    expect(consumeRemoteLoginToken(t)).toEqual({ ok: false, reason: 'TOKEN_REPLAYED' });
  });
  it('domain separation: a hand-over token never verifies here, and a remote-login token never as a hand-over token', () => {
    const handover = issueRpaAuthToken({ organization_id: ORG, platform: 'linkedin', user_id: USER }).token;
    expect(verifyRemoteLoginToken(handover)).toEqual({ ok: false, reason: 'BAD_TOKEN_SIGNATURE' });
    expect(verifyRpaAuthToken(mint())).toEqual({ ok: false, reason: 'BAD_TOKEN_SIGNATURE' });
    expect(verifyRpaAuthToken(handover)).toMatchObject({ ok: true });             // control
  });
  it('the token rides in Sec-WebSocket-Protocol only: exactly [protocol, token]', () => {
    const t = mint();
    expect(tokenFromProtocols(`${REMOTE_LOGIN_WS_PROTOCOL}, ${t}`)).toBe(t);
    expect(tokenFromProtocols(t)).toBeNull();
    expect(tokenFromProtocols(`other, ${t}`)).toBeNull();
    expect(tokenFromProtocols(`${REMOTE_LOGIN_WS_PROTOCOL}, ${t}, extra`)).toBeNull();
  });
});

describe('C6 endpoint: mounted only when the default-OFF switch is on', () => {
  it.each([{}, { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'TRUE', OMNIVYRA_BROWSER_RUNTIME: 'worker' }, { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true' }])('switch %j -> 404, nothing started', async (env) => {
    expect(remoteLoginWsEnabled(env)).toBe(false);
    const s = await serve({ ...env, SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS: ORIGIN });
    expect((await connect(s.url, { protocols: protos(mint()) })).status).toBe(404);
    expect(s.start).not.toHaveBeenCalled();
    await s.close();
  });
  it('another path -> 404 even when on', async () => {
    const s = await serve(ON_ENV);
    expect((await connect(s.url, { path: '/health', protocols: protos(mint()) })).status).toBe(404);
    await s.close();
  });
});

describe('C6 endpoint: refusals BEFORE the upgrade (nothing is started)', () => {
  it('missing token -> 401; bad token -> 401; CONTROL: a fresh token -> 101 and the session starts', async () => {
    const s = await serve(ON_ENV);
    expect((await connect(s.url, { protocols: null })).status).toBe(401);
    expect((await connect(s.url, { protocols: protos('A'.repeat(20) + '.' + 'B'.repeat(20)) })).status).toBe(401);
    expect(s.start).not.toHaveBeenCalled();
    const ok = await connect(s.url, { protocols: protos(mint()) });
    expect(ok.status).toBe(101);
    expect(ok.ws.protocol).toBe(REMOTE_LOGIN_WS_PROTOCOL);
    expect(s.start).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG, userId: USER, loginSessionId: 'ls-1' }), expect.anything());
    ok.ws.close();
    await s.close();
  });
  it('replayed token -> 401 (control: its first use connected)', async () => {
    const s = await serve(ON_ENV);
    const t = mint();
    const first = await connect(s.url, { protocols: protos(t) });
    expect(first.status).toBe(101);
    first.ws.close();
    await new Promise((r) => setTimeout(r, 30));
    expect((await connect(s.url, { protocols: protos(t) })).status).toBe(401);
    await s.close();
  });
  it('expired token -> 401', async () => {
    const s = await serve(ON_ENV);
    expect((await connect(s.url, { protocols: protos(mint({}, Date.now() - REMOTE_LOGIN_TOKEN_TTL_MS - 10_000)) })).status).toBe(401);
    expect(s.start).not.toHaveBeenCalled();
    await s.close();
  });
  it('Origin not on the allow-list / missing / none configured -> 403 (control: the allowed origin connects)', async () => {
    const s = await serve(ON_ENV);
    expect((await connect(s.url, { origin: 'https://evil.example', protocols: protos(mint()) })).status).toBe(403);
    expect((await connect(s.url, { origin: null, protocols: protos(mint()) })).status).toBe(403);
    expect((await connect(s.url, { origin: `${ORIGIN}/`, protocols: protos(mint()) })).status).toBe(403);
    await s.close();
    const none = await serve({ ...ON_ENV, SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS: '' });
    expect((await connect(none.url, { protocols: protos(mint()) })).status).toBe(403);
    await none.close();
    expect(s.start).not.toHaveBeenCalled();
  });
  it('cross-tenant: a token naming another company for an OPEN login-session id -> 403; one viewer per session: same company/user -> 409', async () => {
    const s = await serve(ON_ENV);
    const a = await connect(s.url, { protocols: protos(mint()) });
    expect(a.status).toBe(101);
    expect((await connect(s.url, { protocols: protos(mint({ organization_id: 'org-other', user_id: 'user-x' })) })).status).toBe(403);
    expect((await connect(s.url, { protocols: protos(mint({ login_session_id: 'ls-2' })) })).status).toBe(409);
    expect(s.start).toHaveBeenCalledTimes(1);
    a.ws.close();
    await s.close();
  });
  it('per-IP upgrade rate: the 11th attempt in a minute -> 429', async () => {
    const s = await serve(ON_ENV);
    const statuses: number[] = [];
    for (let i = 0; i < RATE.upgradesPerIpPerMinute + 1; i += 1) statuses.push((await connect(s.url, { protocols: protos('bad.' + 'x'.repeat(20)) })).status);
    expect(statuses.slice(0, RATE.upgradesPerIpPerMinute).every((x) => x === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    await s.close();
  });
});

describe('C6 endpoint: after the upgrade', () => {
  it('frames go out binary; input goes through the session whitelist; frames/keys never logged', async () => {
    const s = await serve(ON_ENV);
    const c = await connect(s.url, { protocols: protos(mint()) });
    const got: unknown[] = [];
    c.ws.on('message', (d: Buffer, bin: boolean) => got.push(bin ? `bin:${d.toString()}` : JSON.parse(d.toString())));
    c.ws.send(JSON.stringify({ t: 'text', text: SECRET_TEXT }));
    c.ws.send(JSON.stringify({ t: 'navigate', url: 'https://evil.example' }));
    await new Promise((r) => setTimeout(r, 60));
    expect(got).toContain('bin:JPEGFRAME');
    expect(s.inputs).toEqual([{ t: 'text', text: SECRET_TEXT }, { t: 'navigate', url: 'https://evil.example' }]);
    expect(got).toContainEqual({ type: 'input_refused' });
    expect(JSON.stringify(got)).not.toContain('evil.example');                       // a refusal never echoes
    expect(s.logs.join('\n')).not.toContain(SECRET_TEXT);
    expect(s.logs.join('\n')).not.toContain('JPEGFRAME');
    c.ws.close();
    await s.close();
  });
  it('per-connection rate: messages beyond the per-second budget are dropped, never dispatched', async () => {
    const s = await serve(ON_ENV);
    const c = await connect(s.url, { protocols: protos(mint()) });
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < RATE.messagesPerSecond + 40; i += 1) c.ws.send(JSON.stringify({ t: 'text', text: 'a' }));
    await new Promise((r) => setTimeout(r, 100));
    expect(s.inputs.length).toBeLessThanOrEqual(RATE.messagesPerSecond);
    expect(s.inputs.length).toBeGreaterThan(0);                                     // control: within budget passes
    c.ws.close();
    await s.close();
  });
  it('the socket closing closes the browser session', async () => {
    const s = await serve(ON_ENV);
    const c = await connect(s.url, { protocols: protos(mint()) });
    await new Promise((r) => setTimeout(r, 20));
    c.ws.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(s.closes).toEqual(['closed_by_user']);
    expect(s.gw.openCount()).toBe(0);
    await s.close();
  });
  it('revoke closes the session (4001)', async () => {
    const s = await serve(ON_ENV);
    const c = await connect(s.url, { protocols: protos(mint()) });
    await new Promise((r) => setTimeout(r, 20));
    const closed = new Promise<number>((r) => c.ws.on('close', (code: number) => r(code)));
    expect(await s.gw.revoke(ORG, USER)).toBe(true);
    expect(await closed).toBe(4001);
    expect(s.closes).toEqual(['revoked']);
    expect(await s.gw.revoke('org-none', USER)).toBe(false);                    // control
    await s.close();
  });
});
