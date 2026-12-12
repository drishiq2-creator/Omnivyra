/**
 * The OAuth scopes a Meta (Facebook / Instagram) user ACTUALLY granted, read from Graph `GET /me/permissions`.
 *
 * Why (3E matrix, CT 2026-12-12): Meta's token-exchange responses carry no `scope`, so the callbacks persisted an
 * EMPTY granted set - a false "nothing granted". /me/permissions is Meta's authoritative per-permission status.
 *
 * Rules:
 *   - the token goes in the Authorization header, NEVER in the URL (no access_token query parameter);
 *   - only status "granted" counts (declined / expired are not granted);
 *   - a READ FAILURE is never "no scopes": HTTP error, network error, malformed body, or an empty granted list (a
 *     valid token always has at least public_profile) -> { ok: false }. Callers then write NOTHING and keep the
 *     previous value;
 *   - never throws; never logs a token value.
 */
import { safeFetch } from '../../lib/security/safeFetch';

// Same Graph version as metaAuthService.META_GRAPH_VERSION. It is not imported from there, because that module loads
// the DB client and the token store; metaLongLivedToken.ts does the same. metaGrantedScopes.test.ts fails if the two
// versions diverge.
export const META_GRAPH_VERSION_FOR_PERMISSIONS = 'v22.0';
export const META_PERMISSIONS_URL = `https://graph.facebook.com/${META_GRAPH_VERSION_FOR_PERMISSIONS}/me/permissions`;
const TIMEOUT_MS = 10_000;

export type MetaGrantedScopesResult =
  | { ok: true; scopes: string[] }
  | { ok: false; reason: 'no_token' | 'network' | 'malformed' | 'empty' | `http_${number}` };

type FetchLike = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export async function fetchMetaGrantedScopes(
  accessToken: string,
  fetchImpl: FetchLike = safeFetch as unknown as FetchLike,
): Promise<MetaGrantedScopesResult> {
  if (typeof accessToken !== 'string' || !accessToken.trim()) return { ok: false, reason: 'no_token' };
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(META_PERMISSIONS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // the error text may carry the request (and so the token): never logged or returned
    return { ok: false, reason: 'network' };
  }
  if (!res.ok) return { ok: false, reason: `http_${res.status}` };
  let body: unknown;
  try { body = await res.json(); } catch { return { ok: false, reason: 'malformed' }; }
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return { ok: false, reason: 'malformed' };
  const granted = new Set<string>();
  for (const entry of data) {
    const permission = (entry as { permission?: unknown })?.permission;
    const status = (entry as { status?: unknown })?.status;
    if (typeof permission !== 'string' || typeof status !== 'string') return { ok: false, reason: 'malformed' };
    if (status === 'granted' && permission.trim()) granted.add(permission.trim());
  }
  if (granted.size === 0) return { ok: false, reason: 'empty' };
  return { ok: true, scopes: [...granted].sort() };
}
