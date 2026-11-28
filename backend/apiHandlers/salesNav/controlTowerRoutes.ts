/**
 * RUNTIME CONTROL TOWER - the customer's URL submission and execution status (owner addendum 2026-11-28).
 *
 *   POST /api/salesnav/extractions?companyId=        { url }        submit a list; the Control Tower picks the engine
 *   GET  /api/salesnav/extractions/:id?companyId=                    the run's status + the customer execution view
 *
 * The customer submits a URL and nothing else: there is no transport / engine field, and none is read
 * (salesNavEngineSelection.submitSalesNavExtraction decides). The legacy POST /api/salesnav/runs
 * (uiRoutes.startRunHandler) builds the SAME canonical request (its `transport` is ignored).
 *
 * Order in POST, fixed:
 *   1. method; 2. the TENANT + USER from the verified session (requireTenantAccess binds the caller to companyId);
 *   3. THE LEGAL STOP: when no engine's SALESNAV_<T>_LEGAL_CLEARED is exactly 'true' the fixed legal-stop body is
 *      answered here - before the body is read, before any binding lookup, before any run can exist, and before any
 *      event is written; 4. submit the canonical ExtractionSubmission (source 'manual', policy 'interactive' - set
 *      here, never from the body; the optional Idempotency-Key header is its key) - the entry writes the ONE
 *      orchestration event (the existing CKRE-004 event registry, fire-and-forget).
 * Bodies never carry a member id, lease owner, session reference or user id (customerExecutionStatus.ts).
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import type { OrchestrationEvent } from '../../services/orchestration/orchestrationEventService';
import { controlTowerEngineDeps } from '../../services/automationControlPlane/controlTowerWiring';
import { describeSubmission, toExecutionView } from '../../services/automationControlPlane/executionLifecycle';
import {
  SALESNAV_PROVIDER, submissionEvent, submitSalesNavExtraction, type ControlPlaneSubmitResult, type EngineSelectionDeps,
  type ExtractionSubmission,
} from '../../services/automationControlPlane/salesNavEngineSelection';
import type { SalesNavTransport } from '../../services/salesNav/contract';
import { SALESNAV_LEGAL_STOP_BODY, salesNavLegalCleared } from '../../services/salesNav/gate';
import { activeExtensionBinding, storeDepsFor } from '../../services/salesNav/memberBinding';
import { loadRun, loadRunSubmission, toRunStatusView, type SalesNavStoreDeps } from '../../services/salesNav/store';

export { submissionEvent };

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

/** The optional Idempotency-Key header (a malformed one is passed on and refused as request_invalid; absent -> null). */
export function idempotencyKeyOf(req: NextApiRequest): string | null {
  const h = req.headers?.['idempotency-key'];
  const v = Array.isArray(h) ? h[0] : h;
  return typeof v === 'string' && v.length ? v : null;
}

/**
 * The canonical MANUAL request (the customer pressed Extract in the web app). Built from the verified tenant + user
 * and the body's url/provider ONLY: a transport / engine / policy / workflow field in the body is never read.
 */
export function manualSubmission(companyId: string, userId: string, b: Record<string, unknown>, idempotencyKey: string | null): ExtractionSubmission {
  return {
    v: 1, source: 'manual', organizationId: companyId, actingUserId: userId,
    provider: b.provider ?? SALESNAV_PROVIDER, url: b.url, workflow: null, idempotencyKey,
    requestedPolicy: 'interactive',
  };
}

/** Submit through THE entry with the production ports (route deps only for tests). Never throws. */
export async function submitManual(req: ExtractionSubmission, deps: ControlTowerRouteDeps): Promise<ControlPlaneSubmitResult> {
  const engine: EngineSelectionDeps = { ...(deps.engine ?? controlTowerEngineDeps()), ...(deps.emit ? { emit: deps.emit } : {}) };
  try {
    return await (deps.submit ?? submitSalesNavExtraction)(req, engine);
  } catch {
    return { outcome: 'refused', reason: 'store_unreadable', retryable: true };
  }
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

  const result = await submitManual(manualSubmission(String(companyId), tenant.userId, body(req), idempotencyKeyOf(req)), deps);
  const out = describeSubmission(result);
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
  const sub = await loadRunSubmission(String(companyId), run.id, store);
  if (sub === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  const now = (deps.now ?? (() => new Date()))();
  const { transport: _transport, ...view } = toRunStatusView(run, now);
  const ev = toExecutionView(run, sub, now);
  // the run status view (without the transport) + the shared lifecycle (EXECUTION-LIFECYCLE.md §3)
  return res.status(200).json({
    ...view, lifecycle: ev.lifecycle, final: ev.final, pauseKind: ev.pauseKind, resumesAt: ev.resumesAt, execution: ev.execution,
  });
}
