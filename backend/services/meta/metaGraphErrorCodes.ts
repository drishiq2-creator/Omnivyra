/**
 * Meta Graph API error codes - ONE module for the native engagement sources (Facebook 4b, Instagram 5a) and the
 * native-source contract table (engagement/nativeSources/types.ts NATIVE_SOURCE_ERROR_TABLE). CT 2026-12-11, from G
 * on 4b: the contract had frozen Meta rate codes 4 / 17 / 32 / 613 only, so a Page Business Use Case throttle (80001)
 * fell to 'provider' (flat 15-minute backoff) instead of 'rate_limited' (doubling).
 *
 * SOURCES (read 2026-12-11; no "last updated" date shown on the pages). A code is here only when one of these pages
 * names it - nothing is inferred from a numbering pattern:
 *   - https://developers.facebook.com/docs/graph-api/overview/rate-limiting/
 *       "Throttle Error Codes": 4 (app), 17 (user), 32 (Pages API), 613 (custom rate limit).
 *       Business Use Case "Error Codes": 80000 Ads Insights, 80001 Page (Page or System User token), 80002 Instagram,
 *       80003 Custom Audience, 80004 Ads Management, 80005 LeadGen, 80006 Messenger, 80008 WhatsApp Business
 *       Management API, 80009 Catalog Management, 80014 Catalog Batch. (Listed one by one; the page states no range.)
 *   - https://developers.facebook.com/docs/graph-api/guides/error-handling/
 *       341 "Application limit reached" (downtime or throttling); 190 access token expired; 102 API Session (as
 *       OAuthException); 10 API Permission Denied; 200-299 API Permission.
 *   - https://developers.facebook.com/docs/messenger-platform/error-codes/
 *       "100 - 33 | Unsupported get request. Object with ID * does not exist, cannot be loaded due to missing
 *       permissions, or does not support this operation." (No other official page read names subcode 33.)
 *
 * THE TWO OLDER SETS - neither is changed by this module, and the relation is pinned in
 * backend/tests/unit/metaGraphErrorCodes.test.ts so neither can gain a code silently:
 *   - backend/adapters/instagramAdapter.ts GRAPH_THROTTLE_CODES = {4, 9, 17, 32, 341, 613, 80007} - the LIVE PUBLISH
 *     classifier. It keeps 9 and 80007 unchanged; this module leaves both out of the READ rate set (see
 *     META_RATE_CODES_ONLY_IN_PUBLISH_CLASSIFIER). Moving the publish classifier onto this module is a separate
 *     decision (CT 2026-12-11: not now).
 *   - backend/auth/metaLongLivedToken.ts META_AUTH_ERROR_CODES = {102, 190} - drives the TOKEN-REFRESH decision ("the
 *     credential itself is invalid"), narrower on purpose. It is a subset of isMetaGraphAuthError, which also counts
 *     the permission codes 10 and 200-299 because a native read refused for a missing permission needs a reconnect
 *     just as much (contract auth row, 3b6806dca).
 * Pure: no imports, no I/O.
 */

/** Meta codes that mean "throttled": the account backs off with doubling ('rate_limited'), whatever the HTTP status. */
export const META_GRAPH_RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
  4, 17, 32, 341, 613,
  80000, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80009, 80014,
]);

/**
 * Codes in instagramAdapter.ts GRAPH_THROTTLE_CODES that this module deliberately leaves out of the READ rate set.
 * They stay in the live publish classifier unchanged.
 */
export const META_RATE_CODES_ONLY_IN_PUBLISH_CLASSIFIER: Readonly<Record<number, string>> = {
  9: 'Instagram Content Publishing daily limit (IG error-codes reference: 400 / 9 / 2207042) - a publish limit, not a read throttle',
  80007: 'named on no official Meta page read 2026-12-11 (rate-limiting, error-handling, Messenger and Instagram error-code pages)',
};

/** True when the response is a throttle: HTTP 429, or a documented Meta rate-limit code on any status. */
export function isMetaGraphRateLimit(status: number, code: number | null | undefined): boolean {
  if (status === 429) return true;
  return typeof code === 'number' && META_GRAPH_RATE_LIMIT_CODES.has(code);
}

/** Auth (reconnect needed): code 190 / 102 / 10 / 200-299, whatever the HTTP status (Meta sends these on 400 too). */
export function isMetaGraphAuthError(_status: number, code: number | null | undefined): boolean {
  if (typeof code !== 'number') return false;
  return code === 190 || code === 102 || code === 10 || (code >= 200 && code <= 299);
}

/**
 * Not found (deleted / hidden / not visible): HTTP 404, or Meta's documented 400 + code 100 + subcode 33. A code 100
 * WITHOUT subcode 33 is an invalid parameter, not a missing object, and is NOT not-found.
 */
export function isMetaGraphNotFound(status: number, code: number | null | undefined, subcode: number | null | undefined): boolean {
  if (status === 404) return true;
  return status === 400 && code === 100 && subcode === 33;
}
