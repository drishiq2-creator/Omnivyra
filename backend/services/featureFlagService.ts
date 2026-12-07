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

/**
 * CSV GA G1 (finding 1) - the flag_key of one row, read BEFORE an activate/revert by id, so the route can decide
 * who may touch that key. A LIST read accepted only with status 200 and an array (postgrest-js turns a blank 404
 * into { status: 204, error: null }, which is unreadable here, never absent). Throws
 * `feature_flag_read_failed:<why>` when unreadable; the caller fails closed. Reads only.
 */
export async function readFeatureFlagKeyById(args: {
  organizationId: string;
  flagId: string;
}): Promise<{ state: 'absent' } | { state: 'present'; flagKey: string }> {
  const answer = (await ownedDbTable('feature_flags')
    .select('id, flag_key')
    .eq('organization_id', args.organizationId)
    .eq('id', args.flagId)) as { data?: unknown; error?: { message?: string } | null; status?: number } | null;
  if (!answer) throw new Error('feature_flag_read_failed:no_answer');
  if (answer.error) throw new Error(`feature_flag_read_failed:${answer.error.message ?? 'error'}`);
  if (answer.status !== 200 || !Array.isArray(answer.data)) {
    throw new Error(`feature_flag_read_failed:unexpected_answer_${String(answer.status)}`);
  }
  if (answer.data.length > 1) throw new Error('feature_flag_read_failed:duplicate_rows');
  if (answer.data.length === 0) return { state: 'absent' };
  const flagKey = (answer.data[0] as { flag_key?: unknown }).flag_key;
  if (typeof flagKey !== 'string' || !flagKey) throw new Error('feature_flag_read_failed:malformed_flag_key');
  return { state: 'present', flagKey };
}

export async function activateFlag(args: {
  organizationId: string;
  flagId: string;
  actorUserId: string | null;
  /**
   * CSV GA G1: when set, the update also matches this flag_key, so the row the caller was authorised for (by key)
   * is the only row it can change - a key decided on a stale read changes nothing.
   */
  expectedFlagKey?: string;
}): Promise<FeatureFlag | null> {
  let q = ownedDbTable('feature_flags')
    .update({
      enabled: true,
      activated_by: args.actorUserId,
      activated_at: new Date().toISOString(),
      reverted_at: null,
      reverted_by: null,
    })
    .eq('organization_id', args.organizationId)
    .eq('id', args.flagId);
  if (args.expectedFlagKey !== undefined) q = q.eq('flag_key', args.expectedFlagKey);
  const { data, error } = await q
    .select('*')
    .maybeSingle();
  if (error) throw new Error(`feature_flag_activate_failed:${error.message}`);
  return (data as FeatureFlag | null) ?? null;
}

export async function revertFlag(args: {
  organizationId: string;
  flagId: string;
  actorUserId: string | null;
  /** CSV GA G1: as activateFlag.expectedFlagKey. */
  expectedFlagKey?: string;
}): Promise<FeatureFlag | null> {
  let q = ownedDbTable('feature_flags')
    .update({
      enabled: false,
      reverted_by: args.actorUserId,
      reverted_at: new Date().toISOString(),
    })
    .eq('organization_id', args.organizationId)
    .eq('id', args.flagId);
  if (args.expectedFlagKey !== undefined) q = q.eq('flag_key', args.expectedFlagKey);
  const { data, error } = await q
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

/**
 * CSV import GA (Agent B, 2026-12-07) - the TRI-STATE reader. Under general availability an ABSENT row is no longer
 * "off": it defers to the tenant's subscription entitlement, while a PRESENT row is the Super Admin's explicit word
 * about this tenant (enabled = explicit grant, anything else = explicit restriction that nothing overrides). So
 * "absent" must be PROVEN, never inferred:
 *   - a LIST read (no maybeSingle), accepted only with status 200 and an array - postgrest-js turns a blank 404 into
 *     { status: 204, error: null }, which here is unreadable, not absent (closes the KNOWN LIMIT noted above for
 *     this reader's callers);
 *   - more than one row for (org, key) breaks the UNIQUE the table declares: unreadable, not a guess.
 * Unreadable throws `feature_flag_read_failed:<why>`; callers fail closed. The decision about a present row is
 * decideFeatureFlag, exactly as the other two readers. Reads only; writes nothing.
 */
export type FeatureFlagTriState =
  | { state: 'absent' }
  | { state: 'present'; enabled: boolean; reason: string };

export async function evaluateFeatureFlagTriState(args: {
  organizationId: string;
  flagKey: string;
  cohortKey: string | null;
  cohortValue?: string;
}): Promise<FeatureFlagTriState> {
  const answer = (await ownedDbTable('feature_flags')
    .select('*')
    .eq('organization_id', args.organizationId)
    .eq('flag_key', args.flagKey)) as { data?: unknown; error?: { message?: string } | null; status?: number } | null;
  if (!answer) throw new Error('feature_flag_read_failed:no_answer');
  if (answer.error) throw new Error(`feature_flag_read_failed:${answer.error.message ?? 'error'}`);
  if (answer.status !== 200 || !Array.isArray(answer.data)) {
    throw new Error(`feature_flag_read_failed:unexpected_answer_${String(answer.status)}`);
  }
  if (answer.data.length > 1) throw new Error('feature_flag_read_failed:duplicate_rows');
  if (answer.data.length === 0) return { state: 'absent' };
  const decision = decideFeatureFlag(answer.data[0] as FeatureFlag, args);
  return { state: 'present', enabled: decision.enabled === true, reason: decision.reason };
}
