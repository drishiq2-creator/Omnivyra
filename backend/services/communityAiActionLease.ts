/**
 * Shared exclusive-execution ownership for community_ai_actions (owner 11-28,
 * D3 blocker + Workstream 5). ONE implementation of "act only under OUR lease"
 * used by every server-side executor that claims a row by dispatch lease:
 * the manual execute route and the scheduler.
 *
 * Ownership is the dispatch lease (dispatch_lease_id), never a status: the
 * production status CHECK admits only pending/approved/executed/failed/skipped.
 * Every write here is a compare-and-set on OUR exact lease id, so a writer that
 * lost ownership (its lease was released, quarantined or terminally persisted
 * by someone else) changes nothing.
 *
 * Outcome-unknown quarantine: when the side effect may have happened (the
 * executor threw after the send boundary, a deduplicated persist, a terminal
 * write that failed), the row becomes skipped + skip_reason OUTCOME_UNKNOWN,
 * which every automated reader treats as terminal (see communityAiPersistedStatus).
 * If even that write fails, the lease stays set, and a set lease is never
 * re-claimed (dispatch_lease_id IS NULL is every claimant's predicate).
 */
import { OUTCOME_UNKNOWN_SKIP_REASON } from './communityAiPersistedStatus';

/** Holder id of the manual execute route's claim (pages/api/community-ai/actions/execute.ts). */
export const MANUAL_EXECUTE_LEASE_HOLDER = 'community_ai_manual_execute';
/** Holder id of the scheduler's claim (communityAiScheduler). */
export const SCHEDULER_LEASE_HOLDER = 'community_ai_scheduler';
/** Server-side claimants (never an extension session: those holders are per-session hashes). */
export const SERVER_LEASE_HOLDERS: ReadonlySet<string> = new Set([MANUAL_EXECUTE_LEASE_HOLDER, SCHEDULER_LEASE_HOLDER]);

/**
 * Review F-7(c): how long a server claim (manual route, scheduler) lives. The
 * manual route quarantines its OWN expired, unreleased lease (S-3), so the
 * claim must outlive any run still in flight: it is held strictly above the
 * longest executor provider timeout (EXECUTION_TIMEOUTS_MS.rpa = 5 min) with a
 * 3x margin (pinned by communityAiLeaseInvariantsF7.test.ts). Gates before the
 * provider call carry no timeout of their own; the margin covers them.
 */
export const SERVER_CLAIM_LEASE_MS = 15 * 60 * 1000;

/** A table accessor: `supabase.from` or `ownedDbTable` (each caller keeps its own write owner). */
export type ActionTableAccessor = (table: 'community_ai_actions') => any;

export type LeaseRef = {
  actionId: string;
  organizationId: string;
  leaseId: string;
};

/**
 * Quarantine the row as outcome-unknown, only while it still carries OUR lease.
 * Returns whether the row was quarantined. Never throws.
 */
export async function quarantineOutcomeUnknownUnderLease(
  from: ActionTableAccessor,
  ref: LeaseRef & { source: string; evidence: Record<string, unknown> },
): Promise<boolean> {
  try {
    const { data, error } = await from('community_ai_actions')
      .update({
        status: 'skipped',
        skip_reason: OUTCOME_UNKNOWN_SKIP_REASON,
        execution_result: {
          ok: false,
          status: 'skipped',
          reason: OUTCOME_UNKNOWN_SKIP_REASON,
          source: ref.source,
          ...ref.evidence,
        },
        dispatch_lease_id: null,
        dispatch_lease_holder_id: null,
        dispatch_lease_expires_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', ref.actionId)
      .eq('organization_id', ref.organizationId)
      .eq('dispatch_lease_id', ref.leaseId)
      .select('id')
      .maybeSingle();
    if (error) {
      console.error(`[${ref.source}] outcome-unknown quarantine failed:`, error.message);
      return false;
    }
    return Boolean(data);
  } catch (qErr: any) {
    console.error(`[${ref.source}] outcome-unknown quarantine failed:`, qErr?.message || qErr);
    return false;
  }
}

/** Release OUR lease only (a no-op once a terminal write or anyone else cleared it). Never throws. */
export async function releaseLeaseIfOurs(
  from: ActionTableAccessor,
  ref: LeaseRef & { source: string; extra?: Record<string, unknown> },
): Promise<void> {
  try {
    const { error } = await from('community_ai_actions')
      .update({ dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null, ...(ref.extra ?? {}) })
      .eq('id', ref.actionId)
      .eq('organization_id', ref.organizationId)
      .eq('dispatch_lease_id', ref.leaseId)
      .select('id')
      .maybeSingle();
    if (error) console.warn(`[${ref.source}] lease release failed:`, error.message);
  } catch (releaseErr: any) {
    console.warn(`[${ref.source}] lease release failed:`, releaseErr?.message || releaseErr);
  }
}

/**
 * What a lease holder must do with its lease after executeAction returned or
 * threw. 'quarantine' = the side effect may have happened and the row's own
 * terminal write did not record it; 'release' = the row's state is recorded
 * (terminal persist) or provably nothing ran.
 */
export type PostExecuteDisposition =
  | { kind: 'release' }
  | { kind: 'quarantine'; evidence: Record<string, unknown> };

export function postExecuteDisposition(
  outcome:
    | { threw: true; error: unknown; sendBoundaryReached: boolean }
    | { threw: false; result: any; sendBoundaryReached: boolean },
): PostExecuteDisposition {
  // `in` narrowing: the backend tsconfig has no strictNullChecks, so a boolean
  // literal discriminant does not narrow this union.
  if (!('result' in outcome)) {
    // Before the send boundary only gates and reads ran: provably unsent.
    if (!outcome.sendBoundaryReached) return { kind: 'release' };
    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    return { kind: 'quarantine', evidence: { error: 'EXECUTOR_THREW', message: message.split(/\r?\n/)[0].slice(0, 300) } };
  }
  const result = outcome.result ?? {};
  if (result?.response?.persist_error) {
    // Review F-7(a): a refusal whose terminal write failed BEFORE the send
    // boundary sent nothing: release (the row is re-tried), never quarantine.
    if (!outcome.sendBoundaryReached) return { kind: 'release' };
    return { kind: 'quarantine', evidence: { error: 'TERMINAL_WRITE_FAILED', execution: result } };
  }
  if (result?.deduplicated) {
    return {
      kind: 'quarantine',
      evidence: { deduplicated: true, prior_action_id: result.prior_action_id ?? null, prior_status: result.status ?? null },
    };
  }
  return { kind: 'release' };
}
