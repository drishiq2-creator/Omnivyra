/**
 * Meta (Facebook / Instagram / WhatsApp) webhook verification primitives.
 *
 * Two checks, both fail closed and both constant-time (via the repo's one
 * constant-time comparator, `security/constantTimeEqual`):
 *
 *   1. Subscription handshake (GET): Meta sends `hub.mode=subscribe`,
 *      `hub.verify_token` and `hub.challenge`. The challenge is echoed only when
 *      the presented token equals the configured one AND the challenge is a
 *      plain token, so nothing else is ever reflected.
 *   2. Event delivery (POST): Meta signs the RAW request body with HMAC-SHA256
 *      using the app secret and sends `X-Hub-Signature-256: sha256=<hex>`.
 *
 * An unset / empty verify token or app secret verifies nothing.
 *
 * The WhatsApp route (`pages/api/whatsapp/webhook`) carries its own copy of
 * these checks; it is owned by another track and is deliberately not changed
 * here. It can adopt this module later.
 */
import { createHmac } from 'crypto';
import { constantTimeEqual } from '../security/constantTimeEqual';

/** Meta sends a numeric challenge; accept only a plain token so nothing else is reflected. */
export const HUB_CHALLENGE_RE = /^[A-Za-z0-9._-]{1,256}$/;

/** Shape of an `X-Hub-Signature-256` header value. */
const SIGNATURE_RE = /^sha256=[0-9a-f]{64}$/;

/** True iff the header value has the `sha256=<64 hex>` shape (checked before the body is read). */
export function isWellFormedHubSignature(signatureHeader: unknown): signatureHeader is string {
  return typeof signatureHeader === 'string' && SIGNATURE_RE.test(signatureHeader.trim().toLowerCase());
}

export type HubHandshake =
  | { ok: true; challenge: string }
  | { ok: false };

/**
 * Decide a GET subscription handshake. `expectedToken` is the configured verify
 * token (undefined / empty → always refuse).
 */
export function verifyHubHandshake(
  query: Record<string, unknown>,
  expectedToken: string | undefined,
): HubHandshake {
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];
  if (mode !== 'subscribe') return { ok: false };
  if (typeof expectedToken !== 'string' || expectedToken.trim() === '') return { ok: false };
  if (!constantTimeEqual(token, expectedToken)) return { ok: false };
  if (typeof challenge !== 'string' || !HUB_CHALLENGE_RE.test(challenge)) return { ok: false };
  return { ok: true, challenge };
}

/**
 * True iff `signatureHeader` is a well-formed `sha256=<hex>` HMAC of `rawBody`
 * under ANY of the configured `appSecrets`. Unset / empty secrets are ignored;
 * with none configured, nothing verifies.
 */
export function verifyHubSignature256(
  rawBody: Buffer,
  signatureHeader: unknown,
  appSecrets: ReadonlyArray<string | undefined>,
): boolean {
  if (typeof signatureHeader !== 'string') return false;
  const presented = signatureHeader.trim().toLowerCase();
  if (!SIGNATURE_RE.test(presented)) return false;
  let matched = false;
  for (const secret of appSecrets) {
    if (typeof secret !== 'string' || secret === '') continue;
    const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
    // No early exit: every configured secret is compared.
    if (constantTimeEqual(presented, expected)) matched = true;
  }
  return matched;
}

export class WebhookBodyTooLargeError extends Error {
  constructor(public readonly limitBytes: number) {
    super(`webhook body exceeds ${limitBytes} bytes`);
    this.name = 'WebhookBodyTooLargeError';
  }
}

/** Read the raw request body, refusing past `limitBytes` (the signature is over these exact bytes). */
export function readRawBodyLimited(
  req: NodeJS.ReadableStream,
  limitBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const fail = (err: Error) => { if (!done) { done = true; reject(err); } };
    req.on('data', (chunk: Buffer | string) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limitBytes) {
        fail(new WebhookBodyTooLargeError(limitBytes));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (err: Error) => fail(err));
  });
}
