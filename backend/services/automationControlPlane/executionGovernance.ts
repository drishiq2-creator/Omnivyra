/**
 * RUNTIME CONTROL TOWER - execution-time governance (fifth independent review, finding 1; WORKFLOW-SUBMISSION.md §5).
 *
 * ONE decision, used by the submission (engine selection) AND by every execution path:
 *   lease claim / renew (extensionRoutes.leaseHandler), /next (loop.decideNextPage), /pages (loop.submitPage),
 *   resume (salesNavEngineSelection.resumeExtraction) - and, by Agent A, the in-process driver before it claims.
 *
 *   open        <=>  the provider's own route gate (gate.ts salesNavRouteGate: legal switch -> tenant flags -> the SN
 *                    agreement approved -> the company's acceptance of it; P2 2026-12-11, was "-> ack") is
 *                    allowed AND the TPIG step (governanceTpig.ts; closed while TPIG is 'off') allows the engine.
 *   closed      a DECIDED refusal (legal_not_cleared, tenant_flag_off:*, notice_not_final,
 *               tpig_agreement:<state> incl. not_evaluated, ...). Callers that hold a run may close it refused/gate_closed.
 *   unreadable  a read that did not answer (gate_unreadable, flag_unreadable:*, tpig_agreement:unreadable,
 *               a throwing port). NEVER a decision: callers refuse the request and WRITE NOTHING (B-Q6).
 *
 * Stopping work (pause, close, cancel, lease release) is never governed: it is always allowed.
 * Imports only the gate, the TPIG adapter and the account gate, so salesNav/loop.ts can use it without pulling engine
 * selection.
 */
import type { SalesNavCallerContext, SalesNavGateDecision, SalesNavTransport } from '../salesNav/contract';
import { salesNavRouteGate } from '../salesNav/gate';
import { tpigSalesNavGovernance } from './governanceTpig';
import { withAccountEligibility, type AccountGateDeps } from '../salesNav/accountEligibilityGate';
import type { ExtensionMemberBindingPort } from '../salesNav/memberBinding';
import type { SalesNavStoreDeps } from '../salesNav/store';

/** The TPIG step (structurally governanceTpig's adapter): given the provider gate's answer, the composed decision. */
export type SalesNavGovernance = (ctx: SalesNavCallerContext, transport: SalesNavTransport, gate: SalesNavGateDecision) => Promise<SalesNavGateDecision>;

export type ExecutionGovernanceDecision =
  | { readonly decision: 'open'; readonly reason: string }
  | { readonly decision: 'closed'; readonly reason: string }
  | { readonly decision: 'unreadable'; readonly reason: string };

/**
 * Round 32 (Agent B): THE production governance step - TPIG, then the ACCOUNT gate (salesNav/accountEligibilityGate.ts:
 * membership now -> the user's own bound member -> Sales Navigator subscription, 'unverified' = closed). The default
 * of every path that does not inject its own step (lease, /next, /pages, resume, the worker dispatcher) and the
 * Control Tower wiring (controlTowerWiring.ts). A closed provider gate / TPIG decision is returned unchanged.
 */
export function salesNavProductionGovernance(deps: AccountGateDeps = {}): SalesNavGovernance {
  return withAccountEligibility(tpigSalesNavGovernance(), deps);
}

export interface ExecutionGovernanceDeps {
  /** G C-2: the caller's store / binding port, so the default account gate reads the binding through the SAME seam. */
  readonly store?: SalesNavStoreDeps;
  readonly binding?: ExtensionMemberBindingPort;
  readonly gate?: typeof salesNavRouteGate;
  readonly governance?: SalesNavGovernance;
}

/** A refusal reason that is a failed READ, not a decision (fail closed, but never written as a decision). */
export function isUnreadableGovernanceReason(reason: unknown): boolean {
  if (typeof reason !== 'string' || !reason) return true;
  return reason === 'gate_unreadable' || reason.startsWith('flag_unreadable')
    || reason === 'tpig_agreement:unreadable' || reason.endsWith(':unreadable');
}

/** Never throws. Anything but an explicit `allowed: true` from BOTH steps is not open. */
export async function evaluateExecutionGovernance(
  ctx: SalesNavCallerContext, engine: 'extension' | 'rpa', deps: ExecutionGovernanceDeps = {},
): Promise<ExecutionGovernanceDecision> {
  let g: SalesNavGateDecision;
  try { g = await (deps.gate ?? salesNavRouteGate)(ctx, engine); } catch { g = { allowed: false, reason: 'gate_unreadable' }; }
  if (!g || g.allowed !== true) {
    const reason = typeof g?.reason === 'string' && g.reason ? g.reason : 'gate_unreadable';
    return { decision: isUnreadableGovernanceReason(reason) ? 'unreadable' : 'closed', reason };
  }
  let d: SalesNavGateDecision;
  try { d = await (deps.governance ?? salesNavProductionGovernance({ store: deps.store, binding: deps.binding }))(ctx, engine, g); } catch { d = { allowed: false, reason: 'tpig_agreement:unreadable' }; }
  if (d && d.allowed === true) return { decision: 'open', reason: typeof d.reason === 'string' ? d.reason : 'cleared' };
  const reason = typeof d?.reason === 'string' && d.reason ? d.reason : 'tpig_agreement:unreadable';
  return { decision: isUnreadableGovernanceReason(reason) ? 'unreadable' : 'closed', reason };
}

/** The gate-decision shape engine selection uses (open -> allowed; closed/unreadable -> refused with the reason). */
export function asGateDecision(d: ExecutionGovernanceDecision): SalesNavGateDecision {
  return d.decision === 'open' ? { allowed: true, reason: d.reason } : { allowed: false, reason: d.reason };
}
