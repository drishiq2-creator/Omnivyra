/**
 * RUNTIME CONTROL TOWER - the customer's URL submission and execution status (owner addendum 2026-11-28).
 *
 *   POST /api/salesnav/extractions?companyId=        { url }        submit a list; the Control Tower picks the engine
 *   GET  /api/salesnav/extractions/:id?companyId=                    the run's status + the customer execution view
 *
 * The customer submits a URL and nothing else: there is no transport / engine field, and none is read
 * (salesNavEngineSelection.submitSalesNavExtraction decides). The legacy transport-specific POST /api/salesnav/runs
 * (uiRoutes.startRunHandler) stays for existing clients; the web page no longer calls it.
 *
 * Order in POST, fixed:
 *   1. method; 2. the TENANT + USER from the verified session (requireTenantAccess binds the caller to companyId);
 *   3. THE LEGAL STOP: when no engine's SALESNAV_<T>_LEGAL_CLEARED is exactly 'true' the fixed legal-stop body is
 *      answered here - before the body is read, before any binding lookup, before any run can exist, and before any
 *      event is written; 4. submit; 5. one orchestration event (the existing CKRE-004 event registry, fire-and-forget).
 * Bodies never carry a member id, lease owner, session reference or user id (customerExecutionStatus.ts).
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { emitOrchestrationEvent, type OrchestrationEvent } from '../../services/orchestration/orchestrationEventService';
import { controlTowerEngineDeps } from '../../services/automationControlPlane/controlTowerWiring';
import {
  describeRunExecution, describeSubmitResult,
} from '../../services/automationControlPlane/customerExecutionStatus';
import {
  SALESNAV_PROVIDER, submitSalesNavExtraction, type ControlPlaneSubmitResult, type EngineSelectionDeps,
} from '../../services/automationControlPlane/salesNavEngineSelection';
import type { SalesNavTransport } from '../../services/salesNav/contract';
import { SALESNAV_LEGAL_STOP_BODY, salesNavLegalCleared } from '../../services/salesNav/gate';
import { activeExtensionBinding, storeDepsFor } from '../../services/salesNav/memberBinding';
import { loadRun, toRunStatusView, type SalesNavStoreDeps } from '../../services/salesNav/store';

/** The engines the Control Tower can choose, by the transport whose legal switch governs each. */
export const CONTROL_TOWER_ENGINE_TRANSPORTS: readonly SalesNavTransport[] = ['extension', 'rpa'];

export interface ControlTowerRouteDeps {
  readonly requireTenant?: typeof requireTenantAccess;
  /** The legal switch (default: the strict env read). Tests only. */
  readonly legalCleared?: typeof salesNavLegalCleared;
  readonly submit?: typeof submitSalesNavExtraction;
  readonly engine?: EngineSelectionDeps;
  readonly emit?: (e: OrchestrationEvent) => Promise<void>;
  readonly store?: SalesNavStoreDeps;
  readonly now?: () => Date;
}

const q = (req: NextApiRequest, k: string): string | undefined => {
  const v = req.query?.[k];
  return typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined;
};
const companyIdOf = (req: NextApiRequest) => q(req, 'companyId') ?? q(req, 'company_id');
const body = (req: NextApiRequest): Record<string, unknown> =>
  (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;

function method(req: NextApiRequest, res: NextApiResponse, allowed: 'GET' | 'POST'): boolean {
  if ((req.method ?? 'GET').toUpperCase() === allowed) return true;
  res.setHeader('Allow', allowed);
  res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  return false;
}

/** Is ANY engine legally cleared? Fail closed: a throwing read is not cleared. */
export function anyEngineLegallyCleared(cleared: typeof salesNavLegalCleared = salesNavLegalCleared): boolean {
  return CONTROL_TOWER_ENGINE_TRANSPORTS.some((t) => {
    try { return cleared(t) === true; } catch { return false; }
  });
}

/** The orchestration event for a submission: closed vocabularies only (no member, user, session or lease id). */
export function submissionEvent(companyId: string, r: ControlPlaneSubmitResult): OrchestrationEvent {
  const runId = 'runId' in r ? r.runId : null;
  return {
    event: 'OrchestrationPlanned',
    correlationId: runId ?? 'salesnav_submission_refused',
    outcome: r.outcome === 'refused' ? 'denied' : 'allowed',
    companyId,
    reason: r.outcome === 'refused' ? r.reason : r.outcome,
    metadata: {
      domain: 'browser_automation',
      authority: 'runtime_control_tower',
      provider: SALESNAV_PROVIDER,
      outcome: r.outcome,
      engine: r.outcome === 'engine_selected' || r.outcome === 'existing_run' ? r.engine : null,
      selectionReason: r.outcome === 'engine_selected' ? r.reason : r.outcome === 'existing_run' ? r.reason : null,
      detail: r.outcome === 'engine_selected' || r.outcome === 'customer_intervention_required' ? r.detail : null,
      gates: r.outcome === 'refused' ? r.gates ?? null : null,
    },
  };
}

// -- POST /extractions ----------------------------------------------------------------------------------------------
export async function submitExtractionHandler(req: NextApiRequest, res: NextApiResponse, deps: ControlTowerRouteDeps = {}) {
  if (!method(req, res, 'POST')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  // THE legal stop: after the tenant check (a non-member learns nothing), before anything else
  if (!anyEngineLegallyCleared(deps.legalCleared)) return res.status(403).json({ ...SALESNAV_LEGAL_STOP_BODY });

  const b = body(req);
  const ctx = { organizationId: String(companyId), initiatedBy: tenant.userId };
  let result: ControlPlaneSubmitResult;
  try {
    // the provider defaults to Sales Navigator (the only one this page submits); a transport/engine field is NOT read
    // a person pressed Extract in the web app: the INTERACTIVE execution policy (governanceExecutionPolicy.ts). Set
    // here, after the deps, so neither the wiring nor a body can change it; every other caller is unattended.
    const engine: EngineSelectionDeps = { ...(deps.engine ?? controlTowerEngineDeps()), executionMode: 'interactive' };
    result = await (deps.submit ?? submitSalesNavExtraction)(ctx, { provider: b.provider ?? SALESNAV_PROVIDER, url: b.url }, engine);
  } catch {
    result = { outcome: 'refused', reason: 'store_unreadable' };
  }
  void (deps.emit ?? emitOrchestrationEvent)(submissionEvent(ctx.organizationId, result)).catch(() => undefined);
  const out = describeSubmitResult(result);
  return res.status(out.status).json(out.body);
}

// -- GET /extractions/:id -------------------------------------------------------------------------------------------
export async function extractionStatusHandler(req: NextApiRequest, res: NextApiResponse, deps: ControlTowerRouteDeps = {}) {
  if (!method(req, res, 'GET')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  const runId = q(req, 'id');
  if (!runId) return res.status(400).json({ error: 'RUN_ID_REQUIRED' });
  const store = storeDepsFor(activeExtensionBinding, { ...(deps.store ?? {}), ...(deps.now ? { now: deps.now } : {}) });
  const run = await loadRun(String(companyId), runId, store);
  if (run === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  if (!run) return res.status(404).json({ error: 'RUN_NOT_FOUND' });
  const { transport: _transport, ...view } = toRunStatusView(run, (deps.now ?? (() => new Date()))());
  const execution = describeRunExecution({
    status: view.status, code: view.code, activeRoute: run.active_route,
    selectionReason: run.engine_selection_reason, selectionDetail: run.engine_selection_detail,
    reconciliationRequired: view.reconciliationRequired === true, neverStarted: view.neverStarted === true,
  });
  return res.status(200).json({ ...view, execution });
}
