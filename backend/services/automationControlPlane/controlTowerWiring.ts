/**
 * RUNTIME CONTROL TOWER - the ONE place production ports are wired into engine selection (owner addendum
 * 2026-11-28). Every HTTP entry point (and any orchestration step that later submits a list) takes its
 * EngineSelectionDeps from here, so a port is switched on in one line, never per route.
 *
 * Today every port is the fail-closed default in salesNavEngineSelection.ts:
 *   governance  GOVERNANCE_NOT_EVALUATED   -> CLOSED ('tpig_agreement:not_evaluated'); Workstream D provides the
 *                                             TPIG governance step and it is wired HERE (`governance:`)
 *   sessions    TENANT_SESSIONS_UNAVAILABLE -> Playwright never eligible; Workstream B provides the
 *                                             TenantSessionEligibility implementation and it is wired HERE (`sessions:`)
 *   worker      WORKER_RUNTIME_NOT_WIRED   -> no worker runtime registry is read
 *   presence    extensionSessionsPresence  -> extension_sessions has no product column: never eligible (see
 *                                             docs/automation-control-plane/RUNTIME-CONTROL-TOWER-BOUNDARY.md)
 *   gate        salesNavRouteGate          -> SALESNAV_<T>_LEGAL_CLEARED is not 'true': every submission stops
 * Nothing here enables anything: an empty object means "use the closed defaults".
 */
import type { EngineSelectionDeps } from './salesNavEngineSelection';

export function controlTowerEngineDeps(): EngineSelectionDeps {
  return {};
}
