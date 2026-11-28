/**
 * RUNTIME CONTROL TOWER - the ONE place production ports are wired into engine selection (owner addendum
 * 2026-11-28). Every HTTP entry point (and any orchestration step that later submits a list) takes its
 * EngineSelectionDeps from here, so a port is switched on in one line, never per route.
 *
 * Production ports (Agent E, 2026-11-28). Wiring a port does NOT open anything: each one is fail-closed on its own.
 *   governance  tpigSalesNavGovernance()        TPIG's composer over its central decision (governanceTpig.ts). While
 *                                               TPIG_ENFORCEMENT_MODE is 'off' (its default) the decision is null and
 *                                               every engine is CLOSED ('tpig_agreement:not_evaluated').
 *   sessions    RPA_TENANT_SESSION_ELIGIBILITY  THE rpa_sessions implementation (rpaWorker/tenantSessionEligibility.ts).
 *                                               While RPA_LOGIN_DISABLED (owner decision #17) it answers
 *                                               'login_disabled' before any read; the selection stops earlier anyway
 *                                               ('playwright:rpa_login_disabled').
 *   worker      WORKER_RUNTIME_NOT_WIRED        DELIBERATELY not available. No worker process drives a Sales Navigator
 *                                               run today: driveRunUnderLease (salesNav/loop.ts) has NO production
 *                                               caller and the RPA platform dispatch map has no Sales Navigator handler.
 *                                               Answering "available" would route runs to an engine that never runs
 *                                               them. Switch it here only together with that consumer.
 *   presence    extensionSessionsPresence       extension_sessions heartbeats in the window, with the PRODUCT the
 *                                               session was redeemed for (20270315000030; extensionHeartbeat.ts).
 *   gate        salesNavRouteGate               SALESNAV_<T>_LEGAL_CLEARED is not 'true': every submission stops.
 * executionMode is NOT set here: it is the caller's (the customer's own POST passes 'interactive'; anything else is
 * unattended - governanceExecutionPolicy.ts).
 */
import { RPA_TENANT_SESSION_ELIGIBILITY } from '../rpaWorker/tenantSessionEligibility';
import { tpigSalesNavGovernance } from './governanceTpig';
import { extensionSessionsPresence, WORKER_RUNTIME_NOT_WIRED, type EngineSelectionDeps } from './salesNavEngineSelection';

export function controlTowerEngineDeps(): EngineSelectionDeps {
  return {
    governance: tpigSalesNavGovernance(),
    sessions: RPA_TENANT_SESSION_ELIGIBILITY,
    worker: WORKER_RUNTIME_NOT_WIRED,
    presence: extensionSessionsPresence(),
  };
}
