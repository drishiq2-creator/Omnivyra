/**
 * RUNTIME CONTROL TOWER - the ONE place production ports are wired into engine selection (owner addendum
 * 2026-11-28). Every HTTP entry point and the 'browser_extraction' workflow step take their EngineSelectionDeps from
 * here, so a port is switched on in one line, never per route.
 *
 * Production ports. Wiring a port does NOT open anything: each one is fail-closed on its own.
 *   governance   tpigSalesNavGovernance()        TPIG's composer over its central decision (governanceTpig.ts). While
 *                                                TPIG_ENFORCEMENT_MODE is 'off' (its default) the decision is null and
 *                                                every engine is CLOSED ('tpig_agreement:not_evaluated').
 *                ROUND 32: composed with the ACCOUNT gate (executionGovernance.salesNavProductionGovernance):
 *                membership now, the user's own bound member, Sales Navigator subscription ('unverified' = closed).
 *   availability D's read, one answer per engine (contracts/SESSION-AVAILABILITY.md; register D -> B, B #2):
 *                  extension  sessionAvailability.eligibilityFor   heartbeat online for the mode, product 'salesnav',
 *                                                (unattended) token not expiring, bound to exactly this member,
 *                                                membership active NOW.
 *                  rpa        sessionAvailability.playwrightEligibilityFor   D's composition of A's worker reader
 *                                                (workerHealthRuntimeAvailability: a fresh healthy worker_health row
 *                                                only a RUNNING dispatcher publishes - none while
 *                                                SALESNAV_WORKER_DISPATCH_ENABLED is not 'true'), the tenant session
 *                                                (RPA_TENANT_SESSION_ELIGIBILITY) and the RPA login block (owner #17:
 *                                                'rpa_login_disabled' before anything is read).
 *   sessions / worker   the same two ports, kept on the deps for callers that read them directly.
 *   entitlement  CONTROL_TOWER_ENTITLEMENT       C's decideSalesNavRunEntitlement (units 0, check only, C-O1). Never
 *                                                throws; anything but 'allowed' refuses (unavailable fails CLOSED).
 *   gate         salesNavRouteGate               SALESNAV_<T>_LEGAL_CLEARED is not 'true': every submission stops.
 * The execution policy is NOT set here: it is the request's (ExtractionSubmission.requestedPolicy; only the manual
 * route may ask for 'interactive').
 */
import { RPA_TENANT_SESSION_ELIGIBILITY } from '../rpaWorker/tenantSessionEligibility';
import { decideSalesNavRunEntitlement } from '../entitlement/entitlementDecision';
import {
  eligibilityFor, playwrightEligibilityFor, type SessionAvailabilityDeps,
} from '../sessionAvailability/sessionAvailability';
import { workerHealthRuntimeAvailability } from '../workerDispatch/workerRuntimeAvailability';
import { salesNavProductionGovernance } from './executionGovernance';
import type { EngineSelectionDeps, EntitlementPort, SalesNavAvailability } from './salesNavEngineSelection';

const RUN_KEY_PREFIX = 'salesnav_run:';

/** C's Sales Navigator run decision behind B's EntitlementPort (the key names the run; a malformed key -> unavailable). */
export const CONTROL_TOWER_ENTITLEMENT: EntitlementPort = {
  async decide(input) {
    const key = typeof input?.requestKey === 'string' ? input.requestKey : '';
    const runId = key.startsWith(RUN_KEY_PREFIX) ? key.slice(RUN_KEY_PREFIX.length) : '';
    if (!runId || input.resource !== 'automation_executions' || input.units !== 0) return { decision: 'unavailable' };
    return decideSalesNavRunEntitlement({ organizationId: input.organizationId, runId });
  },
};

/** D's availability read as engine selection consumes it (one eligibility answer per engine). */
export function controlTowerAvailability(deps: SessionAvailabilityDeps = {}): SalesNavAvailability {
  return {
    extension: { eligibilityFor: (i) => eligibilityFor(i, deps) },
    rpa: { eligibilityFor: (i) => playwrightEligibilityFor(i, deps) },
  };
}

export function controlTowerEngineDeps(): EngineSelectionDeps {
  const worker = workerHealthRuntimeAvailability();
  return {
    governance: salesNavProductionGovernance(),
    sessions: RPA_TENANT_SESSION_ELIGIBILITY,
    worker,
    availability: controlTowerAvailability({ worker, sessions: RPA_TENANT_SESSION_ELIGIBILITY }),
    entitlement: CONTROL_TOWER_ENTITLEMENT,
  };
}
