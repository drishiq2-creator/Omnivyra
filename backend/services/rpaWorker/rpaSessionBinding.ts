import { ownedDbTable } from '../../db/writeOwner';

/**
 * Review2 S3-4: who may bind a provider account's browser session to an
 * organization. The login routes (/api/rpa/auth/save-session, /complete) take
 * provider_account_id FROM THE CLIENT (RPA_LOGIN_DISABLED keeps them closed);
 * until a server-side check of the logged-in account exists (an ACTIVATION
 * PREREQUISITE - docs/automation-control-plane/SESSION-STORE-ACTIVATION.md),
 * the store refuses, fail closed:
 *   - an account already bound (any non-revoked row) to ANOTHER organization
 *     (also enforced by the partial unique index uq_rpa_sessions_bound_account,
 *     migration 20270315000010);
 *   - within the organization, overwriting a row bound by a DIFFERENT user,
 *     unless the caller holds the admin role the repo uses for connector
 *     actions on someone else's connection (COMPANY_ADMIN / SUPER_ADMIN, as
 *     pages/api/community-ai/connectors/[platform].ts disconnect);
 *   - an unreadable binding state (a failed read is not "unbound").
 * A revoked row binds nothing (the account was disconnected).
 */
export const RPA_SESSION_BINDING_ADMIN_ROLES: ReadonlySet<string> = new Set(['COMPANY_ADMIN', 'SUPER_ADMIN']);

export type RpaSessionBindingRefusal =
  | 'RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG'
  | 'RPA_SESSION_BOUND_BY_OTHER_USER'
  | 'RPA_SESSION_BINDING_UNREADABLE';

export const RPA_SESSION_BINDING_HTTP_STATUS: Record<RpaSessionBindingRefusal, number> = {
  RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG: 409,
  RPA_SESSION_BOUND_BY_OTHER_USER: 403,
  RPA_SESSION_BINDING_UNREADABLE: 503,
};

export function isRpaSessionBindingRefusal(code: unknown): code is RpaSessionBindingRefusal {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(RPA_SESSION_BINDING_HTTP_STATUS, code);
}

export async function checkRpaSessionBinding(
  key: { organizationId: string; platform: string; providerAccountId: string },
  actor: { actorUserId?: string | null; actorIsAdmin?: boolean },
): Promise<{ ok: true } | { ok: false; code: RpaSessionBindingRefusal }> {
  let rows: Array<Record<string, unknown>>;
  try {
    const { data, error } = await ownedDbTable('rpa_sessions')
      .select('organization_id, session_state, bound_by_user_id')
      .eq('platform', key.platform)
      .eq('provider_account_id', key.providerAccountId);
    if (error || !Array.isArray(data)) return { ok: false, code: 'RPA_SESSION_BINDING_UNREADABLE' };
    rows = data as Array<Record<string, unknown>>;
  } catch {
    return { ok: false, code: 'RPA_SESSION_BINDING_UNREADABLE' };
  }
  for (const row of rows) {
    if (row.session_state === 'revoked') continue;
    if (row.organization_id !== key.organizationId) return { ok: false, code: 'RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG' };
    const boundBy = typeof row.bound_by_user_id === 'string' && row.bound_by_user_id ? row.bound_by_user_id : null;
    if (boundBy && boundBy !== (actor.actorUserId ?? null) && actor.actorIsAdmin !== true) {
      return { ok: false, code: 'RPA_SESSION_BOUND_BY_OTHER_USER' };
    }
  }
  return { ok: true };
}
