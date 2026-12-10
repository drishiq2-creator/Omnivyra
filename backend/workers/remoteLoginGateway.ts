import type http from 'http';
import type { Duplex } from 'stream';
import {
  startRemoteLogin, type RemoteLoginHandle, type RemoteLoginHooks, type RemoteLoginRegistry, type StartRemoteLoginInput,
} from '../services/browserSecurity/remoteLoginSession';
import { consumeRemoteLoginToken, type RemoteLoginTokenPayload } from '../services/rpaWorker/rpaAuthTokens';
import { getTrustedClientIp } from '../../lib/security/clientIp';

/**
 * C6 option A1 (SALESNAV-PLAYWRIGHT-READINESS 6; threat model: docs/automation-control-plane/REMOTE-LOGIN-THREAT-MODEL.md):
 * the WebSocket that carries the sign-in browser's frames to the user and the user's whitelisted input back.
 *
 * Mounted on the worker's existing HTTP server (healthServer, port 8080) ONLY when the default-OFF switch
 * SALESNAV_REMOTE_LOGIN_WS_ENABLED is exactly 'true' AND this process is the browser worker. Otherwise EVERY upgrade
 * is answered 404 and the socket destroyed (there is no other upgrade handler: no unauthenticated upgrade path).
 *
 * Before the handshake completes (nothing is upgraded on a refusal):
 *   path        exactly REMOTE_LOGIN_WS_PATH                                  else 404
 *   Origin      exactly one of SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS (none configured = every origin refused)  else 403
 *   per-IP      at most RATE.upgradesPerIpPerMinute upgrade attempts and RATE.connectionsPerIp open      else 429
 *   token       Sec-WebSocket-Protocol: 'omnivyra.remote-login.v1', '<token>' - the single-use HMAC token minted by
 *               the web route (rpaAuthTokens.issueRemoteLoginToken): signature, kind, purpose salesnav_read, platform
 *               linkedin, TTL, then CONSUMED (a replay is refused). Never in the URL (no access-log copy).   else 401
 *   one viewer  the token's login-session id must not be open, and its (company, user) must not have one   else 409
 * After the handshake: the browser starts for exactly the token's (company, user, login-session id); frames go out
 * as binary JPEG; input messages (JSON) go through the session's whitelist; per-connection rate limit; idle and
 * absolute TTL are the session's; a periodic re-check of the gate (`stillAllowed`) closes it on revoke; the socket
 * closing closes the browser. Frames, keys and text are never logged; log lines carry codes only.
 */

export const REMOTE_LOGIN_WS_PATH = '/salesnav/remote-login';
export const REMOTE_LOGIN_WS_PROTOCOL = 'omnivyra.remote-login.v1';
export const REMOTE_LOGIN_WS_SWITCH = 'SALESNAV_REMOTE_LOGIN_WS_ENABLED';
export const REMOTE_LOGIN_ORIGINS_ENV = 'SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS';
export const REMOTE_LOGIN_TRUST_PROXY_ENV = 'SALESNAV_REMOTE_LOGIN_TRUST_PROXY';
/** G-SEC F2: frames are dropped while this much is still queued on the socket (a stalled viewer). */
export const MAX_BUFFERED_FRAME_BYTES = 4 * 1024 * 1024;
export const FRAME_DRAIN_CHECK_MS = 200;
/**
 * G-2: a WebSocket ping this often on every open viewer socket. The screencast sends frames only on repaint, so a still
 * sign-in page (the user reading an MFA prompt on their phone) is otherwise silent and a proxy idle timeout (Railway's
 * is UNVERIFIED) could cut it. Well under the 3 min sign-in idle window. Cleared on close.
 */
export const REMOTE_LOGIN_WS_PING_MS = 25_000;
export const RATE = Object.freeze({
  upgradesPerIpPerMinute: 10,
  connectionsPerIp: 2,
  messagesPerSecond: 60,
  /** a connection over its message rate for this many consecutive seconds is closed (1008) */
  overLimitSecondsToClose: 3,
  maxMessageBytes: 2_048,
  regateMs: 15_000,
});

type Env = Record<string, string | undefined>;

/** The switch: ONLY the exact string 'true' mounts the endpoint. */
export function remoteLoginWsEnabled(env: Env = process.env): boolean {
  return env[REMOTE_LOGIN_WS_SWITCH] === 'true' && env.OMNIVYRA_BROWSER_RUNTIME === 'worker';
}

/** The configured Origin allow-list: exact https origins only (no wildcard, no path). Empty = none allowed. */
export function allowedOrigins(env: Env = process.env): ReadonlySet<string> {
  const out = new Set<string>();
  for (const raw of String(env[REMOTE_LOGIN_ORIGINS_ENV] ?? '').split(',')) {
    const v = raw.trim();
    if (!v) continue;
    try {
      const u = new URL(v);
      if (u.protocol === 'https:' && u.origin === v && !u.username && !u.password) out.add(u.origin);
    } catch { /* ignored: a malformed entry allows nothing */ }
  }
  return out;
}

/** The token from Sec-WebSocket-Protocol: exactly [PROTOCOL, token]. */
export function tokenFromProtocols(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const parts = header.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 2 || parts[0] !== REMOTE_LOGIN_WS_PROTOCOL) return null;
  return /^[A-Za-z0-9_-]{16,2048}\.[A-Za-z0-9_-]{16,128}$/.test(parts[1]) ? parts[1] : null;
}

/**
 * The client address for the per-IP limits, through the shared resolver (lib/security/clientIp, SEC91-W2E). Behind
 * Railway's proxy only when explicitly trusted (UNVERIFIED header): SALESNAV_REMOTE_LOGIN_TRUST_PROXY exactly 'true'
 * trusts ONE hop (the last X-Forwarded-For entry, the one the proxy appended); otherwise the socket peer. The worker's
 * own switch is the only trust source (VERCEL / TRUSTED_PROXY_HOPS are ignored here). A last hop that is not an IP
 * falls back to the socket peer.
 */
export function clientAddress(req: http.IncomingMessage, env: Env = process.env): string {
  const trusted = env[REMOTE_LOGIN_TRUST_PROXY_ENV] === 'true';
  return getTrustedClientIp(req, { trustedProxyHops: trusted ? 1 : 0 });
}

function refuseUpgrade(socket: Duplex, status: number, text: string): void {
  try { socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ }
  try { socket.destroy(); } catch { /* gone */ }
}

export interface RemoteLoginGatewayDeps {
  readonly env?: Env;
  readonly now?: () => number;
  /** The ws server (noServer). Default: require('ws') - a transitive dependency of the image (lockfile ws 8.22). */
  readonly wsServer?: { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, cb: (ws: any) => void): void };
  readonly consumeToken?: (token: string) => { ok: true; payload: RemoteLoginTokenPayload } | { ok: false; reason: string };
  readonly start?: typeof startRemoteLogin;
  readonly registry?: RemoteLoginRegistry;
  /** The gate re-check while a session is open (legal switch, flags, ack, role): false closes the session (revoke). */
  readonly stillAllowed?: (p: RemoteLoginTokenPayload) => Promise<boolean>;
  /** The re-check interval (default RATE.regateMs, 15 s). Tests only. */
  readonly regateMs?: number;
  /** C7 / C8 hooks for a session (binding check / bind / audit), built per token. */
  readonly hooksFor?: (p: RemoteLoginTokenPayload) => RemoteLoginHooks;
  readonly startOptions?: Partial<StartRemoteLoginInput>;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface RemoteLoginGateway {
  /** The 'upgrade' listener for the worker's HTTP server. */
  onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Close the open session of (company, user) - e.g. a revoke. */
  revoke(organizationId: string, userId: string): Promise<boolean>;
  openCount(): number;
}

/** Build the gateway. When the switch is off, onUpgrade answers EVERY upgrade 404 (and nothing else is wired). */
export function createRemoteLoginGateway(deps: RemoteLoginGatewayDeps = {}): RemoteLoginGateway {
  const env = deps.env ?? process.env;
  const enabled = remoteLoginWsEnabled(env);
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((msg: string, meta?: Record<string, unknown>) => console.info(`[remote-login] ${msg}`, meta ?? {}));
  const upgradesByIp = new Map<string, number[]>();
  const openByIp = new Map<string, number>();
  type Entry = { org: string; user: string; handle: RemoteLoginHandle | null; ws: any; cleanup: ((code?: 'closed_by_user' | 'revoked') => Promise<void>) | null };
  const sessions = new Map<string, Entry>();
  const userKey = (o: string, u: string) => `${o}:${u}`;
  let wss = deps.wsServer;
  const ensureWs = () => {
    if (!wss) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { WebSocketServer } = require('ws');
      wss = new WebSocketServer({
        noServer: true, maxPayload: RATE.maxMessageBytes, perMessageDeflate: false,
        handleProtocols: (protocols: Set<string>) => (protocols.has(REMOTE_LOGIN_WS_PROTOCOL) ? REMOTE_LOGIN_WS_PROTOCOL : false),
      });
    }
    return wss!;
  };

  function onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const path = String(req.url ?? '').split('?')[0];
    if (!enabled || path !== REMOTE_LOGIN_WS_PATH) return refuseUpgrade(socket, 404, 'Not Found');
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (!origin || !allowedOrigins(env).has(origin)) { log('refused', { code: 'origin_not_allowed' }); return refuseUpgrade(socket, 403, 'Forbidden'); }
    const ip = clientAddress(req, env);
    const t = now();
    // F9: prune the per-IP history (bounded memory; an IP with no attempt in the last minute is forgotten)
    if (upgradesByIp.size > 1_000) for (const [k, v] of upgradesByIp) if (!v.some((x) => t - x < 60_000)) upgradesByIp.delete(k);
    const recent = (upgradesByIp.get(ip) ?? []).filter((x) => t - x < 60_000);
    recent.push(t);
    upgradesByIp.set(ip, recent);
    if (recent.length > RATE.upgradesPerIpPerMinute || (openByIp.get(ip) ?? 0) >= RATE.connectionsPerIp) {
      log('refused', { code: 'rate_limited' });
      return refuseUpgrade(socket, 429, 'Too Many Requests');
    }
    const token = tokenFromProtocols(req.headers['sec-websocket-protocol']);
    if (!token) { log('refused', { code: 'token_missing' }); return refuseUpgrade(socket, 401, 'Unauthorized'); }
    // verified AND consumed here, before anything is upgraded: a replay of the same token is refused
    const v = (deps.consumeToken ?? consumeRemoteLoginToken)(token);
    if (v.ok !== true) { log('refused', { code: `token_${(v as { reason: string }).reason}`.toLowerCase() }); return refuseUpgrade(socket, 401, 'Unauthorized'); }
    const p = v.payload;
    const existing = sessions.get(p.login_session_id);
    if (existing && (existing.org !== p.organization_id || existing.user !== p.user_id)) {
      log('refused', { code: 'cross_tenant' });
      return refuseUpgrade(socket, 403, 'Forbidden');
    }
    if (existing || [...sessions.values()].some((s) => userKey(s.org, s.user) === userKey(p.organization_id, p.user_id))) {
      log('refused', { code: 'viewer_already_attached' });
      return refuseUpgrade(socket, 409, 'Conflict');
    }
    const entry: Entry = { org: p.organization_id, user: p.user_id, handle: null, ws: null, cleanup: null };
    sessions.set(p.login_session_id, entry);
    openByIp.set(ip, (openByIp.get(ip) ?? 0) + 1);
    let server: ReturnType<typeof ensureWs>;
    try { server = ensureWs(); } catch {
      sessions.delete(p.login_session_id); openByIp.set(ip, Math.max(0, (openByIp.get(ip) ?? 1) - 1));
      return refuseUpgrade(socket, 503, 'Service Unavailable');
    }
    // G-SEC F1: a handshake the ws library refuses (e.g. a malformed Sec-WebSocket-Key -> 400) never calls back - release
    // the session and the IP slot when the socket closes before the callback ran
    let upgraded = false;
    let releasedEarly = false;
    const releaseUnupgraded = () => {
      if (upgraded || releasedEarly) return;
      releasedEarly = true;
      if (sessions.get(p.login_session_id) === entry) sessions.delete(p.login_session_id);
      openByIp.set(ip, Math.max(0, (openByIp.get(ip) ?? 1) - 1));
    };
    try { socket.once('close', releaseUnupgraded); } catch { /* a stub socket */ }
    try {
      server.handleUpgrade(req, socket, head, (ws: any) => {
        upgraded = true;
        try { socket.removeListener('close', releaseUnupgraded); } catch { /* gone */ }
        void attach(ws, p, entry, ip);
      });
      // ws refuses a bad handshake SYNCHRONOUSLY (abortHandshake ends the socket): release at once, not on 'close'
      if (!upgraded && ((socket as { destroyed?: boolean }).destroyed || (socket as { writableEnded?: boolean }).writableEnded)) releaseUnupgraded();
    } catch {
      releaseUnupgraded();
      return refuseUpgrade(socket, 400, 'Bad Request');
    }
  }

  async function attach(ws: any, p: RemoteLoginTokenPayload, entry: Entry, ip: string) {
    entry.ws = ws;
    let closed = false;
    let regate: ReturnType<typeof setInterval> | null = null;
    // G-2: keepalive ping (a ping is a control frame: it never reaches the session as input)
    const keepalive: ReturnType<typeof setInterval> = setInterval(() => {
      if (closed) return;
      try { ws.ping?.(); } catch { /* gone: 'close' / 'error' clean up */ }
    }, REMOTE_LOGIN_WS_PING_MS);
    if (typeof (keepalive as any).unref === 'function') (keepalive as any).unref();
    const cleanup = async (code: 'closed_by_user' | 'revoked' = 'closed_by_user') => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      if (regate) clearInterval(regate);
      stopDrain();
      sessions.delete(p.login_session_id);
      openByIp.set(ip, Math.max(0, (openByIp.get(ip) ?? 1) - 1));
      try { await entry.handle?.close(code); } catch { /* ended */ }
      try { ws.close(code === 'revoked' ? 4001 : 1000); } catch { /* gone */ }
    };
    entry.cleanup = cleanup;
    // G-SEC F2 / N5: while the viewer's buffer is full, frames are dropped and only the LATEST is kept; it is sent once the
    // buffer drains (checked every 200 ms), so the picture never stays stale
    let pendingFrame: Buffer | null = null;
    let drainTimer: ReturnType<typeof setInterval> | null = null;
    const stopDrain = () => { if (drainTimer) clearInterval(drainTimer); drainTimer = null; pendingFrame = null; };
    const scheduleDrain = () => {
      if (drainTimer) return;
      drainTimer = setInterval(() => {
        if (closed) { stopDrain(); return; }
        if (Number(ws.bufferedAmount) > MAX_BUFFERED_FRAME_BYTES || !pendingFrame) return;
        const f = pendingFrame;
        stopDrain();
        try { ws.send(f, { binary: true }); } catch { /* gone */ }
      }, FRAME_DRAIN_CHECK_MS);
      if (typeof (drainTimer as any).unref === 'function') (drainTimer as any).unref();
    };
    const send = (obj: unknown) => { try { ws.send(JSON.stringify(obj)); } catch { /* gone */ } };
    ws.on('close', () => { void cleanup(); });
    ws.on('error', () => { void cleanup(); });

    // per-connection message rate (sliding one-second window)
    let windowStart = now();
    let inWindow = 0;
    let overSeconds = 0;
    ws.on('message', async (data: unknown, isBinary: boolean) => {
      if (closed) return;
      const t = now();
      if (t - windowStart >= 1_000) {
        overSeconds = inWindow > RATE.messagesPerSecond ? overSeconds + 1 : 0;
        windowStart = t; inWindow = 0;
        if (overSeconds >= RATE.overLimitSecondsToClose) { try { ws.close(1008); } catch { /* gone */ } return; }
      }
      inWindow += 1;
      if (inWindow > RATE.messagesPerSecond) return;            // dropped, never dispatched
      if (isBinary || !entry.handle) return;
      let msg: unknown;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (msg && typeof msg === 'object' && (msg as { t?: unknown }).t === 'close') { await cleanup(); return; }
      const r = await entry.handle.input(msg);
      if (r === 'refused') send({ type: 'input_refused' });   // no echo of the message
    });

    const started = await (deps.start ?? startRemoteLogin)({
      organizationId: p.organization_id, userId: p.user_id, loginSessionId: p.login_session_id,
      // G-SEC F2: backpressure - a viewer that stops reading never makes the worker queue frames without bound
      onFrame: (f) => {
        try {
          if (closed) return;
          const frame = Buffer.from(f.data, 'base64');
          if (Number(ws.bufferedAmount) > MAX_BUFFERED_FRAME_BYTES) { pendingFrame = frame; scheduleDrain(); return; }
          if (drainTimer) stopDrain();
          ws.send(frame, { binary: true });
        } catch { /* gone */ }
      },
      onState: (state, code) => send({ type: 'state', state, ...(code ? { code } : {}) }),
      hooks: deps.hooksFor?.(p),
      ...(deps.startOptions ?? {}),
    }, deps.registry);
    if (started.ok !== true) {
      send({ type: 'state', state: 'failed', code: started.code });
      await cleanup();
      return;
    }
    entry.handle = started.handle;
    if (closed) { await started.handle.close(); return; }
    void started.handle.done.then(async (o) => {
      send({ type: 'state', state: o.code === 'saved' ? 'succeeded' : 'failed', code: o.code });
      await cleanup();
    });
    if (deps.stillAllowed) {
      regate = setInterval(async () => {
        let ok = false;
        try { ok = (await deps.stillAllowed!(p)) === true; } catch { ok = false; }
        if (!ok) await cleanup('revoked');
      }, deps.regateMs ?? RATE.regateMs);
      if (typeof (regate as any).unref === 'function') (regate as any).unref();
    }
  }

  return {
    onUpgrade,
    async revoke(organizationId: string, userId: string) {
      for (const s of sessions.values()) {
        if (s.org === organizationId && s.user === userId) {
          if (s.cleanup) await s.cleanup('revoked');
          else { try { s.ws?.close(4001); } catch { /* gone */ } }
          return true;
        }
      }
      return false;
    },
    openCount: () => sessions.size,
  };
}
