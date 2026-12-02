/**
 * WORKER-DISPATCH 2.4 / section 4: the four inputs the worker consumes from other agents, as SMALL LOCAL interfaces
 * coded against the agreed signatures (register, "B ... cross-agent reconciliation"). Each default is FAIL-CLOSED and
 * says so in its reason: until the owning agent's module is wired in salesNavDispatchWiring.ts, nothing runs.
 *
 *   governance    B  evaluateExecutionGovernance(ctx, engine) -> open | closed | unreadable   (route gate + TPIG)
 *   entitlement   C  decideEntitlement({ organizationId, resource, requestKey, units })    -> allowed | quota_exceeded | unavailable
 *   readerSession E  openSalesNavReaderSession(...) -> a verified, isolated reader session (the ONLY launch site) whose
 *                    readPage applies E's validatePageReadResult (envelope failure -> unknown/page_unconfirmed)
 *   sessions         the EXISTING TenantSessionEligibility port (rpaWorker/tenantSessionEligibility.ts) - not a stub
 */
import type { SalesNavCallerContext } from '../salesNav/contract';
import type { EngineReadPage } from '../salesNav/loop';

export type ExecutionGovernanceDecision =
  | { readonly decision: 'open' }
  | { readonly decision: 'closed' | 'unreadable'; readonly reason: string };

/** B: evaluateExecutionGovernance(ctx, engine). */
export type ExecutionGovernancePort = (ctx: SalesNavCallerContext, engine: 'rpa') => Promise<ExecutionGovernanceDecision>;
export const GOVERNANCE_NOT_WIRED: ExecutionGovernancePort = async () => ({ decision: 'unreadable', reason: 'governance_not_wired' });

/** C: the subset of EntitlementDecision the worker reads (C never throws; a throw here is still 'unavailable'). */
export type EntitlementDecisionLike =
  | { readonly decision: 'allowed' }
  | { readonly decision: 'quota_exceeded'; readonly periodEnd?: string }
  | { readonly decision: 'unavailable'; readonly reason?: string };

export type EntitlementPort = (input: {
  organizationId: string; resource: 'automation_executions'; requestKey: `salesnav_run:${string}`; units: 0;
}) => Promise<EntitlementDecisionLike>;
export const ENTITLEMENT_NOT_WIRED: EntitlementPort = async () => ({ decision: 'unavailable', reason: 'entitlement_not_wired' });

/** E: one verified reader session per drive. close() releases the context AND the browser, idempotently. */
export interface ReaderSession {
  readonly readPage: EngineReadPage;
  /** The LinkedIn member observed on the page by the identity probe (attestedMemberId) - never the run row's copy. */
  readonly observedMemberId: string;
  readonly readerVersion: string;
  close(): Promise<void>;
}

/** Why a session could not be opened. Nothing was navigated to the target in any of them. */
export type ReaderSessionFailure =
  // the customer's LinkedIn session: resumable after the customer signs in (A-Q3 -> auth_expired)
  | 'login_wall' | 'checkpoint' | 'identity_mismatch' | 'no_session' | 'session_invalid'
  // the engine: transient (release; 5 in a row -> paused_engine_unavailable/engine_offline)
  | 'launch_failed' | 'env_not_ready' | 'reader_missing' | 'isolation_unavailable' | 'not_wired';

export interface ReaderSessionPort {
  /** Can this process open a reader session at all (reader script, isolation, egress guard)? Published as reader_ready. */
  ready(): Promise<boolean>;
  /** P0-5: userId = the run's user (initiated_by). The restored login must have been bound by that user; it is
   *  checked on the SAME row whose state is opened (no gap between an eligibility read and the restore). */
  open(input: { organizationId: string; memberId: string; urlKind: string; userId: string | null }): Promise<
    | { readonly ok: true; readonly session: ReaderSession }
    | { readonly ok: false; readonly code: ReaderSessionFailure }>;
}
export const READER_SESSION_NOT_WIRED: ReaderSessionPort = {
  ready: async () => false,
  open: async () => ({ ok: false, code: 'not_wired' }),
};

export const AUTH_SESSION_FAILURES: ReadonlySet<ReaderSessionFailure> =
  new Set(['login_wall', 'checkpoint', 'identity_mismatch', 'no_session', 'session_invalid']);
