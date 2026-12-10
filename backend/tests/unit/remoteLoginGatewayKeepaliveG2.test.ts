/**
 * G-2 (RAILWAY-WS-PLAN.md section 5, virality-3e): the remote sign-in viewer socket sends a WebSocket ping every
 * REMOTE_LOGIN_WS_PING_MS, so a still sign-in page (MFA prompt) is never cut by a proxy idle timeout; the interval is
 * cleared when the socket closes. Fake timers; the ws server, the socket and the session are stubs (no network, no
 * browser).
 */
import { EventEmitter } from 'events';
import {
  createRemoteLoginGateway, REMOTE_LOGIN_WS_PATH, REMOTE_LOGIN_WS_PING_MS, REMOTE_LOGIN_WS_PROTOCOL,
} from '../../workers/remoteLoginGateway';
import { createRemoteLoginRegistry } from '../../services/browserSecurity/remoteLoginSession';

const ORIGIN = 'https://app.omnivyra.example';
const ENV = { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS: ORIGIN };
const TOKEN = `${'a'.repeat(20)}.${'b'.repeat(20)}`;

function fakeWs() {
  const ws = new EventEmitter() as EventEmitter & { ping: jest.Mock; send: jest.Mock; close: jest.Mock; bufferedAmount: number };
  ws.ping = jest.fn();
  ws.send = jest.fn();
  ws.close = jest.fn(() => { ws.emit('close'); });
  ws.bufferedAmount = 0;
  return ws;
}

async function openViewer() {
  const ws = fakeWs();
  const socket = Object.assign(new EventEmitter(), { write: jest.fn(), destroy: jest.fn(), destroyed: false, writableEnded: false });
  const close = jest.fn(async () => undefined);
  const start = jest.fn(async (i: { loginSessionId: string }) => ({
    ok: true, handle: { loginSessionId: i.loginSessionId, input: async () => 'accepted', close, done: new Promise(() => undefined) },
  }));
  const gw = createRemoteLoginGateway({
    env: ENV,
    log: () => undefined,
    wsServer: { handleUpgrade: (_req, _sock, _head, cb) => cb(ws) },
    consumeToken: () => ({ ok: true, payload: { organization_id: 'org-g2', user_id: 'user-g2', login_session_id: 'ls-g2' } as never }),
    start: start as never,
    registry: createRemoteLoginRegistry(1),
  });
  const req = {
    url: REMOTE_LOGIN_WS_PATH,
    headers: { origin: ORIGIN, 'sec-websocket-protocol': `${REMOTE_LOGIN_WS_PROTOCOL}, ${TOKEN}` },
    socket: { remoteAddress: '203.0.113.7' },
  };
  gw.onUpgrade(req as never, socket as never, Buffer.alloc(0));
  await jest.advanceTimersByTimeAsync(0);                    // let attach() await the (stub) start
  expect(start).toHaveBeenCalledTimes(1);
  return { ws, gw, close };
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

describe('G-2: viewer socket keepalive', () => {
  it('the interval is a named constant well under the 3 min sign-in idle window', () => {
    expect(REMOTE_LOGIN_WS_PING_MS).toBe(25_000);
    expect(REMOTE_LOGIN_WS_PING_MS).toBeLessThan(3 * 60_000 / 4);
  });

  it('pings every REMOTE_LOGIN_WS_PING_MS while open (CONTROL: none before the first interval)', async () => {
    const { ws, gw } = await openViewer();
    expect(gw.openCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(REMOTE_LOGIN_WS_PING_MS - 1);
    expect(ws.ping).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(REMOTE_LOGIN_WS_PING_MS * 3);
    expect(ws.ping).toHaveBeenCalledTimes(4);
  });

  it('close clears the interval: no ping after close and no timer left behind', async () => {
    const { ws, gw, close } = await openViewer();
    await jest.advanceTimersByTimeAsync(REMOTE_LOGIN_WS_PING_MS);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    ws.emit('close');
    await jest.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalled();                          // the session was closed with the socket
    expect(gw.openCount()).toBe(0);
    expect(jest.getTimerCount()).toBe(0);                      // no leaked interval
    await jest.advanceTimersByTimeAsync(REMOTE_LOGIN_WS_PING_MS * 4);
    expect(ws.ping).toHaveBeenCalledTimes(1);
  });

  it('a ping that throws (socket already gone) never throws out of the timer', async () => {
    const { ws } = await openViewer();
    ws.ping.mockImplementation(() => { throw new Error('WebSocket is not open'); });
    await jest.advanceTimersByTimeAsync(REMOTE_LOGIN_WS_PING_MS * 2);   // would reject / throw on an uncaught timer error
    expect(ws.ping).toHaveBeenCalledTimes(2);
  });
});
