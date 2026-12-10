import { randomUUID } from 'crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { ownedDbTable } from '../../db/writeOwner';
import { normalizePermissionRole, Role } from '../../services/rbacService';
import { salesNavRouteGate } from '../../services/salesNav/gate';
import { issueRemoteLoginToken } from '../../services/rpaWorker/rpaAuthTokens';

/**
 * C6 (option A1): POST /api/salesnav/remote-login/token?companyId=... - mints the SINGLE-USE token the browser presents
 * to the worker's sign-in WebSocket (backend/workers/remoteLoginGateway.ts). Nothing is launched here.
 *
 * Order (each step refuses; nothing is minted before the last):
 *   1. the web switch SALESNAV_REMOTE_LOGIN_ENABLED is exactly 'true'           else 404 (indistinguishable from absent)
 *   2. POST                                                                     else 405
 *   3. the caller is a member of the company (requireTenantAccess, NO platform-admin bypass: a user signs in only for
 *      themselves) with a role in REMOTE_LOGIN_ROLES                            else 401 / 403
 *   4. the Sales Navigator RPA route gate for this company: SALESNAV_RPA_LEGAL_CLEARED, the company flags
 *      salesnav_extraction + salesnav_transport_rpa, a FINAL notice and the acknowledgement for transport 'rpa'
 *                                                                               else 403 GATE_CLOSED (+ reason)
 *   5. the worker endpoint is configured (SALESNAV_REMOTE_LOGIN_WS_URL, wss:// only)  else 503 NOT_CONFIGURED
 *   6. a token bound to (company, user, a NEW login-session id, salesnav_read), 60 s, single use.
 * The response is no-store; the token is never logged.
 */

export const REMOTE_LOGIN_WEB_SWITCH = 'SALESNAV_REMOTE_LOGIN_ENABLED';
export const REMOTE_LOGIN_WS_URL_ENV = 'SALESNAV_REMOTE_LOGIN_WS_URL';
/** Owner 2026-12-07: only a Company Admin may connect a LinkedIn account for Sales Navigator (server sign-in). */
export const REMOTE_LOGIN_ROLES: readonly string[] = [Role.COMPANY_ADMIN];

export interface RemoteLoginTokenDeps {
  readonly env?: Record<string, string | undefined>;
  readonly requireTenant?: typeof requireTenantAccess;
  readonly gate?: typeof salesNavRouteGate;
  readonly issue?: typeof issueRemoteLoginToken;
  readonly newId?: () => string;
  /** G-FLOW N-7: can a sealed session be stored at all? (default: the 20270315000010 columns are readable) */
  readonly storeReady?: (organizationId: string) => Promise<SessionStoreReadiness>;
}

/**
 * G-FLOW N-7: preflight - the session store must be the 20270315000010 shape (else the user would complete a LinkedIn
 * sign-in that cannot be saved). Reads ONLY column names' worth: this company's rows, no storage_state, at most one.
 */
export type SessionStoreReadiness = 'ready' | 'not_ready' | 'unreadable';
/**
 * CI static gate (dropped-supabase-error, shape B): a failed read is never reported as an answer. 'not_ready' ONLY when
 * the database ANSWERED that the table or a column is missing (the migration is not applied: 42703 / 42P01, or
 * PostgREST's PGRST204 / PGRST205); any other error, or a throw, is 'unreadable' - the route refuses either way (503),
 * but says which.
 */
const STORE_SHAPE_MISSING = new Set(['42703', '42P01', 'PGRST204', 'PGRST205']);
export async function sessionStoreReady(organizationId: string): Promise<SessionStoreReadiness> {
  let r: { data?: unknown; error?: { code?: unknown } | null } | null | undefined;
  try {
    r = await ownedDbTable('rpa_sessions')
      .select('organization_id, provider_account_id, session_state, encryption_key_id, bound_by_user_id, reauth_reason, revoked_at')
      .eq('organization_id', organizationId).limit(1);
  } catch { return 'unreadable'; }
  if (!r) return 'unreadable';
  // G round-3 NB-6: a null error is not an answer - 'ready' only when rows came back as an array
  if (!r.error) return Array.isArray(r.data) ? 'ready' : 'unreadable';
  return STORE_SHAPE_MISSING.has(String(r.error.code ?? '')) ? 'not_ready' : 'unreadable';
}

export async function remoteLoginTokenHandler(req: NextApiRequest, res: NextApiResponse, deps: RemoteLoginTokenDeps = {}) {
  const env = deps.env ?? process.env;
  if (env[REMOTE_LOGIN_WEB_SWITCH] !== 'true') return res.status(404).json({ error: 'NOT_FOUND' });
  if ((req.method ?? 'GET').toUpperCase() !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' }); }
  const raw = req.query?.companyId ?? req.query?.company_id;
  const companyId = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  // ROUTE-AUTH-001: the primitive is INVOKED directly; deps only for tests
  const tenant = deps.requireTenant
    ? await deps.requireTenant(req, res, companyId, { noPlatformBypass: true })
    : await requireTenantAccess(req, res, companyId, { noPlatformBypass: true });
  if (!tenant) return;
  // TODO(B2): who may START a sign-in is decided here (today: the caller's own Company Admin role). The owner-redeemed
  // invitation model - the sign-in bound to the account OWNER, not the admin who starts it - replaces this check once
  // its migration version is assigned. Do not change the role model before that (SN Agent C rework, 2026-12-08).
  const role = tenant.role ? normalizePermissionRole(tenant.role) : null;
  if (!role || !REMOTE_LOGIN_ROLES.includes(role)) return res.status(403).json({ error: 'ROLE_NOT_ALLOWED' });
  const gate = await (deps.gate ?? salesNavRouteGate)({ organizationId: String(companyId), initiatedBy: tenant.userId }, 'rpa');
  if (!gate || gate.allowed !== true) return res.status(403).json({ error: 'GATE_CLOSED', reason: gate?.reason ?? 'unknown' });
  const wsUrl = String(env[REMOTE_LOGIN_WS_URL_ENV] ?? '').trim();
  let okUrl = false;
  try { const u = new URL(wsUrl); okUrl = u.protocol === 'wss:' && !u.username && !u.password && !u.search && !u.hash; } catch { okUrl = false; }
  if (!okUrl) return res.status(503).json({ error: 'NOT_CONFIGURED' });
  const store = await (deps.storeReady ?? sessionStoreReady)(String(companyId)).catch((): SessionStoreReadiness => 'unreadable');
  if (store === 'not_ready') return res.status(503).json({ error: 'STORE_NOT_READY' });
  if (store !== 'ready') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  const loginSessionId = (deps.newId ?? randomUUID)();
  let minted: { token: string; expires_at: number };
  try {
    minted = (deps.issue ?? issueRemoteLoginToken)({ organization_id: String(companyId), user_id: tenant.userId, login_session_id: loginSessionId });
  } catch {
    return res.status(503).json({ error: 'TOKEN_UNAVAILABLE' });
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({
    token: minted.token, expiresAt: minted.expires_at, loginSessionId, wsUrl, protocol: 'omnivyra.remote-login.v1',
  });
}
