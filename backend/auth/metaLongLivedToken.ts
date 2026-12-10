/**
 * Meta (Facebook / Instagram via Facebook Login) token lifetimes, in ONE place.
 *
 * G-01 (2026-12-08): every Meta callback stamped the Page token it stored with the
 * USER token's ~60-day expiry. Meta rows carry no refresh token, so the refresh
 * job skips them, and on day 60 the lifecycle derivation wrote
 * PROVIDER_REAUTH_REQUIRED, after which every use attempted an impossible
 * refresh and stopped. Production FB/IG matched that exactly.
 *
 * Meta: a Page access token obtained with a long-lived user token has no expiry
 * date ("Long-lived Page access tokens ... do not have an expiration date",
 * developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived).
 * A Page token obtained with a SHORT-lived user token expires with it (about an
 * hour), so the long-lived exchange is not optional: a failed exchange is
 * refused (fail honest), never stored as if it were long-lived.
 *
 * "No expiry" is not "valid forever": revocation (password change, app removed,
 * Page role lost) is detected by the health probe (Graph error 190/102 →
 * unauthorised) and by use (ingestion/publish classify 190/102 as auth).
 */

import { safeFetch } from '../../lib/security/safeFetch';

/** Meta documents long-lived user tokens as ~60 days; used only when `expires_in` is absent. */
export const META_LONG_LIVED_USER_TOKEN_DEFAULT_SECONDS = 60 * 24 * 60 * 60;

export type MetaLongLivedExchange =
  | { ok: true; accessToken: string; expiresAt: string; scope: string | null }
  | { ok: false; httpStatus: number | null };

type FetchLike = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

/** The Graph token endpoint. A constant: no caller-influenced URL reaches the network here. */
export const META_OAUTH_TOKEN_URL = 'https://graph.facebook.com/v22.0/oauth/access_token';

/**
 * Exchange a short-lived Meta user token for a long-lived one. Returns `ok: false`
 * (never a fallback token) when Meta does not issue one. Nothing here logs a token.
 */
export async function exchangeForLongLivedMetaUserToken(
  shortLivedToken: string,
  credentials: { client_id: string; client_secret: string },
  fetchImpl: FetchLike = safeFetch,
  now: () => number = Date.now,
): Promise<MetaLongLivedExchange> {
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    // Native base gates 12-10 (check-outbound-ssrf + TOKEN-URL-1 class): the secret and the short-lived token travel
    // in a POST form body, never in the URL (URLs reach logs, proxies and error text). Default transport: safeFetch.
    response = await fetchImpl(META_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'fb_exchange_token',
        client_id: credentials.client_id,
        client_secret: credentials.client_secret,
        fb_exchange_token: shortLivedToken,
      }).toString(),
    });
  } catch {
    return { ok: false, httpStatus: null };
  }
  if (!response.ok) return { ok: false, httpStatus: response.status };
  const body = await response.json().catch(() => null);
  const accessToken = typeof body?.access_token === 'string' && body.access_token ? body.access_token : null;
  if (!accessToken) return { ok: false, httpStatus: response.status };
  const expiresIn = Number(body?.expires_in);
  const seconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : META_LONG_LIVED_USER_TOKEN_DEFAULT_SECONDS;
  return {
    ok: true,
    accessToken,
    expiresAt: new Date(now() + seconds * 1000).toISOString(),
    scope: typeof body?.scope === 'string' ? body.scope : null,
  };
}

/**
 * Expiry to STORE for a Page access token. `null` (no expiry) when it was
 * derived from a long-lived user token; otherwise the user token's own expiry.
 */
export function metaPageTokenExpiresAt(input: {
  derivedFromLongLivedUserToken: boolean;
  userTokenExpiresAt: string | null;
}): string | null {
  return input.derivedFromLongLivedUserToken ? null : input.userTokenExpiresAt;
}

/** Graph error codes that mean the credential itself is invalid or expired. */
export const META_AUTH_ERROR_CODES: ReadonlySet<number> = new Set([102, 190]);

/** True when a Graph error body (`{ error: { code } }`) says the token is invalid. */
export function isMetaAuthErrorBody(body: unknown): boolean {
  const code = Number((body as { error?: { code?: unknown } } | null)?.error?.code);
  return META_AUTH_ERROR_CODES.has(code);
}
