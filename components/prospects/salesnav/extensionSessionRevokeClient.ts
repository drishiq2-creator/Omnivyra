/**
 * D5 (owner 2026-12-03) - the web app's client for the EXISTING POST /api/extension-sessions/revoke (81f04007b,
 * pages/api/extension-sessions/revoke.ts). One request, classified into a closed outcome set; it never throws.
 *
 * Classification rules (the lost-response rule: a request whose outcome we cannot see claims nothing):
 *   - 'revoked'      ONLY for a 200 carrying success === true AND a string revoked_before;
 *   - 'unknown'      for a network failure (apiFetch's synthetic 503), any 5xx, a thrown request, or a malformed 200;
 *   - 'unavailable'  for a 404 that is not the tenant guard's ORG_NOT_FOUND (the route is not deployed yet) - the
 *                    route never ran, so nothing was revoked. A 503 REVOCATION_UNAVAILABLE is ALSO "may not be
 *                    available yet", but the server cannot tell a missing migration from a transient store error, so
 *                    it stays 'unknown' (its words say both);
 *   - 'refused'      for 400/401/403/404 ORG_NOT_FOUND/409/other 4xx: the server said no.
 */
import { apiFetch } from '@/lib/apiFetch';

export type ExtensionProductChoice = 'salesnav' | 'linkedin_engagement' | 'both';

/**
 * G F-5: the server's role SET (pages/api/extension-sessions/revoke.ts ADMIN_ROLES; a source-pin test keeps them
 * equal), case-sensitive like requireRoleIn. NOT full parity: the server checks the MEMBERSHIP role, while the page only
 * has CompanyContext.userRole - see canSeeRevokeAdminControls for the one known synthetic role. Display only: the
 * server re-checks.
 */
export const REVOKE_ADMIN_ROLES: readonly string[] = Object.freeze(['COMPANY_ADMIN', 'ADMIN', 'SUPER_ADMIN']);
export function isRevokeAdminRole(role: string | null | undefined): boolean {
  return typeof role === 'string' && REVOKE_ADMIN_ROLES.includes(role);
}

/**
 * G delta-1 F5-a: a legacy platform super-admin session (cookie; company-profile mode=list legacy branch) is given a
 * SYNTHETIC 'SUPER_ADMIN' for every company, with CompanyContext user.userId 'legacy_super_admin'. It is no membership,
 * and the revoke route refuses that session (BRIDGE_NOT_TENANT), so its admin controls are hidden. This is the only
 * synthetic role identified on this client; any other role is still re-checked by the server (403 rendered plainly).
 *
 * Who rewrites which role (G delta-2): the SERVER (company-profile mode=list, normalizeListRole, index.ts:234) rewrites
 * only 'ADMIN' to 'COMPANY_ADMIN'. The CLIENT's normalizeCompanyRole (CompanyContext.tsx:86-93) rewrites 'ADMIN' and
 * 'SUPER_ADMIN' to 'COMPANY_ADMIN' on the normal (Supabase session) path. The legacy cookie path
 * (loadContentArchitectContext) stores roles raw, which is how a synthetic 'SUPER_ADMIN' reaches userRole.
 */
export const LEGACY_SUPER_ADMIN_USER_ID = 'legacy_super_admin';
export function canSeeRevokeAdminControls(who: { userRole: string | null | undefined; userId: string | null | undefined }): boolean {
  return isRevokeAdminRole(who.userRole) && who.userId !== LEGACY_SUPER_ADMIN_USER_ID;
}

/** G F-7: revoked_before in the viewer's local time with the time zone named; an unparseable value is shown as given. */
export function formatRevokedBefore(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  });
}
export type RevokeScope = 'self' | 'user' | 'company';

export interface RevokeRequest {
  organizationId: string;
  scope: RevokeScope;
  userId?: string;
  product: ExtensionProductChoice;
}

export type RevokeOutcome =
  | { kind: 'revoked'; revokedBefore: string }
  | { kind: 'refused' | 'unavailable' | 'unknown'; status: number | null; code: string | null; message: string };

/** The exact JSON body for the API. 'both' omits product (the server's NULL = every product). */
export function revokeRequestBody(r: RevokeRequest): Record<string, string> {
  const body: Record<string, string> = { organization_id: r.organizationId, scope: r.scope };
  if (r.scope === 'user' && r.userId) body.user_id = r.userId;
  if (r.product !== 'both') body.product = r.product;
  return body;
}

const UNKNOWN_NETWORK = "We couldn't reach Omnivyra, so the revocation state is unknown. Please try again.";
const UNKNOWN_SERVER = 'Omnivyra did not confirm the revocation, so the revocation state is unknown. Please try again.';

const FORBIDDEN_TEXT: Record<string, string> = {
  INSUFFICIENT_ROLE: "Only a Company Admin can revoke other people's extension sessions. Nothing was revoked.",
  NOT_A_MEMBER: 'You are not an active member of this company. Nothing was revoked.',
  STALE_MEMBERSHIP: 'You are not an active member of this company. Nothing was revoked.',
  ORG_INACTIVE: 'This company is suspended or no longer active. Nothing was revoked.',
  BRIDGE_NOT_TENANT: 'This needs a normal Omnivyra sign-in, not the platform admin session. Nothing was revoked.',
};

function refusalText(status: number, code: string | null): RevokeOutcome {
  const refused = (message: string): RevokeOutcome => ({ kind: 'refused', status, code, message });
  if (status === 401) return refused('You are signed out of Omnivyra. Sign in again, then retry. Nothing was revoked.');
  if (status === 403) return refused((code && FORBIDDEN_TEXT[code]) || "You don't have permission to do this. Nothing was revoked.");
  if (status === 404) {
    if (code === 'ORG_NOT_FOUND') return refused('This company was not found. Nothing was revoked.');
    return { kind: 'unavailable', status, code, message: 'Revocation is not available yet. Nothing was revoked.' };
  }
  if (status === 409) {
    return refused('Omnivyra refused this revocation because of a conflicting change. Nothing was confirmed revoked. Reload the page and try again.');
  }
  if (status === 400) {
    if (code === 'USER_REQUIRED') return refused('Choose a person first. Nothing was revoked.');
    return refused('Omnivyra rejected this request as incomplete. Nothing was revoked.');
  }
  return refused(`Omnivyra refused this request (HTTP ${status}). Nothing was confirmed revoked.`);
}

export async function revokeExtensionSessions(r: RevokeRequest): Promise<RevokeOutcome> {
  let res: Response;
  try {
    res = await apiFetch('/api/extension-sessions/revoke', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(revokeRequestBody(r)),
    });
  } catch {
    return { kind: 'unknown', status: null, code: null, message: UNKNOWN_NETWORK };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  // the tenant guard answers { error: <text>, code: <reason> }; the handler answers { error: <CODE> }
  const code = body && typeof body.code === 'string' ? body.code : body && typeof body.error === 'string' ? body.error : null;
  if (res.status === 200) {
    if (body && body.success === true && typeof body.revoked_before === 'string' && body.revoked_before) {
      return { kind: 'revoked', revokedBefore: body.revoked_before };
    }
    return { kind: 'unknown', status: 200, code, message: UNKNOWN_SERVER };
  }
  if (res.status >= 500 || res.status < 400) {
    if (code === 'REVOCATION_UNAVAILABLE') {
      return {
        kind: 'unknown', status: res.status, code,
        message: 'Revocation is not available yet, or the revocation service could not be reached, so the revocation state is unknown. Please try again.',
      };
    }
    if (code === 'Network unreachable') return { kind: 'unknown', status: res.status, code, message: UNKNOWN_NETWORK };
    return { kind: 'unknown', status: res.status, code, message: UNKNOWN_SERVER };
  }
  return refusalText(res.status, code);
}
