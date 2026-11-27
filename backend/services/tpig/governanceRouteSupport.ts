/**
 * Shared, side-effect-free helpers for the /api/integration-governance/* routes (TPIG Phase B, Workstream F).
 */
import type { AcceptRefusal, RequestRefusal } from './acceptanceService';

/**
 * OWNER BOUNDARY: acceptance, request and withdrawal are OFF unless TPIG_ACCEPTANCE_ENABLED is exactly the string
 * 'true' (not 'TRUE', '1', ' true'). Off -> the routes answer 404, so no real tenant acceptance can be recorded in an
 * environment that has not opted in.
 */
export function tpigAcceptanceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  try {
    return env.TPIG_ACCEPTANCE_ENABLED === 'true';
  } catch {
    return false;
  }
}

/** The company id the caller ASKS for (query only). It is only trusted after requireTenantAccess verified it. */
export function requestedCompanyId(query: Record<string, unknown> | undefined): string | undefined {
  const v = query?.companyId ?? query?.company_id;
  return typeof v === 'string' ? v : undefined;
}

export function acceptRefusalStatus(code: AcceptRefusal): number {
  switch (code) {
    case 'not_company_admin':
      return 403;
    case 'stale_text':
    case 'agreement_not_approved':
    case 'agreement_unavailable':
    case 'platform_selection_unresolved':
      return 409;
    case 'membership_unknown':
    case 'write_failed':
      return 503;
    default:
      // tenant_unresolved, no_user, provider_unresolved, authority_not_confirmed, legal_name_required, name_required,
      // invalid_timezone, invalid_idempotency_key, declarations_incomplete, scope_not_covered
      return 400;
  }
}

export function requestRefusalStatus(code: RequestRefusal): number {
  switch (code) {
    case 'not_a_member':
      return 403;
    case 'membership_unknown':
    case 'write_failed':
      return 503;
    default:
      return 400;
  }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
