/**
 * LI-3B — canonical contact governance contracts and evaluator.
 *
 * Implements OMNIVYRA_LI3_CONTACT_GOVERNANCE_ADR.md. It decides nothing on its
 * own; every semantic here traces to a numbered ADR section.
 *
 * ─── WHAT THIS MODULE IS ──────────────────────────────────────────────────
 * The type vocabulary, the channel semantics, and a PURE evaluation function
 * answering one question:
 *
 *     may this tenant contact this person, on this channel, at this instant?
 *
 * ─── WHAT IT IS NOT ───────────────────────────────────────────────────────
 * It performs no I/O. It writes nothing, reads no database, calls no provider,
 * consumes no credits, creates no audit record and sends nothing. `now` is
 * injected rather than read from a clock, so the same inputs always produce the
 * same verdict — the property that makes a governance decision defensible
 * months later, and the same discipline WS-2's engines and LI-2's
 * `decideCanonicalUpdates` already follow.
 *
 * NOTHING CALLS IT YET. Wiring it into Path B's `suppression` gate is LI-3C.
 *
 * ─── SCOPE OF THE EVALUATION (ADR §14) ────────────────────────────────────
 * The ADR's full order has ten gates. This evaluator owns ONLY gates 3–6, the
 * governance blockers this table can answer:
 *
 *     3  dnc_permanent
 *     4  dnc_channel / unsubscribe / consent_withdrawn / complaint
 *     5  invalid_contact / bounce_hard
 *     6  deferred                                   (temporal)
 *
 * Gates 1–2 (tenant active, identity valid) and 7–10 (quiet hours, contact
 * fatigue, campaign rules, rate limit) are NOT this table's data and are not
 * evaluated here. Quiet hours and contact fatigue do not exist anywhere yet.
 */

import { isScopeableGovernanceType, purposeApplies, type ContactPurpose } from './contactPurpose';

export const CONTACT_GOVERNANCE_VERSION = 'li3b.1';

/**
 * ADR §9. A closed vocabulary, deliberately not a boolean.
 *
 * The distinctions this preserves, each of which a single `is_suppressed` flag
 * would destroy:
 *   bounce_hard     ≠ unsubscribe   a broken address a correction fixes, vs a
 *                                   wish that survives any correction
 *   invalid_contact ≠ dnc_*         our data is wrong, not their refusal
 *   deferred        ≠ dnc_*         an invitation, not a refusal
 *   campaign_exclusion ≠ permanent  one campaign, not the relationship
 */
export const GOVERNANCE_TYPES = [
  'dnc_permanent',
  'dnc_channel',
  'unsubscribe',
  'consent_withdrawn',
  'invalid_contact',
  'bounce_hard',
  'complaint',
  'deferred',
  'campaign_exclusion',
] as const;
export type GovernanceType = typeof GOVERNANCE_TYPES[number];

/** ADR §10. `*` means every channel, including channels that do not exist yet. */
export const ALL_CHANNELS = '*';
export const KNOWN_CHANNELS = ['email', 'phone', 'whatsapp'] as const;
export type KnownChannel = typeof KNOWN_CHANNELS[number];
/** Free text by design: a new channel must never require a migration. */
export type GovernanceChannel = string;

/**
 * D7 F-6 (owner decision 2026-12-06): a PHONE restriction also governs WHATSAPP to that number - WhatsApp reaches the
 * same phone. Applied on the READ side (CT), so every phone restriction already stored is honoured too, with no
 * backfill. One direction only: a whatsapp-only restriction does not stop a phone call, and nothing else changes.
 */
const IMPLIED_RESTRICTION_CHANNELS: ReadonlyMap<GovernanceChannel, readonly GovernanceChannel[]> = new Map([
  ['whatsapp', Object.freeze(['phone'])],
]);

/**
 * Every record channel that governs a request on `requested`: the channel itself, any channel whose restriction
 * implies it (whatsapp <- phone), and `*`. The ONE list every reader uses - the evaluator below, both repository
 * loaders and the legacy suppression read - so they cannot drift.
 */
export function governingChannels(requested: GovernanceChannel): GovernanceChannel[] {
  return [...new Set([requested, ...(IMPLIED_RESTRICTION_CHANNELS.get(requested) ?? []), ALL_CHANNELS])];
}

/**
 * CT/G (2026-12-06) - THE ONE PHONE MATCH used on every governance read. The owner's phone-country-code feature
 * stores NEW imports as E.164 (+447700900123) while OLD rows hold what was typed (07700900123, "+1 555 010 0001"),
 * so exact comparison would let an old-format opt-out miss a new-format contact and the reverse.
 *
 * phoneMatchKey: a target that is PHONE-SHAPED (only digits, '+', spaces and ( ) . - /) with at least 7 digits keys
 * on its LAST PHONE_MATCH_TAIL (9) digits - the subscriber part, identical in national and international spellings;
 * 7-8 digit numbers key whole. Anything else (an email, a handle, a profile URL) has no key and matches exactly, as
 * before. Two different numbers collide only when their last 9 digits are equal (same subscriber digits under
 * different country codes): OVER-blocking, the safe direction for an opt-out.
 */
export const PHONE_MATCH_TAIL = 9;
const PHONE_MIN_DIGITS = 7;
const PHONE_SHAPED = /^[+\d\s().\-/]+$/;
export function phoneMatchKey(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s || !PHONE_SHAPED.test(s)) return null;
  const d = s.replace(/\D/g, '');
  if (d.length < PHONE_MIN_DIGITS) return null;
  return d.length > PHONE_MATCH_TAIL ? d.slice(-PHONE_MATCH_TAIL) : d;
}
/** Do two governance targets name the same contact? Exact, or the same phone match key. */
export function governanceTargetsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const ka = phoneMatchKey(a);
  return ka !== null && ka === phoneMatchKey(b);
}
/**
 * G-S NO on b0fbc4dae (BLOCKING 1) - the phone match is for PHONE channels only. An all-digit platform id (a Discord
 * snowflake, a Facebook id) is "phone-shaped" too, so keying it on its last 9 digits made two different accounts one
 * contact. The phone match now applies only when the REQUESTED channel reaches a phone: 'phone', 'whatsapp' (and '*',
 * a request on every channel, where over-blocking is the safe direction). Every other channel matches EXACTLY.
 */
const PHONE_MATCH_CHANNELS: ReadonlySet<string> = new Set(['phone', 'whatsapp', ALL_CHANNELS]);
export function phoneMatchApplies(channel: GovernanceChannel | null | undefined): boolean {
  return PHONE_MATCH_CHANNELS.has(String(channel ?? '').trim().toLowerCase());
}
/** governanceTargetsMatch, restricted to the channels a phone match is meaningful on (READS only - see below). */
export function governanceTargetsMatchOnChannel(
  channel: GovernanceChannel,
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return phoneMatchApplies(channel) && governanceTargetsMatch(a, b);
}
/** phoneLikePattern, or null on a channel where the phone match does not apply (the read is then exact). */
export function phoneLikePatternOnChannel(channel: GovernanceChannel, v: unknown): string | null {
  return phoneMatchApplies(channel) ? phoneLikePattern(v) : null;
}

/**
 * G-S NO on b0fbc4dae (BLOCKING 1) - the WRITE-side proof. The 9-digit match key is for READS (fail-safe blocking);
 * it never decides a REVOKE: +15550100001 and +445550100001 share it and are different people. Two spellings are the
 * SAME number for a revoke only when BOTH carry an explicit country code ('+', after trimming) and their full digit
 * strings are equal - "+1 555 010 0001" and "+15550100001" are; "07700 900123" (no code) and "+447700900123" are
 * not provably so, and are left in force. Nothing here infers a country code. Not phone-shaped -> false.
 */
export function explicitE164Digits(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s.startsWith('+') || !PHONE_SHAPED.test(s)) return null;
  const d = s.replace(/\D/g, '');
  return d.length >= PHONE_MIN_DIGITS && d.length <= 15 ? d : null;
}
export function provenSamePhoneNumber(a: unknown, b: unknown): boolean {
  const da = explicitE164Digits(a);
  return da !== null && da === explicitE164Digits(b);
}

/**
 * A SQL LIKE pattern that every stored spelling of this phone number satisfies (its match-key digits in order,
 * anything between them), or null when the target is not phone-shaped. Readers that filtered by EXACT target widen
 * to it and then keep only governanceTargetsMatch rows, so the read stays bounded by the same tenant / channel /
 * active filters and is still one query.
 */
export function phoneLikePattern(v: unknown): string | null {
  const key = phoneMatchKey(v);
  return key ? `%${key.split('').join('%')}%` : null;
}

/**
 * The restriction types that mean the PERSON OBJECTED (owner decision 2026-12-06, "opt-outs only"): unsubscribe,
 * do-not-contact (dnc_permanent / dnc_channel - legacy dsar, legal_hold and manual map here via toGovernanceType),
 * consent withdrawn and complaint. The same set as the import preservation rule (orchestrator.ts, kept as its own copy
 * there by the LI-4D import pin: ingestion never imports this evaluator). NOT here: invalid_contact and bounce_hard (facts about the endpoint on THAT channel) and
 * deferred (temporal backpressure) - a phone that bounced says nothing about the same number on WhatsApp.
 */
export const OBJECTION_GOVERNANCE_TYPES: ReadonlySet<string> = new Set<GovernanceType>([
  'dnc_permanent', 'dnc_channel', 'unsubscribe', 'consent_withdrawn', 'complaint',
]);

/**
 * Does a restriction stored on `recordChannel` govern a request on `requested`?
 *   - '*' or the same channel: always, whatever its type (unchanged).
 *   - an IMPLIED channel (whatsapp <- phone): ONLY an objection type (owner decision 2026-12-06).
 *   - anything else: no.
 * `governanceType` null means "the type could not be read" and counts as an objection: the safe direction.
 */
export function restrictionGoverns(
  recordChannel: GovernanceChannel,
  governanceType: string | null,
  requested: GovernanceChannel,
): boolean {
  if (recordChannel === ALL_CHANNELS || recordChannel === requested) return true;
  if (!(IMPLIED_RESTRICTION_CHANNELS.get(requested) ?? []).includes(recordChannel)) return false;
  return governanceType === null || OBJECTION_GOVERNANCE_TYPES.has(governanceType);
}

/**
 * ADR §14 gate bands, in evaluation order. A record's band decides when it is
 * considered, not how strongly it blocks.
 */
const GATE_BAND: Record<GovernanceType, number> = {
  dnc_permanent: 3,
  dnc_channel: 4,
  unsubscribe: 4,
  consent_withdrawn: 4,
  complaint: 4,
  invalid_contact: 5,
  bounce_hard: 5,
  deferred: 6,
  // Gate 9 — campaign rules. Never evaluated by this function; see
  // `campaign_exclusion` in the limitations note at the bottom of this file.
  campaign_exclusion: 9,
};

/** One stored instruction, as the evaluator sees it. */
export interface GovernanceRecord {
  id: string;
  organizationId: string;
  personId: string | null;
  targetNormalized: string | null;
  channel: GovernanceChannel;
  governanceType: GovernanceType;
  effectiveFrom: string;
  effectiveUntil: string | null;
  revokedAt: string | null;
  /**
   * PG-001 restriction scope, from `contact_governance_records.purpose_scope`.
   *
   * OPTIONAL, and absence is not a gap: `null`, `undefined` and any
   * unrecognised value all mean "applies to every purpose" (DR-10). A loader
   * that does not select the column therefore evaluates exactly as it did
   * before, which is what lets this ship without touching every caller.
   */
  purposeScope?: string | null;
}

export interface MayContactInput {
  organizationId: string;
  personId?: string | null;
  targetNormalized?: string | null;
  channel: GovernanceChannel;
  /** Injected, never read from a clock — see the header. */
  now: string;
  /** Records already loaded by the caller. This function performs no I/O. */
  records: GovernanceRecord[];
  /**
   * PG-001 ATTEMPT PURPOSE — what this delivery is for.
   *
   * OPTIONAL HERE ON PURPOSE. An undeclared attempt is `all`, so it stays
   * subject to every restriction; omitting it can never widen permission. The
   * requirement to state a purpose belongs at the EXECUTION BOUNDARY, where a
   * send actually happens, not on a pure function that planning, readiness,
   * export and recommendation paths all call without sending anything.
   */
  attemptPurpose?: ContactPurpose;
}

/**
 * Path B's existing vocabulary, reused rather than reinvented (ADR §14):
 * `blocked` is a standing instruction, `deferred` is backpressure — try later.
 */
export type GovernanceDecision = 'allowed' | 'blocked' | 'deferred';

export interface MayContactResult {
  decision: GovernanceDecision;
  /** The gate band that produced the verdict, or null when allowed. */
  gate: number | null;
  governanceType: GovernanceType | null;
  /** The record that decided it — so an operator can be shown why. */
  recordId: string | null;
  /** Matched via the canonical person, or via the target after D-3 nulling. */
  matchedBy: 'person' | 'target' | null;
  reason: string;
  /** When a deferment lapses; null otherwise. */
  deferredUntil: string | null;
  version: string;
}

const allowed = (): MayContactResult => ({
  decision: 'allowed',
  gate: null,
  governanceType: null,
  recordId: null,
  matchedBy: null,
  reason: 'no_governance_record_applies',
  deferredUntil: null,
  version: CONTACT_GOVERNANCE_VERSION,
});

export function isGovernanceType(v: unknown): v is GovernanceType {
  return typeof v === 'string' && (GOVERNANCE_TYPES as readonly string[]).includes(v);
}

/**
 * ADR §10: a record applies to the requested channel when it names that channel
 * or is the unqualified `*`.
 */
function channelApplies(record: GovernanceRecord, requested: GovernanceChannel): boolean {
  return restrictionGoverns(record.channel, record.governanceType, requested);
}

/**
 * D-3: match on person OR target. Matching on `person_id` alone would silently
 * stop enforcing a DNC the moment its person row was deleted — reintroducing
 * exactly the re-import hole the SET NULL design exists to close.
 */
function anchorMatches(
  record: GovernanceRecord,
  personId: string | null | undefined,
  target: string | null | undefined,
  channel: GovernanceChannel,
): 'person' | 'target' | null {
  if (personId && record.personId && record.personId === personId) return 'person';
  // CT/G: the shared phone match, so an old-format record governs a new-format contact and the reverse - on a PHONE
  // channel only (G-S BLOCKING 1: a platform id is matched exactly).
  if (target && record.targetNormalized && governanceTargetsMatchOnChannel(channel, record.targetNormalized, target)) return 'target';
  return null;
}

/**
 * ADR §11: a deferment is in force while `now < effective_until`. An UNDATED
 * deferment (`effective_until` null) has no expiry the database can evaluate —
 * how long it should hold is an open product decision (ADR §22, P-1), so this
 * function reports it as deferred with a null lapse time and does NOT invent a
 * default window.
 */
function isInForce(record: GovernanceRecord, now: string): boolean {
  if (record.revokedAt !== null) return false;
  if (record.effectiveFrom > now) return false;                 // not yet started
  if (record.effectiveUntil !== null && record.effectiveUntil <= now) return false; // lapsed
  return true;
}

/**
 * ADR §14 gates 3–6, short-circuiting at the first blocking band.
 *
 * PURE. No database, no clock, no mutation, no logging. Callers load the
 * candidate records (tenant-filtered — this function trusts but also re-checks
 * `organizationId`) and hand them in.
 */
export function mayContact(input: MayContactInput): MayContactResult {
  if (!input.organizationId || !String(input.organizationId).trim()) {
    throw new Error('mayContact: organizationId is required — governance is never evaluated without a tenant');
  }
  if (!input.channel || !String(input.channel).trim()) {
    throw new Error('mayContact: channel is required');
  }

  const applicable = (input.records ?? [])
    .filter((r) => r.organizationId === input.organizationId)   // defence in depth: never cross a tenant
    .filter((r) => channelApplies(r, input.channel))
    .filter((r) => isInForce(r, input.now))
    .map((r) => ({ record: r, matchedBy: anchorMatches(r, input.personId, input.targetNormalized, input.channel) }))
    .filter((x) => x.matchedBy !== null)
    // PG-001. Applicability, NOT severity — which is why it sits here, after
    // tenant, channel and anchor, and BEFORE the band sort. Folding purpose
    // into a band would make an outreach-scoped record look weaker than it is.
    //
    // It can only ever REMOVE a record whose scope explicitly disagrees with an
    // explicitly declared attempt purpose. An unlabelled record, an undeclared
    // attempt, and any unrecognised value on either side all collapse to `all`,
    // so today — with every stored scope NULL and DR-1 forbidding a narrow
    // write — this filter removes nothing and every verdict is unchanged.
    //
    // GATED ON THE TYPE, and that gate is load-bearing. Only the objection
    // family is scopeable; `bounce_hard` and `invalid_contact` are
    // endpoint-intrinsic, `deferred` is a temporal state (DR-5),
    // `campaign_exclusion` is inert and narrower than any purpose (DR-6), and
    // `dnc_permanent`/`dnc_channel` are all-purpose by their own semantics
    // (DR-2). The database refuses a scope on those six, but a row written
    // before that CHECK existed — or by direct database access — could still
    // carry one, and without this gate such a row would make an endpoint-
    // intrinsic restriction DODGEABLE by declaring a purpose. Ignoring the
    // stored value for a non-scopeable type is the only safe reading.
    .filter((x) => !isScopeableGovernanceType(x.record.governanceType)
      || purposeApplies(x.record.purposeScope, input.attemptPurpose))
    // Only the bands this evaluator owns. campaign_exclusion (band 9) is
    // deliberately excluded — it is a campaign rule, not a contact restriction.
    .filter((x) => GATE_BAND[x.record.governanceType] >= 3 && GATE_BAND[x.record.governanceType] <= 6)
    .sort((a, b) => GATE_BAND[a.record.governanceType] - GATE_BAND[b.record.governanceType]);

  const hit = applicable[0];
  if (!hit) return allowed();

  const band = GATE_BAND[hit.record.governanceType];
  const isDeferment = hit.record.governanceType === 'deferred';

  return {
    // ADR §14: bands 3–6 return `blocked`; a deferment is temporal backpressure,
    // which is Path B's `deferred`.
    decision: isDeferment ? 'deferred' : 'blocked',
    gate: band,
    governanceType: hit.record.governanceType,
    recordId: hit.record.id,
    matchedBy: hit.matchedBy,
    reason: isDeferment ? 'deferred_until_later' : `blocked_by_${hit.record.governanceType}`,
    deferredUntil: isDeferment ? hit.record.effectiveUntil : null,
    version: CONTACT_GOVERNANCE_VERSION,
  };
}

/** Database column names, so callers do not hand-write them and drift. */
export const CONTACT_GOVERNANCE_COLUMNS = [
  'id', 'organization_id', 'person_id', 'target_normalized', 'target_raw',
  'channel', 'governance_type', 'source', 'source_record_id', 'evidence',
  'effective_from', 'effective_until', 'revoked_at', 'revoked_reason',
  'created_at', 'updated_at',
] as const;

/**
 * KNOWN LIMITATIONS, recorded rather than hidden:
 *
 * 1. `campaign_exclusion` is in the vocabulary (ADR §9) but this evaluator
 *    never returns it, because it is a gate-9 campaign rule rather than a
 *    contact restriction. It also has no column naming the campaign it
 *    excludes — the ADR (§22, P-3) flags whether it belongs in this table at
 *    all as an open product question. Until that is answered it is storable
 *    but not actionable.
 *
 * 2. An UNDATED deferment blocks indefinitely here. ADR §22 P-1 owns the
 *    default; inventing one in code would decide a product question silently.
 *
 * 3. A person with both a resolved `person_id` and an unresolved
 *    `target_normalized` may hold two records for one instruction. Both match,
 *    the stricter band wins, and no incorrect verdict results — but the
 *    duplicate remains until the later backfill described in ADR §13.
 */
