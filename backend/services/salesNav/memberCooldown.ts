import { ownedDbTable } from '../../db/writeOwner';
import { canonicalMemberId } from './contract';

/**
 * C3 (SALESNAV-PLAYWRIGHT-READINESS 5 "Member-wide cool-down"): after LinkedIn signals a rate limit or a security
 * checkpoint on a member's Sales Navigator reading, NO new reading starts for that LinkedIn member - by any transport -
 * until the cool-down ends: submission, resume and worker dispatch all refuse (member_cooldown, with the end time).
 *
 * G-FLOW B-1 (review of cafeb12f4): the stop is recorded DURABLY, so a resume (which clears the run's status_code) or a
 * cancel (which overwrites it) cannot erase it. The record is an audit_events row written by the store at the moment
 * the run is paused 'checkpoint' or closed 'site_rate_limit' (recordMemberCooldownSignal) - no new table, no column:
 *   action 'salesnav_member.cooldown', resource ('salesnav_member', <member id>), company_id = the run's company (when
 *   a companies row), metadata { cause, until, organization_id }.
 * It is read by company_id + created_at (the existing (company_id, created_at) index; a member is owned by ONE company,
 * salesnav_member_owner, so company scope is member scope), newest first. The run registry rows that still carry the
 * stop are read too (the pre-signal path). The LATEST end wins.
 *
 *   rate_limited / site_rate_limit -> until the STATED retry_after_at (clamped to 7 days), else 24 h after the event
 *   auth_expired / checkpoint      -> 24 h after the event (the SAFE version: resume within 24 h is refused; the owner
 *                                     may later allow a resume once the user cleared the checkpoint)
 * Fail closed: any read error is 'unreadable' (callers refuse / release, never proceed). A signal WRITE error is
 * reported to the caller (the store logs it): the run row itself still carries the stop until it is resumed.
 */

export const RATE_LIMIT_UNSTATED_COOLDOWN_MS = 24 * 60 * 60_000;
export const CHECKPOINT_COOLDOWN_MS = 24 * 60 * 60_000;
/** A stated Retry-After is honoured up to this far ahead (a larger value is clamped, never ignored). */
export const MAX_STATED_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
/** The look-back: no signal older than the longest cool-down can still cool a member. */
const LOOKBACK_MS = MAX_STATED_COOLDOWN_MS;
const SCAN_LIMIT = 50;
export const MEMBER_COOLDOWN_ACTION = 'salesnav_member.cooldown';
/** G-FLOW E2: a signal whose end lies more than 24 h after the stop (a STATED long Retry-After) - read over 7 days. */
export const MEMBER_COOLDOWN_LONG_ACTION = 'salesnav_member.cooldown_long';
/** G-FLOW E2: the read window of an ordinary signal (every checkpoint / unstated rate limit ends within 24 h). */
const SHORT_LOOKBACK_MS = 24 * 60 * 60_000;
/** G-FLOW E2: the whole cool-down read is bounded; a slow read is 'unreadable' (fails closed). */
export const MEMBER_COOLDOWN_READ_TIMEOUT_MS = 3_000;

export type MemberCooldownCause = 'site_rate_limit' | 'checkpoint';
export type MemberCooldown =
  | { readonly cooling: false }
  | { readonly cooling: true; readonly until: string; readonly cause: MemberCooldownCause };

export interface MemberCooldownDeps {
  readonly table?: (name: string) => any;
  readonly now?: () => Date;
  /** The company whose durable signals are read (the run's / submitter's company). */
  readonly organizationId?: string | null;
  /** G-FLOW E2: the read bound (default MEMBER_COOLDOWN_READ_TIMEOUT_MS). */
  readonly timeoutMs?: number;
}

type RunSignal = { status?: unknown; status_code?: unknown; retry_after_at?: unknown; last_activity_at?: unknown };
export type StoredSignal = { metadata?: { cause?: unknown; until?: unknown } | null };

/** PURE: when the cool-down one run's stop signal imposes ends (ms), or null when the run carries no signal. */
export function cooldownEndOf(row: RunSignal): { endMs: number; cause: MemberCooldownCause } | null {
  const at = Date.parse(String(row.last_activity_at ?? ''));
  if (!Number.isFinite(at)) return null;
  if (row.status === 'rate_limited' && row.status_code === 'site_rate_limit') {
    const stated = Date.parse(String(row.retry_after_at ?? ''));
    if (Number.isFinite(stated) && stated > at) return { endMs: Math.min(stated, at + MAX_STATED_COOLDOWN_MS), cause: 'site_rate_limit' };
    return { endMs: at + RATE_LIMIT_UNSTATED_COOLDOWN_MS, cause: 'site_rate_limit' };
  }
  if (row.status === 'auth_expired' && row.status_code === 'checkpoint') return { endMs: at + CHECKPOINT_COOLDOWN_MS, cause: 'checkpoint' };
  return null;
}

/** PURE: the end a recorded signal states (its own `until`, already computed at the stop), or null. */
export function signalEndOf(s: StoredSignal): { endMs: number; cause: MemberCooldownCause } | null {
  const m = s?.metadata;
  const cause = m?.cause === 'checkpoint' || m?.cause === 'site_rate_limit' ? m.cause : null;
  const end = Date.parse(String(m?.until ?? ''));
  return cause && Number.isFinite(end) ? { endMs: end, cause } : null;
}

/** PURE: the member's cool-down from run rows and recorded signals at `nowMs` (the LATEST end wins). */
export function memberCooldownFrom(rows: readonly RunSignal[], nowMs: number, signals: readonly StoredSignal[] = []): MemberCooldown {
  let best: { endMs: number; cause: MemberCooldownCause } | null = null;
  for (const e of [...rows.map(cooldownEndOf), ...signals.map(signalEndOf)]) {
    if (e && e.endMs > nowMs && (!best || e.endMs > best.endMs)) best = e;
  }
  return best ? { cooling: true, until: new Date(best.endMs).toISOString(), cause: best.cause } : { cooling: false };
}

/** The end a stop imposes, computed at the stop (what the durable signal records). */
export function cooldownUntilFor(cause: MemberCooldownCause, atMs: number, retryAfterAt?: string | null): string {
  if (cause === 'site_rate_limit') {
    const stated = Date.parse(String(retryAfterAt ?? ''));
    if (Number.isFinite(stated) && stated > atMs) return new Date(Math.min(stated, atMs + MAX_STATED_COOLDOWN_MS)).toISOString();
    return new Date(atMs + RATE_LIMIT_UNSTATED_COOLDOWN_MS).toISOString();
  }
  return new Date(atMs + CHECKPOINT_COOLDOWN_MS).toISOString();
}

/**
 * G-SEC S2 (review of fe68a5f8b): the company_id an audit_events signal is keyed by. The org itself when it IS a
 * companies row; null ONLY when the companies read SUCCEEDED and found no row (an organization that is not a companies
 * row - rpaSessionStore.rpaAuditCompanyId, review2 S3-6: the FK would drop the row); 'unreadable' when the read FAILED -
 * never null on an error (a signal keyed null is invisible to the company_id read, and a read keyed null misses it).
 */
export async function resolveAuditCompany(org: string, table: (name: string) => any): Promise<string | null | 'unreadable'> {
  try {
    const { data, error } = await table('companies').select('id').eq('id', org).limit(1);
    if (error || !Array.isArray(data)) return 'unreadable';
    const row = data[0] as { id?: unknown } | undefined;
    return row && row.id === org ? org : null;
  } catch { return 'unreadable'; }
}

/**
 * B-1: record the stop durably (resume / cancel never touch it). Returns false when the write failed (the caller logs
 * it; the stop itself stands on the run row until a resume).
 */
export async function recordMemberCooldownSignal(
  input: { organizationId: string; memberId: string; cause: MemberCooldownCause; retryAfterAt?: string | null; runId?: string },
  deps: { table?: (name: string) => any; now?: () => Date } = {},
): Promise<boolean> {
  const member = canonicalMemberId(input.memberId);
  if (!member || !input.organizationId) return false;
  const table = deps.table ?? ownedDbTable;
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const until = cooldownUntilFor(input.cause, nowMs, input.retryAfterAt);
  try {
    const company = await resolveAuditCompany(input.organizationId, table);
    if (company === 'unreadable') return false;                       // S2: never written under a null key on an error
    const { error } = await table('audit_events').insert({
      company_id: company,
      actor_user_id: null, actor_type: 'system',
      action: Date.parse(until) - nowMs > SHORT_LOOKBACK_MS ? MEMBER_COOLDOWN_LONG_ACTION : MEMBER_COOLDOWN_ACTION,
      resource_type: 'salesnav_member', resource_id: member, severity: 'warning',
      metadata: {
        cause: input.cause, until,
        organization_id: input.organizationId, run_id: input.runId ?? null,
      },
    });
    return !error;
  } catch { return false; }
}

/**
 * The member's recorded signals in this company (G-FLOW E2: only the columns needed; action + resource_id + company_id
 * filtered in SQL; ordinary signals over the last 24 h, long stated ones over 7 days). 'unreadable' on any failure.
 */
export async function readCooldownSignals(
  organizationId: string, memberId: string, deps: { table?: (name: string) => any; now?: () => Date } = {},
): Promise<StoredSignal[] | 'unreadable'> {
  const member = canonicalMemberId(memberId);
  if (!member || !organizationId) return 'unreadable';
  const table = deps.table ?? ownedDbTable;
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  try {
    const company = await resolveAuditCompany(organizationId, table);
    if (company === 'unreadable') return 'unreadable';                // S2: a failed companies read is not "no signal"
    const read = async (action: string, lookbackMs: number) => {
      let q = table('audit_events').select('metadata');
      // G-SEC N2: the null-company bucket is shared by every non-companies org - the org is filtered IN SQL, before the limit
      q = company ? q.eq('company_id', company) : q.is('company_id', null).eq('metadata->>organization_id', organizationId);
      return q.eq('action', action).eq('resource_id', member).gte('created_at', new Date(nowMs - lookbackMs).toISOString())
        .order('created_at', { ascending: false }).limit(SCAN_LIMIT);
    };
    const out: StoredSignal[] = [];
    for (const [action, lookback] of [[MEMBER_COOLDOWN_ACTION, SHORT_LOOKBACK_MS], [MEMBER_COOLDOWN_LONG_ACTION, LOOKBACK_MS]] as const) {
      const s = await read(action, lookback);
      if (!s || s.error || !Array.isArray(s.data)) return 'unreadable';
      out.push(...(s.data as Array<StoredSignal & { metadata?: { organization_id?: unknown } }>)
        .filter((x) => company !== null || x?.metadata?.organization_id === organizationId));
    }
    return out;
  } catch {
    return 'unreadable';
  }
}

/** Is this LinkedIn member cooling down? 'unreadable' on any failure or when the read exceeds its bound (E2). */
export function memberCooldown(memberId: string, deps: MemberCooldownDeps = {}): Promise<MemberCooldown | 'unreadable'> {
  const timeoutMs = deps.timeoutMs ?? MEMBER_COOLDOWN_READ_TIMEOUT_MS;
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve('unreadable'), timeoutMs);
    if (typeof (t as any).unref === 'function') (t as any).unref();
    readMemberCooldown(memberId, deps).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve('unreadable'); });
  });
}

async function readMemberCooldown(memberId: string, deps: MemberCooldownDeps): Promise<MemberCooldown | 'unreadable'> {
  const member = canonicalMemberId(memberId);
  if (!member) return 'unreadable';
  const table = deps.table ?? ownedDbTable;
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  let rows: unknown;
  let signals: StoredSignal[] = [];
  try {
    const r = await table('salesnav_extraction_runs')
      .select('status, status_code, retry_after_at, last_activity_at')
      .eq('member_id', member)
      .in('status_code', ['site_rate_limit', 'checkpoint'])
      .gte('last_activity_at', new Date(nowMs - LOOKBACK_MS).toISOString())
      .order('last_activity_at', { ascending: false })
      .limit(SCAN_LIMIT);
    if (!r || r.error || !Array.isArray(r.data)) return 'unreadable';
    rows = r.data;
    if (deps.organizationId) {
      const s = await readCooldownSignals(deps.organizationId, member, { table, now: deps.now });
      if (s === 'unreadable') return 'unreadable';
      signals = s;
    }
  } catch {
    return 'unreadable';
  }
  return memberCooldownFrom(rows as RunSignal[], nowMs, signals);
}
