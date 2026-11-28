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
 *   5. choose: the extension when a live 'salesnav' extension session of a user bound to the SAME member exists;
 *      else Playwright when the worker runtime is available AND the tenant has an eligible session for the member
 *      (TenantSessionEligibility - Workstream 2 builds it; "unavailable" is ineligible) AND RPA login is not
 *      disabled; else customer intervention required;
 *   6. record the engine and why on the run (salesnav_run_select_engine, 20270315000020). The run starts only then
 *      (queued -> running); an intervention run stays 'queued' and nothing executes it.
 *
 * No extraction happens here. With SALESNAV_<T>_LEGAL_CLEARED not exactly 'true' every path ends at step 3.
 */
import { RPA_LOGIN_DISABLED } from '../rpaWorker/rpaLoginBlock';
import { rpaTenantSessionEligibility } from '../rpaWorker/tenantSessionEligibility';
import { ownedDbTable } from '../../db/writeOwner';
import { parseSalesNavUrl, type SalesNavCallerContext, type SalesNavGateDecision, type SalesNavTransport } from '../salesNav/contract';
import { salesNavRouteGate } from '../salesNav/gate';
import { activeExtensionBinding, storeDepsFor, type ExtensionMemberBindingPort } from '../salesNav/memberBinding';
import { selectRunEngine, type EngineSelectionReason, type LeaseEngine } from '../salesNav/runLease';
import { findOpenRun, isStaleOpenRun, startSalesNavRun, type SalesNavRunRow, type SalesNavStoreDeps } from '../salesNav/store';
import { resolveSalesNavExecutionPolicy, withSalesNavExecutionPolicy } from './governanceExecutionPolicy';
import { tpigSalesNavGovernance } from './governanceTpig';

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
  forMember(input: { organizationId: string; memberId: string }): Promise<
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
 * extension_sessions.last_seen is `timestamp WITHOUT time zone` holding the UTC wall time the heartbeat wrote (an ISO
 * string with 'Z'; Postgres drops the offset). PostgREST returns it without a zone, which Date.parse would read as
 * LOCAL time - so a zoneless value is read as UTC. Anything unparseable -> null (never "fresh").
 */
export function heartbeatIso(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const v = raw.trim().replace(' ', 'T');
  const zoned = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(v) ? v : `${v}Z`;
  const t = Date.parse(zoned);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

const missingColumn = (e: unknown) => {
  const c = (e as { code?: unknown } | null)?.code;
  return c === 'PGRST204' || c === '42703';
};

/**
 * Default presence: extension_sessions heartbeats of THIS company in the window, with the product each heartbeat
 * recorded (20270315000030; written by backend/services/extensionHeartbeat.ts from the SIGNED session token). Only a
 * session whose product is exactly 'salesnav' can be eligible (evaluateEngineEligibility): a legacy (null) or
 * 'linkedin_engagement' session is never counted as the Sales Navigator package. Until the column exists the read
 * falls back to the pre-column select (product null -> never eligible, as before). A read failure is 'unreadable'.
 */
export function extensionSessionsPresence(table: (n: string) => any = ownedDbTable, now: () => Date = () => new Date()): ExtensionPresence {
  return {
    async liveSessions(organizationId) {
      try {
        const since = new Date(now().getTime() - EXTENSION_LIVE_WINDOW_SECONDS * 1000).toISOString();
        const read = (cols: string) => table('extension_sessions').select(cols).eq('org_id', organizationId)
          .gte('last_seen', since).order('last_seen', { ascending: false }).limit(50);
        let r = await read('user_id, last_seen, product');
        if (r.error && missingColumn(r.error)) r = await read('user_id, last_seen');
        if (r.error || !Array.isArray(r.data)) return 'unreadable';
        return (r.data as Array<{ user_id?: unknown; last_seen?: unknown; product?: unknown }>)
          .filter((x) => typeof x.user_id === 'string')
          .map((x) => ({
            userId: x.user_id as string,
            product: typeof x.product === 'string' ? x.product : null,
            lastSeenAt: heartbeatIso(x.last_seen),
          }));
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
 */
export type SalesNavGovernance = (ctx: SalesNavCallerContext, transport: SalesNavTransport, gate: SalesNavGateDecision) => Promise<SalesNavGateDecision>;

/** Governance that is NOT evaluated is CLOSED (the gate's own refusal still wins). No longer the default (see below). */
export const GOVERNANCE_NOT_EVALUATED: SalesNavGovernance = async (_ctx, _t, gate) =>
  (gate && gate.allowed === true ? { allowed: false, reason: 'tpig_agreement:not_evaluated' } : { allowed: false, reason: gate?.reason ?? 'legal_not_cleared' });

/** The default governance: TPIG's composer over its central decision (closed while TPIG is 'off'). */
const DEFAULT_GOVERNANCE: SalesNavGovernance = tpigSalesNavGovernance();

export interface EngineSelectionDeps {
  readonly gate?: typeof salesNavRouteGate;
  /**
   * Who is submitting (governanceExecutionPolicy.ts): only the exact 'interactive' (a person at the browser now - the
   * customer's own POST /api/salesnav/extractions) is interactive; anything else or missing is UNATTENDED, where the
   * extension is chosen only on a heartbeat proven fresh within UNATTENDED_EXTENSION_LIVE_WINDOW_SECONDS.
   */
  readonly executionMode?: unknown;
  readonly governance?: SalesNavGovernance;
  readonly binding?: ExtensionMemberBindingPort;
  readonly presence?: ExtensionPresence;
  readonly worker?: WorkerRuntimeAvailability;
  readonly sessions?: TenantSessionEligibility;
  /** Tests only: the owner decision #17 block (default: the constant, true today). */
  readonly rpaLoginDisabled?: boolean;
  readonly store?: SalesNavStoreDeps;
}

// -- the result ----------------------------------------------------------------------------------------------------

export type ControlPlaneSubmitResult =
  | { readonly outcome: 'refused'; readonly reason: string; readonly gates?: Record<string, string> }
  | { readonly outcome: 'engine_selected'; readonly runId: string; readonly engine: LeaseEngine;
      readonly reason: EngineSelectionReason; readonly detail: string; readonly idempotent: boolean }
  | { readonly outcome: 'customer_intervention_required'; readonly runId: string; readonly detail: string; readonly idempotent: boolean }
  | { readonly outcome: 'existing_run'; readonly runId: string; readonly engine: LeaseEngine | null; readonly reason: string | null; readonly idempotent: true };

async function engineGate(ctx: SalesNavCallerContext, t: SalesNavTransport, deps: EngineSelectionDeps): Promise<SalesNavGateDecision> {
  let g: SalesNavGateDecision;
  try { g = await (deps.gate ?? salesNavRouteGate)(ctx, t); } catch { g = { allowed: false, reason: 'gate_unreadable' }; }
  if (!g || g.allowed !== true) return { allowed: false, reason: g?.reason ?? 'gate_unreadable' };
  try {
    // default: TPIG's own step (governanceTpig.ts). TPIG 'off' (its default) answers decision null -> CLOSED
    // ('tpig_agreement:not_evaluated'), exactly as GOVERNANCE_NOT_EVALUATED did; observe/enforce compose a real decision.
    const d = await (deps.governance ?? DEFAULT_GOVERNANCE)(ctx, t, g);
    return d && d.allowed === true ? { allowed: true, reason: d.reason } : { allowed: false, reason: d?.reason ?? 'tpig_agreement:unreadable' };
  } catch {
    return { allowed: false, reason: 'tpig_agreement:unreadable' };
  }
}

const tag = (s: string) => s.toLowerCase().replace(/[^a-z0-9_:]/g, '_').slice(0, 60);

/** Choose the engine for the member (pure decision over the ports; no write). */
export async function evaluateEngineEligibility(
  ctx: SalesNavCallerContext, member: string, gates: { extension: SalesNavGateDecision; rpa: SalesNavGateDecision },
  deps: EngineSelectionDeps,
): Promise<{ engine: LeaseEngine | null; reason: EngineSelectionReason; detail: string }> {
  const why: string[] = [];
  const binding = deps.binding ?? activeExtensionBinding;
  const store = deps.store ?? {};

  // the extension: a LIVE session of the 'salesnav' product whose user is bound to THIS run's member
  if (!gates.extension.allowed) {
    why.push(`extension:${tag(gates.extension.reason)}`);
  } else {
    // unreadable (or a throwing port) is never "no session"
    let live: Awaited<ReturnType<ExtensionPresence['liveSessions']>>;
    try { live = await (deps.presence ?? extensionSessionsPresence(store.table)).liveSessions(ctx.organizationId); } catch { live = 'unreadable'; }
    if (live === 'unreadable' || !Array.isArray(live)) why.push('extension:presence_unreadable');
    else if (!live.length) why.push('extension:no_live_session');
    else {
      let found: 'eligible' | 'product' | 'member' | 'unreadable' = 'member';
      for (const s of live) {
        if (s.product !== 'salesnav') { if (found === 'member') found = 'product'; continue; }
        const m = await binding.memberFor(ctx.organizationId, s.userId, store);
        if (m === 'unreadable') { found = 'unreadable'; continue; }
        if (m === member) { found = 'eligible'; break; }
      }
      if (found === 'eligible') return { engine: 'extension', reason: 'extension_eligible', detail: 'extension:live_bound_member' };
      why.push(found === 'product' ? 'extension:product_not_salesnav' : found === 'unreadable' ? 'extension:binding_unreadable' : 'extension:member_mismatch');
    }
  }

  // Playwright: gate open, RPA login allowed, a worker runtime, and an eligible TENANT session for the member
  if (!gates.rpa.allowed) why.push(`playwright:${tag(gates.rpa.reason)}`);
  else if (deps.rpaLoginDisabled ?? RPA_LOGIN_DISABLED) why.push('playwright:rpa_login_disabled');
  else {
    let avail: boolean | 'unreadable';
    try { avail = await (deps.worker ?? WORKER_RUNTIME_NOT_WIRED).available(); } catch { avail = 'unreadable'; }
    if (avail !== true) why.push(avail === 'unreadable' ? 'playwright:worker_unreadable' : 'playwright:worker_unavailable');
    else {
      let s: Awaited<ReturnType<TenantSessionEligibility['forMember']>>;
      // default: THE rpa_sessions implementation (Workstream B), read through the same store seam as everything else
      const sessions = deps.sessions ?? rpaTenantSessionEligibility({ table: store.table, rpaLoginDisabled: deps.rpaLoginDisabled });
      try { s = await sessions.forMember({ organizationId: ctx.organizationId, memberId: member }); } catch { s = { eligible: false, reason: 'unreadable' }; }
      if (s && s.eligible === true) return { engine: 'rpa', reason: 'playwright_eligible', detail: 'playwright:tenant_session' };
      why.push(`playwright:session_${s && 'reason' in s ? s.reason : 'unreadable'}`);
    }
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

/**
 * Submit a Sales Navigator list/search URL. `ctx` is the VERIFIED tenant + user (requireTenantAccess); the body
 * carries only { provider, url } - there is no engine field, and none is read.
 */
export async function submitSalesNavExtraction(
  ctx: SalesNavCallerContext, input: { provider: unknown; url: unknown }, deps: EngineSelectionDeps = {},
): Promise<ControlPlaneSubmitResult> {
  if (input?.provider !== SALESNAV_PROVIDER) return { outcome: 'refused', reason: 'provider_unsupported' };
  const parsed = parseSalesNavUrl(input.url);
  if ('refused' in parsed) return { outcome: 'refused', reason: `url_${parsed.refused}` };
  if (!ctx?.organizationId || !ctx.initiatedBy) return { outcome: 'refused', reason: 'member_unresolved' };

  const binding = deps.binding ?? activeExtensionBinding;
  const store = storeDepsFor(binding, deps.store ?? {});
  const member = await binding.memberFor(ctx.organizationId, ctx.initiatedBy, deps.store ?? {});
  if (member === 'unreadable') return { outcome: 'refused', reason: 'store_unreadable' };
  if (!member) return { outcome: 'refused', reason: 'member_unresolved' };

  // the gates, per engine, BEFORE any run exists: with no engine open nothing is created and nothing can execute
  const gates = { extension: await engineGate(ctx, 'extension', deps), rpa: await engineGate(ctx, 'rpa', deps) };
  if (!gates.extension.allowed && !gates.rpa.allowed) {
    return { outcome: 'refused', reason: 'gate_closed', gates: { extension: gates.extension.reason, rpa: gates.rpa.reason } };
  }

  const open = await findOpenRun(ctx.organizationId, member, store);
  if (open === 'unreadable') return { outcome: 'refused', reason: 'store_unreadable' };
  let run: SalesNavRunRow | null = open;
  let idempotent = false;
  // review 2 S4-9: an open run the lazy stale close would end (a queued run left waiting for customer intervention, or
  // a stalled running one) does not hold the member's slot against a DIFFERENT list: the start below closes it
  if (run && run.canonical_url !== parsed.canonicalUrl && isStaleOpenRun(run, (store.now ?? (() => new Date()))())) run = null;
  if (run) {
    if (run.canonical_url !== parsed.canonicalUrl || run.transport !== RUN_TRANSPORT) return { outcome: 'refused', reason: 'run_already_open' };
    idempotent = true;
  } else {
    const started = await startSalesNavRun(ctx, { transport: RUN_TRANSPORT, url: parsed.canonicalUrl, queued: true }, store);
    if ('runId' in started) {
      const loaded = await findOpenRun(ctx.organizationId, member, store);
      if (loaded === 'unreadable' || !loaded || loaded.id !== started.runId) return { outcome: 'refused', reason: 'store_unreadable' };
      run = loaded;
    } else if (started.refused === 'run_already_open') {
      // a concurrent submit won the one-open-run slot: the same list is the SAME run
      const winner = await findOpenRun(ctx.organizationId, member, store);
      if (winner === 'unreadable' || !winner) return { outcome: 'refused', reason: 'store_unreadable' };
      if (winner.canonical_url !== parsed.canonicalUrl || winner.transport !== RUN_TRANSPORT) return { outcome: 'refused', reason: 'run_already_open' };
      run = winner;
      idempotent = true;
    } else {
      return { outcome: 'refused', reason: started.refused };
    }
  }

  // an existing run that already has an engine (or is underway) is returned as it is - never re-routed by a resubmit
  if (idempotent && run.status !== 'queued') {
    return { outcome: 'existing_run', runId: run.id, engine: run.active_route, reason: run.engine_selection_reason, idempotent: true };
  }
  // the execution policy narrows the presence the selection may use (unattended: a proven-fresh heartbeat only)
  const policyDeps = withSalesNavExecutionPolicy(resolveSalesNavExecutionPolicy(deps.executionMode), deps,
    () => extensionSessionsPresence(store.table), store.now);
  const choice = await evaluateEngineEligibility(ctx, member, gates, policyDeps);
  return recordSelection(ctx, run, choice, idempotent, store);
}
