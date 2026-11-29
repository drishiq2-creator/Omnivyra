/**
 * Operator resolution of ONE outcome-unknown community_ai_actions row (review
 * F-3(a)), moved out of engagementDispatchRecoveryService (review2: that file
 * stays <= 500 lines; it re-exports everything here, so callers are unchanged).
 */
import { supabase } from '../db/supabaseClient';
import { logAuditEvent } from './auditLoggingService';
import { SERVER_LEASE_HOLDERS } from './communityAiActionLease';
import { classifyPersistedCertainty } from './communityAiPersistedStatus';
import { settleCommunityAction, settlementForCommunityActionRow } from './entitlement/entitlementDecision';

/**
 * Review2 S1-2: an EXTENSION claim may still be executed by the extension after
 * its lease lapsed (a tab that slept, a queued command), and the extension's
 * late result is accepted on its exact lease (review F-4). An operator
 * "not on the platform" (not_sent -> failed, or skipped) on such a row is only
 * accepted once its lease has been expired for at least this long, so the
 * operator's check of the platform cannot race the extension's own late send.
 * 24 h = 1440 missed 60 s extension polls (EXTENSION_POLLING_INTERVAL_MS).
 * A NULL expiry is measured from the row's updated_at. Server claims (scheduler
 * / manual execute) are not affected: their runner is gone once the lease lapses.
 */
export const EXTENSION_NOT_SENT_MIN_EXPIRED_MS = 24 * 60 * 60 * 1000;

/**
 * Review4 F-1: the row's outcome was written from an EXTENSION report
 * (pages/api/extension/action-result.ts persists execution_result.source =
 * 'extension'; an uncertain one also carries response.outcome_unknown = true).
 */
export function isExtensionReportedOutcome(executionResult: unknown): boolean {
  if (!executionResult || typeof executionResult !== 'object') return false;
  const er = executionResult as Record<string, unknown>;
  if (er.source === 'extension') return true;
  const resp = er.response && typeof er.response === 'object' ? (er.response as Record<string, unknown>) : null;
  return !!resp && resp.source === 'extension';
}

/** What the operator verified on the platform. */
export type OutcomeResolution = 'executed' | 'not_sent' | 'skipped';
const RESOLUTIONS: ReadonlySet<string> = new Set(['executed', 'not_sent', 'skipped']);
export const OPERATOR_RESOLUTION_SOURCE = 'operator_resolution';

export type ResolveOutcomeResult =
  | { status: 'resolved'; action_id: string; resolution: OutcomeResolution; previous: Record<string, unknown> }
  | { status: 'invalid'; reason: string }
  | { status: 'not_found' }
  | { status: 'not_unknown'; send_certainty: string }
  | { status: 'changed' }
  /** Review2 S1-2: not-sent on an extension claim before EXTENSION_NOT_SENT_MIN_EXPIRED_MS. */
  | { status: 'too_early'; not_before: string | null }
  /** Review2 S1-5: the caller's pre-write audit (beforeWrite) failed: nothing was written. */
  | { status: 'audit_failed' };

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
  /**
   * Review2 S1-5: runs after every check and immediately BEFORE the write, with
   * exactly what is about to be written. Returning false (or throwing) aborts
   * with 'audit_failed' and nothing is written (the route's fail-closed audit).
   */
  beforeWrite?: (ctx: { previous: Record<string, unknown>; resolution: OutcomeResolution; status: string; platformId: string | null }) => Promise<boolean>;
}): Promise<ResolveOutcomeResult> {
  const note = String(input.note ?? '').trim();
  if (!input.organizationId || !input.actionId) return { status: 'invalid', reason: 'organization_id and action_id are required' };
  if (!RESOLUTIONS.has(input.resolution)) return { status: 'invalid', reason: 'resolution must be executed | not_sent | skipped' };
  if (note.length < 10) return { status: 'invalid', reason: 'note (what was checked on the platform) is required, min 10 chars' };
  const resolution = input.resolution as OutcomeResolution;
  // Review2 S1-5 (mirrors reconcileUncertainPublish: 'published' requires the platform post id).
  const platformId = String(input.platformId ?? '').trim().slice(0, 500) || null;
  if (resolution === 'executed' && !platformId) {
    return { status: 'invalid', reason: "platform_id (the id seen on the platform) is required for resolution 'executed'" };
  }

  const { data: row, error } = await supabase
    .from('community_ai_actions')
    .select('id, organization_id, status, skip_reason, platform, action_type, execution_mode, execution_result, dispatch_lease_id, dispatch_lease_holder_id, dispatch_lease_expires_at, dispatch_acknowledged_at, updated_at')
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
  // Review2 S1-2: "not on the platform" on an extension claim waits out the cut-off.
  const extensionHeld = leased && !SERVER_LEASE_HOLDERS.has(String(row.dispatch_lease_holder_id ?? ''));
  // Review4 F-1: an outcome the EXTENSION reported (W1 skipped / OUTCOME_UNKNOWN, or a pre-W1
  // uncertain 'failed') has no lease left - the terminal persist cleared it - yet the extension
  // handler that timed out / threw may still be acting in its tab. The same cut-off applies,
  // measured from the row's updated_at (the terminal persist's stamp); the CAS re-checks it.
  const extensionReported = !leased && isExtensionReportedOutcome(row.execution_result);
  const assertsNotSent = resolution === 'not_sent' || resolution === 'skipped';
  const notSentCutoffIso = new Date(nowMs - EXTENSION_NOT_SENT_MIN_EXPIRED_MS).toISOString();
  if (extensionReported && assertsNotSent) {
    const refMs = Date.parse(String(row.updated_at ?? ''));
    if (!Number.isFinite(refMs) || refMs > nowMs - EXTENSION_NOT_SENT_MIN_EXPIRED_MS) {
      return {
        status: 'too_early',
        not_before: Number.isFinite(refMs) ? new Date(refMs + EXTENSION_NOT_SENT_MIN_EXPIRED_MS).toISOString() : null,
      };
    }
  }
  if (extensionHeld && assertsNotSent) {
    const refMs = Date.parse(String(row.dispatch_lease_expires_at ?? row.updated_at ?? ''));
    if (!Number.isFinite(refMs) || refMs > nowMs - EXTENSION_NOT_SENT_MIN_EXPIRED_MS) {
      return {
        status: 'too_early',
        not_before: Number.isFinite(refMs) ? new Date(refMs + EXTENSION_NOT_SENT_MIN_EXPIRED_MS).toISOString() : null,
      };
    }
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
      platform_id: resolution === 'executed' ? platformId : null,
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

  if (input.beforeWrite) {
    let audited = false;
    try {
      audited = await input.beforeWrite({ previous, resolution, status, platformId: resolution === 'executed' ? platformId : null });
    } catch {
      audited = false;
    }
    if (!audited) return { status: 'audit_failed' };
  }

  let cas = supabase
    .from('community_ai_actions')
    .update(update)
    .eq('id', input.actionId)
    .eq('organization_id', input.organizationId)
    .eq('status', String(row.status));
  // Review2 S1-6: a lease with NULL expiry is lapsed (nothing can renew it, and
  // the classifier calls it outcome_unknown): CAS on the exact lease id AND the
  // expiry still being NULL; otherwise on the exact lease id AND it having expired.
  // Review2 S1-2: an extension claim resolved as not-sent re-checks the cut-off in the CAS.
  const cutoffApplies = extensionHeld && assertsNotSent;
  if (leased) {
    cas = cas.eq('dispatch_lease_id', String(row.dispatch_lease_id));
    if (row.dispatch_lease_expires_at == null) {
      cas = cas.is('dispatch_lease_expires_at', null);
      if (cutoffApplies) cas = cas.lt('updated_at', notSentCutoffIso);
    } else {
      cas = cas.lt('dispatch_lease_expires_at', cutoffApplies ? notSentCutoffIso : resolvedAt);
    }
  } else {
    cas = row.skip_reason == null
      ? cas.is('dispatch_lease_id', null).is('skip_reason', null)
      : cas.is('dispatch_lease_id', null).eq('skip_reason', String(row.skip_reason));
    // Review4 F-1: an extension-reported outcome re-checks the cut-off in the CAS.
    if (extensionReported && assertsNotSent) cas = cas.lt('updated_at', notSentCutoffIso);
  }
  const { data: written, error: writeError } = await cas.select('id').maybeSingle();
  if (writeError) throw new Error(`resolution write failed: ${writeError.message}`);
  if (!written) return { status: 'changed' };
  // ENTITLEMENT (Agent C, 2026-11-29): settle the held claim from what the resolution stored ('executed' -> consumed,
  // metered once; not sent / skipped -> released). Idempotent; never throws; the sweep repairs a failed settle.
  await settleCommunityAction({
    organizationId: input.organizationId,
    actionId: input.actionId,
    outcome: settlementForCommunityActionRow({ status, skip_reason: update.skip_reason, execution_result: update.execution_result }, nowMs),
    usage: { platform: ((row as any).platform as string | null) ?? null, action_type: ((row as any).action_type as string | null) ?? null },
  });
  return { status: 'resolved', action_id: input.actionId, resolution, previous };
}

export type LateExtensionResult = {
  /** The extension's reported outcome ('success' | 'failed'). */
  reported_status: string;
  confirmed: boolean;
  platform_id: string | null;
  error_code: string | null;
  /** Review3 R3-1 (W1): the report says the send may or may not have happened. */
  outcome_unknown?: boolean;
};

type LateRow = {
  id: string; organization_id: string; status: string; execution_result: unknown;
  updated_at?: string | null; platform?: string | null; action_type?: string | null;
};

/**
 * Review2 S1-2: an extension result that arrives for a row an operator already
 * resolved. It is the extension's evidence of what it did, so it is never
 * dropped: appended to execution_result.late_extension_results (the row's
 * status is NOT changed and nothing is re-sent) and audited. A reported
 * success on a row the operator called not-sent makes the row
 * sent_unconfirmed (classifyPersistedCertainty), so nothing re-sends it.
 * Review3 R3-1: an UNCERTAIN late report (W1: outcome_unknown / TIMEOUT /
 * HANDLER_EXCEPTION / LEASE_LOST_OUTCOME_UNKNOWN) contradicts a not-sent
 * resolution too: the row becomes outcome_unknown (never re-sent; an operator
 * may re-resolve it). It never contradicts an 'executed' resolution.
 * The append is a CAS on the version read (updated_at), so two concurrent late
 * reports cannot overwrite each other's evidence: a CAS miss re-reads the row
 * and retries once.
 * Only the reporter of the exact lease the operator resolved is accepted
 * (execution_result.previous.lease_id + lease_holder). Never throws.
 */
export async function recordLateExtensionResultAfterResolution(input: {
  row: LateRow;
  leaseId: string;
  holderId: string;
  result: LateExtensionResult;
}): Promise<{ recorded: boolean; conflict: boolean; reason?: string }> {
  const erOf = (row: LateRow) => (row.execution_result && typeof row.execution_result === 'object'
    ? (row.execution_result as Record<string, any>)
    : null);
  const er0 = erOf(input.row);
  if (!er0 || er0.source !== OPERATOR_RESOLUTION_SOURCE) return { recorded: false, conflict: false, reason: 'not_operator_resolved' };
  const prev = er0.previous && typeof er0.previous === 'object' ? er0.previous : {};
  if (!input.leaseId || String(prev.lease_id ?? '') !== input.leaseId || String(prev.lease_holder ?? '') !== input.holderId) {
    return { recorded: false, conflict: false, reason: 'not_the_resolved_lease' };
  }
  const reportedSent = input.result.reported_status === 'success';
  const uncertain = !reportedSent && input.result.outcome_unknown === true;
  // executed resolution: only a plain (certain) failure contradicts it; not-sent: a success or an uncertain report does.
  const conflict = input.row.status === 'executed' ? (!reportedSent && !uncertain) : (reportedSent || uncertain);
  const entry = {
    ...input.result,
    outcome_unknown: uncertain,
    received_at: new Date().toISOString(),
    conflicts_with_resolution: conflict,
  };
  let recorded = false;
  let row: LateRow = input.row;
  try {
    for (let attempt = 0; attempt < 2 && !recorded; attempt++) {
      if (attempt > 0) {
        // CAS miss: re-read the current version (same tenant, same operator status) and retry once.
        const { data: fresh, error: readError } = await supabase
          .from('community_ai_actions')
          .select('id, organization_id, status, execution_result, updated_at')
          .eq('id', input.row.id)
          .eq('organization_id', input.row.organization_id)
          .maybeSingle();
        if (readError || !fresh || fresh.status !== input.row.status) break;
        const freshEr = erOf(fresh as LateRow);
        if (!freshEr || freshEr.source !== OPERATOR_RESOLUTION_SOURCE) break;
        row = { ...input.row, ...(fresh as LateRow) };
      }
      const er = erOf(row) as Record<string, any>;
      const prior = Array.isArray(er.late_extension_results) ? er.late_extension_results : [];
      let q = supabase
        .from('community_ai_actions')
        .update({
          execution_result: { ...er, late_extension_results: [...prior, entry].slice(-10) },
          updated_at: new Date().toISOString(),
        })
        .eq('id', input.row.id)
        .eq('organization_id', input.row.organization_id)
        .eq('status', input.row.status);
      q = row.updated_at == null ? q.is('updated_at', null) : q.eq('updated_at', row.updated_at);
      const { data, error } = await q.select('id').maybeSingle();
      if (error) break;
      recorded = Boolean(data);
    }
  } catch {
    recorded = false;
  }
  const er = erOf(row) ?? er0;
  console.warn('COMMUNITY_AI_LATE_EXTENSION_RESULT_AFTER_OPERATOR_RESOLUTION', {
    action_id: input.row.id, operator_status: input.row.status, reported_status: input.result.reported_status, outcome_unknown: uncertain, conflict, recorded,
  });
  void logAuditEvent({
    operation: 'UPDATE',
    table: 'community_ai_actions',
    companyId: input.row.organization_id,
    userId: 'system:extension-late-result',
    success: recorded,
    errorMessage: conflict
      ? 'LATE EXTENSION RESULT CONTRADICTS THE OPERATOR RESOLUTION - check the platform; nothing was re-sent'
      : 'Late extension result after operator resolution (recorded as evidence; nothing re-sent)',
    metadata: {
      action_id: input.row.id, platform: input.row.platform ?? null, action_type: input.row.action_type ?? null,
      operator_status: input.row.status, operator_resolution: er.resolution ?? null, lease_id: input.leaseId,
      reported_status: input.result.reported_status, confirmed: input.result.confirmed,
      platform_id: input.result.platform_id, error_code: input.result.error_code, outcome_unknown: uncertain, conflict, recorded,
    },
  }).catch(() => {});
  return { recorded, conflict };
}
