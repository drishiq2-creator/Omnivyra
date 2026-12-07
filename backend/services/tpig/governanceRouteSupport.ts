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
 * Review SF-5 (+ re-review): a runtime that is NOT the deployed Production function, pointed at the PRODUCTION
 * database (e.g. a laptop whose .env.local came from `vercel env pull --environment production`, which carries
 * VERCEL_ENV=production too), is refused even with the flag on, so a local run can never append undeletable acceptances
 * to the Production ledger. The deployed Production runtime is VERCEL_ENV === 'production' AND a serverless-runtime
 * marker that only the platform sets at execution time (AWS_LAMBDA_FUNCTION_NAME / AWS_EXECUTION_ENV) - never present
 * in a pulled env file. The Production database is recognised by its PROJECT REF only (CERT_FAKE_PROD_MARKERS[0]); the
 * regional pooler host is shared by other projects and is not used (re-review N-6).
 * Fail closed: anything unexpected answers false. Activation must verify the marker on the live Production function.
 */
export const TPIG_PROD_PROJECT_REF = CERT_FAKE_PROD_MARKERS[0];
const DB_TARGET_VARS = ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_POOLER_URL', 'SUPABASE_POOLER_DB_URL', 'DATABASE_URL'];
export function isDeployedProductionRuntime(env: Record<string, string | undefined> = process.env): boolean {
  return env.VERCEL_ENV === 'production' && !!(env.AWS_LAMBDA_FUNCTION_NAME || env.AWS_EXECUTION_ENV);
}
export function tpigAcceptanceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  try {
    if (env.TPIG_ACCEPTANCE_ENABLED !== 'true') return false;
    if (isDeployedProductionRuntime(env)) return true;
    const target = DB_TARGET_VARS.map((k) => String(env[k] ?? '')).join(' ').toLowerCase();
    return !target.includes(TPIG_PROD_PROJECT_REF.toLowerCase());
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
    case 'agreement_placeholder':
    case 'agreement_unavailable':
    case 'platform_selection_unresolved':
    case 'idempotency_conflict':
    case 'already_accepted_current_version':
      return 409;
    case 'membership_unknown':
    case 'write_failed':
    case 'acceptance_state_unreadable':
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
