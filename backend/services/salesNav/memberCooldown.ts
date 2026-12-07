import { ownedDbTable } from '../../db/writeOwner';
import { canonicalMemberId } from './contract';

/**
 * C3 (SALESNAV-PLAYWRIGHT-READINESS 5 "Member-wide cool-down"): after LinkedIn signals a rate limit or a security
 * checkpoint on a member's Sales Navigator reading, NO new reading starts for that LinkedIn member - by any transport,
 * in any company - until the cool-down ends. Read from the run registry's EXISTING columns (salesnav_extraction_runs
 * 073: member_id, status, status_code, retry_after_at, last_activity_at); no migration.
 *
 *   a run closed rate_limited / site_rate_limit -> cool until its retry_after_at when the site STATED one (C2: an HTTP
 *        429 Retry-After), else for RATE_LIMIT_UNSTATED_COOLDOWN_MS after the event (a DOM rate notice states nothing)
 *   a run paused auth_expired / checkpoint      -> cool for CHECKPOINT_COOLDOWN_MS after the event
 * The event time is the run's last_activity_at (written by every close / pause). A run that a later resume moved on
 * (status_code cleared) no longer carries the signal.
 *
 * Fail closed: a read error is 'unreadable', never "not cooling" (the caller refuses or releases, it never proceeds).
 * Enforced by: the Control Plane submission (salesNavEngineSelection submitInner, before a run is created) and the
 * worker dispatch (salesNavDispatchLoop prepare, under the lease, before any reservation or browser launch).
 */

export const RATE_LIMIT_UNSTATED_COOLDOWN_MS = 24 * 60 * 60_000;
export const CHECKPOINT_COOLDOWN_MS = 24 * 60 * 60_000;
/** A stated Retry-After is honoured up to this far ahead (a larger value is clamped, never ignored). */
export const MAX_STATED_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
/** The look-back: no signal older than the longest cool-down can still cool a member. */
const LOOKBACK_MS = MAX_STATED_COOLDOWN_MS;
const SCAN_LIMIT = 50;

export type MemberCooldownCause = 'site_rate_limit' | 'checkpoint';
export type MemberCooldown =
  | { readonly cooling: false }
  | { readonly cooling: true; readonly until: string; readonly cause: MemberCooldownCause };

export interface MemberCooldownDeps {
  readonly table?: (name: string) => any;
  readonly now?: () => Date;
}

type RunSignal = { status?: unknown; status_code?: unknown; retry_after_at?: unknown; last_activity_at?: unknown };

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

/** PURE: the member's cool-down from its runs' signals at `nowMs` (the LATEST end wins). */
export function memberCooldownFrom(rows: readonly RunSignal[], nowMs: number): MemberCooldown {
  let best: { endMs: number; cause: MemberCooldownCause } | null = null;
  for (const r of rows) {
    const e = cooldownEndOf(r);
    if (e && e.endMs > nowMs && (!best || e.endMs > best.endMs)) best = e;
  }
  return best ? { cooling: true, until: new Date(best.endMs).toISOString(), cause: best.cause } : { cooling: false };
}

/** Is this LinkedIn member cooling down? Member-wide (every company, every transport). 'unreadable' on any failure. */
export async function memberCooldown(memberId: string, deps: MemberCooldownDeps = {}): Promise<MemberCooldown | 'unreadable'> {
  const member = canonicalMemberId(memberId);
  if (!member) return 'unreadable';
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  let r: { data?: unknown; error?: unknown } | null;
  try {
    r = await (deps.table ?? ownedDbTable)('salesnav_extraction_runs')
      .select('status, status_code, retry_after_at, last_activity_at')
      .eq('member_id', member)
      .in('status_code', ['site_rate_limit', 'checkpoint'])
      .gte('last_activity_at', new Date(nowMs - LOOKBACK_MS).toISOString())
      .order('last_activity_at', { ascending: false })
      .limit(SCAN_LIMIT);
  } catch {
    return 'unreadable';
  }
  if (!r || r.error || !Array.isArray(r.data)) return 'unreadable';
  return memberCooldownFrom(r.data as RunSignal[], nowMs);
}
