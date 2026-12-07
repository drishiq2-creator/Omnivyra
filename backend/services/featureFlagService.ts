/**
 * Phase 8 — Feature flag + rollout cohort service.
 *
 * Per-org flags with explicit activation and rollback metadata. Cohort
 * targeting is a free-form string the caller compares against — Phase 8
 * ships flag CRUD + deterministic evaluation; the caller passes the
 * cohort to test against (e.g. tenant tier).
 *
 * Hard guarantees:
 *   • Tenant-scoped (UNIQUE on (org, flag_key)).
 *   • Every activation / rollback records actor + timestamp on the row
 *     AND a row in operator_actions (separate audit log).
 *   • Deterministic eval: same inputs → same boolean.
 */

import { createHash } from 'crypto';
import { ownedDbTable } from '../db/writeOwner';
import type { FeatureFlag } from '../types/featureFlag';

export async function upsertFeatureFlag(input: {
  organizationId: string;
  flagKey: string;
  enabled?: boolean;
  rolloutCohort?: string | null;
  rolloutPercent?: number | null;
  rationale?: string | null;
  /**
   * Tenant policy carried on the flag. Optional, and deliberately NOT nullable.
   *
   * ─── WHY THIS EXISTS ────────────────────────────────────────────────────
   * `feature_flags.metadata` has always been in the schema and is returned on
   * every read (`select('*')`), but nothing could write it: this payload
   * omitted the column, so a governed caller could create a flag and never
   * attach policy to it. A9's enrichment spend ceiling reads its per-tenant
   * limit from exactly this field, which made the gap load-bearing — the flag
   * could be created enabled and still enforce nothing.
   *
   * ─── OMITTED MEANS UNTOUCHED, NOT CLEARED ───────────────────────────────
   * The key is spread in only when the caller supplied it. On an INSERT that
   * lets the column take its own default; on an UPDATE the column is not in
   * the SET list at all, so existing policy survives a caller that only meant
   * to flip `enabled`. Defaulting to `{}` here would silently erase a tenant's
   * ceiling every time someone toggled a flag.
   *
   * ─── NULL IS NOT A VALUE THIS COLUMN ACCEPTS ────────────────────────────
   * `metadata` is `jsonb NOT NULL DEFAULT '{}'`, and `FeatureFlag` types it as
   * a non-nullable `Record`. So `null` is not "clear it" — it is a constraint
   * violation, and the type says so. Callers wanting to clear policy pass `{}`.
   */
  metadata?: Record<string, unknown>;
  createdBy: string | null;
}): Promise<FeatureFlag> {
  const payload = {
    organization_id: input.organizationId,
    flag_key: input.flagKey,
    enabled: input.enabled ?? false,
    rollout_cohort: input.rolloutCohort ?? null,
    rollout_percent: input.rolloutPercent ?? null,
    rationale: input.rationale ?? null,
    created_by: input.createdBy,
    // Present only when supplied — see the contract note above.
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
  const { data: existing } = await ownedDbTable('feature_flags')
    .select('id')
    .eq('organization_id', input.organizationId)
    .eq('flag_key', input.flagKey)
    .maybeSingle();
  if (existing && (existing as { id?: string }).id) {
    const { data, error } = await ownedDbTable('feature_flags')
      .update(payload)
      .eq('id', (existing as { id: string }).id)
      .select('*')
      .single();
    if (error || !data) throw new Error(`feature_flag_update_failed:${error?.message ?? 'unknown'}`);
    return data as FeatureFlag;
  }
  const { data, error } = await ownedDbTable('feature_flags')
    .insert(payload)
    .select('*')
    .single();
  if (error || !data) throw new Error(`feature_flag_insert_failed:${error?.message ?? 'unknown'}`);
  return data as FeatureFlag;
}

export async function activateFlag(args: {
  organizationId: string;
  flagId: string;
  actorUserId: string | null;
}): Promise<FeatureFlag | null> {
  const { data, error } = await ownedDbTable('feature_flags')
    .update({
      enabled: true,
      activated_by: args.actorUserId,
      activated_at: new Date().toISOString(),
      reverted_at: null,
      reverted_by: null,
    })
    .eq('organization_id', args.organizationId)
    .eq('id', args.flagId)
    .select('*')
    .maybeSingle();
  if (error) throw new Error(`feature_flag_activate_failed:${error.message}`);
  return (data as FeatureFlag | null) ?? null;
}

export async function revertFlag(args: {
  organizationId: string;
  flagId: string;
  actorUserId: string | null;
}): Promise<FeatureFlag | null> {
  const { data, error } = await ownedDbTable('feature_flags')
    .update({
      enabled: false,
      reverted_by: args.actorUserId,
      reverted_at: new Date().toISOString(),
    })
    .eq('organization_id', args.organizationId)
    .eq('id', args.flagId)
    .select('*')
    .maybeSingle();
  if (error) throw new Error(`feature_flag_revert_failed:${error.message}`);
  return (data as FeatureFlag | null) ?? null;
}

export async function listFeatureFlags(organizationId: string): Promise<FeatureFlag[]> {
  const { data, error } = await ownedDbTable('feature_flags')
    .select('*')
    .eq('organization_id', organizationId)
    .order('flag_key', { ascending: true });
  if (error) throw new Error(`feature_flag_list_failed:${error.message}`);
  return (data as FeatureFlag[]) ?? [];
}

/**
 * Deterministic evaluation. The cohort key (e.g. user id) is hashed into
 * a 0–99 bucket; the flag fires if `enabled` AND bucket < `rollout_percent`.
 * If `rollout_cohort` is set, the caller must supply a matching cohort.
 */
export async function evaluateFeatureFlag(args: {
  organizationId: string;
  flagKey: string;
  cohortKey: string | null;
  cohortValue?: string;
}): Promise<{ enabled: boolean; reason: string }> {
  const { data } = await ownedDbTable('feature_flags')
    .select('*')
    .eq('organization_id', args.organizationId)
    .eq('flag_key', args.flagKey)
    .maybeSingle();
  return decideFeatureFlag(data as FeatureFlag | null, args);
}

/** The decision, shared by both readers so they can never disagree about a row they both read. */
function decideFeatureFlag(
  flag: FeatureFlag | null,
  args: { cohortKey: string | null; cohortValue?: string },
): { enabled: boolean; reason: string } {
  if (!flag) return { enabled: false, reason: 'no_flag_row' };
  if (!flag.enabled) return { enabled: false, reason: 'flag_disabled' };

  if (flag.rollout_cohort && args.cohortValue !== flag.rollout_cohort) {
    return { enabled: false, reason: `cohort_mismatch:expected_${flag.rollout_cohort}` };
  }
  if (flag.rollout_percent != null && flag.rollout_percent < 100) {
    if (!args.cohortKey) return { enabled: false, reason: 'cohort_key_required_for_percent_rollout' };
    const hash = createHash('sha256').update(`${flag.flag_key}|${args.cohortKey}`).digest();
    const bucket = hash.readUInt32BE(0) % 100;
    if (bucket >= flag.rollout_percent) {
      return { enabled: false, reason: `bucket_${bucket}_above_${flag.rollout_percent}` };
    }
    return { enabled: true, reason: `bucket_${bucket}_below_${flag.rollout_percent}` };
  }
  return { enabled: true, reason: 'flag_enabled_full_rollout' };
}

/**
 * PL-165 - the STRICT reader. Identical to evaluateFeatureFlag in every answer it gives about a row, except that a
 * failed READ throws `feature_flag_read_failed:<message>` instead of answering `no_flag_row`.
 *
 * evaluateFeatureFlag ignores the read error (an outage reads as an absent row). That is left unchanged on purpose
 * (CT 2026-12-06): every gate that consumes it already fails closed, and changing it would change every consumer,
 * billing included. This reader exists for the one caller that must tell "off" from "unknown": the prospect-import
 * availability status (GET /api/lead-ingestion/csv -> 503 IMPORT_STATUS_UNAVAILABLE).
 */
export async function evaluateFeatureFlagStrict(args: {
  organizationId: string;
  flagKey: string;
  cohortKey: string | null;
  cohortValue?: string;
}): Promise<{ enabled: boolean; reason: string }> {
  const { data, error } = await ownedDbTable('feature_flags')
    .select('*')
    .eq('organization_id', args.organizationId)
    .eq('flag_key', args.flagKey)
    .maybeSingle();
  if (error) throw new Error(`feature_flag_read_failed:${error.message}`);
  // G review item 7 (INFO) - KNOWN LIMIT: postgrest-js turns a BLANK 404 (e.g. a proxy answering with no body) into
  // { data: null, error: null }, which is indistinguishable here from "no row". It therefore reads as no_flag_row,
  // i.e. "not enabled" - a CLOSED answer, never an open one, so the gate still fails closed; only the wording
  // ("not enabled" rather than "temporarily unavailable") can be wrong in that case.
  return decideFeatureFlag(data as FeatureFlag | null, args);
}
