import { createHmac, timingSafeEqual, randomBytes } from 'crypto';
import { resolveSigningSecret, isSigningSecretUnavailable } from '../../auth/signingSecrets';

/**
 * RPA auth bootstrapping tokens.
 *
 * The flow is:
 *   1. UI (or operator) hits POST /api/rpa/auth/start with (org, platform).
 *      Server returns an HMAC-signed `session_token` + the platform login URL.
 *   2. Operator logs in via a real browser. The captured storageState blob
 *      is posted back to POST /api/rpa/auth/save-session along with the
 *      session_token. Server verifies token, writes rpa_sessions.
 *
 * Tokens are self-contained HMAC — no server-side state required. 30-minute
 * TTL; per-token-nonce rebound is out of scope.
 */

const TOKEN_TTL_MS = 30 * 60 * 1000;

/**
 * SEC91-B1: dedicated secret, then AUTH_SECRET — nothing else. The chain used to continue
 * into NEXTAUTH_SECRET, the Supabase service-role API key and a literal committed to this
 * repository. Production resolves AUTH_SECRET exactly as before (tokens live 30 min).
 * Missing both → SigningSecretUnavailableError: issuing throws, verifying rejects.
 */
function getSecret(): string {
  return resolveSigningSecret('RPA auth tokens', ['RPA_AUTH_SECRET', 'AUTH_SECRET']);
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

type Payload = {
  organization_id: string;
  platform: string;
  user_id: string | null;
  nonce: string;
  issued_at: number;
  expires_at: number;
};

function sign(payload: Payload): string {
  const payloadB64 = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = createHmac('sha256', getSecret()).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function issueRpaAuthToken(input: {
  organization_id: string;
  platform: string;
  user_id: string | null;
}): { token: string; expires_at: number } {
  const now = Date.now();
  const payload: Payload = {
    organization_id: input.organization_id,
    platform: input.platform.toLowerCase(),
    user_id: input.user_id,
    nonce: randomBytes(8).toString('hex'),
    issued_at: now,
    expires_at: now + TOKEN_TTL_MS,
  };
  return { token: sign(payload), expires_at: payload.expires_at };
}

export function verifyRpaAuthToken(token: string | null | undefined):
  | { ok: true; payload: Payload }
  | { ok: false; reason: string }
{
  if (!token) return { ok: false, reason: 'MISSING_TOKEN' };
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return { ok: false, reason: 'BAD_TOKEN_SHAPE' };
  let expected: string;
  try {
    expected = createHmac('sha256', getSecret()).update(payloadB64).digest('base64url');
  } catch (err) {
    if (isSigningSecretUnavailable(err)) return { ok: false, reason: 'SIGNING_SECRET_UNAVAILABLE' };
    throw err;
  }
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'BAD_TOKEN_SIGNATURE' };
  }
  let payload: Payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Payload;
  } catch {
    return { ok: false, reason: 'BAD_TOKEN_PAYLOAD' };
  }
  if (!payload?.organization_id || !payload?.platform) {
    return { ok: false, reason: 'BAD_TOKEN_FIELDS' };
  }
  if (Date.now() > payload.expires_at) {
    return { ok: false, reason: 'TOKEN_EXPIRED' };
  }
  return { ok: true, payload };
}

// -- C6: the remote-login WebSocket token (server-browser sign-in; SALESNAV-PLAYWRIGHT-READINESS 6 option A1) --------
//
// Minted by the web route POST /api/salesnav/remote-login/token AFTER the legal switch, the flags, the acknowledgement
// and the role are checked; presented ONCE to the worker's WebSocket (Sec-WebSocket-Protocol, never the URL). Same
// secret chain as above, but DOMAIN-SEPARATED (the HMAC input is prefixed), so a remote-login token never verifies as
// a hand-over token (verifyRpaAuthToken) and a hand-over token never verifies here. Bound to company + user +
// login-session id + purpose salesnav_read + platform linkedin; TTL 60 s; SINGLE USE: the worker records each nonce
// it consumed until the token's expiry (in process: the worker runs ONE replica - railway.json numReplicas 1; a
// second replica would need a shared nonce store).

export const REMOTE_LOGIN_TOKEN_TTL_MS = 60_000;
/** G-SEC F9: web (Vercel) and worker (Railway) clocks may differ by this much. */
export const REMOTE_LOGIN_CLOCK_SKEW_MS = 5_000;
// G-SEC F9 - KEY ROTATION PLAN (documented in docs/automation-control-plane/REMOTE-LOGIN-RELEASE-NOTES.md): the token is
// signed with RPA_AUTH_SECRET (else AUTH_SECRET). Rotating it invalidates every outstanding token - harmless: a token
// lives 60 s and is single-use, so a rotation only fails sign-ins started in that minute. Rotate by setting the new value
// on BOTH Vercel and the Railway worker, then redeploying both; no dual-key window is needed.
const REMOTE_LOGIN_DOMAIN = 'omnivyra.remote_login.v1.';

export type RemoteLoginTokenPayload = {
  kind: 'remote_login';
  organization_id: string;
  user_id: string;
  login_session_id: string;
  platform: 'linkedin';
  purpose: 'salesnav_read';
  nonce: string;
  issued_at: number;
  expires_at: number;
};

const ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

export function issueRemoteLoginToken(
  input: { organization_id: string; user_id: string; login_session_id: string },
  nowMs: number = Date.now(),
): { token: string; expires_at: number } {
  if (!ID_SHAPE.test(String(input.organization_id ?? '')) || !ID_SHAPE.test(String(input.user_id ?? ''))
    || !ID_SHAPE.test(String(input.login_session_id ?? ''))) {
    throw new Error('REMOTE_LOGIN_TOKEN_FIELDS_INVALID');
  }
  const payload: RemoteLoginTokenPayload = {
    kind: 'remote_login', organization_id: input.organization_id, user_id: input.user_id,
    login_session_id: input.login_session_id, platform: 'linkedin', purpose: 'salesnav_read',
    nonce: randomBytes(16).toString('hex'), issued_at: nowMs, expires_at: nowMs + REMOTE_LOGIN_TOKEN_TTL_MS,
  };
  const payloadB64 = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = createHmac('sha256', getSecret()).update(REMOTE_LOGIN_DOMAIN + payloadB64).digest('base64url');
  return { token: `${payloadB64}.${sig}`, expires_at: payload.expires_at };
}

/** Verify (signature, shape, binding fields, expiry). Does NOT consume: the worker uses consumeRemoteLoginToken. */
export function verifyRemoteLoginToken(token: string | null | undefined, nowMs: number = Date.now()):
  | { ok: true; payload: RemoteLoginTokenPayload }
  | { ok: false; reason: string } {
  if (!token || typeof token !== 'string') return { ok: false, reason: 'MISSING_TOKEN' };
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'BAD_TOKEN_SHAPE' };
  const [payloadB64, sig] = parts;
  let expected: string;
  try {
    expected = createHmac('sha256', getSecret()).update(REMOTE_LOGIN_DOMAIN + payloadB64).digest('base64url');
  } catch (err) {
    if (isSigningSecretUnavailable(err)) return { ok: false, reason: 'SIGNING_SECRET_UNAVAILABLE' };
    throw err;
  }
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'BAD_TOKEN_SIGNATURE' };
  let p: Partial<RemoteLoginTokenPayload>;
  try { p = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'BAD_TOKEN_PAYLOAD' }; }
  if (!p || p.kind !== 'remote_login' || p.platform !== 'linkedin' || p.purpose !== 'salesnav_read'
    || !ID_SHAPE.test(String(p.organization_id ?? '')) || !ID_SHAPE.test(String(p.user_id ?? ''))
    || !ID_SHAPE.test(String(p.login_session_id ?? '')) || typeof p.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(p.nonce)
    || typeof p.expires_at !== 'number' || typeof p.issued_at !== 'number'
    || p.expires_at - p.issued_at > REMOTE_LOGIN_TOKEN_TTL_MS) {
    return { ok: false, reason: 'BAD_TOKEN_FIELDS' };
  }
  // G-SEC F9: judged on the VERIFIER's (worker's) clock with a small skew allowance: a token minted "in the future"
  // beyond the skew is refused, and expiry gets at most the skew - never more
  if (p.issued_at > nowMs + REMOTE_LOGIN_CLOCK_SKEW_MS) return { ok: false, reason: 'TOKEN_NOT_YET_VALID' };
  if (nowMs > p.expires_at + REMOTE_LOGIN_CLOCK_SKEW_MS) return { ok: false, reason: 'TOKEN_EXPIRED' };
  return { ok: true, payload: p as RemoteLoginTokenPayload };
}

const consumedNonces = new Map<string, number>();

/** Verify AND consume: the second presentation of the same token is TOKEN_REPLAYED. */
export function consumeRemoteLoginToken(token: string | null | undefined, nowMs: number = Date.now()):
  | { ok: true; payload: RemoteLoginTokenPayload }
  | { ok: false; reason: string } {
  const v = verifyRemoteLoginToken(token, nowMs);
  if (v.ok === false) return v;
  for (const [n, exp] of consumedNonces) if (exp < nowMs) consumedNonces.delete(n);
  if (consumedNonces.has(v.payload.nonce)) return { ok: false, reason: 'TOKEN_REPLAYED' };
  consumedNonces.set(v.payload.nonce, v.payload.expires_at);
  return v;
}

/** Tests only. */
export function __resetConsumedRemoteLoginTokensForTests(): void { consumedNonces.clear(); }
