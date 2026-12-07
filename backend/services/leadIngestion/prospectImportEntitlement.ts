/**
 * CSV import GENERAL AVAILABILITY (owner brief 2026-12-07 §2, Agent B) - the platform layer and the SUBSCRIPTION
 * ENTITLEMENT layer of the prospect-import decision. The decision itself (and its order) lives in
 * prospectImportGate.ts; this module only answers two questions, and it READS ONLY - no write, no meter, no claim,
 * no credit, no price (pricing HOLD 2026-11-13: entitlement here gates ACCESS, nothing else).
 *
 * ─── 1. PLATFORM AVAILABILITY (Super Admin) ─────────────────────────────────
 * `PROSPECT_IMPORT_AVAILABILITY` (server env, read per request, the repository's existing env-switch convention):
 *   - unset / 'pilot'  -> TODAY'S behaviour, byte for byte: a tenant needs its own enabled `prospect_import` row.
 *   - 'general'        -> general availability: a tenant WITHOUT a row is decided by its subscription entitlement.
 *   - 'off'            -> CSV/bulk import closed for every tenant (manual/crm included - same gate).
 * Anything else reads as 'pilot' and says so (`unrecognised`): a typo never opens MORE than today, and never
 * closes the tenants that already have access. The table `feature_flags` cannot hold a platform-wide row
 * (organization_id NOT NULL REFERENCES companies) and no migration is added, so the platform switch is the env.
 *
 * ─── 2. SUBSCRIPTION ENTITLEMENT (Super Admin, existing plan model) ─────────
 * The EXISTING unified plan model: `plan_limits` holds limits AND feature flags (database/plan_limits_feature_
 * unification.sql: feature enabled = 1, disabled = 0), edited by the existing Super Admin plan routes
 * (/api/super-admin/plans/create, /api/admin/intelligence/plans), with the existing per-organisation
 * `organization_plan_overrides` (/api/super-admin/plans/override). Resource key: `prospect_import`.
 * Same precedence as planResolutionService (override > plan default):
 *   1. an override row for the org: monthly_limit 0 -> NOT entitled; >= 1 -> entitled; null -> no override (falls
 *      through, exactly as the existing `??` merge);
 *   2. the assigned plan's `plan_limits` row: 0 -> NOT entitled; >= 1 or null (unlimited) -> entitled;
 *   3. NO row on the plan, or NO plan assignment -> the platform DEFAULT, `PROSPECT_IMPORT_DEFAULT_ENTITLEMENT`:
 *      only the exact value 'included' includes; unset or anything else EXCLUDES (fail closed). The owner chooses.
 * Values above 1 are accepted as "entitled" and are NOT enforced as a quota here (no usage metering is added).
 *
 * PRECEDENCE vs the tenant flag (G1 item 4): this layer is consulted ONLY for a tenant with NO prospect_import row.
 * An explicit ENABLED row (Super Admin grant) beats even an override of 0 here, and an explicit DISABLED row
 * (suspension) beats an entitled plan - tenant row first, plan model second (prospectImportGate.ts, GA steps 5-6).
 *
 * FAIL CLOSED: any read error, non-200 status, non-array answer, duplicate assignment, an assignment naming a plan
 * that cannot be read, or a garbled value is `{ ok: false }` - never "entitled", never "not entitled".
 */
import { supabase } from '../../db/supabaseClient';

export const PROSPECT_IMPORT_RESOURCE_KEY = 'prospect_import' as const;
export const PROSPECT_IMPORT_AVAILABILITY_ENV = 'PROSPECT_IMPORT_AVAILABILITY' as const;
export const PROSPECT_IMPORT_DEFAULT_ENTITLEMENT_ENV = 'PROSPECT_IMPORT_DEFAULT_ENTITLEMENT' as const;

export type ProspectImportPlatformMode = 'off' | 'pilot' | 'general';

export function resolveProspectImportPlatformMode(
  raw: string | undefined = process.env[PROSPECT_IMPORT_AVAILABILITY_ENV],
): { mode: ProspectImportPlatformMode; unrecognised: boolean } {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'pilot') return { mode: 'pilot', unrecognised: false };
  if (v === 'general' || v === 'off') return { mode: v, unrecognised: false };
  return { mode: 'pilot', unrecognised: true };
}

/** Only the exact (trimmed, lower-cased) 'included' includes a tenant the plan model is silent about. */
export function isProspectImportDefaultIncluded(
  raw: string | undefined = process.env[PROSPECT_IMPORT_DEFAULT_ENTITLEMENT_ENV],
): boolean {
  return String(raw ?? '').trim().toLowerCase() === 'included';
}

export type ProspectImportEntitlementUnreadable =
  | 'overrides_unreadable'
  | 'assignment_unreadable'
  | 'plan_unreadable'
  | 'limits_unreadable'
  | 'threw';

export type ProspectImportEntitlement =
  | { ok: true; entitled: boolean; reason: string }
  | { ok: false; reason: ProspectImportEntitlementUnreadable };

type ListAnswer = { data?: unknown; error?: unknown; status?: unknown } | null | undefined;

/** Rows of a list read, or undefined when the answer is not a proven answer (error, non-200, wrong shape). */
function rowsOf(r: ListAnswer): Array<Record<string, unknown>> | undefined {
  if (!r || r.error != null || r.status !== 200 || !Array.isArray(r.data)) return undefined;
  if (!r.data.every((x) => x && typeof x === 'object' && !Array.isArray(x))) return undefined;
  return r.data as Array<Record<string, unknown>>;
}

/** A stored flag/limit value: null (unlimited), a non-negative finite number, or undefined (garbled). */
function valueOf(v: unknown): number | null | undefined {
  if (v === null) return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export async function resolveProspectImportEntitlement(
  organizationId: string,
  deps: { from?: (table: string) => any; defaultIncluded?: boolean } = {},
): Promise<ProspectImportEntitlement> {
  const from = deps.from ?? ((t: string) => supabase.from(t));
  const defaultIncluded = deps.defaultIncluded ?? isProspectImportDefaultIncluded();
  const byDefault = (why: string): ProspectImportEntitlement => ({
    ok: true,
    entitled: defaultIncluded,
    reason: `${why}_default_${defaultIncluded ? 'included' : 'excluded'}`,
  });
  try {
    // 1. Per-organisation override (Super Admin), the existing table and column.
    const overrides = rowsOf(await from('organization_plan_overrides')
      .select('resource_key, monthly_limit')
      .eq('organization_id', organizationId)
      .eq('resource_key', PROSPECT_IMPORT_RESOURCE_KEY));
    if (!overrides || overrides.length > 1) return { ok: false, reason: 'overrides_unreadable' };
    if (overrides.length === 1) {
      const v = valueOf(overrides[0].monthly_limit);
      if (v === undefined) return { ok: false, reason: 'overrides_unreadable' };
      if (v !== null) return { ok: true, entitled: v >= 1, reason: v >= 1 ? 'override_included' : 'override_excluded' };
      // null = no override value: falls through to the plan, as planResolutionService's `override ?? plan`.
    }

    // 2. The assigned plan.
    const assignments = rowsOf(await from('organization_plan_assignments')
      .select('plan_id')
      .eq('organization_id', organizationId));
    if (!assignments || assignments.length > 1) return { ok: false, reason: 'assignment_unreadable' };
    const planId = assignments[0]?.plan_id;
    if (assignments.length === 0 || planId == null) return byDefault('no_plan');

    const plans = rowsOf(await from('pricing_plans').select('plan_key').eq('id', planId));
    // An assignment naming a plan that does not exist is an inconsistent store, not "no plan".
    if (!plans || plans.length !== 1) return { ok: false, reason: 'plan_unreadable' };
    const planKey = String(plans[0].plan_key ?? '').trim() || 'unknown';

    const limits = rowsOf(await from('plan_limits')
      .select('resource_key, limit_value')
      .eq('plan_id', planId)
      .eq('resource_key', PROSPECT_IMPORT_RESOURCE_KEY));
    if (!limits || limits.length > 1) return { ok: false, reason: 'limits_unreadable' };
    if (limits.length === 0) return byDefault(`plan_silent:${planKey}`);
    const v = valueOf(limits[0].limit_value);
    if (v === undefined) return { ok: false, reason: 'limits_unreadable' };
    const entitled = v === null || v >= 1;
    return { ok: true, entitled, reason: `plan_${entitled ? 'included' : 'excluded'}:${planKey}` };
  } catch {
    return { ok: false, reason: 'threw' };
  }
}
