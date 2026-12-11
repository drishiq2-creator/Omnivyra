/**
 * Sales Navigator ROUTE CONTRACT v0.3 - GROUP B: the routes the Chrome EXTENSION calls (requireExtensionAuth: the
 * v15 HMAC request signature). The tenant and user come ONLY from the verified extension session.
 *
 *   POST /api/salesnav/bind                 { memberId }   the extension ATTESTS the logged-in member (b3: path 2)
 *   POST /api/salesnav/runs/open            {}             the user's open run, or { run: null }
 *   POST /api/salesnav/status               {}             { enabled, bound, remaining_today, cap, run,
 *                                                            member_remaining_today, company_remaining_today, company_cap,
 *                                                            run_unreadable?: true (only when a run read failed),
 *                                                            allowance_refusal?: string (only when the allowance is 0 for a reason) }
 *   POST /api/salesnav/runs/:id/next        { attestedMemberId }   the SERVER decides; the 'read' answer is SIGNED
 *   POST /api/salesnav/runs/:id/pages       { pageIndex, finalUrl, outcome, ... leads, reader_version, attestedMemberId }
 *   POST /api/salesnav/runs/:id/pause       { status: 'auth_expired', code, pageDisposition? }
 *   POST /api/salesnav/runs/:id/close       { status, code, retryAfterAt?, pageDisposition? }   route-REPORTED terminals only
 *     pageDisposition (W3, review 3 R3-3): 'not_attempted' | 'attempted' for the outstanding reservation; honoured only
 *     from the LIVE fenced holder (else ignored: the page is recorded uncertain, the fail-safe default)
 *   POST /api/salesnav/runs/:id/cancel      (extension half; the session half is in uiRoutes.ts)
 *   POST /api/salesnav/runs/:id/lease       { action: 'claim' | 'renew' | 'release', leaseInstance, leaseGeneration? }
 *
 * Workstream 4 (20270315000020, the run lease): /next, /pages, /pause and /close also carry { leaseGeneration,
 * leaseInstance } (docs/automation-control-plane/EXTENSION-LEASE-PROTOCOL.md). The lease OWNER is never taken from a
 * body - it is derived from the VERIFIED session plus the claimant's instance id (runLease.extensionLeaseOwner; review
 * 2 S4-5: two loops of one session are two holders). On a LEASE-MANAGED run (review 2 S4-1) a missing, lost, lapsed or
 * superseded lease refuses (409 LEASE_REQUIRED / LEASE_FENCED) before anything is reserved, read or ingested; the
 * extension must stop and re-claim. A legacy run (no lease ever taken) keeps the pre-lease contract.
 *
 * /next (cb, 2026-11-21): the reservation IS the 074 consume (never refunded). Consume first, then mark the run
 * pending. If the mark fails after a granted consume, the cap stays spent and a RETRIED /next consumes AGAIN - a
 * double spend of cap for one page, never more than one page ingested. Owner-ruled direction: less reading, never
 * more. A /next for a page whose reservation is already outstanding: on a LEGACY run it RE-ISSUES it without consuming
 * (idempotent); on a lease-managed run it answers { command: 'resubmit', pageIndex } (R3-2, wire contract W2).
 * /pages: refuses a page that has no reservation, ingests at most pending_granted leads, and clears the reservation in
 * the same update that advances the position.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireExtensionAuth } from '../../middleware/extensionAuthMiddleware';
import { deriveExtensionHmacSecret } from '../../services/extensionSessionService';
import { getUserRole } from '../../services/rbacService';
import { normalizeRole, Role } from '../../services/rbacPrimitives';
import { recordExtensionHeartbeat } from '../../services/extensionHeartbeat';
import {
  EXTENSION_UPGRADE_REQUIRED, meetsMinimumVersion, readExtensionVersion, salesNavMinimumVersionPolicy, type MinimumVersionPolicy,
} from '../../services/extensionVersionPolicy';
import type { ingestLeadBatch } from '../../services/leadIngestion/orchestrator';
import type { ScreenFn } from '../../services/prospectImportReview/screen';
import { canonicalMemberId, type SalesNavCallerContext, type SalesNavGateDecision } from '../../services/salesNav/contract';
import { openExtensionInvitation, redeemExtensionInvitation } from '../../services/salesNav/accountInvitations';
import { SALESNAV_LEGAL_STOP_BODY, salesNavAgreementOutcome, salesNavLegalCleared, salesNavRouteGate } from '../../services/salesNav/gate';
import {
  decideNextPage, isLeaseManaged, reportClose, reportPause, submitPage,
  type LoopRefusal, type NextDecision, type ReportResult, type SubmitResult,
} from '../../services/salesNav/loop';
import { activeExtensionBinding, storeDepsFor, type ExtensionMemberBindingPort } from '../../services/salesNav/memberBinding';
import {
  claimRunLease, extensionLeaseOwner, isLeaseInstance, releaseRunLease, renewRunLease, type LeaseAnswer,
} from '../../services/salesNav/runLease';
import { SALESNAV_NEXT_TTL_SECONDS, signNextEnvelope, type SalesNavNextEnvelope } from '../../services/salesNav/nextEnvelope';
import { evaluateExecutionGovernance, type SalesNavGovernance } from '../../services/automationControlPlane/executionGovernance';
import { boundMember, findOpenRun, findRecentlyClosedRun, loadRun, toRunStatusView, type SalesNavStoreDeps } from '../../services/salesNav/store';
import { allowanceForDisplay } from '../../services/salesNav/allowanceDisplay';
import type { MemberSubscriptionEligibilityPort } from '../../services/salesNav/accountEligibilityGate';
import { cancelRunCore } from './uiRoutes';
import {
  evaluateExtensionProviderEvidence, extensionAttestationRequired,
} from '../../services/sessionAvailability/providerAuthEvidence';

/** The VERIFIED session (requireExtensionAuth). `product` is bound into the signed token at redeem (absent = legacy). */
type ExtSession = { userId: string; orgId: string; expiresAt: number; hmacNonce?: string; product?: string };

export interface SalesNavExtensionDeps {
  readonly auth?: (req: NextApiRequest, res: NextApiResponse) => Promise<{ session: ExtSession } | null>;
  readonly gate?: typeof salesNavRouteGate;
  /** Fifth review finding 1 (B): the TPIG step at lease claim/renew, /next and /pages (default: TPIG's adapter). Tests only. */
  readonly governance?: SalesNavGovernance;
  /** Round 30: the legal switch for /bind and /pages (default: the strict env read). Tests only. */
  readonly legalCleared?: typeof salesNavLegalCleared;
  readonly binding?: ExtensionMemberBindingPort;
  readonly store?: SalesNavStoreDeps;
  /** Owner brief §7: the seat / agreement currency check /status applies before showing an allowance (default: the seat-evidence adapter). Tests only. */
  readonly subscription?: MemberSubscriptionEligibilityPort;
  readonly screen?: ScreenFn;
  readonly ingest?: typeof ingestLeadBatch;
  readonly secretFor?: (s: ExtSession) => string | null;
  readonly now?: () => Date;
  /** The heartbeat writer (default: extensionHeartbeat.recordExtensionHeartbeat over the store's table). Tests only. */
  readonly heartbeat?: (s: ExtSession) => Promise<unknown>;
  /** The Sales Navigator minimum-version policy (default: the env read per request, OFF unless exactly 'true'). Tests only. */
  readonly minVersion?: MinimumVersionPolicy;
  /**
   * Round 4 (Agent A): is the /next `attestation` object MANDATORY on a lease-managed reservation? Default: the strict
   * env read SALESNAV_EXTENSION_ATTESTATION_REQUIRED - REQUIRED unless exactly 'false' (fail-safe; 'false' = rollback). Tests only.
   */
  readonly attestationRequired?: boolean;
  /**
   * SN B1 (owner brief 2026-12-08 §3/§6): the caller's role IN the session company, for the /bind gate (default: the
   * existing rbacService.getUserRole - the ACTIVE user_company_roles row, normalised). Tests only.
   */
  readonly companyRole?: (userId: string, organizationId: string) => Promise<string | null>;
  /**
   * SN B3 (replaces B1's hasAccountInvitation seam): the session user's OPEN extension invitation in the session company
   * (its id; null = none; 'unreadable' = fail closed). Default: openExtensionInvitation over the store's table. Tests only.
   */
  readonly accountInvitation?: (ctx: SalesNavCallerContext) => Promise<string | null | 'unreadable'>;
  /** SN B3: the database-function caller for the invitation redeem (default: ownedDbRpc). Tests only. */
  readonly rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<any>;
  /** SN P2-B3: the company's SN agreement decision (default: gate.salesNavAgreementDecision). Tests only. */
  readonly agreement?: (organizationId: string) => Promise<SalesNavGateDecision>;
}

/** The route-reportable close pairs live in loop.ts (ONE allowlist for every browser route). */
export { ROUTE_REPORTABLE_CLOSES } from '../../services/salesNav/loop';

const body = (req: NextApiRequest): Record<string, unknown> =>
  (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
const runIdOf = (req: NextApiRequest): string | undefined => {
  const v = req.query?.id;
  return typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined;
};
const post = (req: NextApiRequest, res: NextApiResponse): boolean => {
  if ((req.method ?? '').toUpperCase() === 'POST') return true;
  res.setHeader('Allow', 'POST');
  res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  return false;
};
const defaultSecret = (s: ExtSession): string | null =>
  (s.hmacNonce ? deriveExtensionHmacSecret({ userId: s.userId, orgId: s.orgId, expiresAt: s.expiresAt, nonce: s.hmacNonce }) : null);

async function authed(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps, mode: 'required' | 'report-outcome' = 'required') {
  if (!post(req, res)) return null;
  // ROUTE-AUTH-001: the primitive is INVOKED directly (provenance-checked by check-route-auth); deps only for tests
  const a = deps.auth
    ? await deps.auth(req, res)
    : ((await requireExtensionAuth(req, res, { membership: mode })) as unknown as { session: ExtSession; membership?: 'active' | 'report-only' } | null);
  if (!a) return null;                                   // the middleware already answered
  const s = a.session;
  const reportOnly = (a as { membership?: string }).membership === 'report-only';
  // Agent E (2026-11-28): every signed call of an ACTIVE session is a heartbeat, with the session's product, so a
  // Sales Navigator package that never polls /api/extension/commands is still seen by the Control Tower. Fire-and-
  // forget (never blocks or fails the call); a report-only session (membership denied / unreadable) is not "alive".
  // Round 30 legal stop: while SALESNAV_EXTENSION_LEGAL_CLEARED is not exactly 'true' NOTHING is written for these
  // routes - no heartbeat either (presence is only read by a Control Tower that is itself stopped then).
  let legal = false;
  try { legal = (deps.legalCleared ?? salesNavLegalCleared)('extension') === true; } catch { legal = false; }
  if (!reportOnly && legal) {
    void (deps.heartbeat ?? ((x: ExtSession) => recordExtensionHeartbeat(x, { table: deps.store?.table, now: deps.now })))(s).catch(() => undefined);
  }
  const store = storeDepsFor(deps.binding ?? activeExtensionBinding, { ...(deps.store ?? {}), ...(deps.now ? { now: deps.now } : {}) });
  return {
    s, ctx: { organizationId: s.orgId, initiatedBy: s.userId }, store, now: (deps.now ?? (() => new Date()))(),
    reportOnly,
  };
}

/**
 * Review S-1: a report-only session (membership denied / unreadable) may stop or close ONLY a run its OWN bound member
 * runs (the member this user bound for the extension). Answers true when the handler may proceed (a missing run id or
 * run is left to the handler's own 400/404), false after writing the refusal.
 */
async function reportOnlyOwnsRun(
  a: NonNullable<Awaited<ReturnType<typeof authed>>>, req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps,
): Promise<boolean> {
  if (!a.reportOnly) return true;
  const runId = runIdOf(req);
  if (!runId) return true;
  const run = await loadRun(a.ctx.organizationId, runId, a.store);
  if (run === 'unreadable') { res.status(503).json({ error: 'STORE_UNREADABLE' }); return false; }
  if (!run) return true;
  const member = await (deps.binding ?? activeExtensionBinding).memberFor(a.ctx.organizationId, a.s.userId, a.store);
  if (member === 'unreadable') { res.status(503).json({ error: 'STORE_UNREADABLE' }); return false; }
  if (run.transport !== 'extension' || !member || run.member_id !== member) {
    res.status(403).json({ success: false, error: 'Access denied to organization', code: 'EXTENSION_MEMBERSHIP_INACTIVE', reason: 'RUN_NOT_OWNED_BY_SESSION_MEMBER' });
    return false;
  }
  return true;
}

/**
 * P0-5: the run's OWN user. The session's user must be the user who owns the run (073 initiated_by); a run with no
 * recorded user is owned by nobody (fail closed). Never "another user bound to the same member".
 */
function sessionUserOwnsRun(a: NonNullable<Awaited<ReturnType<typeof authed>>>, run: { initiated_by?: string | null }): 'owned' | 'other_user' | 'owner_unknown' {
  const owner = typeof run.initiated_by === 'string' && run.initiated_by ? run.initiated_by : null;
  if (!owner) return 'owner_unknown';
  return typeof a.s.userId === 'string' && a.s.userId && a.s.userId === owner ? 'owned' : 'other_user';
}

/**
 * Review 2 S4-3: the lease of a run is taken, kept or given back ONLY by a session whose user has bound the run's OWN
 * LinkedIn member (the same rule reportOnlyOwnsRun applies to a report-only session, here for EVERY session): user B
 * of the same company, with another (or no) member bound, can neither claim nor renew user A's run.
 * P0-5: AND the session's user must be the run's own user - a second user bound to the SAME member is refused
 * (run_not_owned_by_session_user; a run with no recorded user: run_owner_unknown), matching the Control Plane's
 * extension eligibility (only the run user's own live session). A missing run is left to the lease function's own 404.
 */
async function sessionMemberOwnsRun(
  a: NonNullable<Awaited<ReturnType<typeof authed>>>, runId: string, res: NextApiResponse, deps: SalesNavExtensionDeps,
): Promise<{ runMemberId: string | null } | null> {
  const run = await loadRun(a.ctx.organizationId, runId, a.store);
  if (run === 'unreadable') { res.status(503).json({ error: 'STORE_UNREADABLE' }); return null; }
  if (!run) return { runMemberId: null };
  const member = await (deps.binding ?? activeExtensionBinding).memberFor(a.ctx.organizationId, a.s.userId, a.store);
  if (member === 'unreadable') { res.status(503).json({ error: 'STORE_UNREADABLE' }); return null; }
  if (!member || run.member_id !== member) {
    res.status(403).json({ error: 'LEASE_REFUSED', outcome: 'run_not_owned_by_session_member' });
    return null;
  }
  const user = sessionUserOwnsRun(a, run);
  if (user !== 'owned') {
    res.status(403).json({ error: 'LEASE_REFUSED', outcome: user === 'owner_unknown' ? 'run_owner_unknown' : 'run_not_owned_by_session_user' });
    return null;
  }
  return { runMemberId: run.member_id };
}

/**
 * Review3 R3-8: a LEGACY run (lease_generation 0 - no lease was ever taken, so no lease function ever checked the
 * caller) is driven only by a session whose user has bound the run's OWN member - the same rule as the lease (S4-3).
 * Before this, user B of the same company could /next, /pages, /pause or /close user A's legacy run by its id. A
 * lease-managed run is bound already: its lease was claimed through sessionMemberOwnsRun and every engine call is
 * fenced to that claimant. A missing run id / run is left to the handler's own 400 / 404.
 * P0-5: and only by the run's OWN user (same rule as the lease): another user bound to the same member is refused.
 */
async function legacyRunOwnedBySession(
  a: NonNullable<Awaited<ReturnType<typeof authed>>>, req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps,
): Promise<boolean> {
  const runId = runIdOf(req);
  if (!runId) return true;
  const run = await loadRun(a.ctx.organizationId, runId, a.store);
  if (run === 'unreadable') { res.status(503).json({ error: 'STORE_UNREADABLE' }); return false; }
  if (!run || isLeaseManaged(run)) return true;
  const member = await (deps.binding ?? activeExtensionBinding).memberFor(a.ctx.organizationId, a.s.userId, a.store);
  if (member === 'unreadable') { res.status(503).json({ error: 'STORE_UNREADABLE' }); return false; }
  if (!member || run.member_id !== member) {
    res.status(403).json({ error: 'RUN_NOT_OWNED_BY_SESSION_MEMBER' });
    return false;
  }
  const user = sessionUserOwnsRun(a, run);
  if (user !== 'owned') {
    res.status(403).json({ error: user === 'owner_unknown' ? 'RUN_OWNER_UNKNOWN' : 'RUN_NOT_OWNED_BY_SESSION_USER' });
    return false;
  }
  return true;
}

/**
 * Agent E: the minimum extension version for LEASE-MANAGED operations (extensionVersionPolicy.ts; OFF by default).
 * `leaseOp` true = the lease claim / renew itself (always lease-managed); otherwise the run decides: a LEGACY run
 * (generation 0) is never refused by version, a missing run is left to the handler's own 404. Answers true when the
 * handler may proceed, false after writing the fixed 409 - before anything is reserved, read or ingested.
 */
async function versionAllowsLeaseManaged(
  a: NonNullable<Awaited<ReturnType<typeof authed>>>, req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps,
  leaseOp: boolean,
): Promise<boolean> {
  const policy = deps.minVersion ?? salesNavMinimumVersionPolicy();
  if (!policy.enforced) return true;                                   // OFF: nothing is read, nothing changes
  const decision = meetsMinimumVersion(policy, readExtensionVersion(req));
  if (decision.allowed === true) return true;
  if (!leaseOp) {
    const runId = runIdOf(req);
    if (!runId) return true;
    const run = await loadRun(a.ctx.organizationId, runId, a.store);
    if (run === 'unreadable') { res.status(503).json({ error: 'STORE_UNREADABLE' }); return false; }
    if (!run || !isLeaseManaged(run)) return true;                     // legacy runs are unaffected
    // fifth review F4: refuse by version ONLY the session whose user has bound the run's own member. A non-owner
    // proceeds to the handler, whose lease fence refuses it exactly as with enforcement OFF (it cannot hold the
    // lease: the claim is member-checked) - so enforcement ON adds no existence / lease-managed oracle.
    const member = await (deps.binding ?? activeExtensionBinding).memberFor(a.ctx.organizationId, a.s.userId, a.store);
    if (member === 'unreadable') { res.status(503).json({ error: 'STORE_UNREADABLE' }); return false; }
    if (!member || run.member_id !== member) return true;
  }
  const refused = decision as Extract<typeof decision, { allowed: false }>;
  res.status(409).json({ error: EXTENSION_UPGRADE_REQUIRED, reason: refused.reason, minimumVersion: refused.minimumVersion });
  return false;
}

const memberUrn = (id: string) => `urn:li:fsd_profile:${id}`;

/**
 * Round 30 / P0-1 (closes K18): /bind and /pages stop under the legal switch, server-side. Checked AFTER the extension
 * signature (an unsigned caller still gets the middleware's 401 and learns nothing) and BEFORE anything is read,
 * bound or ingested. Fail closed: any value but the exact 'true', or an unreadable switch, refuses. The body is the
 * one fixed legal-stop body - no run, binding or member state.
 */
function legalStop(res: NextApiResponse, deps: SalesNavExtensionDeps): boolean {
  let cleared = false;
  try { cleared = (deps.legalCleared ?? salesNavLegalCleared)('extension') === true; } catch { cleared = false; }
  if (cleared) return false;
  res.status(403).json({ ...SALESNAV_LEGAL_STOP_BODY });
  return true;
}

/** SN B1: the ONE fixed /bind role refusal (like the legal-stop body: no member, binding or role state). */
export const SALESNAV_BIND_ROLE_REFUSED_BODY = Object.freeze({
  error: 'BIND_NOT_PERMITTED', reason: 'company_admin_or_invitation_required',
} as const);

const defaultCompanyRole = async (userId: string, organizationId: string): Promise<string | null> =>
  (await getUserRole(userId, organizationId)).role;

/**
 * SN B1 (owner brief 2026-12-08: ONLY the Company Admin initiates adding a Sales Navigator account): the session user
 * may bind only as a COMPANY_ADMIN of the session company, or with a live account invitation for themselves there.
 * Runs after the signature and the legal stop, BEFORE anything is read or bound. Fail closed: a lookup that throws or
 * answers no role is a refusal (fixed 403). The role comes only from the server (never from the request).
 * SN B3: the invitation is the session user's OPEN extension invitation in the session company (080); its id is returned
 * so /bind can REDEEM it. A Company Admin never reads or redeems an invitation (the ordinary bind path).
 * G F1(b): a non-admin with NO open invitation who is ALREADY bound (extension transport, this company) to exactly the
 * attested member is answered bound (idempotent re-bind): a retry after a lost redeem that DID commit (which consumed
 * the invitation) must not be refused forever. Nothing is written on that path. Anything else -> the fixed refusal.
 */
async function bindRoleGate(
  a: NonNullable<Awaited<ReturnType<typeof authed>>>, req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps,
): Promise<{ admin: true } | { invitationId: string } | { alreadyBound: true } | null> {
  try {
    const role = normalizeRole(await (deps.companyRole ?? defaultCompanyRole)(a.s.userId, a.ctx.organizationId));
    if (role === Role.COMPANY_ADMIN) return { admin: true };
    const inv = deps.accountInvitation
      ? await deps.accountInvitation(a.ctx)
      : await openExtensionInvitation(a.ctx.organizationId, a.s.userId, { table: deps.store?.table });
    if (typeof inv === 'string' && inv !== 'unreadable') return { invitationId: inv };
    if (inv === null) {
      const member = canonicalMemberId(body(req).memberId);
      if (member && (await boundMember(a.ctx.organizationId, a.s.userId, 'extension', a.store)) === member) return { alreadyBound: true };
    }
  } catch {
    // fail closed below
  }
  res.status(403).json({ ...SALESNAV_BIND_ROLE_REFUSED_BODY });
  return null;
}

/** SN B3: redeem answers that are about the INVITATION's state -> the one fixed role refusal (nothing about it leaks). */
const REDEEM_NOT_PERMITTED = new Set([
  'invitee_not_member', 'invitation_not_found', 'invitation_redeemed', 'invitation_revoked', 'invitation_expired',
  'transport_not_invited', 'invitation_not_open',
]);

/**
 * SN B3: an invited ordinary member binds by REDEEMING the invitation (the 080 redeem function, called ONLY from
 * backend/services/salesNav/accountInvitations.ts: the CAS,
 * the 073 owner claim and the binding in ONE transaction). The member is the extension's ATTESTED member (this signed
 * request), canonicalised; user and company are the session's. C7 is kept: a server-login binding of this user naming
 * ANOTHER member refuses first (the RPC only checks the extension transport).
 * G F1(a) / F3: a LOST answer, or an answered but blank / unrecognised one (it may have committed), is answered with a
 * NON-2xx that claims nothing: 503 BIND_OUTCOME_UNKNOWN, bound 'unknown' (the extension caches the member only on a 2xx;
 * a retry is safe: F1(b) answers an already-bound member, an open invitation is redeemed, nothing else binds).
 * G F5: the redeem writes salesnav_member_bindings, so it runs ONLY while that is the ACTIVE extension binding store.
 */
async function redeemInvitedBind(
  a: NonNullable<Awaited<ReturnType<typeof authed>>>, req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps, invitationId: string,
) {
  if ((deps.binding ?? activeExtensionBinding).path !== 'salesnav_member_bindings') {
    console.warn('[salesnav] invited redeem refused: the active extension binding store is not salesnav_member_bindings');
    return res.status(503).json({ error: 'STORE_UNREADABLE' });
  }
  const member = canonicalMemberId(body(req).memberId);
  if (!member) return res.status(422).json({ error: 'MEMBER_UNRESOLVED' });
  const srv = await boundMember(a.ctx.organizationId, a.s.userId, 'rpa', a.store);
  if (srv === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  if (srv && srv !== member) return res.status(409).json({ error: 'ACCOUNT_BINDING_CONFLICT' });
  const out = await redeemExtensionInvitation(invitationId, a.s.userId, a.ctx.organizationId, member, { rpc: deps.rpc });
  if (out.kind === 'lost' || out.kind === 'unknown') return res.status(503).json({ error: 'BIND_OUTCOME_UNKNOWN', bound: 'unknown' });
  if (out.kind !== 'answered') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  if (out.code === 'redeemed') return res.status(200).json({ bound: true });
  if (REDEEM_NOT_PERMITTED.has(out.code)) return res.status(403).json({ ...SALESNAV_BIND_ROLE_REFUSED_BODY });
  if (out.code === 'member_owned_by_another_company') return res.status(409).json({ error: 'MEMBER_OWNED_BY_ANOTHER_COMPANY' });
  if (out.code === 'account_binding_conflict') return res.status(409).json({ error: 'ACCOUNT_BINDING_CONFLICT' });
  // the contract's no-write refusals (080: store_conflict = nothing written, safe to retry; invalid_arguments)
  if (out.code === 'store_conflict' || out.code === 'invalid_arguments') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  // G F3: a code outside the contract is not a known refusal - it may have committed
  return res.status(503).json({ error: 'BIND_OUTCOME_UNKNOWN', bound: 'unknown' });
}

// -- POST /bind ---------------------------------------------------------------------------------------------------
export async function bindHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  const a = await authed(req, res, deps);
  if (!a) return;
  if (legalStop(res, deps)) return;
  const gate = await bindRoleGate(a, req, res, deps);
  if (!gate) return;
  if ('alreadyBound' in gate) return res.status(200).json({ bound: true });
  // SN P2-B3 (CT decision E): adding an account needs the company's accepted SN agreement - the route gate's own
  // decision, before any write / redeem. The idempotent already-bound answer above writes nothing and is unchanged.
  // A member cannot accept it (403 BIND_AGREEMENT_REQUIRED: ask the Company Admin); the admin can (409).
  const agreement = await salesNavAgreementOutcome(a.ctx.organizationId, deps.agreement);
  if (agreement === 'unreadable') return res.status(503).json({ error: 'AGREEMENT_UNREADABLE' });
  if (agreement === 'unavailable') return res.status(409).json({ error: 'AGREEMENT_UNAVAILABLE' });
  if (agreement === 'required') {
    return 'invitationId' in gate ? res.status(403).json({ error: 'BIND_AGREEMENT_REQUIRED' }) : res.status(409).json({ error: 'AGREEMENT_REQUIRED' });
  }
  if ('invitationId' in gate) return redeemInvitedBind(a, req, res, deps, gate.invitationId);
  const out = await (deps.binding ?? activeExtensionBinding).bind(a.ctx, body(req).memberId, a.store);
  // `in`, not a boolean test: tsconfig.json:11 is "strict": false (repo-wide), so a boolean-literal discriminant does NOT narrow a union here - do not 'simplify' back
  if (!('reason' in out)) return res.status(200).json({ bound: true });
  switch (out.reason) {
    case 'member_unresolved': return res.status(422).json({ error: 'MEMBER_UNRESOLVED' });
    case 'member_owned_by_another_company': return res.status(409).json({ error: 'MEMBER_OWNED_BY_ANOTHER_COMPANY' });
    case 'account_binding_conflict': return res.status(409).json({ error: 'ACCOUNT_BINDING_CONFLICT' });
    case 'no_user': return res.status(401).json({ error: 'NO_USER' });
    default: return res.status(503).json({ error: 'STORE_UNREADABLE' });
  }
}

// -- POST /runs/open ----------------------------------------------------------------------------------------------
export async function openRunHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  const a = await authed(req, res, deps);
  if (!a) return;
  const member = await a.store.memberFor!(a.ctx.organizationId, a.s.userId, 'extension');
  if (member === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  if (!member) return res.status(200).json({ run: null });
  const run = await findOpenRun(a.ctx.organizationId, member, a.store);
  if (run === 'unreadable') return res.status(503).json({ error: 'STORE_UNREADABLE' });
  if (!run) return res.status(200).json({ run: null });
  const view = toRunStatusView(run, a.now);
  return res.status(200).json({
    runId: run.id, transport: run.transport, urlKind: run.url_kind,
    // 7c / a9: the list pin - every pageUrl of the run must canonicalise to this
    canonicalUrl: run.canonical_url,
    status: view.status, code: view.code, nextPageIndex: run.next_page_index,
  });
}

// -- POST /status -------------------------------------------------------------------------------------------------
export async function statusHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  const a = await authed(req, res, deps);
  if (!a) return;
  const gate = await (deps.gate ?? salesNavRouteGate)(a.ctx, 'extension');
  const member = await a.store.memberFor!(a.ctx.organizationId, a.s.userId, 'extension');
  // Package G (20270316000050): the allowance comes from the database's own computation (salesnav_allowance_status).
  // FIELD NAMES UNCHANGED (the RC6.1 popup reads them); meanings: cap = THIS account's daily allowance (0 when not
  // eligible / suspended; was the fixed 150), member_remaining_today = cap - today's count, company_cap = the company's
  // AGGREGATE allowance (sum of eligible allocations, capped by the entitlement; was the 300/600 ceiling),
  // company_remaining_today = company_cap - the company's count, remaining_today = the STRICTEST. Unreadable -> every
  // allowance figure null (never a default, never a full cap). ADDITIVE: allowance_refusal only when the database says
  // why the account gets 0 (not_eligible | eligibility_expired | account_suspended | company_suspended | not_owner).
  let cap: number | null = null;
  let memberRemaining: number | null = null;
  let companyRemaining: number | null = null;
  let companyCap: number | null = null;
  let allowanceRefusal: string | null = null;
  let run: ReturnType<typeof toRunStatusView> | null = null;
  // G delta3 R-1: a FAILED run read is not "no run". run stays null, and the ADDITIVE run_unreadable: true says so;
  // the key is OMITTED on success, so a successful payload is exactly today's (old extensions ignore the key).
  let runUnreadable = false;
  if (typeof member === 'string') {
    // Owner brief §7: the SAME seat / agreement currency check the run gate applies, BEFORE any figure is shown - a
    // lapsed Company Admin attestation shows 0 + 'attestation_agreement_lapsed', an unanswerable check shows null.
    const allowance = await allowanceForDisplay(a.ctx.organizationId, member, a.store, { subscription: deps.subscription });
    if (allowance !== 'unreadable') {
      cap = allowance.memberAllowance;
      memberRemaining = Math.max(0, allowance.memberAllowance - allowance.memberConsumed);
      companyCap = allowance.companyAllowance;
      companyRemaining = Math.max(0, allowance.companyAllowance - allowance.companyConsumed);
      allowanceRefusal = allowance.refusal;
    }
    const open = await findOpenRun(a.ctx.organizationId, member, a.store);
    if (open === 'unreadable') runUnreadable = true;
    else if (open) run = toRunStatusView(open, a.now);
    // G delta2: no OPEN run (a confirmed null, never a failed read - that could hide an open run) -> the member's most
    // recent run CLOSED within 24 h, in the same view, so a server close (refused/quota_unreadable) is shown. A failed
    // read of it is run: null + run_unreadable: true, like a failed open-run read: no run is invented.
    else {
      const closed = await findRecentlyClosedRun(a.ctx.organizationId, member, a.store);
      if (closed === 'unreadable') runUnreadable = true;
      else if (closed) run = toRunStatusView(closed, a.now);
    }
  }
  // the STRICTEST limit is what can be read; either count unreadable -> null (never the other figure, never a full cap)
  const remaining = memberRemaining === null || companyRemaining === null ? null : Math.min(memberRemaining, companyRemaining);
  return res.status(200).json({
    enabled: gate.allowed, gateReason: gate.reason,
    bound: member === 'unreadable' ? null : member !== null,
    remaining_today: remaining, cap, run,
    member_remaining_today: memberRemaining, company_remaining_today: companyRemaining, company_cap: companyCap,
    ...(runUnreadable ? { run_unreadable: true } : {}),
    ...(allowanceRefusal ? { allowance_refusal: allowanceRefusal } : {}),
  });
}

// -- POST /runs/:id/next - the SHARED loop decision (loop.ts), signed for the extension ---------------------------
const loopDeps = (deps: SalesNavExtensionDeps, store: SalesNavStoreDeps) =>
  ({ store, gate: deps.gate, governance: deps.governance, legalCleared: deps.legalCleared, screen: deps.screen, ingest: deps.ingest, now: deps.now });
const refuse = (res: NextApiResponse, r: LoopRefusal) => res.status(r.http).json({ error: r.error, ...(r.extra ?? {}) });
/**
 * The presented lease: the owner derived from the verified session AND the body's leaseInstance (S4-5), and the body's
 * generation (shape-checked by the loop). No / a malformed instance -> owner null -> LEASE_REQUIRED on a lease-managed run.
 */
const leaseOf = (s: ExtSession, b: Record<string, unknown>) => ({
  owner: b.leaseInstance === undefined ? null : extensionLeaseOwner(s, b.leaseInstance), generation: b.leaseGeneration,
});

/**
 * Round 4 (Agent A, owner rule; EXTENSION-LEASE-PROTOCOL.md section 12): no page of a LEASE-MANAGED run is reserved (the
 * reservation precedes the extension's navigation - its first provider operation) unless THIS /next carries positive
 * evidence of the signed-in LinkedIn member (providerAuthEvidence.evaluateExtensionProviderEvidence). A heartbeat, the
 * /bind attestation, an earlier /next or the availability read never count - none of them is consulted here.
 *
 * Review R-7: this is decideNextPage's providerEvidence hook, evaluated on the loop's OWN read of the run immediately
 * before a NEW reservation (after the lease renew, the member / governance closes and the resubmit answer), so a page
 * recorded concurrently can never turn "resubmit, no evidence needed" into "new page reserved without evidence".
 *   evidence ok         -> null (the loop reserves, fenced by the lease as before)
 *   anything else       -> the run PAUSES auth_expired/logged_out through the shared reportPause - fenced by the
 *                          presented lease, pageDisposition not_attempted - and the answer is { command: 'paused',
 *                          status: 'auth_expired', code: 'logged_out', reason }. Nothing is reserved, no cap is spent.
 * (A positively attested OTHER member never reaches the hook: the loop closed the run refused/member_mismatch first.)
 */
function providerEvidenceHook(a: NonNullable<Awaited<ReturnType<typeof authed>>>, deps: SalesNavExtensionDeps, b: Record<string, unknown>) {
  return async (run: { id: string; member_id: string }): Promise<NextDecision | null> => {
    let required = true;
    try { required = deps.attestationRequired ?? extensionAttestationRequired(); } catch { required = true; }
    const verdict = evaluateExtensionProviderEvidence({ attestedMemberId: b.attestedMemberId, attestation: b.attestation }, run.member_id, { required });
    if (verdict.ok === true) return null;
    const reason = (verdict as Extract<typeof verdict, { ok: false }>).reason;
    const r = await reportPause(a.ctx, run.id, {
      route: 'extension', status: 'auth_expired', code: 'logged_out', lease: leaseOf(a.s, b), pageDisposition: 'not_attempted',
    }, loopDeps(deps, a.store));
    if (r.kind === 'refusal') return r as LoopRefusal;
    // the run left 'running' meanwhile: nothing is reserved (the same 409 as /pause on a closed run)
    if (r.kind === 'already_closed') return { kind: 'refusal', http: 409, error: 'RUN_NOT_OPEN' };
    return { kind: 'paused', status: 'auth_expired', code: 'logged_out', reason };
  };
}

export async function nextHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  const a = await authed(req, res, deps);
  if (!a) return;
  // fifth review F4: ownership FIRST - the version refusal must never tell a non-owner a lease-managed run exists
  if (!(await legacyRunOwnedBySession(a, req, res, deps))) return;
  if (!(await versionAllowsLeaseManaged(a, req, res, deps, false))) return;
  const b = body(req);
  // Round 4 / R-7: no NEW page of a lease-managed run is reserved without this request's provider evidence - checked
  // by the loop on its own read, immediately before the reservation
  const d = await decideNextPage(a.ctx, runIdOf(req), {
    route: 'extension', attestedMemberId: b.attestedMemberId, lease: leaseOf(a.s, b),
    providerEvidence: providerEvidenceHook(a, deps, b),
  }, loopDeps(deps, a.store));
  if (d.kind === 'refusal') return refuse(res, d as LoopRefusal);
  if (d.kind === 'paused') {
    const p = d as Extract<NextDecision, { kind: 'paused' }>;
    return res.status(200).json({ command: 'paused', status: p.status, code: p.code, ...(p.resumesAt ? { resumesAt: p.resumesAt } : {}), ...(p.reason ? { reason: p.reason } : {}) });
  }
  if (d.kind === 'stop') {
    const st = d as Extract<NextDecision, { kind: 'stop' }>;
    return res.status(200).json({ command: 'stop', status: st.status, code: st.code });
  }
  if (d.kind === 'resubmit') {
    // R3-2 (W2): the page is already reserved by this live holder - re-POST its outcome to /pages, never re-read
    return res.status(200).json({ command: 'resubmit', pageIndex: (d as Extract<NextDecision, { kind: 'resubmit' }>).pageIndex });
  }
  const r = d as Extract<NextDecision, { kind: 'read' }>;
  const secret = (deps.secretFor ?? defaultSecret)(a.s);
  if (!secret) return res.status(503).json({ error: 'SIGNING_UNAVAILABLE' });
  const envelope: SalesNavNextEnvelope = {
    run_id: r.runId, page_index: r.pageIndex, page_url: r.pageUrl, position: r.position,
    max_leads: r.maxLeads, member: memberUrn(r.memberId),
    expires_at: new Date(a.now.getTime() + SALESNAV_NEXT_TTL_SECONDS * 1000).toISOString(),
  };
  return res.status(200).json({
    command: 'read', pageIndex: r.pageIndex, pageUrl: r.pageUrl, position: r.position, maxLeads: r.maxLeads,
    envelope, envelope_signature: signNextEnvelope(envelope, secret),
  });
}

// -- POST /runs/:id/pages - the SHARED submitPage (loop.ts) -----------------------------------------------------------
export async function pagesHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  const a = await authed(req, res, deps);
  if (!a) return;
  if (legalStop(res, deps)) return;
  // fifth review F4: ownership FIRST - the version refusal must never tell a non-owner a lease-managed run exists
  if (!(await legacyRunOwnedBySession(a, req, res, deps))) return;
  if (!(await versionAllowsLeaseManaged(a, req, res, deps, false))) return;
  const b = body(req);
  const out = await submitPage(a.ctx, runIdOf(req), {
    route: 'extension', pageIndex: b.pageIndex, finalUrl: b.finalUrl, outcome: b.outcome, unknownCode: b.unknownCode,
    hasNextPage: b.hasNextPage, listTotal: b.listTotal, leads: b.leads, readerVersion: b.reader_version,
    attestedMemberId: b.attestedMemberId, lease: leaseOf(a.s, b),
  }, loopDeps(deps, a.store));
  if (out.kind === 'refusal') return refuse(res, out as LoopRefusal);
  const ok = out as Extract<SubmitResult, { kind: 'ok' }>;
  return res.status(ok.http).json(ok.body);
}

// -- POST /runs/:id/pause, /close - the SHARED reportPause / reportClose (one allowlist for every route) --------------
async function report(res: NextApiResponse, r: ReportResult, okBody: Record<string, unknown>) {
  if (r.kind === 'refusal') return refuse(res, r as LoopRefusal);
  if (r.kind === 'already_closed') return res.status(409).json({ error: 'RUN_NOT_OPEN' });
  // W3: say which disposition the server APPLIED ('not_attempted' only when the reservation was released as such)
  const disposition = (r as { pageDisposition?: string }).pageDisposition;
  return res.status(200).json({ ...okBody, ...(disposition ? { pageDisposition: disposition } : {}) });
}

export async function pauseHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  // Review S-1: stopping/closing reports an outcome; accepted for the session's own run without an active membership.
  const a = await authed(req, res, deps, 'report-outcome');
  if (!a) return;
  if (!(await reportOnlyOwnsRun(a, req, res, deps))) return;
  if (!(await legacyRunOwnedBySession(a, req, res, deps))) return;
  const b = body(req);
  return report(res, await reportPause(a.ctx, runIdOf(req), {
    route: 'extension', status: b.status, code: b.code, lease: leaseOf(a.s, b), pageDisposition: b.pageDisposition,
  }, loopDeps(deps, a.store)), { paused: true });
}

export async function closeHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  // Review S-1: stopping/closing reports an outcome; accepted for the session's own run without an active membership.
  const a = await authed(req, res, deps, 'report-outcome');
  if (!a) return;
  if (!(await reportOnlyOwnsRun(a, req, res, deps))) return;
  if (!(await legacyRunOwnedBySession(a, req, res, deps))) return;
  const b = body(req);
  return report(res, await reportClose(a.ctx, runIdOf(req),
    { route: 'extension', status: b.status, code: b.code, retryAfterAt: b.retryAfterAt, lease: leaseOf(a.s, b), pageDisposition: b.pageDisposition },
    loopDeps(deps, a.store)), { closed: true });
}

// -- POST /runs/:id/cancel (extension half) -----------------------------------------------------------------------
export async function cancelRunExtensionHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  // Review S-1: cancelling stops work; accepted for the session's own run without an active membership.
  const a = await authed(req, res, deps, 'report-outcome');
  if (!a) return;
  if (!(await reportOnlyOwnsRun(a, req, res, deps))) return;
  return cancelRunCore(a.ctx.organizationId, a.s.userId, runIdOf(req), res, a.store);
}

// -- POST /runs/:id/lease - the extension's side of THE run lease (runLease.ts) ----------------------------------------
const LEASE_OK = new Set(['claimed', 'already_held', 'renewed', 'released']);
function leaseAnswer(res: NextApiResponse, r: LeaseAnswer) {
  if (r.outcome === 'store_unreadable') return res.status(503).json({ error: 'LEASE_UNREADABLE' });
  if (r.outcome === 'run_not_found') return res.status(404).json({ error: 'RUN_NOT_FOUND' });
  const ok = LEASE_OK.has(r.outcome);
  return res.status(ok ? 200 : 409).json({
    ...(ok ? {} : { error: 'LEASE_REFUSED' }), outcome: r.outcome,
    // the generation is returned ONLY to the holder it was issued to (a refusal never hands one out)
    ...(ok && r.outcome !== 'released' ? { leaseGeneration: r.generation, leaseExpiresAt: r.expiresAt } : {}),
  });
}

export async function leaseHandler(req: NextApiRequest, res: NextApiResponse, deps: SalesNavExtensionDeps = {}) {
  const action = body(req).action;
  // releasing STOPS work: accepted for the session's own run without an active membership (like pause / close)
  const a = await authed(req, res, deps, action === 'release' ? 'report-outcome' : 'required');
  if (!a) return;
  const runId = runIdOf(req);
  if (!runId) return res.status(400).json({ error: 'RUN_ID_REQUIRED' });
  // S4-5: the claimant's instance id is REQUIRED - the owner is the session AND the instance (never the session alone)
  const instance = body(req).leaseInstance;
  if (!isLeaseInstance(instance)) return res.status(400).json({ error: 'LEASE_INSTANCE_REQUIRED' });
  const owner = extensionLeaseOwner(a.s, instance) as string;
  const gen = body(req).leaseGeneration;
  if (action !== 'claim' && action !== 'renew' && action !== 'release') return res.status(400).json({ error: 'LEASE_ACTION_INVALID' });
  // taking or keeping a lease is CONTINUING work: stopped by the legal switch like /bind and /pages - before any read
  if (action !== 'release' && legalStop(res, deps)) return;
  // a lease is the lease-managed protocol itself: claim / renew need the minimum build (release only stops work)
  if (action !== 'release' && !(await versionAllowsLeaseManaged(a, req, res, deps, true))) return;
  // S4-3: claim, renew AND release - only for a session whose user has bound the run's own member
  const owns = await sessionMemberOwnsRun(a, runId, res, deps);
  if (!owns) return;
  if (action === 'release') {
    if (!(await reportOnlyOwnsRun(a, req, res, deps))) return;
    if (typeof gen !== 'number') return res.status(400).json({ error: 'LEASE_GENERATION_REQUIRED' });
    return leaseAnswer(res, await releaseRunLease(a.ctx, runId, { owner, generation: gen }, a.store));
  }
  // Fifth review finding 1 (B): taking or keeping a lease is CONTINUING work - the route gate AND TPIG, before the
  // lease write. Closed -> 403 (no lease, no write); unreadable -> 503 (no write). Release is never governed.
  // G C-1: the account gate evaluates the RUN's member (its ownership by this user + its own eligibility)
  const gov = await evaluateExecutionGovernance({ ...a.ctx, runMemberId: owns.runMemberId } as SalesNavCallerContext, 'extension', {
    gate: deps.gate, governance: deps.governance, store: a.store, binding: deps.binding,
  });
  if (gov.decision === 'unreadable') return res.status(503).json({ error: 'GOVERNANCE_UNREADABLE', reason: gov.reason });
  if (gov.decision !== 'open') return res.status(403).json({ error: 'GATE_CLOSED', reason: gov.reason });
  if (action === 'claim') return leaseAnswer(res, await claimRunLease(a.ctx, runId, { engine: 'extension', owner }, a.store));
  if (typeof gen !== 'number') return res.status(400).json({ error: 'LEASE_GENERATION_REQUIRED' });
  return leaseAnswer(res, await renewRunLease(a.ctx, runId, { owner, generation: gen }, a.store));
}
