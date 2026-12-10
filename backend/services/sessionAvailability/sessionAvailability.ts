/**
 * SESSION AVAILABILITY - the ONE availability read the Control Tower consumes (Agent D, 2026-11-29;
 * docs/automation-control-plane/contracts/SESSION-AVAILABILITY.md section 4; register interface item 2).
 *
 * Every field is SEPARATE and none is inferred from another:
 *   connectivity      from the heartbeat's last_seen only (extension) / the worker port (Playwright);
 *   capability        the product the SIGNED token was redeemed for (the heartbeat row records it); version unknown
 *                     (no column - 20270315000050 stays unused);
 *   membership        re-checked AT READ TIME with THE extension membership rule (active role row AND active company):
 *                     a heartbeat written before a removal / suspension never keeps a session available;
 *   providerIdentity  THE binding port (memberBinding.ts) - the member the session's user bound - never the heartbeat;
 *   providerAuth      'unknown' unless a run of the member PROVED it (an accepted page read, or an auth_expired report);
 *                     the heartbeat is NEVER provider authentication. It is reported, never a gate: the engine itself
 *                     detects the login wall and pauses the run resumably (auth_expired), and gating on an old
 *                     observation would block the very resume that follows the customer signing in again;
 *   eligibility       DERIVED here, never stored.
 *
 * The extension engine is eligible for (organization, member, mode) only when ONE heartbeat session is, in this order:
 *   its user IS the run's user (P0-5: another Omnivyra user's browser never executes the run, even when bound to the
 *   same member; an unknown run user is 'run_user_unknown') -> online for the mode's window (stale / future /
 *   unparseable data never qualifies) -> product exactly 'salesnav' -> (unattended) its token expires more than 15 min
 *   from now, and the expiry is known -> its user is bound to exactly this member -> its membership is active now.
 * The Playwright entry composes Agent A's worker-availability reader (WorkerAvailabilityPort: same shape A codes to)
 * with the tenant session eligibility (rpaWorker/tenantSessionEligibility.ts) and the RPA login block.
 *
 * Gates (legal / TPIG / entitlement) are NOT evaluated here: B combines them. This read never writes, never throws,
 * and is tenant-scoped by the VERIFIED organizationId only. Availability is ADVISORY: the run lease stays authoritative
 * (an extension must still claim it, fenced).
 */
import type { ExtensionMembershipDecision } from '../extensionMembershipService';
import { activeExtensionBinding, type ExtensionMemberBindingPort } from '../salesNav/memberBinding';
import type { SalesNavStoreDeps } from '../salesNav/store';
import { SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED } from '../rpaWorker/rpaLoginBlock';
import { rpaTenantSessionEligibility } from '../rpaWorker/tenantSessionEligibility';
import { ownedDbTable } from '../../db/writeOwner';
import { readHeartbeatRows, type HeartbeatRow } from './heartbeatRows';
import {
  CLOCK_SKEW_TOLERANCE_SECONDS, INTERACTIVE_FRESH_SECONDS, PROVIDER_AUTH_OBSERVATION_SECONDS, STALE_SECONDS,
  UNATTENDED_MIN_TOKEN_REMAINING_SECONDS, freshSecondsFor, resolveAvailabilityMode, type AvailabilityMode,
} from './windows';

// -- ports ---------------------------------------------------------------------------------------------------------

/**
 * Agent A's worker availability reader (WORKER-DISPATCH.md 2.5: workerHealthRuntimeAvailability()). This is the SAME
 * shape A's port takes (the widened WorkerRuntimeAvailability): `true` only when a live, healthy, non-draining consumer
 * with free capacity published itself. Until A's module lands the default is WORKER_AVAILABILITY_NOT_WIRED (false).
 */
export interface WorkerAvailabilityPort {
  available(input?: { organizationId: string; provider: 'linkedin_sales_navigator' }): Promise<boolean | 'unreadable'>;
}
export const WORKER_AVAILABILITY_NOT_WIRED: WorkerAvailabilityPort = { available: async () => false };

/** Tenant Playwright session eligibility (structurally salesNavEngineSelection.TenantSessionEligibility). */
export interface TenantSessionPort {
  /** P0-5: `userId` is the run's user; the session must be that user's own (missing -> ineligible). */
  forMember(input: { organizationId: string; memberId: string; userId?: string | null }): Promise<
    | { readonly eligible: true; readonly sessionRef: string }
    | { readonly eligible: false; readonly reason: string }>;
}

export type MembershipCheck = (userId: string, organizationId: string) => Promise<ExtensionMembershipDecision>;

/** The latest observation a run of the member made about the provider login (never a heartbeat). */
export type ProviderAuthObservation = {
  readonly state: 'unknown' | 'observed_authenticated' | 'observed_logged_out';
  readonly observedAt: string | null;
  readonly source: 'page_accepted' | 'auth_expired_report' | null;
};
export type ProviderAuthReader = (organizationId: string, memberId: string) => Promise<ProviderAuthObservation>;

export interface SessionAvailabilityDeps {
  readonly table?: (n: string) => any;
  readonly now?: () => Date;
  readonly binding?: ExtensionMemberBindingPort;
  readonly store?: SalesNavStoreDeps;
  readonly membership?: MembershipCheck;
  readonly providerAuth?: ProviderAuthReader;
  readonly worker?: WorkerAvailabilityPort;
  readonly sessions?: TenantSessionPort;
  readonly rpaLoginDisabled?: boolean;
}

// -- result shapes (B's WORKFLOW-SUBMISSION.md section 7 shape, plus the fields the contract names) -----------------

export type Connectivity = 'online' | 'stale' | 'offline' | 'unknown' | 'unreadable';
export type ExtensionIneligibleReason =
  | 'presence_unreadable' | 'no_live_session' | 'not_fresh_for_mode' | 'product_not_salesnav'
  | 'token_expiring' | 'token_expiry_unknown' | 'binding_unreadable' | 'member_mismatch'
  | 'membership_revoked' | 'membership_unknown' | 'session_user_mismatch' | 'run_user_unknown';
export type RpaIneligibleReason =
  | 'rpa_login_disabled' | 'worker_unavailable' | 'worker_unreadable' | `session_${string}`;

export interface EngineAvailability {
  readonly engine: 'extension' | 'rpa';
  /** extension: the heartbeating user; rpa: null. */
  readonly userId: string | null;
  readonly connectivity: Connectivity;
  readonly lastSeenAt: string | null;
  readonly capability: { readonly product: 'salesnav' | 'other' | 'unknown'; readonly version: string | null };
  readonly membership: 'active' | 'revoked' | 'unknown' | 'not_checked' | 'not_applicable';
  readonly tokenExpiresAt: string | null;
  readonly providerIdentity: { readonly memberId: string | null; readonly matches: boolean | 'unreadable' };
  readonly providerAuth: ProviderAuthObservation;
  readonly eligibility: { readonly eligible: boolean; readonly reason: string };
}

export type ExtensionEligibility =
  | { readonly eligible: true; readonly userId: string; readonly session: EngineAvailability }
  | { readonly eligible: false; readonly reason: ExtensionIneligibleReason; readonly sessions: number };

// -- defaults -------------------------------------------------------------------------------------------------------

/** Lazy, so importing this module does not load the tenant guard (and its client) until a read needs it. */
const defaultMembership: MembershipCheck = async (userId, organizationId) => {
  const m = await import('../extensionMembershipService');
  return m.checkExtensionMembership(userId, organizationId, { explainPlatformAdmin: false });
};

const UNKNOWN_AUTH: ProviderAuthObservation = { state: 'unknown', observedAt: null, source: null };

/**
 * Default provider-auth reader: the member's most recent Sales Navigator run (tenant-scoped). Reported only; any read
 * problem is 'unknown' (it never gates).
 */
export function runProviderAuthReader(table: (n: string) => any = ownedDbTable, now: () => Date = () => new Date()): ProviderAuthReader {
  return async (organizationId, memberId) => {
    try {
      const { data, error } = await table('salesnav_extraction_runs')
        .select('status, pages_read, last_activity_at')
        .eq('organization_id', organizationId).eq('member_id', memberId)
        .order('last_activity_at', { ascending: false }).limit(1);
      if (error || !Array.isArray(data) || !data.length) return UNKNOWN_AUTH;
      const r = data[0] as { status?: unknown; pages_read?: unknown; last_activity_at?: unknown };
      const at = typeof r.last_activity_at === 'string' ? Date.parse(r.last_activity_at) : NaN;
      const t = now().getTime();
      if (!Number.isFinite(at) || at > t + CLOCK_SKEW_TOLERANCE_SECONDS * 1000 || t - at > PROVIDER_AUTH_OBSERVATION_SECONDS * 1000) return UNKNOWN_AUTH;
      const observedAt = new Date(at).toISOString();
      if (r.status === 'auth_expired') return { state: 'observed_logged_out', observedAt, source: 'auth_expired_report' };
      if (typeof r.pages_read === 'number' && r.pages_read > 0) return { state: 'observed_authenticated', observedAt, source: 'page_accepted' };
      return UNKNOWN_AUTH;
    } catch {
      return UNKNOWN_AUTH;
    }
  };
}

// -- the pure parts -------------------------------------------------------------------------------------------------

/** A-1: connectivity from last_seen alone. Future beyond the skew tolerance, or unparseable -> 'unknown'. */
export function connectivityOf(lastSeenAt: string | null, mode: AvailabilityMode, now: Date): { state: Connectivity; ageSeconds: number | null } {
  if (!lastSeenAt) return { state: 'unknown', ageSeconds: null };
  const seen = Date.parse(lastSeenAt);
  if (!Number.isFinite(seen)) return { state: 'unknown', ageSeconds: null };
  const ageMs = now.getTime() - seen;
  if (ageMs < -CLOCK_SKEW_TOLERANCE_SECONDS * 1000) return { state: 'unknown', ageSeconds: null };
  const age = Math.max(0, ageMs) / 1000;
  if (age <= freshSecondsFor(mode)) return { state: 'online', ageSeconds: age };
  if (age <= STALE_SECONDS) return { state: 'stale', ageSeconds: age };
  return { state: 'offline', ageSeconds: age };
}

/** D-Q4: unattended needs a KNOWN token expiry more than 15 min away. Interactive is not limited by it. */
export function tokenExpiryAllows(tokenExpiresAt: string | null, mode: AvailabilityMode, now: Date): true | 'token_expiring' | 'token_expiry_unknown' {
  if (mode === 'interactive') return true;
  if (!tokenExpiresAt) return 'token_expiry_unknown';
  const exp = Date.parse(tokenExpiresAt);
  if (!Number.isFinite(exp)) return 'token_expiry_unknown';
  return exp - now.getTime() > UNATTENDED_MIN_TOKEN_REMAINING_SECONDS * 1000 ? true : 'token_expiring';
}

/** Progress rank: when no session qualifies, the reason of the session that got FURTHEST is reported. */
const RANK: Record<ExtensionIneligibleReason, number> = {
  presence_unreadable: 99, no_live_session: 0, not_fresh_for_mode: 1, product_not_salesnav: 2,
  token_expiry_unknown: 3, token_expiring: 3, member_mismatch: 4, binding_unreadable: 5,
  membership_revoked: 6, membership_unknown: 6,
  // P0-5: another user's session ranks below every reason of the run user's OWN session (that one is actionable);
  // run_user_unknown is answered before any session is evaluated
  session_user_mismatch: 0.5, run_user_unknown: 98,
};
/**
 * QA I-2: every reason eligibilityFor can answer for the extension, at RUNTIME (RANK is a Record over the union, so a
 * new reason does not compile until it is ranked - and then it is in this list, which the customer-action test walks).
 */
export const EXTENSION_INELIGIBLE_REASONS = Object.freeze(Object.keys(RANK)) as readonly ExtensionIneligibleReason[];

// -- the read -------------------------------------------------------------------------------------------------------

interface Evaluated { readonly entry: EngineAvailability; readonly reason: ExtensionIneligibleReason | null }

async function evaluateExtensionSessions(
  input: { organizationId: string; memberId: string; userId: string | null; mode: AvailabilityMode }, deps: SessionAvailabilityDeps,
): Promise<{ evaluated: Evaluated[]; truncated: boolean } | 'unreadable'> {
  const now = (deps.now ?? (() => new Date()))();
  const table = deps.table ?? deps.store?.table ?? ownedDbTable;
  const since = new Date(now.getTime() - INTERACTIVE_FRESH_SECONDS * 1000).toISOString();
  // every product in the window: a non-salesnav session is REPORTED (capability 'other'), never eligible
  const page = await readHeartbeatRows({ organizationId: input.organizationId, sinceIso: since }, table);
  if (page === 'unreadable') return 'unreadable';
  const binding = deps.binding ?? activeExtensionBinding;
  const store: SalesNavStoreDeps = { ...(deps.store ?? {}), ...(deps.table ? { table: deps.table } : {}) };
  const membership = deps.membership ?? defaultMembership;
  let auth: ProviderAuthObservation | null = null;
  const providerAuth = async () => {
    if (auth) return auth;
    try { auth = await (deps.providerAuth ?? runProviderAuthReader(table, () => now))(input.organizationId, input.memberId); } catch { auth = UNKNOWN_AUTH; }
    return auth ?? UNKNOWN_AUTH;
  };

  const evaluated: Evaluated[] = [];
  for (const row of page.rows as HeartbeatRow[]) {
    const conn = connectivityOf(row.lastSeenAt, input.mode, now);
    const product: 'salesnav' | 'other' | 'unknown' = row.product === 'salesnav' ? 'salesnav' : row.product ? 'other' : 'unknown';
    const base = {
      engine: 'extension' as const, userId: row.userId, connectivity: conn.state, lastSeenAt: row.lastSeenAt,
      capability: { product, version: null }, tokenExpiresAt: row.tokenExpiresAt, providerAuth: UNKNOWN_AUTH,
    };
    const done = (reason: ExtensionIneligibleReason | null, extra: Partial<EngineAvailability>): Evaluated => ({
      reason,
      entry: {
        membership: 'not_checked', providerIdentity: { memberId: null, matches: false }, ...base, ...extra,
        eligibility: reason ? { eligible: false, reason } : { eligible: true, reason: 'extension_eligible' },
      } as EngineAvailability,
    });
    // P0-5: only the run user's OWN session is a candidate (no binding or membership of another user is read)
    if (!input.userId) { evaluated.push(done('run_user_unknown', {})); continue; }
    if (row.userId !== input.userId) { evaluated.push(done('session_user_mismatch', {})); continue; }
    if (conn.state !== 'online') { evaluated.push(done('not_fresh_for_mode', {})); continue; }
    if (product !== 'salesnav') { evaluated.push(done('product_not_salesnav', {})); continue; }
    const exp = tokenExpiryAllows(row.tokenExpiresAt, input.mode, now);
    if (exp !== true) { evaluated.push(done(exp, {})); continue; }
    let m: string | null | 'unreadable';
    try { m = await binding.memberFor(input.organizationId, row.userId, store); } catch { m = 'unreadable'; }
    if (m === 'unreadable') { evaluated.push(done('binding_unreadable', { providerIdentity: { memberId: null, matches: 'unreadable' } })); continue; }
    const identity = { memberId: m, matches: m === input.memberId };
    if (m !== input.memberId) { evaluated.push(done('member_mismatch', { providerIdentity: identity })); continue; }
    // membership + company status NOW (the heartbeat may predate a removal or a suspension)
    let d: ExtensionMembershipDecision | undefined;
    try { d = await membership(row.userId, input.organizationId); } catch { d = undefined; }
    const pa = await providerAuth();
    if (d && d.ok === true) { evaluated.push(done(null, { membership: 'active', providerIdentity: identity, providerAuth: pa })); continue; }
    const revoked = !!d && d.ok === false && (d as { outcome?: string }).outcome === 'denied';
    evaluated.push(done(revoked ? 'membership_revoked' : 'membership_unknown', {
      membership: revoked ? 'revoked' : 'unknown', providerIdentity: identity, providerAuth: pa,
    }));
  }
  return { evaluated, truncated: page.truncated };
}

/**
 * D -> B: the ONLY extension-engine input. Eligible = one heartbeat session that passes every check (header).
 * Never throws; an unreadable presence (or a truncated page with no eligible session) is 'presence_unreadable'.
 */
export async function eligibilityFor(
  input: { organizationId: string; memberId: string; userId?: string | null; mode: unknown }, deps: SessionAvailabilityDeps = {},
): Promise<ExtensionEligibility> {
  try {
    if (!input?.organizationId || !input.memberId) return { eligible: false, reason: 'presence_unreadable', sessions: 0 };
    // P0-5: the run's user is REQUIRED - never "any user bound to the member"
    const userId = typeof input.userId === 'string' && input.userId ? input.userId : null;
    if (!userId) return { eligible: false, reason: 'run_user_unknown', sessions: 0 };
    const mode = resolveAvailabilityMode(input.mode);
    const r = await evaluateExtensionSessions({ organizationId: input.organizationId, memberId: input.memberId, userId, mode }, deps);
    if (r === 'unreadable') return { eligible: false, reason: 'presence_unreadable', sessions: 0 };
    const ok = r.evaluated.find((e) => e.reason === null);
    if (ok) return { eligible: true, userId: ok.entry.userId as string, session: ok.entry };
    if (r.truncated) return { eligible: false, reason: 'presence_unreadable', sessions: r.evaluated.length };
    if (!r.evaluated.length) return { eligible: false, reason: 'no_live_session', sessions: 0 };
    const best = r.evaluated.reduce((a, b) => (RANK[b.reason as ExtensionIneligibleReason] > RANK[a.reason as ExtensionIneligibleReason] ? b : a));
    return { eligible: false, reason: best.reason as ExtensionIneligibleReason, sessions: r.evaluated.length };
  } catch {
    return { eligible: false, reason: 'presence_unreadable', sessions: 0 };
  }
}

/** The Playwright entry: A's worker reader + the tenant session for the member + the RPA login block. */
async function rpaAvailability(
  input: { organizationId: string; memberId: string; userId?: string | null }, deps: SessionAvailabilityDeps,
): Promise<EngineAvailability> {
  const base = {
    engine: 'rpa' as const, userId: null, lastSeenAt: null, membership: 'not_applicable' as const, tokenExpiresAt: null,
    providerAuth: UNKNOWN_AUTH,   // A/E prove it on a validated page read; never inferred from a worker heartbeat
  };
  let avail: boolean | 'unreadable';
  try { avail = await (deps.worker ?? WORKER_AVAILABILITY_NOT_WIRED).available({ organizationId: input.organizationId, provider: 'linkedin_sales_navigator' }); } catch { avail = 'unreadable'; }
  const connectivity: Connectivity = avail === true ? 'online' : avail === 'unreadable' ? 'unreadable' : 'offline';
  const capability = { product: (avail === true ? 'salesnav' : 'unknown') as 'salesnav' | 'unknown', version: null };
  const loginDisabled = deps.rpaLoginDisabled ?? SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED;
  let identity: EngineAvailability['providerIdentity'] = { memberId: null, matches: false };
  let sessionReason: string | null = null;
  if (!loginDisabled) {
    const sessions = deps.sessions ?? rpaTenantSessionEligibility({ table: deps.table ?? deps.store?.table, rpaLoginDisabled: deps.rpaLoginDisabled });
    let s: Awaited<ReturnType<TenantSessionPort['forMember']>>;
    try { s = await sessions.forMember({ organizationId: input.organizationId, memberId: input.memberId, userId: input.userId ?? null }); } catch { s = { eligible: false, reason: 'unreadable' }; }
    if (s && s.eligible === true) identity = { memberId: input.memberId, matches: true };
    else {
      sessionReason = `session_${s && 'reason' in s ? s.reason : 'unreadable'}`;
      identity = { memberId: null, matches: sessionReason === 'session_unreadable' ? 'unreadable' : false };
    }
  }
  const reason: RpaIneligibleReason | null = loginDisabled ? 'rpa_login_disabled'
    : avail === 'unreadable' ? 'worker_unreadable' : avail !== true ? 'worker_unavailable'
      : sessionReason ? (sessionReason as RpaIneligibleReason) : null;
  return {
    ...base, connectivity, capability, providerIdentity: identity,
    eligibility: reason ? { eligible: false, reason } : { eligible: true, reason: 'playwright_eligible' },
  };
}

/**
 * D -> B, the Playwright engine's eligibility (integration W1): THE same composition readSessionAvailability reports
 * for its one Playwright entry (A's worker reader + the tenant session + the RPA login block), as the single
 * eligibility answer engine selection consumes. It does NOT read extension heartbeats, so an unreadable heartbeat
 * store never decides the Playwright engine. Never throws.
 */
export async function playwrightEligibilityFor(
  input: { organizationId: string; memberId: string; userId?: string | null; mode?: unknown }, deps: SessionAvailabilityDeps = {},
): Promise<{ readonly eligible: true } | { readonly eligible: false; readonly reason: string }> {
  try {
    if (!input?.organizationId || !input.memberId) return { eligible: false, reason: 'session_unreadable' };
    const e = await rpaAvailability({ organizationId: input.organizationId, memberId: input.memberId, userId: input.userId ?? null }, deps);
    return e.eligibility.eligible ? { eligible: true } : { eligible: false, reason: e.eligibility.reason };
  } catch {
    return { eligible: false, reason: 'worker_unreadable' };
  }
}

/**
 * The full availability picture for (organization, member, mode): every extension heartbeat session of the company
 * in the interactive window (each with its own separate fields and eligibility) followed by the ONE Playwright entry.
 * 'unreadable' only when the heartbeat store cannot be read (a failed read is never "no session").
 */
export async function readSessionAvailability(
  input: { organizationId: string; memberId: string; userId?: string | null; mode?: unknown; policy?: { mode?: unknown } }, deps: SessionAvailabilityDeps = {},
): Promise<ReadonlyArray<EngineAvailability> | 'unreadable'> {
  try {
    if (!input?.organizationId || !input.memberId) return 'unreadable';
    const mode = resolveAvailabilityMode(input.mode ?? input.policy?.mode);
    const userId = typeof input.userId === 'string' && input.userId ? input.userId : null;
    const r = await evaluateExtensionSessions({ organizationId: input.organizationId, memberId: input.memberId, userId, mode }, deps);
    if (r === 'unreadable') return 'unreadable';
    const rpa = await rpaAvailability(input, deps);
    return [...r.evaluated.map((e) => e.entry), rpa];
  } catch {
    return 'unreadable';
  }
}
