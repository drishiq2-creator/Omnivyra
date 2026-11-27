/**
 * Shared, side-effect-free helpers for the /api/integration-governance/* routes (TPIG Phase B, Workstream F).
 */
import type { AcceptRefusal, RequestRefusal } from './acceptanceService';
import { CERT_FAKE_PROD_MARKERS } from '../../adapters/certFakePublisher';

/**
 * OWNER BOUNDARY: the whole TPIG surface (acceptance, request, withdrawal AND the read routes + settings page, review
 * SF-4) is OFF unless TPIG_ACCEPTANCE_ENABLED is exactly the string 'true' (not 'TRUE', '1', ' true'). Off -> 404,
 * so no real tenant acceptance can be recorded, and nothing is shown, in an environment that has not opted in.
 *
 * Review SF-5: a NON-production runtime pointed at the PRODUCTION database (a developer laptop whose .env.local targets
 * Production) is refused even with the flag on, so a local run can never append undeletable acceptances to the
 * Production ledger. Production markers are the repository's existing list (CERT_FAKE_PROD_MARKERS); only
 * VERCEL_ENV === 'production' exactly counts as the Production runtime.
 */
const DB_TARGET_VARS = ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_POOLER_URL', 'SUPABASE_POOLER_DB_URL', 'DATABASE_URL'];
export function tpigAcceptanceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  try {
    if (env.TPIG_ACCEPTANCE_ENABLED !== 'true') return false;
    if (env.VERCEL_ENV === 'production') return true;
    const target = DB_TARGET_VARS.map((k) => String(env[k] ?? '')).join(' ').toLowerCase();
    return !CERT_FAKE_PROD_MARKERS.some((m) => target.includes(m.toLowerCase()));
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
    case 'idempotency_conflict':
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
    case 'agreement_not_approved':
      return 409;
    case 'membership_unknown':
    case 'write_failed':
      return 503;
    default:
      return 400;
  }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
