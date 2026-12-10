/**
 * WORKER-DISPATCH: the ONE place the production ports of the Sales Navigator worker dispatch are wired (the Control
 * Tower's controlTowerWiring.ts pattern). backend/workers/main.ts loads this module ONLY when the process is the
 * browser worker (OMNIVYRA_BROWSER_RUNTIME=worker) AND SALESNAV_WORKER_DISPATCH_ENABLED is exactly 'true' (default
 * OFF: with the flag off this module is never imported).
 *
 * Wired at integration (W2). Each port fails closed on its own, so wiring opens nothing:
 *   governance    B evaluateExecutionGovernance(ctx, 'rpa')   route gate + TPIG; legal flag false / TPIG off -> closed
 *   entitlement   C decideSalesNavRunEntitlement (units 0)     unavailable -> release, 5 in a row -> engine_offline
 *   sessions      RPA_TENANT_SESSION_ELIGIBILITY               login_disabled while RPA login is disabled (owner #17)
 *   readerSession E openSalesNavReaderSession via salesNavReaderSessionPort (restore -> E's secure session; E's
 *                 validator inside its readPage; login wall / mismatch wipe fenced on the restored version)
 *   orgBlocked    rpa_queue_state BLOCKED                      the existing per-org RPA brake
 *   heavySlot     withHeavyJobSlot                             the existing process-wide browser-heavy slot
 *   chromiumReady rpaEnvReady (memoized probe)                 the existing Chromium readiness probe
 * Still NOT operational: no Sales Navigator session exists until a user signs in through the server browser (C5/C6,
 * its WebSocket switch is OFF by default; C11 lifted RPA_LOGIN_DISABLED for that path only), the legal flags and TPIG
 * keep governance closed, and the dispatch flag is OFF by default.
 */
import { activeExtensionBinding, storeDepsFor } from '../salesNav/memberBinding';
import { ownedDbTable } from '../../db/writeOwner';
import { RPA_TENANT_SESSION_ELIGIBILITY } from '../rpaWorker/tenantSessionEligibility';
import { evaluateExecutionGovernance } from '../automationControlPlane/executionGovernance';
import { decideSalesNavRunEntitlement } from '../entitlement/entitlementDecision';
import type { EntitlementPort, ExecutionGovernancePort } from './salesNavDispatchPorts';
import { salesNavReaderSessionPort } from './salesNavReaderSessionPort';
import { createSalesNavDispatcher, type SalesNavDispatcher } from './salesNavDispatchLoop';
import { workerIdentity } from './workerIdentity';

/** B's execution governance for the Playwright engine (the same decision /next, /pages and lease claim use). */
export const DISPATCH_GOVERNANCE: ExecutionGovernancePort = async (ctx, engine) => {
  const g = await evaluateExecutionGovernance(ctx, engine);
  return g.decision === 'open' ? { decision: 'open' } : { decision: g.decision, reason: g.reason };
};

/** C's Sales Navigator run decision (units 0, C-O1), keyed by the run id in the canonical request key. */
export const DISPATCH_ENTITLEMENT: EntitlementPort = async (input) => {
  const key = typeof input?.requestKey === 'string' ? input.requestKey : '';
  const runId = key.startsWith('salesnav_run:') ? key.slice('salesnav_run:'.length) : '';
  if (!runId) return { decision: 'unavailable', reason: 'invalid_request' };
  const d = await decideSalesNavRunEntitlement({ organizationId: input.organizationId, runId });
  if (d.decision === 'allowed') return { decision: 'allowed' };
  if (d.decision === 'quota_exceeded') return { decision: 'quota_exceeded', periodEnd: d.periodEnd };
  return { decision: 'unavailable', reason: d.reason };
};

export function startSalesNavDispatch(): SalesNavDispatcher | null {
  const identity = workerIdentity();
  if (!identity) {
    console.error('[salesnav-dispatch] no valid worker identity (worker id / boot nonce): dispatch NOT started');
    return null;
  }
  const dispatcher = createSalesNavDispatcher({
    identity,
    table: ownedDbTable,
    sessions: RPA_TENANT_SESSION_ELIGIBILITY,
    governance: DISPATCH_GOVERNANCE,
    entitlement: DISPATCH_ENTITLEMENT,
    readerSession: salesNavReaderSessionPort(),
    // C7: the drive's reservations ask "is the member bound in the company" through THE binding port (extension OR the
    // server-browser sign-in), as the Control Plane does - never the extension table alone
    loopDeps: { store: storeDepsFor(activeExtensionBinding) },
    orgBlocked: async (org) => {
      const { getRpaQueueState } = await import('../rpaWorker/rpaQueueState');
      return (await getRpaQueueState(org)).status === 'BLOCKED';
    },
    heavySlot: async (fn) => {
      const { withHeavyJobSlot } = await import('../../queue/bullmqClient');
      return withHeavyJobSlot(fn);
    },
    chromiumReady: async () => {
      const { rpaEnvReady, isProbeFailure } = await import('../rpaWorker/rpaEnv');
      return !isProbeFailure(await rpaEnvReady());
    },
  });
  dispatcher.start();
  console.info('[salesnav-dispatch] started', { owner: identity.owner });
  return dispatcher;
}
