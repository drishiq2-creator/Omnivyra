/**
 * WORKER-DISPATCH: the ONE place the production ports of the Sales Navigator worker dispatch are wired (the Control
 * Tower's controlTowerWiring.ts pattern). backend/workers/main.ts loads this module ONLY when the process is the
 * browser worker (OMNIVYRA_BROWSER_RUNTIME=worker) AND SALESNAV_WORKER_DISPATCH_ENABLED is exactly 'true'.
 *
 * What is wired today, and why it is still NOT operational (each port fails closed on its own):
 *   sessions      RPA_TENANT_SESSION_ELIGIBILITY  real; answers login_disabled while RPA login is disabled (owner #17)
 *   governance    GOVERNANCE_NOT_WIRED            -> B's evaluateExecutionGovernance when it lands (one line)
 *   entitlement   ENTITLEMENT_NOT_WIRED           -> C's decideEntitlement when it lands (one line)
 *   readerSession READER_SESSION_NOT_WIRED        -> E's openSalesNavReaderSession when it lands (one line); until then
 *                                                 reader_ready is false, so the published row is 'degraded' and the
 *                                                 Control Tower never selects Playwright
 *   orgBlocked    rpa_queue_state BLOCKED          the existing per-org RPA brake
 *   heavySlot     withHeavyJobSlot                 the existing process-wide browser-heavy slot
 *   chromiumReady rpaEnvReady (memoized probe)     the existing Chromium readiness probe
 */
import { ownedDbTable } from '../../db/writeOwner';
import { RPA_TENANT_SESSION_ELIGIBILITY } from '../rpaWorker/tenantSessionEligibility';
import { ENTITLEMENT_NOT_WIRED, GOVERNANCE_NOT_WIRED, READER_SESSION_NOT_WIRED } from './salesNavDispatchPorts';
import { createSalesNavDispatcher, type SalesNavDispatcher } from './salesNavDispatchLoop';
import { workerIdentity } from './workerIdentity';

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
    governance: GOVERNANCE_NOT_WIRED,
    entitlement: ENTITLEMENT_NOT_WIRED,
    readerSession: READER_SESSION_NOT_WIRED,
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
