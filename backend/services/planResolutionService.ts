/**
 * Plan resolution: resolve effective limits for an organization.
 * Merges plan defaults with organization overrides. No enforcement; declarative only.
 */

import { supabase } from '../db/supabaseClient';

/** Plan-based max campaign duration (weeks). Fallback when not in plan_limits. */
export const PLAN_MAX_DURATION_WEEKS: Record<string, number> = {
  starter: 4,
  growth: 6,
  pro: 8,
  enterprise: 12,
};

export const ABSOLUTE_MAX_DURATION_WEEKS = 12;

export type ResolvedPlanLimits = {
  plan_key: string | null;
  limits: {
    llm_tokens: number | null;
    external_api_calls: number | null;
    automation_executions: number | null;
  };
  max_campaign_duration_weeks: number | null;
};

/**
 * Resolve plan and effective limits for an organization.
 * Override > plan default. No assignment → plan_key null, all limits null.
 */
export async function resolveOrganizationPlanLimits(
  organizationId: string
): Promise<ResolvedPlanLimits> {
  const empty: ResolvedPlanLimits = {
    plan_key: null,
    limits: { llm_tokens: null, external_api_calls: null, automation_executions: null },
    max_campaign_duration_weeks: null,
  };

  const { data: assignment, error: assignError } = await supabase
    .from('organization_plan_assignments')
    .select('plan_id')
    .eq('organization_id', organizationId)
    .maybeSingle();

  if (assignError || !assignment?.plan_id) {
    return empty;
  }

  const planId = assignment.plan_id;

  const { data: planRow, error: planError } = await supabase
    .from('pricing_plans')
    .select('plan_key')
    .eq('id', planId)
    .maybeSingle();

  if (planError || !planRow?.plan_key) {
    return { ...empty, plan_key: null };
  }

  const { data: limitRows, error: limitsError } = await supabase
    .from('plan_limits')
    .select('resource_key, limit_value')
    .eq('plan_id', planId);

  const planLimits: Record<string, number | null> = {};
  if (!limitsError && limitRows) {
    for (const row of limitRows) {
      const key = String(row.resource_key);
      const val = (row as { limit_value?: number | null }).limit_value;
      planLimits[key] = val != null ? Number(val) : null;
    }
  }

  const { data: overrideRows, error: overridesError } = await supabase
    .from('organization_plan_overrides')
    .select('resource_key, monthly_limit')
    .eq('organization_id', organizationId);

  const overrides: Record<string, number | null> = {};
  if (!overridesError && overrideRows) {
    for (const row of overrideRows) {
      const key = String(row.resource_key);
      overrides[key] = row.monthly_limit != null ? Number(row.monthly_limit) : null;
    }
  }

  const limits = {
    llm_tokens: overrides.llm_tokens ?? planLimits.llm_tokens ?? null,
    external_api_calls: overrides.external_api_calls ?? planLimits.external_api_calls ?? null,
    automation_executions:
      overrides.automation_executions ?? planLimits.automation_executions ?? null,
  };

  const planKey = String(planRow.plan_key).toLowerCase();
  const fromDb =
    overrides.max_campaign_duration_weeks ?? planLimits.max_campaign_duration_weeks ?? null;
  const max_campaign_duration_weeks =
    fromDb != null
      ? Math.min(ABSOLUTE_MAX_DURATION_WEEKS, Math.max(1, Math.floor(Number(fromDb))))
      : (planKey && PLAN_MAX_DURATION_WEEKS[planKey]) ?? null;

  return {
    plan_key: planRow.plan_key,
    limits,
    max_campaign_duration_weeks,
  };
}

// ── Strict variant (ENTITLEMENT.md, Agent C 2026-11-29) ─────────────────────────────────────────────────────────
// resolveOrganizationPlanLimits above keeps its behaviour for its read-only callers: every read error there means
// "no plan" (wider finding W-2, reported, not changed). New quota-controlled execution must tell an unreadable plan
// from an absent one, so this variant answers 'unavailable' on ANY error, unexpected status or wrongly shaped
// answer. postgrest-js turns a blank 404 into { status: 204, error: null } - a null error is not an answer, so each
// read is accepted only with status 200 and the shape the query asks for.

export type PlanEnforcementFlags = {
  /** pricing_plans.enforcement_enabled === true */
  enforcement_enabled: boolean;
  /** pricing_plans.allow_overage === true */
  allow_overage: boolean;
  /** pricing_plans.grace_percent (0 when null) */
  grace_percent: number;
};

export type StrictPlanResolution =
  | { ok: true; plan_key: string | null; limits: ResolvedPlanLimits['limits']; enforcement: PlanEnforcementFlags | null }
  | { ok: false; reason: 'assignment_unreadable' | 'plan_unreadable' | 'limits_unreadable' | 'overrides_unreadable' | 'threw' };

type ReadAnswer = { data?: unknown; error?: unknown; status?: unknown } | null | undefined;
const LIMIT_KEYS = ['llm_tokens', 'external_api_calls', 'automation_executions'] as const;

/** A maybeSingle answer: the row (object) or null for a proven absence; undefined = not an answer. */
function singleOf(r: ReadAnswer): Record<string, unknown> | null | undefined {
  if (!r || r.error != null || r.status !== 200) return undefined;
  if (r.data === null) return null;
  return r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? (r.data as Record<string, unknown>) : undefined;
}
/** A list answer: the rows; undefined = not an answer. */
function listOf(r: ReadAnswer): Array<Record<string, unknown>> | undefined {
  if (!r || r.error != null || r.status !== 200 || !Array.isArray(r.data)) return undefined;
  return r.data as Array<Record<string, unknown>>;
}
/** A limit value: null (no limit), a finite non-negative number, or undefined (garbled). */
function limitValueOf(v: unknown): number | null | undefined {
  if (v === null) return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * The organization's plan, limits and enforcement flags, or 'unavailable'. Same merge rule as
 * resolveOrganizationPlanLimits (override > plan default). No assignment = { plan_key: null, enforcement: null }
 * (today's declared meaning: unlimited), but only after a read that succeeded. Never throws.
 */
export async function resolveOrganizationPlanLimitsStrict(
  organizationId: string,
  deps: { from?: (table: string) => any } = {},
): Promise<StrictPlanResolution> {
  const from = deps.from ?? ((t: string) => supabase.from(t));
  const noLimits = { llm_tokens: null, external_api_calls: null, automation_executions: null };
  try {
    const assignment = singleOf(await from('organization_plan_assignments').select('plan_id')
      .eq('organization_id', organizationId).maybeSingle());
    if (assignment === undefined) return { ok: false, reason: 'assignment_unreadable' };
    if (assignment === null || assignment.plan_id == null) return { ok: true, plan_key: null, limits: noLimits, enforcement: null };
    const planId = assignment.plan_id;

    const plan = singleOf(await from('pricing_plans').select('plan_key, enforcement_enabled, allow_overage, grace_percent')
      .eq('id', planId).maybeSingle());
    // an assignment naming a plan that does not exist is not "no plan": it is an inconsistent store
    if (!plan) return { ok: false, reason: 'plan_unreadable' };
    const grace = plan.grace_percent == null ? 0 : Number(plan.grace_percent);
    if (!Number.isFinite(grace) || grace < 0) return { ok: false, reason: 'plan_unreadable' };

    const limitRows = listOf(await from('plan_limits').select('resource_key, limit_value').eq('plan_id', planId));
    if (!limitRows) return { ok: false, reason: 'limits_unreadable' };
    const overrideRows = listOf(await from('organization_plan_overrides').select('resource_key, monthly_limit')
      .eq('organization_id', organizationId));
    if (!overrideRows) return { ok: false, reason: 'overrides_unreadable' };

    const planLimits: Record<string, number | null> = {};
    for (const row of limitRows) {
      const v = limitValueOf(row.limit_value);
      if (v === undefined) return { ok: false, reason: 'limits_unreadable' };
      planLimits[String(row.resource_key)] = v;
    }
    const overrides: Record<string, number | null> = {};
    for (const row of overrideRows) {
      const v = limitValueOf(row.monthly_limit);
      if (v === undefined) return { ok: false, reason: 'overrides_unreadable' };
      overrides[String(row.resource_key)] = v;
    }
    const limits = { ...noLimits };
    for (const k of LIMIT_KEYS) limits[k] = overrides[k] ?? planLimits[k] ?? null;

    return {
      ok: true,
      plan_key: plan.plan_key == null ? null : String(plan.plan_key),
      limits,
      enforcement: {
        enforcement_enabled: plan.enforcement_enabled === true,
        allow_overage: plan.allow_overage === true,
        grace_percent: grace,
      },
    };
  } catch {
    return { ok: false, reason: 'threw' };
  }
}
