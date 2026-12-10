/**
 * Sales Navigator ROUTE CONTRACT v0.3 - GROUP A: the routes the Omnivyra web app calls (browser session).
 *
 *   GET  /api/salesnav/setup?companyId=&transport=   the ack text, whether it is acked, the gate, whether bound, and
 *                                                    (round 32) `eligibility`: the account signals + request readiness
 *   POST /api/salesnav/ack?companyId=                { transport, shownVersion, shownTextSha256 }
 *   POST /api/salesnav/runs?companyId=               { url }  (DEPRECATED)       start a run THROUGH the Control Tower:
 *                                                    the body's `transport` is IGNORED (fifth review finding 1);
 *                                                    successor: POST /api/salesnav/extractions
 *   GET  /api/salesnav/runs/:id?companyId=                                       the status view
 *   POST /api/salesnav/runs/:id/resume?companyId=
 *   POST /api/salesnav/runs/:id/cancel?companyId=    (also accepted under extension auth - extensionRoutes.ts)
 *
 * The TENANT and the USER come from the verified session (requireTenantAccess binds the caller to companyId), never
 * from a body. Every error body is { error: <CODE>, ... } from closed sets. A store read that did not answer is 503,
 * never "not found" / "not bound" / "not acked". The member id and the vendor cursor are never returned.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { controlTowerEngineDeps } from '../../services/automationControlPlane/controlTowerWiring';
import { lifecycleEvent, reportLifecycle, toExecutionView } from '../../services/automationControlPlane/executionLifecycle';
import {
  resumeExtraction, type ControlPlaneSubmitResult, type EngineSelectionDeps,
} from '../../services/automationControlPlane/salesNavEngineSelection';
import type { OrchestrationEvent } from '../../services/orchestration/orchestrationEventService';
import { parseSalesNavUrl } from '../../services/salesNav/contract';
import {
  anyEngineLegallyCleared, idempotencyKeyOf, manualSubmission, submitManual, type ControlTowerRouteDeps,
} from './controlTowerRoutes';
import { SALESNAV_TRANSPORTS, type SalesNavTransport } from '../../services/salesNav/contract';
import { SALESNAV_LEGAL_STOP_BODY, salesNavLegalCleared, salesNavRouteGate } from '../../services/salesNav/gate';
import { buildSalesNavReadiness, type SalesNavReadinessDeps } from '../../services/salesNav/readiness';
import { readSalesNavEligibility, type EligibilityReadDeps } from '../../services/salesNav/accountEligibilityRead';
import { resolveAllowanceActor, type AllowanceActorDeps } from '../../services/salesNav/allowanceActor';
import { activeExtensionBinding, storeDepsFor, type ExtensionMemberBindingPort } from '../../services/salesNav/memberBinding';
import {
  ackCoversCurrentText, readLatestSalesNavAck, recordSalesNavAck, SALESNAV_RESTRICTION_ACK, SalesNavAckRefused,
} from '../../services/salesNav/restrictionAck';
import {
  closeSalesNavRun, listUserRuns, loadRun, loadRunSubmission, toRunStatusView, type SalesNavStoreDeps,
} from '../../services/salesNav/store';

export interface SalesNavUiDeps extends AllowanceActorDeps {
  readonly requireTenant?: typeof requireTenantAccess;
  readonly gate?: typeof salesNavRouteGate;
  /** Round 30: the legal switch for /ack (default: the strict env read). Tests only. */
  readonly legalCleared?: typeof salesNavLegalCleared;
  readonly readAck?: typeof readLatestSalesNavAck;
  /** 2026-12-01 readiness (GET /setup): the switches / TPIG / login-block reads. Tests only. */
  readonly readiness?: SalesNavReadinessDeps;
  readonly recordAck?: typeof recordSalesNavAck;
  readonly binding?: ExtensionMemberBindingPort;
  readonly store?: SalesNavStoreDeps;
  readonly now?: () => Date;
  /** The Control Tower entry + its ports (POST /runs, resume). Tests only. */
  readonly submit?: ControlTowerRouteDeps['submit'];
  readonly engine?: EngineSelectionDeps;
  readonly emit?: (e: OrchestrationEvent) => Promise<void>;
  /** Round 32: the account-eligibility read (GET /setup). Tests only. */
  readonly eligibility?: EligibilityReadDeps;
}

/** The eligibility read with the Control Tower's production worker + tenant-session ports (one wiring, not per route). */
function eligibilityDeps(deps: SalesNavUiDeps, store: SalesNavStoreDeps): EligibilityReadDeps {
  if (deps.eligibility) return { store, binding: deps.binding, ...deps.eligibility };
  const e = deps.engine ?? controlTowerEngineDeps();
  return { store, binding: deps.binding, availability: { worker: e.worker, sessions: e.sessions } };
}

const isTransport = (v: unknown): v is SalesNavTransport =>
  typeof v === 'string' && (SALESNAV_TRANSPORTS as readonly string[]).includes(v);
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

/** Store deps with EVERY binding question routed through THE extension binding port (memberBinding.ts). */
const routedStore = (deps: SalesNavUiDeps): SalesNavStoreDeps =>
  storeDepsFor(deps.binding ?? activeExtensionBinding, { ...(deps.store ?? {}), ...(deps.now ? { now: deps.now } : {}) });

// -- GET /setup ---------------------------------------------------------------------------------------------------
export async function setupHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavUiDeps = {}) {
  if (!method(req, res, 'GET')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  const transport = q(req, 'transport') ?? 'extension';
  if (!isTransport(transport)) return res.status(400).json({ error: 'TRANSPORT_INVALID' });
  const ctx = { organizationId: String(companyId), initiatedBy: tenant.userId };
  const store = routedStore(deps);
  const latest = await (deps.readAck ?? readLatestSalesNavAck)(ctx.organizationId, transport);
  const gate = await (deps.gate ?? salesNavRouteGate)(ctx, transport);
  const member = await store.memberFor!(ctx.organizationId, tenant.userId, transport);
  const acked = latest === 'unreadable' ? null : ackCoversCurrentText(latest);
  // 2026-12-01: what is and is not ready, per capability - no extra read, nothing switched; never "available"
  const readiness = buildSalesNavReadiness({
    extensionGate: transport === 'extension' ? gate : null,
    noticeWordingStatus: SALESNAV_RESTRICTION_ACK.status,
    noticeAccepted: acked,
  }, deps.readiness);
  // round 32: the account signals + the saved-list request readiness for THIS user (no member id, no session ref)
  const eligibility = await readSalesNavEligibility({ organizationId: ctx.organizationId, userId: tenant.userId }, eligibilityDeps(deps, store));
  return res.status(200).json({
    transport,
    ack: {
      version: SALESNAV_RESTRICTION_ACK.version,
      textSha256: SALESNAV_RESTRICTION_ACK.textSha256,
      text: SALESNAV_RESTRICTION_ACK.text,
      status: SALESNAV_RESTRICTION_ACK.status,
    },
    // null = the ledger / binding could not be read: the UI must say so, never show "not acked" / "not bound"
    acked,
    gate,
    bound: member === 'unreadable' ? null : member !== null,
    readiness,
    eligibility,
  });
}

// -- POST /ack ----------------------------------------------------------------------------------------------------
export async function ackHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavUiDeps = {}) {
  if (!method(req, res, 'POST')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  // SN B1 (owner brief 2026-12-08 §2/§3/§6): the acknowledgement is recorded COMPANY-WIDE, so only the Company Admin of
  // THIS company records it. G B-1 (ea6cfb516): a platform Super Admin is REFUSED - it has no routine company-level role
  // and requireTenantAccess lets it in without membership; the allocation convention does not extend to agreements.
  // The role comes from the session (allowanceActor -> rbacService.getUserCompanyRole), never the request. After the
  // tenant check (a non-member learns nothing), BEFORE the legal stop and the write. 401 / 503 come from the resolver.
  const actor = await resolveAllowanceActor(req, res, { organizationId: String(companyId) }, deps);
  if (!actor) return;
  if (actor.role !== 'company_admin' || actor.organizationId !== String(companyId)) {
    return res.status(403).json({ error: 'COMPANY_ADMIN_REQUIRED' });
  }
  const b = body(req);
  if (!isTransport(b.transport)) return res.status(400).json({ error: 'TRANSPORT_INVALID' });
  if (typeof b.shownVersion !== 'string' || typeof b.shownTextSha256 !== 'string') {
    return res.status(400).json({ error: 'SHOWN_TEXT_REQUIRED' });
  }
  // Round 30 / P0-1 (closes K18): no acknowledgement is RECORDED while the transport is legally stopped. After the
  // tenant check (a non-member learns nothing) and before the write. Fail closed: only the exact 'true' clears, and
  // an unreadable switch refuses. The fixed legal-stop body carries no ack, binding or tenant state.
  let cleared = false;
  try { cleared = (deps.legalCleared ?? salesNavLegalCleared)(b.transport) === true; } catch { cleared = false; }
  if (!cleared) return res.status(403).json({ ...SALESNAV_LEGAL_STOP_BODY });
  try {
    const out = await (deps.recordAck ?? recordSalesNavAck)(
      { organizationId: String(companyId), initiatedBy: tenant.userId },
      { transport: b.transport, shownVersion: b.shownVersion, shownTextSha256: b.shownTextSha256 },
    );
    return res.status(200).json(out);
  } catch (e) {
    if (e instanceof SalesNavAckRefused) {
      if (e.code === 'stale_text') return res.status(409).json({ error: 'ACK_TEXT_STALE' });
      if (e.code === 'notice_not_final') return res.status(409).json({ error: 'NOTICE_NOT_FINAL' });
      if (e.code === 'no_user') return res.status(401).json({ error: 'NO_USER' });
      return res.status(503).json({ error: 'ACK_WRITE_FAILED' });
    }
    return res.status(503).json({ error: 'ACK_WRITE_FAILED' });
  }
}

// -- POST /runs (DEPRECATED) -------------------------------------------------------------------------------------
/**
 * Fifth review finding 1 (B-Q8, option A): the legacy start goes through THE Control Tower entry
 * (submitSalesNavExtraction) with the same canonical MANUAL request as POST /extractions. The body's `transport` is
 * NOT read (an old client that sends one still works; it can no longer choose the engine), so the route gate AND
 * TPIG decide, per engine, and the Control Tower selects. The legacy success shape is kept: 201 { runId, kind,
 * canonicalUrl } (+ execution), with Deprecation / successor Link headers. A run may now be left waiting for the
 * customer (queued) instead of starting at once; GET /runs/:id shows it as 'queued'.
 */
const LEGACY_REFUSAL: Record<string, [number, string]> = {
  member_unresolved: [409, 'MEMBER_UNRESOLVED'], run_already_open: [409, 'RUN_ALREADY_OPEN'],
  store_unreadable: [503, 'STORE_UNREADABLE'], provider_unsupported: [400, 'PROVIDER_UNSUPPORTED'],
  entitlement_quota_exceeded: [403, 'PLAN_LIMIT_EXCEEDED'], entitlement_unavailable: [503, 'ENTITLEMENT_UNAVAILABLE'],
  idempotency_unavailable: [503, 'IDEMPOTENCY_UNAVAILABLE'], idempotency_key_reused: [409, 'IDEMPOTENCY_KEY_REUSED'],
  member_mismatch: [409, 'MEMBER_MISMATCH'], request_invalid: [400, 'REQUEST_INVALID'],
  execution_policy_not_permitted: [400, 'REQUEST_INVALID'],
};
export function legacyStartAnswer(result: ControlPlaneSubmitResult, url: unknown): { status: number; body: Record<string, unknown> } {
  if (result.outcome === 'refused') {
    if (result.reason === 'gate_closed') {
      const reasons = Object.values(result.gates ?? {});
      return { status: 403, body: { error: 'GATE_CLOSED', reason: reasons.length && reasons.every((r) => r === 'legal_not_cleared') ? 'legal_not_cleared' : 'gate_closed' } };
    }
    if (result.reason.startsWith('url_')) return { status: 422, body: { error: 'URL_REFUSED', refused: result.reason.slice(4) } };
    if (result.reason === 'member_cooldown') return { status: 429, body: { error: 'MEMBER_COOLING_DOWN', until: result.until ?? null, retryable: false } };
    const [status, error] = LEGACY_REFUSAL[result.reason] ?? [503, 'SUBMIT_FAILED'];
    return { status, body: { error } };
  }
  const parsed = parseSalesNavUrl(url);
  const kind = 'refused' in parsed ? null : parsed.kind;
  const canonicalUrl = 'refused' in parsed ? null : parsed.canonicalUrl;
  return { status: result.idempotent ? 200 : 201, body: { runId: result.runId, kind, canonicalUrl, idempotent: result.idempotent, outcome: result.outcome } };
}

// -- GET /runs (gap (b)) ---------------------------------------------------------------------------------------------
/**
 * THIS user's recent Sales Navigator runs in THIS company, so the run monitor survives a reload: the runs the user
 * STARTED (073 initiated_by - G review Q3: a member can be bound by two users of one company, so the bound member's
 * runs would include a colleague's), newest first, at most 20, each in the monitor's status view (toRunStatusView - no
 * member id). Read only; the caller's own runs only (the run registry has no admin listing).
 */
export async function recentRunsHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavUiDeps = {}) {
  if (!method(req, res, 'GET')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  const org = String(companyId);
  const rows = await listUserRuns(org, tenant.userId, routedStore(deps));
  if (rows === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  const now = (deps.now ?? (() => new Date()))();
  return res.status(200).json({ runs: rows.map((r) => toRunStatusView(r, now)) });
}

export async function startRunHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavUiDeps = {}) {
  if (!method(req, res, 'POST')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  res.setHeader('Deprecation', 'true');
  res.setHeader('Link', '</api/salesnav/extractions>; rel="successor-version"');
  // THE legal stop (as POST /extractions): after the tenant check, before the body is read, before any run can exist
  if (!anyEngineLegallyCleared(deps.legalCleared)) return res.status(403).json({ ...SALESNAV_LEGAL_STOP_BODY });
  const b = body(req);
  // b.transport is deliberately NOT read: the Control Tower, never the customer, chooses the engine
  const result = await submitManual(manualSubmission(String(companyId), tenant.userId, { url: b.url, provider: b.provider }, idempotencyKeyOf(req)), {
    ...(deps.submit ? { submit: deps.submit } : {}),
    engine: { ...(deps.engine ?? controlTowerEngineDeps()), store: routedStore(deps), ...(deps.binding ? { binding: deps.binding } : {}), ...(deps.gate ? { gate: deps.gate } : {}) },
    ...(deps.emit ? { emit: deps.emit } : {}),
  });
  const out = legacyStartAnswer(result, b.url);
  return res.status(out.status).json(out.body);
}

// -- GET /runs/:id --------------------------------------------------------------------------------------------------
export async function runStatusHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavUiDeps = {}) {
  if (!method(req, res, 'GET')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  const runId = q(req, 'id');
  if (!runId) return res.status(400).json({ error: 'RUN_ID_REQUIRED' });
  const run = await loadRun(String(companyId), runId, routedStore(deps));
  if (run === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  if (!run) return res.status(404).json({ error: 'RUN_NOT_FOUND' });
  return res.status(200).json(toRunStatusView(run, (deps.now ?? (() => new Date()))()));
}

// -- POST /runs/:id/resume ------------------------------------------------------------------------------------------
export async function resumeRunHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavUiDeps = {}) {
  if (!method(req, res, 'POST')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  const runId = q(req, 'id');
  if (!runId) return res.status(400).json({ error: 'RUN_ID_REQUIRED' });
  // Fifth review finding 1 (B): THE Control Tower resume - the route gate AND TPIG for the run's engine, then C's
  // entitlement, then the store's guarded resume. Closed -> 403, unreadable -> 503; nothing is written either way.
  const ctx = { organizationId: String(companyId), initiatedBy: tenant.userId };
  const store = routedStore(deps);
  const out = await resumeExtraction(ctx, runId, {
    ...(deps.engine ?? controlTowerEngineDeps()), store, ...(deps.binding ? { binding: deps.binding } : {}), ...(deps.gate ? { gate: deps.gate } : {}),
  });
  // `in`, not a boolean test: tsconfig.json:11 is "strict": false (repo-wide), so a boolean-literal discriminant does NOT narrow a union here - do not 'simplify' back
  if (!('reason' in out)) {
    // best-effort lifecycle event (never blocks the answer)
    const run = await loadRun(ctx.organizationId, runId, store).catch(() => 'unreadable' as const);
    const sub = run && run !== 'unreadable' ? await loadRunSubmission(ctx.organizationId, runId, store).catch(() => 'unreadable' as const) : 'unreadable';
    if (run && run !== 'unreadable' && sub !== 'unreadable') {
      reportLifecycle(lifecycleEvent(ctx.organizationId, toExecutionView(run, sub, (deps.now ?? (() => new Date()))()), { resumed: true }), deps.emit);
    }
    return res.status(200).json(out);
  }
  if (out.reason === 'store_unreadable' || out.reason === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  if (out.reason === 'run_not_found') return res.status(404).json({ error: 'RUN_NOT_FOUND' });
  if (out.reason === 'governance_unreadable') return res.status(503).json({ error: 'GOVERNANCE_UNREADABLE' });
  if (out.reason === 'entitlement_unavailable') return res.status(503).json({ error: 'ENTITLEMENT_UNAVAILABLE' });
  if (out.reason === 'entitlement_quota_exceeded') return res.status(403).json({ error: 'PLAN_LIMIT_EXCEEDED' });
  if (out.reason === 'gate_closed') return res.status(403).json({ error: 'GATE_CLOSED', reason: (out as { gate?: string }).gate ?? 'gate_closed' });
  // G-FLOW B-1 / N-1: a dedicated status with the end time, never "try again"
  if (out.reason === 'member_cooldown') {
    return res.status(429).json({ error: 'MEMBER_COOLING_DOWN', until: (out as { until?: string }).until ?? null, cause: (out as { cause?: string }).cause ?? null, retryable: false });
  }
  return res.status(409).json({ error: 'RUN_NOT_RESUMABLE', reason: out.reason });
}

// -- POST /runs/:id/cancel (session half; the extension half is in extensionRoutes.ts) ------------------------------
export async function cancelRunCore(
  org: string, userId: string | null, runId: string | undefined, res: NextApiResponse, store: SalesNavStoreDeps = {},
) {
  if (!runId) return res.status(400).json({ error: 'RUN_ID_REQUIRED' });
  const run = await loadRun(org, runId, store);
  if (run === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  if (!run) return res.status(404).json({ error: 'RUN_NOT_FOUND' });
  const r = await closeSalesNavRun({ organizationId: org, initiatedBy: userId }, { runId, status: 'cancelled', code: 'user_cancelled' }, store);
  if (r === 'ok') return res.status(200).json({ cancelled: true });
  if (r === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  // G-FLOW D2: the member's cool-down could not be recorded durably - the cancel would erase it; refused, nothing changed
  if (r === 'signal_unrecorded') return res.status(503).json({ error: 'COOLDOWN_SIGNAL_UNRECORDED' });
  return res.status(409).json({ error: 'RUN_NOT_OPEN' });
}

export async function cancelRunSessionHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavUiDeps = {}) {
  if (!method(req, res, 'POST')) return;
  const companyId = companyIdOf(req);
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const tenant = deps.requireTenant ? await deps.requireTenant(req, res, companyId) : await requireTenantAccess(req, res, companyId);
  if (!tenant) return;
  return cancelRunCore(String(companyId), tenant.userId, q(req, 'id'), res, routedStore(deps));
}
