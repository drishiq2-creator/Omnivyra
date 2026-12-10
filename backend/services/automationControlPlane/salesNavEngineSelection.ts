/**
 * CONTROL PLANE - URL-driven engine selection for Sales Navigator (Workstream 4, owner 2026-11-28).
 *
 * The customer submits a URL; the Control Plane - never the customer - decides which engine runs it:
 *
 *   1. validate the provider and the URL (contract.ts parseSalesNavUrl: the ONE allowlist + canonicalisation);
 *   2. resolve the tenant (the VERIFIED caller context) and the provider account (the user's bound LinkedIn member,
 *      through THE extension binding port memberBinding.ts - no second identity source);
 *   3. evaluate the legal + tenant gate (gate.ts salesNavRouteGate) and the TPIG agreement for EACH engine, failing
 *      closed; if no engine's gate is open the submission is REFUSED here, before any run exists;
 *   4. create exactly ONE canonical run (store.startSalesNavRun, 'queued'); a repeat submit of the same list returns
 *      the same run (073: one open run per member), a different list while one is open is refused;
 *   5. choose: the extension when a live 'salesnav' extension session of THE RUN'S OWN USER, bound to the SAME member,
 *      exists (P0-5: never another user's session, even one bound to the same member);
 *      else Playwright when the worker runtime is available AND the tenant has an eligible session for the member
 *      (TenantSessionEligibility - Workstream 2 builds it; "unavailable" is ineligible) AND RPA login is not
 *      disabled; else customer intervention required;
 *   6. record the engine and why on the run (salesnav_run_select_engine, 20270315000020). The run starts only then
 *      (queued -> running); an intervention run stays 'queued' and nothing executes it.
 *
 * No extraction happens here. With SALESNAV_<T>_LEGAL_CLEARED not exactly 'true' every path ends at step 3.
 *
 * Runtime Control Tower phase 3 (Agent B, 2026-11-29; contracts/WORKFLOW-SUBMISSION.md): ONE canonical request
 * (ExtractionSubmission) for the manual route, the legacy POST /runs and the 'browser_extraction' workflow step; a
 * submission key (20270315000080) makes a retried submission return the SAME run in any status; the gates are THE
 * execution governance (executionGovernance.ts: route gate + TPIG); C's entitlement (units 0) before a run is created
 * or restarted; D's availability read per engine (stand-in adapters over today's ports until it is wired).
 */
import { memberCooldown as readMemberCooldown, type MemberCooldown } from '../salesNav/memberCooldown';
import { createHash, randomUUID } from 'crypto';
import { assertTenantAccess } from '../../security/TenantGuard';
import { SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED } from '../rpaWorker/rpaLoginBlock';
import { rpaTenantSessionEligibility } from '../rpaWorker/tenantSessionEligibility';
import { ownedDbTable } from '../../db/writeOwner';
import { emitOrchestrationEvent, type OrchestrationEvent } from '../orchestration/orchestrationEventService';
import { parseSubmittedSalesNavUrl, type SalesNavCallerContext, type SalesNavGateDecision } from '../salesNav/contract';
import { salesNavRouteGate } from '../salesNav/gate';
import { activeExtensionBinding, storeDepsFor, type ExtensionMemberBindingPort } from '../salesNav/memberBinding';
import { selectRunEngine, type EngineSelectionReason, type LeaseEngine } from '../salesNav/runLease';
import {
  findOpenRun, findRunBySubmissionKey, isStaleOpenRun, loadRun, resumeSalesNavRun, startSalesNavRun,
  type RunSubmissionColumns, type SalesNavRunRow, type SalesNavStoreDeps,
} from '../salesNav/store';
import type { SalesNavTransport } from '../salesNav/contract';
import {
  asGateDecision, evaluateExecutionGovernance, isUnreadableGovernanceReason, type SalesNavGovernance as SalesNavGovernanceType,
} from './executionGovernance';
import { resolveSalesNavExecutionPolicy, unattendedPresence, type SalesNavExecutionMode } from './governanceExecutionPolicy';
import { readHeartbeatRows } from '../sessionAvailability/heartbeatRows';

/** The provider key the Control Plane accepts (TPIG's catalogue key is 'salesnav:linkedin_sales_navigator'). */
export const SALESNAV_PROVIDER = 'linkedin_sales_navigator' as const;
/** The transport a Control Plane run is created under: its identity is the EXTENSION binding (the only bind route). */
const RUN_TRANSPORT: SalesNavTransport = 'extension';

// -- ports ---------------------------------------------------------------------------------------------------------

/**
 * Workstream 2's tenant session registry, as the Control Plane needs it: is there a usable, TENANT-OWNED Playwright
 * session for this LinkedIn member? Anything but an explicit `eligible: true` is ineligible.
 */
export interface TenantSessionEligibility {
  /** P0-5: `userId` is the run's user; only a session THAT user bound is eligible (missing -> ineligible). */
  forMember(input: { organizationId: string; memberId: string; userId?: string | null }): Promise<
    | { readonly eligible: true; readonly sessionRef: string }
    | { readonly eligible: false; readonly reason: 'unavailable' | 'login_disabled' | 'no_session' | 'session_invalid' | 'unreadable' }>;
}

/**
 * A port that knows no session source: Playwright is never eligible. NOT the default any more (Agent E, 2026-11-28):
 * the default is the rpa_sessions implementation (rpaWorker/tenantSessionEligibility.ts), which answers
 * 'login_disabled' while owner decision #17 holds. Kept for callers/tests that need "no source at all".
 */
export const TENANT_SESSIONS_UNAVAILABLE: TenantSessionEligibility = {
  forMember: async () => ({ eligible: false, reason: 'unavailable' }),
};

/** Is a Playwright worker runtime available to take the run? (no registry exists yet: not available) */
export interface WorkerRuntimeAvailability { available(): Promise<boolean | 'unreadable'> }
export const WORKER_RUNTIME_NOT_WIRED: WorkerRuntimeAvailability = { available: async () => false };

/**
 * Live extension sessions of the company: who, which product package (null = not stated: a legacy session), and when
 * its heartbeat was last seen (ISO; the unattended execution policy needs it to PROVE the session is online now).
 */
export interface ExtensionPresence {
  liveSessions(organizationId: string): Promise<ReadonlyArray<{
    readonly userId: string; readonly product: string | null; readonly lastSeenAt?: string | null;
  }> | 'unreadable'>;
}

/** A session is live when its heartbeat (extension_sessions.last_seen) is this recent (platformHealthService's window). */
export const EXTENSION_LIVE_WINDOW_SECONDS = 600;

/**
 * extension_sessions.last_seen (zoneless UTC wall time) -> ISO, or null. ONE implementation: D's heartbeat-row read
 * (sessionAvailability/heartbeatRows.ts); re-exported here for existing importers (W6: the byte-identical copy removed).
 */
export { heartbeatIso } from '../sessionAvailability/heartbeatRows';

/**
 * Default presence: extension_sessions heartbeats of THIS company in the window, with the product each heartbeat
 * recorded (20270315000030; written by backend/services/extensionHeartbeat.ts from the SIGNED session token). Only a
 * session whose product is exactly 'salesnav' can be eligible (evaluateEngineEligibility): a legacy (null) or
 * 'linkedin_engagement' session is never counted as the Sales Navigator package. Until the column exists the read
 * falls back to the pre-column select (product null -> never eligible, as before). A read failure is 'unreadable'.
 */
export function extensionSessionsPresence(table: (n: string) => any = ownedDbTable, now: () => Date = () => new Date()): ExtensionPresence {
  // Agent D (2026-11-29): an adapter over THE heartbeat-row read (sessionAvailability/heartbeatRows.ts). The Control
  // Tower's extension eligibility moves to sessionAvailability.eligibilityFor (membership re-checked at read time,
  // unattended token expiry, stale data never online); this port keeps its shape for its current callers.
  return {
    async liveSessions(organizationId) {
      try {
        const since = new Date(now().getTime() - EXTENSION_LIVE_WINDOW_SECONDS * 1000).toISOString();
        const page = await readHeartbeatRows({ organizationId, sinceIso: since }, table);
        if (page === 'unreadable') return 'unreadable';
        return page.rows.map((x) => ({ userId: x.userId, product: x.product, lastSeenAt: x.lastSeenAt }));
      } catch {
        return 'unreadable';
      }
    },
  };
}


/** A TPIG decision as the Control Plane reads it (structurally TPIG's TpigDecision). */
export interface TpigDecisionLike { readonly providerKey: string; readonly allowed: boolean; readonly state: string }

/**
 * The TPIG step. Integration wires TPIG's own composer here:
 *   (ctx, t, gate) => composeSalesNavWithTpig(gate, await assertIntegrationAgreement(...))
 * TRAP: assertIntegrationAgreement answers decision NULL in TPIG 'off' mode; the composer treats a null decision as
 * CLOSED ('tpig_agreement:not_evaluated') - correct, and the reason this default is closed too.
 * (The type lives in executionGovernance.ts - the ONE governance decision for submission AND execution.)
 */
export type SalesNavGovernance = SalesNavGovernanceType;

/** Governance that is NOT evaluated is CLOSED (the gate's own refusal still wins). No longer the default (see below). */
export const GOVERNANCE_NOT_EVALUATED: SalesNavGovernance = async (_ctx, _t, gate) =>
  (gate && gate.allowed === true ? { allowed: false, reason: 'tpig_agreement:not_evaluated' } : { allowed: false, reason: gate?.reason ?? 'legal_not_cleared' });

// -- the cross-agent ports (local interfaces; the integration wires the owners' implementations) ----------------------

/**
 * Agent C's ONE entitlement decision (contracts/ENTITLEMENT.md §2.1), structurally: `decideEntitlement` never throws;
 * anything but an explicit 'allowed' is not allowed. A Sales Navigator run claims units 0 (C-O1: check-only while the
 * pricing HOLD stands) under the canonical key `salesnav_run:<run id>`.
 */
export interface EntitlementPort {
  decide(input: {
    readonly organizationId: string; readonly resource: 'automation_executions';
    readonly requestKey: `salesnav_run:${string}`; readonly units: 0;
  }): Promise<{ readonly decision: 'allowed' | 'quota_exceeded' | 'unavailable' } | null | undefined>;
}
/** No entitlement source: UNAVAILABLE - new quota-controlled work is blocked (fail closed). The production default
 *  until the integration wires C's decideEntitlement in controlTowerWiring.ts. */
export const ENTITLEMENT_NOT_WIRED: EntitlementPort = { decide: async () => ({ decision: 'unavailable' }) };

/**
 * Agent D's availability read as engine selection consumes it (contracts/SESSION-AVAILABILITY.md §4/§8): ONE
 * eligibility answer per engine for (company, member, mode). Availability is advisory - the lease is authoritative.
 * `extension` is D's `ExtensionAvailabilityRead.eligibilityFor`; `rpa` is D's composition over A's worker reader.
 */
export interface EngineEligibilityRead {
  /** P0-5: `userId` is the run's user (ctx.initiatedBy); a session of any other user is never eligible. */
  eligibilityFor(input: { readonly organizationId: string; readonly memberId: string; readonly userId: string | null; readonly mode: SalesNavExecutionMode }):
    Promise<{ readonly eligible: true } | { readonly eligible: false; readonly reason: string }>;
}
export interface SalesNavAvailability {
  readonly extension?: EngineEligibilityRead;
  readonly rpa?: EngineEligibilityRead;
}

/** Workflow-submission membership (assertTenantAccess for a non-HTTP caller): is the acting user an ACTIVE member? */
export type MembershipCheck = (organizationId: string, userId: string) => Promise<boolean | 'unreadable'>;
export const assertMembership: MembershipCheck = async (organizationId, userId) => {
  try {
    const r = await assertTenantAccess({ userId, organizationId, consultPlatformSuperAdmin: false });
    if (r.ok === true) return r.access.bypass !== true;
    return r.reason === 'TENANT_LOOKUP_ERROR' ? 'unreadable' : false;
  } catch {
    return 'unreadable';
  }
};

export interface EngineSelectionDeps {
  readonly gate?: typeof salesNavRouteGate;
  /** @deprecated ignored: the execution policy is the REQUEST's (ExtractionSubmission.requestedPolicy). */
  readonly executionMode?: unknown;
  readonly governance?: SalesNavGovernance;
  readonly binding?: ExtensionMemberBindingPort;
  /** Inputs of the stand-in availability adapters (below) - replaced by `availability` (D) when wired. */
  readonly presence?: ExtensionPresence;
  readonly worker?: WorkerRuntimeAvailability;
  readonly sessions?: TenantSessionEligibility;
  /** Tests only: the owner decision #17 block (default: the constant, true today). */
  readonly rpaLoginDisabled?: boolean;
  /** D's availability read (one per engine). Absent engine -> the stand-in adapter over the ports above. */
  readonly availability?: SalesNavAvailability;
  /** C's entitlement decision. Absent -> ENTITLEMENT_NOT_WIRED (unavailable: nothing new is created). */
  readonly entitlement?: EntitlementPort;
  /** Workflow submissions: the acting user's membership (default: assertTenantAccess, no super-admin bypass). */
  readonly membership?: MembershipCheck;
  /** The run id generator (the entitlement key names the run before it exists). Tests only. */
  readonly newRunId?: () => string;
  /** The ONE orchestration event per submission (default: emitOrchestrationEvent, fire-and-forget). */
  readonly emit?: (e: OrchestrationEvent) => Promise<void>;
  readonly store?: SalesNavStoreDeps;
  /** C3: the member-wide cool-down (salesNav/memberCooldown). Default: read from the run registry (store.table). */
  readonly memberCooldown?: (memberId: string) => Promise<MemberCooldown | 'unreadable'>;
}

// -- the canonical request (contracts/WORKFLOW-SUBMISSION.md §1.1) ---------------------------------------------------

export interface ExtractionSubmission {
  readonly v: 1;
  readonly source: 'manual' | 'workflow';
  /** The VERIFIED tenant (HTTP: requireTenantAccess; workflow: the thread_runtime execution's companyId). */
  readonly organizationId: string;
  /** The person on whose behalf the list is imported; the provider account is resolved from THIS user's binding. */
  readonly actingUserId: string | null;
  /** Never SELECTS the account: when present it must equal the member resolved from the binding. */
  readonly expectedProviderAccountId?: string | null;
  readonly provider: unknown;
  readonly url: unknown;
  readonly workflow: null | {
    readonly workflowType: string;
    readonly workflowId: string | null;
    readonly workflowExecutionId: string;
    /** `${workflowExecutionId}:${stepId}` - stable across retries. */
    readonly stepExecutionId: string;
  };
  /** workflow: REQUIRED (= stepExecutionId); manual: the optional Idempotency-Key header, else null. */
  readonly idempotencyKey: string | null;
  /** 'interactive' only for source 'manual'; a workflow asking for it is REFUSED (no silent downgrade). */
  readonly requestedPolicy: 'interactive' | 'unattended';
}

/** The refusals that happen BEFORE any side effect and may be retried with the same request. */
export const RETRYABLE_SUBMIT_REFUSALS: readonly string[] = [
  'store_unreadable', 'entitlement_unavailable', 'run_already_open', 'idempotency_unavailable',
];

export type ControlPlaneSubmitResult =
  | { readonly outcome: 'refused'; readonly reason: string; readonly retryable: boolean; readonly gates?: Record<string, string>;
      /** member_cooldown only: when the member's cool-down ends (ISO) and why. */
      readonly until?: string; readonly cause?: string }
  | { readonly outcome: 'engine_selected'; readonly runId: string; readonly engine: LeaseEngine;
      readonly reason: EngineSelectionReason; readonly detail: string; readonly idempotent: boolean }
  | { readonly outcome: 'customer_intervention_required'; readonly runId: string; readonly detail: string; readonly idempotent: boolean }
  | { readonly outcome: 'existing_run'; readonly runId: string; readonly engine: LeaseEngine | null; readonly reason: string | null; readonly idempotent: true };

const refuse = (reason: string, gates?: Record<string, string>): ControlPlaneSubmitResult => ({
  outcome: 'refused', reason, retryable: RETRYABLE_SUBMIT_REFUSALS.includes(reason)
    || (reason === 'gate_closed' && !!gates && Object.values(gates).every(isUnreadableGovernanceReason)),
  ...(gates ? { gates } : {}),
});

const KEY_SHAPE = /^[A-Za-z0-9_:.-]{1,256}$/;
const MANUAL_KEY_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

/** The stored submission key: `<wf|mn>:sha256(org|source|key)`. The tenant is in the hash; no user/member/URL data. */
export function submissionKeyFor(organizationId: string, source: 'manual' | 'workflow', key: string): string {
  return `${source === 'workflow' ? 'wf' : 'mn'}:${createHash('sha256').update(`${organizationId}|${source}|${key}`).digest('hex')}`;
}

/** Shape rules of the canonical request (WORKFLOW-SUBMISSION.md §1.2 step 1). Nothing is read. */
function shapeRefusal(req: ExtractionSubmission): string | null {
  if (!req || req.v !== 1) return 'request_invalid';
  if (req.source !== 'manual' && req.source !== 'workflow') return 'request_invalid';
  if (req.provider !== SALESNAV_PROVIDER) return 'provider_unsupported';
  if (req.source === 'workflow') {
    const w = req.workflow;
    if (!w || typeof w.workflowExecutionId !== 'string' || !w.workflowExecutionId || typeof w.stepExecutionId !== 'string'
      || !w.stepExecutionId.startsWith(`${w.workflowExecutionId}:`) || w.stepExecutionId.length > 400) return 'request_invalid';
    if (req.idempotencyKey !== w.stepExecutionId || !KEY_SHAPE.test(w.stepExecutionId)) return 'request_invalid';
    if (req.requestedPolicy !== 'unattended') return 'execution_policy_not_permitted';
  } else {
    if (req.workflow !== null && req.workflow !== undefined) return 'request_invalid';
    if (req.idempotencyKey !== null && (typeof req.idempotencyKey !== 'string' || !MANUAL_KEY_SHAPE.test(req.idempotencyKey))) return 'request_invalid';
  }
  return null;
}

// -- the stand-in availability adapters (today's logic, behind D's interface) ----------------------------------------

/** The extension: a live 'salesnav' session of THE RUN'S USER, bound to THIS member (unattended: a proven-fresh heartbeat). */
function extensionEligibilityFromPorts(deps: EngineSelectionDeps): EngineEligibilityRead {
  return {
    async eligibilityFor({ organizationId, memberId, userId, mode }) {
      if (!userId) return { eligible: false, reason: 'run_user_unknown' };
      const binding = deps.binding ?? activeExtensionBinding;
      const store = deps.store ?? {};
      const base = deps.presence ?? extensionSessionsPresence(store.table);
      const presence = mode === 'interactive' ? base : unattendedPresence(base, store.now);
      let live: Awaited<ReturnType<ExtensionPresence['liveSessions']>>;
      try { live = await presence.liveSessions(organizationId); } catch { live = 'unreadable'; }
      if (live === 'unreadable' || !Array.isArray(live)) return { eligible: false, reason: 'presence_unreadable' };
      if (!live.length) return { eligible: false, reason: 'no_live_session' };
      let found: 'eligible' | 'product' | 'member' | 'unreadable' | 'user' = 'user';
      for (const s of live) {
        // P0-5: another user's session is never a candidate (even when that user is bound to the same member)
        if (s.userId !== userId) continue;
        if (s.product !== 'salesnav') { if (found === 'user' || found === 'member') found = 'product'; continue; }
        if (found === 'user') found = 'member';
        const m = await binding.memberFor(organizationId, s.userId, store);
        if (m === 'unreadable') { found = 'unreadable'; continue; }
        if (m === memberId) { found = 'eligible'; break; }
      }
      if (found === 'eligible') return { eligible: true };
      return { eligible: false, reason: found === 'product' ? 'product_not_salesnav' : found === 'unreadable' ? 'binding_unreadable'
        : found === 'user' ? 'session_user_mismatch' : 'member_mismatch' };
    },
  };
}

/** Playwright: RPA login allowed, a worker runtime, and an eligible TENANT session for the member. */
function playwrightEligibilityFromPorts(deps: EngineSelectionDeps): EngineEligibilityRead {
  return {
    async eligibilityFor({ organizationId, memberId, userId }) {
      if (deps.rpaLoginDisabled ?? SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED) return { eligible: false, reason: 'rpa_login_disabled' };
      let avail: boolean | 'unreadable';
      try { avail = await (deps.worker ?? WORKER_RUNTIME_NOT_WIRED).available(); } catch { avail = 'unreadable'; }
      if (avail !== true) return { eligible: false, reason: avail === 'unreadable' ? 'worker_unreadable' : 'worker_unavailable' };
      const store = deps.store ?? {};
      const sessions = deps.sessions ?? rpaTenantSessionEligibility({ table: store.table, rpaLoginDisabled: deps.rpaLoginDisabled });
      let s: Awaited<ReturnType<TenantSessionEligibility['forMember']>>;
      try { s = await sessions.forMember({ organizationId, memberId, userId }); } catch { s = { eligible: false, reason: 'unreadable' }; }
      if (s && s.eligible === true) return { eligible: true };
      return { eligible: false, reason: `session_${s && 'reason' in s ? s.reason : 'unreadable'}` };
    },
  };
}

const tag = (s: string) => s.toLowerCase().replace(/[^a-z0-9_:]/g, '_').slice(0, 60);

/**
 * Choose the engine for the member (pure decision over the availability read; no write). The extension first, then
 * Playwright, else customer intervention. `mode` is the request's execution policy (default: unattended, the stricter).
 */
export async function evaluateEngineEligibility(
  ctx: SalesNavCallerContext, member: string, gates: { extension: SalesNavGateDecision; rpa: SalesNavGateDecision },
  deps: EngineSelectionDeps, mode: SalesNavExecutionMode = 'unattended',
): Promise<{ engine: LeaseEngine | null; reason: EngineSelectionReason; detail: string }> {
  const why: string[] = [];
  const ask = async (read: EngineEligibilityRead) => {
    try {
      // P0-5: the run's user (the submitter whose binding resolved `member`) - engines execute only that user's session
      const userId = typeof ctx.initiatedBy === 'string' && ctx.initiatedBy ? ctx.initiatedBy : null;
      const r = await read.eligibilityFor({ organizationId: ctx.organizationId, memberId: member, userId, mode });
      return r && r.eligible === true ? { eligible: true as const } : { eligible: false as const, reason: (r as { reason?: string } | null)?.reason ?? 'unreadable' };
    } catch { return { eligible: false as const, reason: 'unreadable' }; }
  };
  if (!gates.extension.allowed) why.push(`extension:${tag(gates.extension.reason)}`);
  else {
    const r = await ask(deps.availability?.extension ?? extensionEligibilityFromPorts(deps));
    if (r.eligible) return { engine: 'extension', reason: 'extension_eligible', detail: 'extension:live_bound_member' };
    why.push(`extension:${tag(r.reason)}`);
  }
  if (!gates.rpa.allowed) why.push(`playwright:${tag(gates.rpa.reason)}`);
  else {
    const r = await ask(deps.availability?.rpa ?? playwrightEligibilityFromPorts(deps));
    if (r.eligible) return { engine: 'rpa', reason: 'playwright_eligible', detail: 'playwright:tenant_session' };
    why.push(`playwright:${tag(r.reason)}`);
  }
  return { engine: null, reason: 'customer_intervention_required', detail: why.join(',').slice(0, 300) };
}

async function recordSelection(
  ctx: SalesNavCallerContext, run: Pick<SalesNavRunRow, 'id'>, choice: { engine: LeaseEngine | null; reason: EngineSelectionReason; detail: string },
  idempotent: boolean, store: SalesNavStoreDeps,
): Promise<ControlPlaneSubmitResult> {
  const r = await selectRunEngine(ctx, run.id, choice, store);
  if (choice.engine && r.outcome === 'selected') {
    return { outcome: 'engine_selected', runId: run.id, engine: choice.engine, reason: choice.reason, detail: choice.detail, idempotent };
  }
  if (!choice.engine && r.outcome === 'recorded') {
    return { outcome: 'customer_intervention_required', runId: run.id, detail: choice.detail, idempotent };
  }
  // the run exists and stays 'queued' (nothing executes it); the selection did not record
  return { outcome: 'customer_intervention_required', runId: run.id, detail: `selection_not_recorded:${r.outcome}`, idempotent };
}

/** C's decision for a run about to be created / (re)started. Never throws; anything but 'allowed' is a refusal. */
async function entitlementRefusal(org: string, runId: string, deps: EngineSelectionDeps): Promise<string | null> {
  let d: Awaited<ReturnType<EntitlementPort['decide']>>;
  try {
    d = await (deps.entitlement ?? ENTITLEMENT_NOT_WIRED).decide({
      organizationId: org, resource: 'automation_executions', requestKey: `salesnav_run:${runId}`, units: 0,
    });
  } catch { d = { decision: 'unavailable' }; }
  if (d && d.decision === 'allowed') return null;
  return d && d.decision === 'quota_exceeded' ? 'entitlement_quota_exceeded' : 'entitlement_unavailable';
}

/**
 * THE Control Tower entry: the ONLY function that creates a Sales Navigator run (source-pinned:
 * store.startSalesNavRun has exactly this caller). The manual route, the legacy POST /runs and the workflow step all
 * build an ExtractionSubmission and call this. There is no engine field, and none is read. Exactly one
 * OrchestrationPlanned event per call.
 */
export async function submitSalesNavExtraction(
  req: ExtractionSubmission, deps: EngineSelectionDeps = {},
): Promise<ControlPlaneSubmitResult> {
  let result: ControlPlaneSubmitResult;
  try {
    result = await submitInner(req, deps);
  } catch {
    result = refuse('store_unreadable');
  }
  const org = typeof req?.organizationId === 'string' && req.organizationId ? req.organizationId : null;
  if (org) void (deps.emit ?? emitOrchestrationEvent)(submissionEvent(org, result, req)).catch(() => undefined);
  return result;
}

async function submitInner(req: ExtractionSubmission, deps: EngineSelectionDeps): Promise<ControlPlaneSubmitResult> {
  // 1. shape (nothing read)
  const bad = shapeRefusal(req);
  if (bad) return refuse(bad);
  // owner 2026-12-04: a SUBMITTED link carries only known parameters (the shared client/server parser)
  const parsed = parseSubmittedSalesNavUrl(req.url);
  if ('refused' in parsed) return refuse(`url_${parsed.refused}`);
  if (!req.organizationId || typeof req.actingUserId !== 'string' || !req.actingUserId) return refuse('member_unresolved');
  const ctx: SalesNavCallerContext = { organizationId: req.organizationId, initiatedBy: req.actingUserId };
  const policy = resolveSalesNavExecutionPolicy(req.source === 'manual' ? req.requestedPolicy : 'unattended');

  // 2. membership (HTTP callers proved it with requireTenantAccess; a workflow is re-checked now, no super-admin bypass)
  if (req.source === 'workflow') {
    let m: boolean | 'unreadable';
    try { m = await (deps.membership ?? assertMembership)(ctx.organizationId, req.actingUserId); } catch { m = 'unreadable'; }
    if (m === 'unreadable') return refuse('store_unreadable');
    if (m !== true) return refuse('member_unresolved');
  }

  // 3. the provider account: THE binding port (never the request)
  const binding = deps.binding ?? activeExtensionBinding;
  const store = storeDepsFor(binding, deps.store ?? {});
  const member = await binding.memberFor(ctx.organizationId, req.actingUserId, deps.store ?? {});
  if (member === 'unreadable') return refuse('store_unreadable');
  if (!member) return refuse('member_unresolved');
  if (req.expectedProviderAccountId != null && req.expectedProviderAccountId !== member) return refuse('member_mismatch');

  // 4. the idempotent lookup: the run this key names, in ANY status
  const key = req.idempotencyKey ? submissionKeyFor(ctx.organizationId, req.source, req.idempotencyKey) : null;
  const submission: RunSubmissionColumns = {
    submission_key: key, submission_source: req.source, execution_mode: policy.mode,
    workflow_execution_id: req.source === 'workflow' ? req.workflow!.workflowExecutionId : null,
    workflow_step_id: req.source === 'workflow' ? req.workflow!.stepExecutionId.slice(req.workflow!.workflowExecutionId.length + 1) : null,
  };
  let run: SalesNavRunRow | null = null;
  let idempotent = false;
  const byKey = async (): Promise<ControlPlaneSubmitResult | 'continue'> => {
    const found = await findRunBySubmissionKey(ctx.organizationId, key!, store);
    if (found === 'unavailable') return refuse('idempotency_unavailable');
    if (found === 'unreadable') return refuse('store_unreadable');
    if (!found) return 'continue';
    if (found.canonical_url !== parsed.canonicalUrl || found.member_id !== member) return refuse('idempotency_key_reused');
    if (found.status !== 'queued') {
      return { outcome: 'existing_run', runId: found.id, engine: found.active_route, reason: found.engine_selection_reason, idempotent: true };
    }
    run = found; idempotent = true;
    return 'continue';
  };
  if (key) {
    const k = await byKey();
    if (k !== 'continue') return k;
  }

  // 5. the gates, per engine, BEFORE any run exists (route gate + TPIG: THE execution governance)
  //    G C-1: the account gate evaluates the member this submission resolved
  const govCtx = { ...ctx, runMemberId: member } as SalesNavCallerContext;
  const gates = {
    extension: asGateDecision(await evaluateExecutionGovernance(govCtx, 'extension', deps)),
    rpa: asGateDecision(await evaluateExecutionGovernance(govCtx, 'rpa', deps)),
  };
  if (!gates.extension.allowed && !gates.rpa.allowed) {
    return refuse('gate_closed', { extension: gates.extension.reason, rpa: gates.rpa.reason });
  }

  // C3: after a site rate limit / checkpoint the LinkedIn member cools down (every transport, every company): no run
  // is created, adopted or (re)started meanwhile. Before any write; an unreadable answer refuses (store_unreadable).
  let cool: MemberCooldown | 'unreadable';
  try {
    cool = await (deps.memberCooldown ?? ((m: string) => readMemberCooldown(m, { table: store.table, now: store.now, organizationId: ctx.organizationId })))(member);
  } catch { cool = 'unreadable'; }
  if (!cool || cool === 'unreadable') return refuse('store_unreadable');
  if (cool.cooling === true) return { outcome: 'refused', reason: 'member_cooldown', retryable: false, until: cool.until, cause: cool.cause };

  if (!run) {
    const open = await findOpenRun(ctx.organizationId, member, store);
    if (open === 'unreadable') return refuse('store_unreadable');
    let existing: SalesNavRunRow | null = open;
    // review 2 S4-9: an open run the lazy stale close would end does not hold the slot against a DIFFERENT list
    if (existing && existing.canonical_url !== parsed.canonicalUrl && isStaleOpenRun(existing, (store.now ?? (() => new Date()))())) existing = null;
    if (existing) {
      // a KEYED submitter never adopts another submission's run (cancel / completion would be shared unknowingly)
      if (key || existing.canonical_url !== parsed.canonicalUrl || existing.transport !== RUN_TRANSPORT) return refuse('run_already_open');
      run = existing; idempotent = true;
    } else {
      // 6. entitlement (C) for the run about to be created - its id is chosen first so the key names it
      const runId = (deps.newRunId ?? randomUUID)();
      const ent = await entitlementRefusal(ctx.organizationId, runId, deps);
      if (ent) return refuse(ent);
      // 7. create exactly ONE canonical run, queued
      const started = await startSalesNavRun(ctx, { transport: RUN_TRANSPORT, url: parsed.canonicalUrl, queued: true, id: runId, submission }, store);
      if ('runId' in started) {
        const loaded = await loadRun(ctx.organizationId, started.runId, store);
        if (loaded === 'unreadable' || !loaded) return refuse('store_unreadable');
        run = loaded;
      } else if (key && (started.refused === 'submission_key_exists' || started.refused === 'run_already_open')) {
        // a concurrent retry of the SAME submission won (on the key index, or first on the one-open-run index): that
        // run is this submission's run. Otherwise the member is busy with ANOTHER submission (retry later).
        const k = await byKey();
        if (k !== 'continue') return k;
        if (!run) return refuse(started.refused === 'run_already_open' ? 'run_already_open' : 'store_unreadable');
      } else if (started.refused === 'run_already_open' && !key) {
        // a concurrent submit won the one-open-run slot: the same list is the SAME run
        const winner = await findOpenRun(ctx.organizationId, member, store);
        if (winner === 'unreadable' || !winner) return refuse('store_unreadable');
        if (winner.canonical_url !== parsed.canonicalUrl || winner.transport !== RUN_TRANSPORT) return refuse('run_already_open');
        run = winner; idempotent = true;
      } else {
        return refuse(started.refused);
      }
    }
  }
  const theRun = run as SalesNavRunRow;

  // an existing run that already has an engine (or is underway) is returned as it is - never re-routed by a resubmit
  if (idempotent && theRun.status !== 'queued') {
    return { outcome: 'existing_run', runId: theRun.id, engine: theRun.active_route, reason: theRun.engine_selection_reason, idempotent: true };
  }
  // a re-evaluated queued run may now START: the same entitlement key (the run's id) is checked again (units 0)
  if (idempotent) {
    const ent = await entitlementRefusal(ctx.organizationId, theRun.id, deps);
    if (ent) return refuse(ent);
  }
  // 8. choose under the request's execution policy, and record it on the run. P0-5: eligibility is evaluated for the
  //    RUN'S user (theRun.initiated_by), never the submitter's: an adopted run (same-list reuse, idempotency key,
  //    concurrent winner) may belong to another user of the same member, and that user's session must not be chosen.
  //    A run with no recorded user evaluates with userId null -> run_user_unknown (fails closed).
  const runOwner = typeof theRun.initiated_by === 'string' && theRun.initiated_by ? theRun.initiated_by : null;
  const choice = await evaluateEngineEligibility({ ...ctx, initiatedBy: runOwner }, member, gates, deps, policy.mode);
  return recordSelection(ctx, theRun, choice, idempotent, store);
}

// -- resume (the paused run continues: governance + entitlement re-checked) -----------------------------------------

export type ResumeExtractionResult =
  | { readonly resumed: true; readonly nextPageIndex: number }
  | { readonly resumed: false; readonly reason: string; readonly gate?: string; readonly until?: string; readonly cause?: string };

/**
 * Resume a paused run (the web app's POST /runs/:id/resume; a workflow may call it too). The route gate AND TPIG for
 * the engine that holds the run (closed -> refused gate_closed; unreadable -> refused governance_unreadable; nothing
 * written either way), then C's entitlement (units 0), then the store's guarded resume. Never auto-resumes.
 */
export async function resumeExtraction(
  ctx: SalesNavCallerContext, runId: string, deps: EngineSelectionDeps = {},
): Promise<ResumeExtractionResult> {
  const store = storeDepsFor(deps.binding ?? activeExtensionBinding, deps.store ?? {});
  const run = await loadRun(ctx.organizationId, runId, store);
  if (run === 'unreadable') return { resumed: false, reason: 'store_unreadable' };
  if (!run) return { resumed: false, reason: 'run_not_found' };
  if (run.active_route !== 'extension' && run.active_route !== 'rpa') return { resumed: false, reason: 'gate_closed', gate: 'not_browser_run' };
  const gov = await evaluateExecutionGovernance({ ...ctx, runMemberId: run.member_id } as SalesNavCallerContext, run.active_route, deps);
  if (gov.decision === 'unreadable') return { resumed: false, reason: 'governance_unreadable', gate: gov.reason };
  if (gov.decision !== 'open') return { resumed: false, reason: 'gate_closed', gate: gov.reason };
  // G-FLOW B-1: a member cooling down after a checkpoint / site rate limit is never resumed (the safe version: also when
  // the user says the checkpoint is cleared - the owner may relax that later). Unreadable refuses.
  let cool: MemberCooldown | 'unreadable';
  try {
    cool = await (deps.memberCooldown ?? ((m: string) => readMemberCooldown(m, { table: store.table, now: store.now, organizationId: ctx.organizationId })))(run.member_id);
  } catch { cool = 'unreadable'; }
  if (!cool || cool === 'unreadable') return { resumed: false, reason: 'store_unreadable' };
  if (cool.cooling === true) return { resumed: false, reason: 'member_cooldown', until: cool.until, cause: cool.cause };
  const ent = await entitlementRefusal(ctx.organizationId, run.id, deps);
  if (ent) return { resumed: false, reason: ent };
  return resumeSalesNavRun(ctx, { runId: run.id }, store);
}

// -- the orchestration event (closed vocabularies only: no member, user, URL, session or lease id) -------------------

/** The ONE OrchestrationPlanned event for a submission (the existing CKRE-004 registry, fire-and-forget). */
export function submissionEvent(companyId: string, r: ControlPlaneSubmitResult, req?: Pick<ExtractionSubmission, 'source' | 'workflow'>): OrchestrationEvent {
  const runId = 'runId' in r ? r.runId : null;
  const wf = req?.source === 'workflow' && req.workflow ? req.workflow : null;
  return {
    event: 'OrchestrationPlanned',
    correlationId: wf?.workflowExecutionId ?? runId ?? 'salesnav_submission_refused',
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
      ...(req ? { source: req.source } : {}),
      ...(wf ? { runId, workflowType: wf.workflowType, stepExecutionId: wf.stepExecutionId } : {}),
    },
  };
}
