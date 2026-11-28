/**
 * Engagement — abandoned browser-dispatch recovery.
 *
 * PROBLEM (Case E)
 *   A browser-mode send (every supported DM) is "queued" purely by its
 *   community_ai_actions row: status='pending' + execution_mode='browser' is
 *   exactly what /api/extension/commands claims. The bulk in-flight guard
 *   refuses a new dispatch while such a row exists — deliberately preferring a
 *   delayed reply over a duplicate external message. If the extension never
 *   claims that row (account disconnected, extension removed, browser never
 *   reopened), the reservation is held forever and the thread can never be
 *   replied to in bulk again.
 *
 * THE SAFETY QUESTION
 *   Releasing the reservation is only safe if we can prove the action was never
 *   claimed — otherwise the extension may already have delivered the message
 *   and we would be re-sending it. The lifecycle already records this:
 *
 *     dispatch_lease_id          set by /api/extension/commands on claim
 *     dispatch_lease_holder_id   the claiming session
 *     dispatch_acknowledged_at   set when the extension acknowledges
 *
 *   A row with ALL THREE still NULL was never handed to any extension, so no
 *   platform call can have occurred. That is the only case this service acts
 *   on. A row that WAS claimed but never reported back has unknown delivery
 *   state and is deliberately left alone — see the note at the bottom.
 *
 * WHAT THIS DOES NOT DO
 *   It never writes an engagement_messages row, never sets author_self /
 *   direction='outgoing', never invents a platform_message_id, and never marks
 *   anything delivered. It releases a *reservation*; it does not assert an
 *   outcome. The thread simply becomes eligible for a future reply again.
 */

import { supabase } from '../db/supabaseClient';
import { logAuditEvent } from './auditLoggingService';
import { SERVER_LEASE_HOLDERS } from './communityAiActionLease';
import { classifyPersistedCertainty } from './communityAiPersistedStatus';

/**
 * The extension's server-issued polling interval (see /api/extension/redeem and
 * /api/extension/validate, both `polling_interval: 60` seconds). A never-claimed
 * action means the extension has not polled — the threshold below is expressed
 * as a number of consecutive missed polls rather than an invented duration.
 */
export const EXTENSION_POLLING_INTERVAL_MS = 60 * 1000;

/** 60 consecutive missed polls (= 1 hour). Overridable per deployment. */
const DEFAULT_MISSED_POLLS = 60;
const DEFAULT_THRESHOLD_MS = DEFAULT_MISSED_POLLS * EXTENSION_POLLING_INTERVAL_MS;

/** Terminal state used for the release. */
const RELEASE_STATUS = 'skipped';

export function resolveThresholdMs(): number {
  const raw = process.env.ENGAGEMENT_DISPATCH_ABANDON_THRESHOLD_MS;
  if (!raw) return DEFAULT_THRESHOLD_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_THRESHOLD_MS;
}

export type DispatchRecoveryResult = {
  scanned: number;
  released: number;
  skipped_claimed: number;
  errors: string[];
  threshold_ms: number;
  cutoff: string;
};

/**
 * Release dispatch reservations for browser actions that were never claimed.
 *
 * Bounded by `batchSize`; idempotent; safe to run concurrently with itself and
 * with a live bulk dispatch (see the CAS note inline).
 */
export async function recoverAbandonedBrowserDispatches(options?: {
  batchSize?: number;
  organizationId?: string | null;
}): Promise<DispatchRecoveryResult> {
  const thresholdMs = resolveThresholdMs();
  const batchSize = Math.min(500, Math.max(1, options?.batchSize ?? 100));
  const cutoff = new Date(Date.now() - thresholdMs).toISOString();

  const result: DispatchRecoveryResult = {
    scanned: 0,
    released: 0,
    skipped_claimed: 0,
    errors: [],
    threshold_ms: thresholdMs,
    cutoff,
  };

  // Candidate scan. The partial index idx_community_ai_actions_dispatch_pending
  // (organization_id, status, execution_mode, dispatch_lease_expires_at)
  // WHERE status='pending' AND execution_mode='browser' covers this exactly, so
  // the scan is bounded to genuinely queued browser work.
  let query = supabase
    .from('community_ai_actions')
    .select('id, organization_id, platform, action_type, target_id, created_at, dispatch_lease_id, dispatch_acknowledged_at')
    .eq('status', 'pending')
    .eq('execution_mode', 'browser')
    .is('dispatch_lease_id', null)
    .is('dispatch_acknowledged_at', null)
    .lt('created_at', cutoff)
    .order('created_at', { ascending: true })
    .limit(batchSize);

  if (options?.organizationId) {
    query = query.eq('organization_id', options.organizationId);
  }

  const { data: candidates, error } = await query;
  if (error) {
    result.errors.push(`scan failed: ${error.message}`);
    return result;
  }
  if (!candidates?.length) return result;

  result.scanned = candidates.length;

  for (const row of candidates as Array<Record<string, unknown>>) {
    const actionId = String(row.id);
    // ── Atomicity ────────────────────────────────────────────────────────
    //   The claim in /api/extension/commands is itself a CAS that sets
    //   dispatch_lease_id while leaving status='pending'. Repeating the
    //   never-claimed predicate in the WHERE clause means that if an extension
    //   claimed this row between our scan and this write, the update matches
    //   zero rows and we leave it alone. Two concurrent recovery runs collapse
    //   the same way — the second sees status != 'pending' and no-ops. No
    //   transaction, lock, RPC, index or schema change is required; the
    //   guarantee comes from the database's own conditional update.
    const { data: updated, error: updateError } = await supabase
      .from('community_ai_actions')
      .update({
        status: RELEASE_STATUS,
        execution_result: {
          ok: false,
          status: RELEASE_STATUS,
          reason: 'dispatch_reservation_expired',
          // Stated explicitly so no downstream reader can mistake this for a
          // delivery. Nothing was sent; nothing was even claimed.
          delivered: false,
          never_claimed: true,
          threshold_ms: thresholdMs,
        },
        updated_at: new Date().toISOString(),
      })
      .eq('id', actionId)
      .eq('status', 'pending')
      .eq('execution_mode', 'browser')
      .is('dispatch_lease_id', null)
      .is('dispatch_acknowledged_at', null)
      .select('id');

    if (updateError) {
      result.errors.push(`[${actionId}] ${updateError.message}`);
      continue;
    }

    if (Array.isArray(updated) && updated.length > 0) {
      result.released += 1;
      void logAuditEvent({
        operation: 'UPDATE',
        table: 'community_ai_actions',
        companyId: String(row.organization_id ?? ''),
        userId: 'system:dispatch-recovery',
        success: true,
        // Wording matters: this is a released reservation, NOT a send.
        errorMessage: 'DISPATCH RESERVATION EXPIRED — never claimed by any extension; no message was sent',
        metadata: {
          action_id: actionId,
          platform: row.platform ?? null,
          action_type: row.action_type ?? null,
          target_id: row.target_id ?? null,
          created_at: row.created_at ?? null,
          stale_at: cutoff,
          threshold_ms: thresholdMs,
          reason: 'dispatch_reservation_expired',
          delivered: false,
        },
      }).catch(() => {});
    } else {
      // Claimed (or already terminal) in the meantime — correctly left alone.
      result.skipped_claimed += 1;
    }
  }

  return result;
}

export type ClaimedUnknownDispatch = {
  action_id: string;
  organization_id: string | null;
  platform: string | null;
  action_type: string | null;
  target_id: string | null;
  claimed_at: string | null;
  /** Review F-3: the exact claim, which the operator names when resolving (CAS). */
  lease_id: string | null;
  holder: string | null;
  lease_expires_at: string | null;
  acknowledged: boolean;
  terminal: false;
  /** Always 'unknown'. There is no evidence either way, and inventing one is the failure mode. */
  delivery: 'unknown';
};

/**
 * READ-ONLY operator contract for claimed-but-unreported dispatches.
 *
 * These are actions an extension claimed and may have executed, whose result
 * never arrived — the claimant crashed, the tab closed, or its late callback
 * was rejected. The platform action may or may not have happened, and nothing
 * in the system can tell which.
 *
 * They are deliberately excluded from every automatic path:
 *   - the recovery sweep above refuses them (it requires lease_id IS NULL);
 *   - a renewal-capable client is never re-offered them;
 *   - they are NOT marked failed, because that would imply nothing was sent;
 *   - they are NOT retried, because that would risk sending twice.
 *
 * This function only lists them so an operator can decide (review F-3: and
 * resolve each with resolveOutcomeUnknownAction). It performs no writes.
 */
export async function listClaimedUnknownDispatches(options?: {
  organizationId?: string | null;
  limit?: number;
}): Promise<ClaimedUnknownDispatch[]> {
  const limit = Math.min(500, Math.max(1, options?.limit ?? 100));
  const nowIso = new Date().toISOString();

  let query = supabase
    .from('community_ai_actions')
    .select('id, organization_id, platform, action_type, target_id, created_at, dispatch_lease_id, dispatch_lease_holder_id, dispatch_lease_expires_at, dispatch_acknowledged_at')
    .eq('status', 'pending')
    .eq('execution_mode', 'browser')
    .not('dispatch_lease_id', 'is', null)      // claimed — the distinguishing fact
    .lt('dispatch_lease_expires_at', nowIso)   // and no longer being worked on
    .order('dispatch_lease_expires_at', { ascending: true })
    .limit(limit);

  if (options?.organizationId) query = query.eq('organization_id', options.organizationId);

  const { data, error } = await query;
  if (error) {
    console.warn('[engagementDispatchRecovery] claimed-unknown listing failed:', error.message);
    return [];
  }

  return (data ?? []).map((r: Record<string, unknown>) => ({
    action_id: String(r.id),
    organization_id: (r.organization_id as string) ?? null,
    platform: (r.platform as string) ?? null,
    action_type: (r.action_type as string) ?? null,
    target_id: (r.target_id as string) ?? null,
    claimed_at: (r.created_at as string) ?? null,
    lease_id: (r.dispatch_lease_id as string) ?? null,
    holder: (r.dispatch_lease_holder_id as string) ?? null,
    lease_expires_at: (r.dispatch_lease_expires_at as string) ?? null,
    acknowledged: Boolean(r.dispatch_acknowledged_at),
    terminal: false as const,
    delivery: 'unknown' as const,
  }));
}


export type ExpiredServerLease = {
  action_id: string;
  organization_id: string | null;
  platform: string | null;
  action_type: string | null;
  target_id: string | null;
  execution_mode: string | null;
  holder: string;
  lease_id: string;
  lease_expires_at: string | null;
  /** A send may have happened (the claimant died mid-run): never re-claimed automatically. */
  delivery: 'unknown';
};

/**
 * Review F-3(b), READ-ONLY: 'approved' rows still held by an EXPIRED server
 * claim (the scheduler or the manual execute route died mid-run and its
 * quarantine/release never landed). Nothing re-claims them (every claimant
 * requires dispatch_lease_id IS NULL), so without this listing they are
 * invisible. An operator resolves each with resolveOutcomeUnknownAction.
 */
export async function listExpiredServerLeases(options?: {
  organizationId?: string | null;
  limit?: number;
}): Promise<ExpiredServerLease[]> {
  const limit = Math.min(500, Math.max(1, options?.limit ?? 100));
  let query = supabase
    .from('community_ai_actions')
    .select('id, organization_id, platform, action_type, target_id, execution_mode, dispatch_lease_id, dispatch_lease_holder_id, dispatch_lease_expires_at')
    .eq('status', 'approved')
    .in('dispatch_lease_holder_id', Array.from(SERVER_LEASE_HOLDERS))
    .not('dispatch_lease_id', 'is', null)
    .lt('dispatch_lease_expires_at', new Date().toISOString())
    .order('dispatch_lease_expires_at', { ascending: true })
    .limit(limit);
  if (options?.organizationId) query = query.eq('organization_id', options.organizationId);
  const { data, error } = await query;
  if (error) {
    // A read failure is not "none": the caller reports it (see the admin route).
    throw new Error(`expired server-lease listing failed: ${error.message}`);
  }
  return (data ?? []).map((r: Record<string, unknown>) => ({
    action_id: String(r.id),
    organization_id: (r.organization_id as string) ?? null,
    platform: (r.platform as string) ?? null,
    action_type: (r.action_type as string) ?? null,
    target_id: (r.target_id as string) ?? null,
    execution_mode: (r.execution_mode as string) ?? null,
    holder: String(r.dispatch_lease_holder_id),
    lease_id: String(r.dispatch_lease_id),
    lease_expires_at: (r.dispatch_lease_expires_at as string) ?? null,
    delivery: 'unknown' as const,
  }));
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
  cas = leased
    ? cas.eq('dispatch_lease_id', String(row.dispatch_lease_id)).lt('dispatch_lease_expires_at', resolvedAt)
    : row.skip_reason == null
      ? cas.is('dispatch_lease_id', null).is('skip_reason', null)
      : cas.is('dispatch_lease_id', null).eq('skip_reason', String(row.skip_reason));
  const { data: written, error: writeError } = await cas.select('id').maybeSingle();
  if (writeError) throw new Error(`resolution write failed: ${writeError.message}`);
  if (!written) return { status: 'changed' };
  return { status: 'resolved', action_id: input.actionId, resolution, previous };
}

/**
 * Claimed-but-unreported actions are never released by a timer: an operator
 * decides, per row, with resolveOutcomeUnknownAction. Since R3 nothing
 * re-offers or re-claims a lapsed lease (every hand-out and claim requires
 * dispatch_lease_id IS NULL), and since review F-4 a late result on the
 * reporter's exact lease is still recorded by /api/extension/action-result.
 */
