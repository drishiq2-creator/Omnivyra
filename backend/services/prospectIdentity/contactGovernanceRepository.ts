/**
 * LI-3C — read-only persistence for canonical contact governance.
 *
 * The pure evaluator (`mayContact`) must never touch a database, so something
 * has to load its input. This is that something, and nothing more: it reads
 * tenant-scoped governance records and returns them. It performs no writes, no
 * provider calls, no credit accounting, and contains no evaluation logic —
 * every decision rule lives in `contactGovernance.ts` and is not duplicated here.
 *
 * ─── TENANT SCOPING IS NOT OPTIONAL ───────────────────────────────────────
 * `organization_id` is required and is the FIRST predicate on every query. It
 * is never inferred from a person id, a target string or a channel, because
 * those are all values a caller could hold for the wrong tenant. There is no
 * global scope and no `__global__` sentinel — ADR D-1.
 *
 * ─── FAIL CLOSED ──────────────────────────────────────────────────────────
 * A read failure returns `{ ok: false }`, and the caller is expected to treat
 * that as suppressed. Path B's existing `loadSuppressionMatches` already takes
 * that position for the same reason: reading an unreadable suppression list as
 * "nobody is suppressed" would contact people who asked not to be.
 */

import { ownedDbTable } from '../../db/writeOwner';
import { normalizeEmail, normalizePhone } from '../identityResolutionService';
import { ALL_CHANNELS, governingChannels, governanceTargetsMatchOnChannel, phoneLikePatternOnChannel, type GovernanceChannel, type GovernanceRecord, type GovernanceType } from './contactGovernance';
import { sendAlert, AlertSeverity, AlertType } from '../../../lib/observability/alerts';

export interface GovernanceLookup {
  organizationId: string;
  /**
   * Canonical person, when the caller knows it. Path B does not currently carry
   * one — see the note in governanceService — so target matching is the
   * operative path today.
   */
  personId?: string | null;
  /** Raw recipient address or number; normalised here, never by the caller. */
  target?: string | null;
  channel: GovernanceChannel;
}

export interface GovernanceLoadResult {
  ok: boolean;
  records: GovernanceRecord[];
  /** Present when `ok` is false; the caller must fail closed. */
  error?: string;
}

/**
 * Normalise a recipient the same way the canonical spine does. Reuses the
 * existing normalisers rather than introducing a third spelling of "what is
 * this address, really" — the whole reason W1 exported them.
 */
export function normalizeGovernanceTarget(
  channel: GovernanceChannel,
  target?: string | null,
): string | null {
  if (typeof target !== 'string' || !target.trim()) return null;
  if (channel === 'email') return normalizeEmail(target);
  if (channel === 'phone' || channel === 'whatsapp') return normalizePhone(target);
  // An unknown or future channel: fall back to a conservative casefold rather
  // than guessing which normaliser applies.
  return target.trim().toLowerCase() || null;
}

const asRecord = (r: Record<string, unknown>): GovernanceRecord => ({
  id: String(r.id),
  organizationId: String(r.organization_id),
  personId: r.person_id === null || r.person_id === undefined ? null : String(r.person_id),
  targetNormalized: r.target_normalized === null || r.target_normalized === undefined ? null : String(r.target_normalized),
  channel: String(r.channel),
  governanceType: String(r.governance_type) as GovernanceType,
  effectiveFrom: String(r.effective_from),
  effectiveUntil: r.effective_until === null || r.effective_until === undefined ? null : String(r.effective_until),
  revokedAt: r.revoked_at === null || r.revoked_at === undefined ? null : String(r.revoked_at),
  // PG-001. NULL stays NULL rather than becoming the string "null": the
  // evaluator reads absence as "applies to every purpose", and a stringified
  // null would be an unrecognised value that happens to behave the same way by
  // luck. Preserving the distinction keeps the column auditable.
  purposeScope: r.purpose_scope === null || r.purpose_scope === undefined ? null : String(r.purpose_scope),
});

/**
 * Load the governance records that could apply to one recipient on one channel.
 *
 * The query deliberately does NOT filter by `effective_from` / `effective_until`
 * — temporal evaluation belongs to `mayContact`, which owns every rule. Pushing
 * it into SQL would split the decision across two places, which is how the two
 * legacy suppression stacks came to disagree with each other.
 *
 * Channel filtering IS applied, because it is a cheap equality that cannot
 * change a verdict: `mayContact` matches `channel IN (requested, '*')` and this
 * fetches exactly that set.
 */
/** C-A: rows requested per page (at or below production max_rows; the loop never relies on it). */
export const TENANT_GOVERNANCE_PAGE = 1000;
/**
 * C-A: a hard stop, so a server that ignores the keyset cannot loop forever.
 *
 * G-DNC A-1 - THE LIMIT, STATED. 1000 pages x up to 1000 rows: a tenant with
 * about 999,000 or more live governance records on the requested channels (the
 * final empty page counts as a page) can no longer be read, so every broadcast
 * and export for it FAILS CLOSED, permanently, until the limit is raised. That is
 * the safe direction, but it is an outage, so the trip raises the platform alert
 * (`lib/observability/alerts` `sendAlert`, code
 * `governance_read_page_limit_exceeded`) rather than failing silently.
 */
export const TENANT_GOVERNANCE_MAX_PAGES = 1000;

/** A-1: the page-limit trip is an outage for that tenant; tell an operator. Never blocks, never logs an address. */
function alertPageLimitExceeded(organizationId: string): void {
  try {
    void sendAlert(
      AlertType.CUSTOM,
      AlertSeverity.CRITICAL,
      'Contact governance read page limit exceeded',
      `loadTenantGovernanceRecords stopped after ${TENANT_GOVERNANCE_MAX_PAGES} pages; this tenant's WhatsApp broadcasts and exports fail closed until the limit is raised`,
      { code: 'governance_read_page_limit_exceeded', organizationId, maxPages: TENANT_GOVERNANCE_MAX_PAGES, pageSize: TENANT_GOVERNANCE_PAGE },
    ).catch(() => undefined);
  } catch { /* an alert must never break the read */ }
}

/**
 * W0-B — every non-revoked record for ONE tenant on the given channels.
 *
 * `loadGovernanceRecords` is anchored to a person or a target, which is right
 * for a single decision but would mean one query per row for a bulk egress
 * check. This reads the same rows with the same tenant and revocation filters,
 * unanchored, so a caller can evaluate many subjects in memory with the pure
 * `mayContact`. It adds no table and no column.
 *
 * `ALL_CHANNELS` is always included: a `'*'` record governs every channel.
 */
export async function loadTenantGovernanceRecords(
  organizationId: string,
  channels: readonly string[],
): Promise<GovernanceLoadResult> {
  if (!organizationId || !String(organizationId).trim()) {
    throw new Error('loadTenantGovernanceRecords: organizationId is required — governance is never read without a tenant');
  }
  // D7 F-6: each asked channel brings the channels that govern it (whatsapp <- phone), via governingChannels.
  const wanted = [...new Set([...channels.filter((c) => c && String(c).trim()).flatMap(governingChannels), ALL_CHANNELS])];
  if (wanted.length === 1) return { ok: true, records: [] };   // only the wildcard: no channel asked for

  // A THROW is a failure like any other, reported rather than propagated: the
  // caller's contract is to redact when this is not `ok`, and an exception
  // escaping here would turn an egress refusal into a crash.
  //
  // DNC S1 / C-A - PAGED. PostgREST answers at most `max_rows` rows (1000 in
  // production) whatever the query asks for, so one unbounded select silently
  // dropped every restriction past the cap - a truncated do-not-contact list
  // read as complete. The read now walks the tenant's records by id (keyset:
  // `id > last id seen`, ascending) and stops only on an EMPTY page, so a server
  // cap smaller than TENANT_GOVERNANCE_PAGE cannot end it early either.
  // FAIL CLOSED on: a page error or throw, a malformed page, a row at or before
  // the cursor or seen twice (the keyset was not honoured), and more than
  // TENANT_GOVERNANCE_MAX_PAGES pages. Partial results are never returned.
  const collected: GovernanceRecord[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (let page = 0; ; page += 1) {
    if (page >= TENANT_GOVERNANCE_MAX_PAGES) {
      alertPageLimitExceeded(organizationId);
      return { ok: false, records: [], error: 'governance_read_page_limit_exceeded' };
    }
    let res: { data?: unknown; error?: { message?: string } | null };
    try {
      let q = ownedDbTable('contact_governance_records')
        .select('id, organization_id, person_id, target_normalized, channel, governance_type, effective_from, effective_until, revoked_at, purpose_scope')
        .eq('organization_id', organizationId)          // TENANT FIRST, always
        .is('revoked_at', null)
        .in('channel', wanted)
        .order('id', { ascending: true });
      if (after !== null) q = q.gt('id', after);
      res = await q.limit(TENANT_GOVERNANCE_PAGE);
    } catch (e) {
      return { ok: false, records: [], error: e instanceof Error ? e.message : String(e) };
    }
    if (res.error) return { ok: false, records: [], error: res.error.message };
    if (!Array.isArray(res.data)) return { ok: false, records: [], error: 'governance_read_malformed_page' };
    const rows = res.data as Array<Record<string, unknown>>;
    if (rows.length === 0) break;

    let maxId: string | null = after;
    for (const r of rows) {
      const id = typeof r.id === 'string' ? r.id : String(r.id ?? '');
      if (!id || seen.has(id) || (after !== null && !(id > after))) {
        return { ok: false, records: [], error: 'governance_read_inconsistent_page' };
      }
      seen.add(id);
      if (maxId === null || id > maxId) maxId = id;
      // Same defence in depth as the anchored loader.
      const rec = asRecord(r);
      if (rec.organizationId === organizationId) collected.push(rec);
    }
    after = maxId;
  }
  return { ok: true, records: collected };
}

/**
 * G-S item 4 - the per-target read's explicit bound. Below production max_rows (1000), so a full page is OBSERVED and
 * fails closed instead of being silently cut. A LIKE over a leading wildcard cannot use a btree index; that needs a
 * stored phone-key column (a migration, not made here) and is reported, not hidden.
 */
export const GOVERNANCE_TARGET_READ_LIMIT = 500;

export async function loadGovernanceRecords(lookup: GovernanceLookup): Promise<GovernanceLoadResult> {
  const { organizationId, channel } = lookup;
  if (!organizationId || !String(organizationId).trim()) {
    throw new Error('loadGovernanceRecords: organizationId is required — governance is never read without a tenant');
  }
  if (!channel || !String(channel).trim()) {
    throw new Error('loadGovernanceRecords: channel is required');
  }

  const personId = lookup.personId ?? null;
  const target = normalizeGovernanceTarget(channel, lookup.target);

  // Anchored to nothing: no record could match, so there is nothing to read.
  if (!personId && !target) return { ok: true, records: [] };

  const base = () => ownedDbTable('contact_governance_records')
    .select('id, organization_id, person_id, target_normalized, channel, governance_type, effective_from, effective_until, revoked_at, purpose_scope')
    .eq('organization_id', organizationId)          // TENANT FIRST, always
    .is('revoked_at', null)
    .in('channel', governingChannels(channel));   // D7 F-6: [channel, implied (whatsapp <- phone), '*']

  const collected: GovernanceRecord[] = [];
  const seen = new Set<string>();

  // Two narrow reads rather than one `or()` — the person and target indexes are
  // separate partial indexes, and an `or()` would use neither.
  if (personId) {
    const res = await base().eq('person_id', personId);
    if (res.error) return { ok: false, records: [], error: res.error.message };
    for (const r of (res.data ?? []) as Array<Record<string, unknown>>) {
      const rec = asRecord(r);
      if (!seen.has(rec.id)) { seen.add(rec.id); collected.push(rec); }
    }
  }

  if (target) {
    // CT/G: a PHONE-shaped target on a PHONE channel is read by the shared phone pattern (every stored spelling of the
    // number) and then kept only when the match agrees; anything else - including an all-digit platform id on its own
    // channel (G-S BLOCKING 1) - is read exactly, as before. Still one query.
    const like = phoneLikePatternOnChannel(channel, target);
    // G-S item 4: an EXPLICIT bound, never the server's silent max_rows. A full page means "possibly truncated" and
    // FAILS CLOSED (the caller treats ok:false as suppressed), the same rule as the legacy per-target read.
    const res = await (like ? base().like('target_normalized', like) : base().eq('target_normalized', target))
      .limit(GOVERNANCE_TARGET_READ_LIMIT);
    if (res.error) return { ok: false, records: [], error: res.error.message };
    if (Array.isArray(res.data) && res.data.length >= GOVERNANCE_TARGET_READ_LIMIT) {
      return { ok: false, records: [], error: 'governance_target_read_truncated' };
    }
    for (const r of (res.data ?? []) as Array<Record<string, unknown>>) {
      const rec = asRecord(r);
      if (like && !governanceTargetsMatchOnChannel(channel, rec.targetNormalized, target)) continue;
      if (!seen.has(rec.id)) { seen.add(rec.id); collected.push(rec); }
    }
  }

  // Defence in depth: the query already filters by tenant, but a governance
  // record from another tenant must never reach the evaluator even if a future
  // query change slipped.
  const safe = collected.filter((r) => r.organizationId === organizationId);
  return { ok: true, records: safe };
}
