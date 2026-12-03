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
