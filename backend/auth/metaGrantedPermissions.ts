/**
 * META-04 / SH-8: the grant as Meta itself reports it.
 *
 * A Meta token-exchange response is not guaranteed to carry a `scope` field, so it cannot be the evidence of
 * what the user granted. GET /me/permissions answers `data: [{ permission, status }]`; only status 'granted'
 * counts (a 'declined' or 'expired' permission was requested but is NOT held).
 *
 * Defensive by contract: ANY failure (network, timeout, non-2xx, a body that is not that list) returns null,
 * which callers store as UNKNOWN. It never returns a guess, and it never throws into an OAuth callback.
 * The token travels in the Authorization header only (never in the URL, which is logged by proxies).
 */
const META_PERMISSIONS_URL = 'https://graph.facebook.com/v22.0/me/permissions';
const META_PERMISSIONS_TIMEOUT_MS = 10_000;

export async function fetchMetaGrantedPermissions(userAccessToken: string): Promise<string[] | null> {
  if (typeof userAccessToken !== 'string' || !userAccessToken) return null;
  try {
    const res = await fetch(META_PERMISSIONS_URL, {
      headers: { Authorization: `Bearer ${userAccessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(META_PERMISSIONS_TIMEOUT_MS),
    });
    if (!res || !res.ok) return null;
    const body: unknown = await res.json();
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return null;
    const granted: string[] = [];
    for (const p of data) {
      const permission = (p as { permission?: unknown } | null)?.permission;
      const status = (p as { status?: unknown } | null)?.status;
      if (status === 'granted' && typeof permission === 'string' && permission.trim()) granted.push(permission.trim());
    }
    return granted;
  } catch {
    return null;
  }
}
