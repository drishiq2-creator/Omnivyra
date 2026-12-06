/**
 * The prospect IMPORT WIZARD gate (server). Read ONLY here (c6 2026-11-20, b3 ruling: default OFF).
 *
 * Allowed only when ALL hold, and it FAILS CLOSED on any lookup error:
 *   1. the existing lead-ingestion gate (ENABLE_LEAD_INGESTION + the tenant's `lead_ingestion` flag);
 *   2. the PI-LDB schema is applied (isPiLdbSchemaReady);
 *   3. the tenant's own `prospect_import` flag (featureFlagService; no row = OFF), flipped per pilot company with
 *      that service's activation/rollback audit.
 * Who turns it on: the owner, per pilot company, after the 0000..0007 apply (the ask goes to the owner via cb).
 *
 * Callers: the wizard's mapping routes, and every bulk ingestion route - /csv (round 30B, decision 6) and /manual and
 * /crm (D-7, owner decision 2026-12-03: prospect_import controls bulk import of any kind). One helper, not one per route.
 *
 * DECOUPLED (owner decision 2026-12-03): /manual and /crm pass `{ requireSchemaReady: false }`, which skips step 2
 * ONLY - steps 1 and 3 (and every fail-closed rule) are the same code path. The manual/crm write path touches no
 * object that only 20270211000000..07 create (evidence: d7PiLdbIndependence.test.ts), so the switch says nothing
 * about whether they can run. Those migrations were applied to Production on 2026-11-21; the switch is simply not
 * turned on yet, and requiring it here would only close /manual and /crm for everyone until it is.
 * The wizard routes and /csv keep the default (true): the wizard's mapping profiles ARE PI-LDB objects.
 */
import { evaluateFeatureFlag, evaluateFeatureFlagStrict } from '../featureFlagService';
import { isPiLdbSchemaReady } from '../leadIntelligence/piLdbSchemaReady';
import { resolveLeadIngestionGate } from './orchestrator';

export const PROSPECT_IMPORT_FLAG_KEY = 'prospect_import';

export interface ProspectImportGateDecision { allowed: boolean; reason: string }

/**
 * Review F-5 - the tenant-facing text for a CLOSED import gate. `schema_not_ready`
 * is a platform switch, not the company's flag: telling a company that holds
 * `prospect_import` that import "is not enabled" would send them to the wrong owner.
 */
export const PROSPECT_IMPORT_SCHEMA_NOT_READY_MESSAGE =
  "Prospect import is temporarily unavailable on this platform (the import data schema is not ready). Your company's access is unchanged.";
/**
 * PL-165 - a flag that could not be READ is not a flag that is off. Either layer can fail to read: this gate's own
 * `prospect_import` read (`flag_evaluation_failed:...`) or the wrapped lead-ingestion gate's (`ingestion:flag_evaluation_failed:...`).
 * Nothing was decided about the company, so the honest answer is "unavailable right now", never "not enabled".
 */
export const PROSPECT_IMPORT_STATUS_UNREADABLE_MESSAGE =
  "Prospect import is temporarily unavailable (its settings could not be read). Your company's access is unchanged; please try again shortly.";
export function isProspectImportGateEvaluationFailure(reason: string): boolean {
  return /^(ingestion:)?flag_evaluation_failed(:|$)/.test(reason);
}
export function prospectImportClosedMessage(reason: string): string {
  if (reason === 'schema_not_ready') return PROSPECT_IMPORT_SCHEMA_NOT_READY_MESSAGE;
  if (isProspectImportGateEvaluationFailure(reason)) return PROSPECT_IMPORT_STATUS_UNREADABLE_MESSAGE;
  return 'Prospect import is not enabled.';
}

export async function resolveProspectImportGate(
  organizationId: string | null | undefined,
  deps: {
    ingestionGate?: typeof resolveLeadIngestionGate;
    schemaReady?: () => boolean;
    evaluate?: typeof evaluateFeatureFlag;
    /** Default TRUE. False skips the PI-LDB schema switch (step 2) only - see the header. */
    requireSchemaReady?: boolean;
  } = {},
): Promise<ProspectImportGateDecision> {
  const ingestion = await (deps.ingestionGate ?? resolveLeadIngestionGate)(organizationId);
  if (!ingestion.allowed) return { allowed: false, reason: `ingestion:${ingestion.reason}` };
  if (deps.requireSchemaReady !== false && !(deps.schemaReady ?? isPiLdbSchemaReady)()) return { allowed: false, reason: 'schema_not_ready' };
  try {
    const result = await (deps.evaluate ?? evaluateFeatureFlag)({
      organizationId: String(organizationId),
      flagKey: PROSPECT_IMPORT_FLAG_KEY,
      cohortKey: null,
    });
    // STRICT (round 30B): only a boolean true opens it; a malformed answer (missing, a string, null) stays closed.
    return result?.enabled === true
      ? { allowed: true, reason: `tenant_flag:${result.reason}` }
      : { allowed: false, reason: `tenant_flag:${result?.reason ?? 'malformed_answer'}` };
  } catch (e) {
    return { allowed: false, reason: `flag_evaluation_failed:${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * PL-165 - the AVAILABILITY STATUS (GET /api/lead-ingestion/csv). The SAME gate, the same order and the same
 * fail-closed rules as resolveProspectImportGate, but both flag reads (the tenant's lead_ingestion flag and its
 * prospect_import flag) use the STRICT reader, so a read failure answers `flag_evaluation_failed` /
 * `ingestion:flag_evaluation_failed` (isProspectImportGateEvaluationFailure) instead of a confident `no_flag_row`.
 * Used only for the status answer; every write route keeps resolveProspectImportGate unchanged.
 */
export async function resolveProspectImportAvailability(
  organizationId: string | null | undefined,
  deps: {
    ingestionGate?: typeof resolveLeadIngestionGate;
    schemaReady?: () => boolean;
    evaluate?: typeof evaluateFeatureFlagStrict;
  } = {},
): Promise<ProspectImportGateDecision> {
  const evaluate = deps.evaluate ?? evaluateFeatureFlagStrict;
  const ingestionGate = deps.ingestionGate ?? resolveLeadIngestionGate;
  return resolveProspectImportGate(organizationId, {
    ingestionGate: (org) => ingestionGate(org, { evaluate }),
    evaluate,
    ...(deps.schemaReady ? { schemaReady: deps.schemaReady } : {}),
  });
}
