/**
 * D5 item 3 (owner acceptance, 2026-12-03): the page's words for a claim code the server refused because of an
 * extension-session revocation. The extension (RC5+, background/serviceWorker.js REDEEM_REVOCATION_REFUSALS) relays
 * the server redeem's refusal as OMNIVYRA_CLAIM_CODE_RESULT { success:false, code, message, retryable,
 * retryAfterSeconds }:
 *   PAIRING_RECENTLY_REVOKED        (409, retryable; retry_after_seconds = the claim-code TTL, 60)
 *   PAIRING_USER_INVALID            (403, permanent)
 *   SESSION_REVOCATION_LOOKUP_ERROR (503, retryable)
 * Returns null for anything else - a success, an unknown code, or an older extension that sends no code - so the
 * caller keeps its existing message (backward compatible).
 */

/** What the extension sends back for a claim code. Older builds send only { success, message }. */
export interface ClaimCodeResult {
  success?: boolean;
  message?: string;
  code?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
  /** Extension RC8.4: the session was kept but is not verified yet (code ACCEPT_UNVERIFIED) - not a refusal. */
  pending?: boolean;
}

const DEFAULT_RETRY_AFTER_SECONDS = 60;

export function pairingRefusalText(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as ClaimCodeResult;
  if (r.success === true) return null;
  switch (r.code) {
    case 'PAIRING_RECENTLY_REVOKED': {
      const n = r.retryAfterSeconds;
      const seconds = typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_RETRY_AFTER_SECONDS;
      return `Extension access was just revoked. Wait ${seconds} seconds, then connect again.`;
    }
    case 'PAIRING_USER_INVALID':
      return "This Omnivyra account can't pair an extension. Sign in as an active member of this company.";
    case 'SESSION_REVOCATION_LOOKUP_ERROR':
      return "Omnivyra couldn't check this extension's access just now. Try again in a moment.";
    default:
      return null;
  }
}

/**
 * UAT-04 (owner 2026-12-03): the revocation cooldown has an END. The server's 409 PAIRING_RECENTLY_REVOKED carries
 * retry_after_seconds (pages/api/extension/redeem.ts: the claim-code TTL); the extension relays it as
 * retryAfterSeconds. The page keeps the server's deadline (receivedAt + retryAfterSeconds), counts down to it, and
 * drops the warning once it has passed - or at once when a pairing succeeds. Nothing here shortens the cooldown: the
 * server refuses every redeem inside it whatever the page shows.
 */
export function cooldownDeadlineMs(result: unknown, nowMs: number): number | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as ClaimCodeResult;
  if (r.success === true || r.code !== 'PAIRING_RECENTLY_REVOKED') return null;
  const n = r.retryAfterSeconds;
  const seconds = typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_RETRY_AFTER_SECONDS;
  return nowMs + seconds * 1000;
}

/** Whole seconds left until the deadline (0 = the server's cooldown has passed). */
export function cooldownSecondsLeft(deadlineMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

/** The countdown wording: the same sentence as pairingRefusalText, with the seconds actually left. */
export function cooldownText(secondsLeft: number): string {
  return `Extension access was just revoked. Wait ${secondsLeft} ${secondsLeft === 1 ? 'second' : 'seconds'}, then connect again.`;
}

/** A refused pairing as an Error that keeps the server's code and cooldown deadline (Engagement Connect). */
export class PairingRefusalError extends Error {
  readonly code: string | null;
  readonly cooldownUntilMs: number | null;
  constructor(message: string, code: string | null, cooldownUntilMs: number | null) {
    super(message);
    this.name = 'PairingRefusalError';
    this.code = code;
    this.cooldownUntilMs = cooldownUntilMs;
  }
}

/** The Error to throw for a refused claim-code result (fallback = the caller's existing message). */
export function pairingRefusalError(result: unknown, fallback: string, nowMs: number = Date.now()): PairingRefusalError {
  const r = (result && typeof result === 'object' ? result : {}) as ClaimCodeResult;
  return new PairingRefusalError(
    pairingRefusalText(result) ?? (r.message || fallback),
    typeof r.code === 'string' ? r.code : null,
    cooldownDeadlineMs(result, nowMs),
  );
}
