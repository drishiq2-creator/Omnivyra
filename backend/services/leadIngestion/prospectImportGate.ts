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
 * GENERAL AVAILABILITY (owner brief 2026-12-07 §2): the steps above are the PILOT mode, still the default and
 * unchanged. `PROSPECT_IMPORT_AVAILABILITY=general` switches to resolveGeneralAvailabilityGate below (platform
 * availability + explicit tenant restriction/grant + subscription entitlement, no per-company activation);
 * `=off` closes every tenant. See prospectImportEntitlement.ts.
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
import { evaluateFeatureFlag, evaluateFeatureFlagStrict, evaluateFeatureFlagTriState, type FeatureFlagTriState } from '../featureFlagService';
import { isPiLdbSchemaReady } from '../leadIntelligence/piLdbSchemaReady';
import { isLeadIngestionEnabled, LEAD_INGESTION_FLAG_KEY, resolveLeadIngestionGate } from './orchestrator';
import {
  resolveProspectImportEntitlement,
  resolveProspectImportPlatformMode,
  type ProspectImportEntitlement,
  type ProspectImportPlatformMode,
} from './prospectImportEntitlement';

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
  // GA: an entitlement that could not be READ is the same kind of unknown as an unreadable flag.
  return /^(ingestion:)?flag_evaluation_failed(:|$)/.test(reason) || /^entitlement_unavailable(:|$)/.test(reason);
}

/** GA closed-gate wording. Each names the layer that closed it, so the company goes to the right owner. */
export const PROSPECT_IMPORT_PLATFORM_OFF_MESSAGE =
  "Prospect import is not available on this platform at the moment. Your company's access is unchanged.";
export const PROSPECT_IMPORT_RESTRICTED_MESSAGE =
  'Prospect import has been restricted for your company by the platform administrator.';
export const PROSPECT_IMPORT_NOT_ENTITLED_MESSAGE =
  "Prospect import is not included in your company's subscription.";

export function prospectImportClosedMessage(reason: string): string {
  if (reason === 'schema_not_ready') return PROSPECT_IMPORT_SCHEMA_NOT_READY_MESSAGE;
  if (isProspectImportGateEvaluationFailure(reason)) return PROSPECT_IMPORT_STATUS_UNREADABLE_MESSAGE;
  if (reason === 'platform:off') return PROSPECT_IMPORT_PLATFORM_OFF_MESSAGE;
  if (reason.startsWith('tenant_restricted:')) return PROSPECT_IMPORT_RESTRICTED_MESSAGE;
  if (reason.startsWith('not_entitled:')) return PROSPECT_IMPORT_NOT_ENTITLED_MESSAGE;
  return 'Prospect import is not enabled.';
}

type GateDeps = {
  ingestionGate?: typeof resolveLeadIngestionGate;
  schemaReady?: () => boolean;
  evaluate?: typeof evaluateFeatureFlag;
  /** Default TRUE. False skips the PI-LDB schema switch (step 2) only - see the header. */
  requireSchemaReady?: boolean;
  /** GA: the platform mode (default: PROSPECT_IMPORT_AVAILABILITY, see prospectImportEntitlement.ts). */
  platformMode?: ProspectImportPlatformMode;
  /** GA: the tri-state flag reader (general mode only). */
  evaluateTriState?: typeof evaluateFeatureFlagTriState;
  /** GA: the subscription entitlement (general mode only). */
  entitlement?: (organizationId: string) => Promise<ProspectImportEntitlement>;
  /** GA: the global ingestion kill switch (general mode only; pilot reads it inside the ingestion gate). */
  ingestionEnabled?: () => boolean;
};

/**
 * GENERAL AVAILABILITY (owner brief 2026-12-07 §2) - `PROSPECT_IMPORT_AVAILABILITY=general`. In order, each step
 * refusing on its own and every unknown refusing too:
 *   1. ENABLE_LEAD_INGESTION (the existing global kill switch)             -> ingestion:global_kill_switch_off
 *   2. a tenant                                                             -> ingestion:organization_required
 *   3. the PI-LDB schema switch (unless requireSchemaReady false)          -> schema_not_ready
 *   4. the tenant's `lead_ingestion` row: PRESENT and not enabled is an explicit restriction (never overridden)
 *                                                                           -> ingestion:tenant_flag:<reason>
 *      absent or enabled -> continue (an absent row no longer needs a bespoke per-company activation)
 *   5. the tenant's `prospect_import` row: PRESENT and not enabled = SUSPENDED by the Super Admin -> tenant_restricted:<r>
 *      PRESENT and enabled = an explicit Super Admin grant (e.g. a pilot tenant) -> allowed tenant_grant:<r>
 *   6. absent -> the subscription entitlement (plan model)                  -> allowed entitlement:<r> | not_entitled:<r>
 * PRECEDENCE (G1 item 4, pinned by csvGaEntitlement "tenant grant beats a plan override of 0"): the TENANT ROW is
 * decided FIRST. An explicit ENABLED prospect_import row is the Super Admin's per-tenant grant and beats every plan
 * answer, including an organization_plan_overrides value of 0 - the plan tables are not even read. Only a tenant
 * with NO row is decided by the plan model. Both rows are writable by a Super Admin only (featureFlagWritePolicy.ts).
 * Both row reads use the TRI-STATE reader, so "absent" is proven (status 200, an empty list); an unreadable row is
 * `(ingestion:)flag_evaluation_failed`, an unreadable entitlement `entitlement_unavailable` - closed, and the
 * availability status answers 503 for both. User permission (PROSPECT_INGEST) is enforced before this gate by the
 * route guard (prospectImportAccess.ts).
 */
async function resolveGeneralAvailabilityGate(organizationId: string | null | undefined, deps: GateDeps): Promise<ProspectImportGateDecision> {
  if (!(deps.ingestionEnabled ?? isLeadIngestionEnabled)()) return { allowed: false, reason: 'ingestion:global_kill_switch_off' };
  const org = String(organizationId ?? '').trim();
  if (!org) return { allowed: false, reason: 'ingestion:organization_required' };
  if (deps.requireSchemaReady !== false && !(deps.schemaReady ?? isPiLdbSchemaReady)()) return { allowed: false, reason: 'schema_not_ready' };
  const triState = deps.evaluateTriState ?? evaluateFeatureFlagTriState;

  let ingestion: FeatureFlagTriState;
  try {
    ingestion = await triState({ organizationId: org, flagKey: LEAD_INGESTION_FLAG_KEY, cohortKey: null });
  } catch (e) {
    return { allowed: false, reason: `ingestion:flag_evaluation_failed:${e instanceof Error ? e.message : String(e)}` };
  }
  if (ingestion?.state === 'present' && ingestion.enabled !== true) return { allowed: false, reason: `ingestion:tenant_flag:${ingestion.reason}` };
  if (ingestion?.state !== 'present' && ingestion?.state !== 'absent') return { allowed: false, reason: 'ingestion:flag_evaluation_failed:malformed_answer' };

  let tenant: FeatureFlagTriState;
  try {
    tenant = await triState({ organizationId: org, flagKey: PROSPECT_IMPORT_FLAG_KEY, cohortKey: null });
  } catch (e) {
    return { allowed: false, reason: `flag_evaluation_failed:${e instanceof Error ? e.message : String(e)}` };
  }
  if (tenant?.state === 'present') {
    return tenant.enabled === true
      ? { allowed: true, reason: `tenant_grant:${tenant.reason}` }
      : { allowed: false, reason: `tenant_restricted:${tenant.reason}` };
  }
  if (tenant?.state !== 'absent') return { allowed: false, reason: 'flag_evaluation_failed:malformed_answer' };

  let entitlement: ProspectImportEntitlement | undefined;
  try {
    entitlement = await (deps.entitlement ?? ((o: string) => resolveProspectImportEntitlement(o)))(org);
  } catch {
    entitlement = undefined;
  }
  if (!entitlement || entitlement.ok !== true) {
    return { allowed: false, reason: `entitlement_unavailable:${entitlement?.reason ?? 'threw'}` };
  }
  return entitlement.entitled === true
    ? { allowed: true, reason: `entitlement:${entitlement.reason}` }
    : { allowed: false, reason: `not_entitled:${entitlement.reason}` };
}

export async function resolveProspectImportGate(
  organizationId: string | null | undefined,
  deps: GateDeps = {},
): Promise<ProspectImportGateDecision> {
  const mode = deps.platformMode ?? resolveProspectImportPlatformMode().mode;
  if (mode === 'off') return { allowed: false, reason: 'platform:off' };
  if (mode === 'general') return resolveGeneralAvailabilityGate(organizationId, deps);
  // PILOT (default; unset or unrecognised PROSPECT_IMPORT_AVAILABILITY): today's gate, unchanged.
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
