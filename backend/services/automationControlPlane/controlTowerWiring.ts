/**
 * RUNTIME CONTROL TOWER - the ONE place production ports are wired into engine selection (owner addendum
 * 2026-11-28). Every HTTP entry point and the 'browser_extraction' workflow step take their EngineSelectionDeps from
 * here, so a port is switched on in one line, never per route.
 *
 * Production ports. Wiring a port does NOT open anything: each one is fail-closed on its own.
 *   governance   tpigSalesNavGovernance()        TPIG's composer over its central decision (governanceTpig.ts). While
 *                                                TPIG_ENFORCEMENT_MODE is 'off' (its default) the decision is null and
 *                                                every engine is CLOSED ('tpig_agreement:not_evaluated').
 *   sessions     RPA_TENANT_SESSION_ELIGIBILITY  THE rpa_sessions implementation (rpaWorker/tenantSessionEligibility.ts).
 *                                                While RPA_LOGIN_DISABLED (owner decision #17) it answers
 *                                                'login_disabled' before any read; the selection stops earlier anyway.
 *   worker       WORKER_RUNTIME_NOT_WIRED        DELIBERATELY not available until Agent A's consumer lands (A polls the
 *                                                run row; D composes A's worker reader into the availability read).
 *   presence     extensionSessionsPresence       extension_sessions heartbeats in the window (D's body).
 *   availability (not set)                       Agent D's eligibilityFor read, per engine. Until the integration wires
 *                                                it here, selection uses the stand-in adapters over the ports above
 *                                                (the same decisions as before; salesNavEngineSelection.ts).
 *   entitlement  ENTITLEMENT_NOT_WIRED           Agent C's decideEntitlement. Until the integration wires it here it is
 *                                                UNAVAILABLE: no new run is created (fail closed, C's rule).
 *   gate         salesNavRouteGate               SALESNAV_<T>_LEGAL_CLEARED is not 'true': every submission stops.
 * The execution policy is NOT set here: it is the request's (ExtractionSubmission.requestedPolicy; only the manual
 * route may ask for 'interactive').
 */
import { RPA_TENANT_SESSION_ELIGIBILITY } from '../rpaWorker/tenantSessionEligibility';
import { tpigSalesNavGovernance } from './governanceTpig';
import {
  ENTITLEMENT_NOT_WIRED, extensionSessionsPresence, WORKER_RUNTIME_NOT_WIRED, type EngineSelectionDeps,
} from './salesNavEngineSelection';

export function controlTowerEngineDeps(): EngineSelectionDeps {
  return {
    governance: tpigSalesNavGovernance(),
    sessions: RPA_TENANT_SESSION_ELIGIBILITY,
    worker: WORKER_RUNTIME_NOT_WIRED,
    presence: extensionSessionsPresence(),
    entitlement: ENTITLEMENT_NOT_WIRED,
  };
}
