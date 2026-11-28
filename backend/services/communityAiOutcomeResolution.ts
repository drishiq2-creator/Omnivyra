/**
 * Operator resolution of ONE outcome-unknown community_ai_actions row (review
 * F-3(a)), moved out of engagementDispatchRecoveryService (review2: that file
 * stays <= 500 lines; it re-exports everything here, so callers are unchanged).
 */
import { supabase } from '../db/supabaseClient';
import { classifyPersistedCertainty } from './communityAiPersistedStatus';

/** What the operator verified on the platform. */
export type OutcomeResolution = 'executed' | 'not_sent' | 'skipped';
const RESOLUTIONS: ReadonlySet<string> = new Set(['executed', 'not_sent', 'skipped']);
export const OPERATOR_RESOLUTION_SOURCE = 'operator_resolution';

export type ResolveOutcomeResult =
  | { status: 'resolved'; action_id: string; resolution: OutcomeResolution; previous: Record<string, unknown> }
  | { status: 'invalid'; reason: string }
  | { status: 'not_found' }
  | { status: 'not_unknown'; send_certainty: string }
  | { status: 'changed' };

/**
 * Review F-3(a): the operator's resolution of ONE outcome-unknown row, after
 * checking the platform. Tenant-scoped (organization_id), never re-sends: the
 * row only ever moves to a TERMINAL status, and only from the exact state the
 * operator inspected:
 *   - a claimed row (an extension's expired claim, or an expired server claim):
 *     CAS on the exact dispatch_lease_id the operator saw, and only once that
 *     lease has expired (a live lease is someone's run in flight);
 *   - a quarantined row (skipped / OUTCOME_UNKNOWN, no lease): CAS on that state.
 * Resolutions: executed (the operator saw it on the platform), not_sent
 * ('failed': provably not on the platform), skipped (not on the platform and
 * no longer wanted). The prior state is kept as evidence in execution_result.
 */
export async function resolveOutcomeUnknownAction(input: {
  organizationId: string;
  actionId: string;
  leaseId?: string | null;
  resolution: string;
  note: string;
  platformId?: string | null;
  actorUserId: string;
}): Promise<ResolveOutcomeResult> {
  const note = String(input.note ?? '').trim();
  if (!input.organizationId || !input.actionId) return { status: 'invalid', reason: 'organization_id and action_id are required' };
  if (!RESOLUTIONS.has(input.resolution)) return { status: 'invalid', reason: 'resolution must be executed | not_sent | skipped' };
  if (note.length < 10) return { status: 'invalid', reason: 'note (what was checked on the platform) is required, min 10 chars' };
  const resolution = input.resolution as OutcomeResolution;

  const { data: row, error } = await supabase
    .from('community_ai_actions')
    .select('id, organization_id, status, skip_reason, execution_mode, execution_result, dispatch_lease_id, dispatch_lease_holder_id, dispatch_lease_expires_at, dispatch_acknowledged_at')
    .eq('id', input.actionId)
    .eq('organization_id', input.organizationId)
    .maybeSingle();
  if (error) throw new Error(`action read failed: ${error.message}`);
  if (!row) return { status: 'not_found' };

  const nowMs = Date.now();
  const certainty = classifyPersistedCertainty(row, nowMs);
  if (certainty !== 'outcome_unknown') return { status: 'not_unknown', send_certainty: certainty };

  const leased = row.dispatch_lease_id != null;
  if (leased && String(input.leaseId ?? '') !== String(row.dispatch_lease_id)) {
    // The operator must name the exact claim they inspected.
    return { status: 'changed' };
  }
  const previous = {
    status: row.status,
    skip_reason: row.skip_reason ?? null,
    execution_mode: row.execution_mode ?? null,
    lease_id: row.dispatch_lease_id ?? null,
    lease_holder: row.dispatch_lease_holder_id ?? null,
    lease_expires_at: row.dispatch_lease_expires_at ?? null,
    acknowledged_at: row.dispatch_acknowledged_at ?? null,
    execution_result: row.execution_result ?? null,
  };
  const resolvedAt = new Date(nowMs).toISOString();
  const status = resolution === 'executed' ? 'executed' : resolution === 'not_sent' ? 'failed' : 'skipped';
  const update: Record<string, unknown> = {
    status,
    skip_reason: status === 'skipped' ? 'OPERATOR_RESOLVED_NOT_SENT' : null,
    execution_result: {
      ok: status === 'executed',
      status,
      source: OPERATOR_RESOLUTION_SOURCE,
      resolution,
      ...(status === 'failed' ? { error: 'OPERATOR_CONFIRMED_NOT_SENT' } : {}),
      platform_id: resolution === 'executed' ? (input.platformId ?? null) : null,
      operator_user_id: input.actorUserId,
      note: note.slice(0, 500),
      resolved_at: resolvedAt,
      previous,
    },
    dispatch_lease_id: null,
    dispatch_lease_holder_id: null,
    dispatch_lease_expires_at: null,
    dispatch_acknowledged_at: null,
    updated_at: resolvedAt,
    ...(status === 'executed' ? { executed_at: resolvedAt } : {}),
  };

  let cas = supabase
    .from('community_ai_actions')
    .update(update)
    .eq('id', input.actionId)
    .eq('organization_id', input.organizationId)
    .eq('status', String(row.status));
  // Review2 S1-6: a lease with NULL expiry is lapsed (nothing can renew it, and
  // the classifier calls it outcome_unknown): CAS on the exact lease id AND the
  // expiry still being NULL; otherwise on the exact lease id AND it having expired.
  cas = leased
    ? row.dispatch_lease_expires_at == null
      ? cas.eq('dispatch_lease_id', String(row.dispatch_lease_id)).is('dispatch_lease_expires_at', null)
      : cas.eq('dispatch_lease_id', String(row.dispatch_lease_id)).lt('dispatch_lease_expires_at', resolvedAt)
    : row.skip_reason == null
      ? cas.is('dispatch_lease_id', null).is('skip_reason', null)
      : cas.is('dispatch_lease_id', null).eq('skip_reason', String(row.skip_reason));
  const { data: written, error: writeError } = await cas.select('id').maybeSingle();
  if (writeError) throw new Error(`resolution write failed: ${writeError.message}`);
  if (!written) return { status: 'changed' };
  return { status: 'resolved', action_id: input.actionId, resolution, previous };
}
