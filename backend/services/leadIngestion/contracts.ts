/**
 * LI-4D — the provider-neutral lead ingestion contract.
 *
 * The LI-4A audit found that the platform had a genuinely provider-neutral
 * provenance boundary (LI-2), a deterministic identity resolver (W1), an account
 * resolver (W4) and — after LI-4C — duplicate parking, but nothing that turned a
 * provider's native record into the shape those layers expect. Every future
 * source (Apollo, LinkedIn, RapidAPI, CRM, CSV, manual entry) needs the same
 * translation step, and if each one wires itself directly into identity or the
 * database, the chain the programme spent five phases building gets bypassed.
 *
 * This file is that missing contract, and nothing more. It contains no provider
 * name, no network call, no database access and no decision.
 *
 * ─── THE SEPARATION THAT MATTERS ──────────────────────────────────────────
 * An ADAPTER translates. An ORCHESTRATOR persists. They are different jobs and
 * live in different files:
 *
 *   adapter   : provider's native record -> NormalizedIngestionRecord.  Pure.
 *   orchestra : NormalizedIngestionRecord -> provenance, identity, dedupe.
 *
 * An adapter may NOT create a `unified_persons` row, write a lead, call LI-2
 * directly, evaluate governance or decide readiness. It is handed data and
 * returns data. That restriction is what makes "no source may bypass the chain"
 * an architectural property rather than a convention.
 *
 * ─── RAW IS NOT NORMALIZED ────────────────────────────────────────────────
 * `AdapterResult` carries both. The raw record is what the provider actually
 * said and is persisted by LI-2 (which redacts credentials and hashes it for
 * change detection). The normalized record is what this platform understands.
 * Collapsing them would make a normalisation bug unauditable — the LI-2
 * precedent, and the reason `target_raw` exists in LI-3.
 */

import type { EmployeeBand, Seniority } from '../prospectIdentity/attributes';
import type { LeadProjectionResult } from '../../../lib/leadIntelligence';

export const INGESTION_CONTRACT_VERSION = 'li4d.1';

/** What kind of thing a record describes. Mirrors LI-2's `SourceEntityType`. */
export type IngestionEntityType = 'person' | 'account';

/**
 * What a source can actually do. Declared per adapter and validated against the
 * methods it implements, so a capability can never be claimed without code
 * behind it (§16).
 */
export const SOURCE_CAPABILITIES = [
  'person_discovery',
  'account_discovery',
  'single_record_fetch',
  'bulk_fetch',
  'search',
  'enrichment',
] as const;
export type SourceCapability = typeof SOURCE_CAPABILITIES[number];

/**
 * The person half of a normalized record.
 *
 * Deliberately narrow: every field here maps onto something LI-1 already models
 * on `unified_persons`. Fields are NOT added because a provider might supply
 * them — an attribute with nowhere canonical to go is evidence the platform
 * cannot act on.
 */
export interface NormalizedPerson {
  email?: string | null;
  phone?: string | null;
  /**
   * Owner phone feature (2026-12-06): when `phone` was COMBINED with a separate
   * calling code into E.164, the other exact form of the same input (the digits
   * as typed, i.e. today's form), so identity resolution can find a person
   * stored before the change. Matched exactly; never stored.
   */
  phoneAlternates?: string[] | null;
  fullName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  seniority?: Seniority | null;
  countryCode?: string | null;
  region?: string | null;
  city?: string | null;
  timezone?: string | null;
  /**
   * Provider identifiers for THIS person, shaped like `unified_persons.external_keys`
   * — `{ apollo: { external_id: '...' } }`. A hard identity signal.
   */
  externalKeys?: Record<string, unknown> | null;
}

/**
 * The employer half.
 *
 * THIS IS THE PROSPECT'S EMPLOYER, NOT THE TENANT. `companies` is the tenant and
 * is never described here; the employer is `prospect_accounts`, reached from
 * `unified_persons.account_id`. Conflating the two is the single most damaging
 * error available in this model, so the naming here never says "company" alone.
 */
export interface NormalizedAccount {
  /** The provider's own immutable id for the employer. Strongest evidence. */
  externalId?: string | null;
  name?: string | null;
  legalName?: string | null;
  /** Bare host, URL, or an email to take the domain from — W4 normalises it. */
  domain?: string | null;
  websiteUrl?: string | null;
  industry?: string | null;
  employeeCount?: number | string | null;
  employeeBand?: EmployeeBand | null;
  countryCode?: string | null;
  region?: string | null;
  city?: string | null;
  description?: string | null;

  // ── P2A firmographics ─────────────────────────────────────────────────────
  // The six attributes `prospect_accounts` gained in P2A. Industry, headcount,
  // band and geography are NOT repeated here — they already exist above, added
  // by LI-1, and a second declaration would be a competing definition.
  //
  // All optional, and they stay optional: no provider supplies every attribute,
  // and a required field would force an adapter to invent one.

  /** Annual revenue as a NUMBER, in the provider's stated currency. */
  annualRevenue?: number | string | null;
  /**
   * The provider's own revenue bucket, verbatim.
   *
   * Free text on purpose: there is no canonical revenue vocabulary in this
   * repository, and inventing one here would force every provider to translate
   * into terms none of them use. The bucket a provider states is evidence;
   * mapping it to a platform vocabulary is a later, explicit decision.
   */
  revenueBand?: string | null;
  foundedYear?: number | string | null;
  /** Technology names as a LIST. The column rejects any other jsonb shape. */
  technologies?: string[] | string | null;
  /** The provider's own funding-stage label, verbatim — see `revenueBand`. */
  fundingStage?: string | null;
  /** When the most recent funding event occurred, if the source says so. */
  lastFundingAt?: string | null;
}

/**
 * One record, translated. This is the ONLY shape the orchestrator accepts, from
 * every source, forever.
 */
export interface NormalizedIngestionRecord {
  /** TENANT. Enters at the boundary and is never re-derived downstream. */
  organizationId: string;
  /** Free-text provider key — `source_records.provider` is free text on purpose. */
  source: string;
  entityType: IngestionEntityType;
  /**
   * The provider's OWN identifier for this record. Never an email, phone or
   * domain: those are identity, resolved elsewhere. For a file source this is a
   * deterministic row identity, not a row number.
   */
  externalId: string;
  person?: NormalizedPerson | null;
  /** The prospect's employer, when the source says anything about it. */
  account?: NormalizedAccount | null;
  /** When the SOURCE observed this, if it says so. Not when we ingested it. */
  observedAt?: string | null;
  /** Provider-stated confidence for this record's claims, 0..1. */
  confidence?: number | null;
  /**
   * The identity signals (email, phone, reference) were typed or exported by a
   * tenant OPERATOR — a CSV row, a manual entry — rather than issued by a source
   * system. An operator reference is free text shared by every upload in the
   * tenant, so it is weaker evidence than a provider id: when it, or a shared
   * role mailbox, would attach this record to a person its own contact evidence
   * contradicts, the record is REFUSED (`identity_conflict`) instead of being
   * attached. Absent/false keeps the resolver's established behaviour, so no
   * provider source changes.
   */
  operatorAsserted?: boolean;
  /**
   * G-2 (round 30B design section 2) - contact restrictions the SOURCE carried for this
   * person: an opt-out / unsubscribe / consent-withdrawn column on an import row.
   * Booleans only, never free text. PRESENT ONLY when at least one is true, so a
   * record without any keeps its exact previous shape.
   *
   * ONE-WAY. A true value makes the orchestrator record a suppression through
   * the existing suppressionService BEFORE the person or the prospect is
   * written; a false or absent value means "the source said nothing", and is
   * never read as consent or as a release of an existing restriction.
   */
  contactPreferences?: NormalizedContactPreferences | null;
}

/** G-2 - see `NormalizedIngestionRecord.contactPreferences`. */
export interface NormalizedContactPreferences {
  /** Do not contact on any channel. */
  optOut?: boolean;
  emailOptOut?: boolean;
  phoneOptOut?: boolean;
  /** Consent withdrawn - recorded as consent_withdrawn on every channel. */
  consentWithdrawn?: boolean;
}

/** What an adapter returns per record: what the provider said, and what we understood. */
export interface AdapterResult {
  /** Verbatim provider record. LI-2 redacts and hashes it; do not pre-strip. */
  raw: Record<string, unknown>;
  normalized: NormalizedIngestionRecord;
}

/**
 * A source adapter.
 *
 * PURE BY CONTRACT: `translate` receives a provider record and returns data. It
 * performs no I/O of its own — fetching from a provider is a separate concern
 * that must pass through the existing cost governor and SSRF seam, and is not
 * part of this contract.
 */
export interface LeadSourceAdapter {
  /** Stable provider key, e.g. 'apollo'. Becomes `source_records.provider`. */
  readonly source: string;
  /** Human-facing label for a future source-selection UI. */
  readonly label: string;
  /** Only capabilities this adapter actually implements (§16). */
  readonly capabilities: readonly SourceCapability[];
  /**
   * Translate ONE provider record. Throwing is a normalization failure and is
   * reported per record; it must never abort a batch.
   */
  translate(raw: Record<string, unknown>, organizationId: string): AdapterResult;
  /**
   * OPTIONAL. The keys of `raw` this adapter does not read, so the orchestrator
   * can report them per record (`ignoredColumns`) instead of dropping them
   * silently. Pure, like `translate`, and called on rows `translate` rejects
   * too — an unmapped `E-mail` column is most useful to see on exactly the row
   * that failed for want of an email.
   */
  unmappedFields?(raw: Record<string, unknown>): string[];
}

/** Why a record was rejected before anything was persisted. */
export type IngestionRejection =
  | 'unsupported_source'
  | 'validation_failed'
  | 'normalization_failed'
  | 'provenance_failed'
  | 'identity_failed'
  | 'duplicate_detection_failed'
  | 'account_resolution_failed'
  /** WS-1's resolver raised. Distinct from a record that simply had no source
   *  key, which resolves to a null prospectId and is NOT a failure. */
  | 'prospect_resolution_failed'
  /** The ingestion capability is switched off. Reported, never thrown, so a
   *  batch stopped mid-flight still returns the outcomes it already had. */
  | 'ingestion_disabled'
  /** Operator-asserted evidence contradicted the person it would have been
   *  attached to (see `NormalizedIngestionRecord.operatorAsserted`). Nothing
   *  was written; `identityConflict` says which person and why. */
  | 'identity_conflict'
  /**
   * A record's ingestion THREW instead of returning an outcome (Prompt 2B).
   *
   * Every known failure above is returned, not raised - the comment on
   * `ingestion_disabled` states the principle - but `ingestNormalizedRecord`
   * had no catch-all, and its caller had no guard around the call, so one
   * unexpected throw discarded the outcomes of every record already processed
   * and aborted the whole batch. On the discovery path it did worse: the
   * provider had already been PAID for that page.
   *
   * This reason exists so the same principle covers the unexpected case too:
   * the record that threw is reported as failed, by name, and the batch
   * continues. It is deliberately distinct from the classified reasons - an
   * operator seeing this is looking at a bug, not at bad input.
   */
  | 'unexpected_failure'
  /**
   * G-2 - the record carried an opt-out and the suppression could not be
   * recorded completely (the write threw, the legacy mirror refused it, or the
   * opted-out channel has no address to anchor it to). Nothing else was
   * written: an opted-out person is never imported as contactable.
   */
  | 'suppression_write_failed';

/** The outcome of ONE record. A batch is a list of these — never a single verdict. */
export interface IngestionRecordOutcome {
  externalId: string | null;
  ok: boolean;
  /** Present only when `ok`. */
  sourceRecordId?: string;
  personId?: string | null;
  accountId?: string | null;
  /**
   * WS-1 (FR-03) — the canonical Prospect (`canonical_leads.id`).
   *
   * Null when the source supplied no `externalId`: WS-1 will not synthesise an
   * identity key, so such a record ingests its person, employer and evidence
   * without a canonical Prospect rather than minting a duplicate on replay.
   */
  prospectId?: string | null;
  /**
   * Round 30 / P0-2 — WS-1's verdict on the PROSPECT (`resolveOrCreateProspect`): `created` only for the one
   * successful `canonical_leads` insert, `matched` for an existing prospect (including the loser of a concurrent
   * create), `insufficient_evidence` when no source key let one be resolved. This, not `provenanceOutcome`
   * (which is about the EVIDENCE row), is what "new prospects" counts - see lib/prospects/prospectOutcomeTally.ts.
   */
  prospectOutcome?: 'created' | 'matched' | 'insufficient_evidence';
  /**
   * WS-4 → WS-2. A SUMMARY of the enrichment plan, present only when the caller
   * supplied ports. Counts rather than the plan itself: the outcome is an
   * ingestion report, and embedding a full plan would make it the plan's
   * transport. `error` records a planning failure without failing the record.
   */
  enrichmentPlan?: {
    planned: number;
    counts?: Record<string, number>;
    noAvailableSource?: number;
    needsResolution?: number;
    error?: string;
  };
  /**
   * PI-LDB-4 — whether this prospect reached the DURABLE lead store, which is
   * the store the Lead Database surface reads first and wins dedupe on.
   *
   * Reported rather than assumed, and reported on failure too. The projection
   * is fail-open by design: the prospect, person, employer and evidence are all
   * already durable by the time it runs, so a projection failure must not
   * discard good intake. But an unreported fail-open is exactly how a channel
   * comes to look operational while nothing appears on screen, so the outcome
   * states plainly whether the lead will be visible.
   *
   * PI-LDB P0: this was `{ emitted: boolean }`, and `emitted: true` meant only
   * that the sink had not thrown — which it never did, because every failure
   * beneath it was caught and flattened. A record that wrote no row at all
   * reported the same thing as one that wrote a row. The shared result type
   * replaces the boolean with the four states the write can actually be in, so
   * `persisted` is a claim about a row and nothing else can be mistaken for it.
   */
  leadProjection?: LeadProjectionResult;
  /** LI-2's verdict: whether the evidence was new, unchanged, or changed. */
  provenanceOutcome?: 'created' | 'unchanged' | 'changed';
  /** Canonical attributes LI-2 applied and withheld — a withheld one is a finding. */
  canonicalApplied?: string[];
  canonicalWithheld?: Array<{ attribute: string; reason: string }>;
  /** Duplicate candidates surfaced for tenant review. Never auto-merged. */
  duplicatesParked?: number;
  duplicatesAlreadyOpen?: number;
  /** Present only when `!ok`. */
  rejection?: IngestionRejection;
  error?: string;
  /**
   * G-2 - how many suppressions this record's opt-out values recorded (one per
   * channel and address). A count only; present only when at least one was.
   */
  suppressionsRecorded?: number;
  /**
   * G-2 - how many of this record's opt-out values were already covered by a
   * standing restriction, which was left exactly as it was (never rewritten).
   * A count only; present only when at least one was.
   */
  suppressionsPreserved?: number;
  /** Present only with `rejection: 'identity_conflict'`. Ids and a reason only. */
  identityConflict?: {
    reason: 'external_key_contact_mismatch' | 'phone_match_email_mismatch' | 'role_address_name_mismatch';
    conflictingPersonId: string;
    matchedBy: 'email' | 'phone' | 'external_keys';
  };
  /**
   * Present only on an ACCEPTED operator-asserted record whose name differs
   * from the person it attached to. Advisory: the record was ingested (a name
   * correction and a different human look alike — D-4), and this flags it for
   * human review. Ids and a reason only.
   */
  identityReview?: {
    reason: 'name_mismatch';
    personId: string;
    matchedBy: 'email' | 'phone' | 'external_keys';
  };
  /**
   * Input keys the source adapter does not read, reported rather than silently
   * dropped. Column NAMES only, never values. Present only when non-empty and
   * only for adapters that declare `unmappedFields`.
   */
  ignoredColumns?: string[];
}

export interface IngestionBatchResult {
  organizationId: string;
  source: string;
  total: number;
  /** Records that INGESTED. Says nothing about the Lead Database projection. */
  succeeded: number;
  failed: number;
  /**
   * Of the ingested records, how many reached the store the Lead Database reads.
   *
   * `succeeded` deliberately stays projection-blind — a record whose projection
   * failed really did ingest, and its prospect, person, employer and evidence
   * are all durable. But a batch summary that reported only `succeeded` let a
   * run in which NOT ONE row reached `lead_intelligence` answer
   * `succeeded === total`, which is the batch-level form of the same false
   * success. These two counts are what make the difference reportable.
   */
  projected: number;
  /**
   * Ingested records whose projection failed or is unconfirmed. Excludes
   * legitimate skips.
   *
   * THE RECONCILIATION IDENTITY, because callers reason with these numbers:
   *
   *   total     === succeeded + failed === outcomes.length
   *   succeeded === projected + notProjected + (skipped projections)
   *
   * `skipped` is in NEITHER counter, deliberately. `needsAttention`
   * (projectionResult.ts) excludes it because a record with no prospect has
   * nothing to list, and warning about it would train operators to ignore the
   * warning that matters.
   *
   * The second line holds only because of two rules nothing else states: an
   * outcome with `ok: false` carries NO `leadProjection`, and an outcome with
   * `ok: true` carries EXACTLY ONE. If a future change attaches a verdict to a
   * rejected record, the identity breaks and `succeeded === total` becomes the
   * only available reading again. `piLdbBatchCounters.test.ts` holds both rules
   * on every batch it produces.
   */
  notProjected: number;
  /**
   * POSITIONAL, ONE PER RECORD — part of the contract, not an accident.
   *
   * `outcomes[i]` is the outcome of `records[i]`, and `outcomes.length`
   * always equals `records.length`. Every path through `ingestLeadBatch`
   * upholds this: the two whole-batch refusals build outcomes with
   * `records.map`, and inside the loop every `continue` is preceded by exactly
   * one push.
   *
   * It is written down because a CALLER now depends on it. A record carries no
   * identifier a client can compute — `csvExternalId` is a server-side digest
   * and `externalId` is `null` for a record with no reference — so position is
   * the only way a client can say "retry the rows that did not land". Had this
   * stayed an implementation detail, a later refactor that filtered or
   * reordered outcomes would have silently re-imported the wrong rows, and no
   * test would have objected.
   *
   * So: if a future change needs to drop or reorder an outcome, it must change
   * this contract and give callers another key — it may not quietly break the
   * correspondence.
   */
  outcomes: IngestionRecordOutcome[];
}

const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/**
 * Validate a normalized record before anything is persisted.
 *
 * Returns a reason rather than throwing, because a bad record in a batch must
 * fail that record and no other.
 */
export function validateNormalizedRecord(record: NormalizedIngestionRecord): string | null {
  if (!record || typeof record !== 'object') return 'record is not an object';
  if (!isNonEmpty(record.organizationId)) return 'organizationId is required — ingestion is never tenant-less';
  if (!isNonEmpty(record.source)) return 'source is required';
  if (!isNonEmpty(record.externalId)) return 'externalId is required — a record with no source identity cannot be idempotent';
  if (record.entityType !== 'person' && record.entityType !== 'account') {
    return `entityType must be 'person' or 'account', got '${String(record.entityType)}'`;
  }
  if (record.entityType === 'person') {
    const p = record.person;
    // A person with no identifier at all can never be resolved or matched, so it
    // is not ingestible evidence — it is noise.
    const hasAnchor = !!p && (isNonEmpty(p.email ?? '') || isNonEmpty(p.phone ?? '')
      || (!!p.externalKeys && Object.keys(p.externalKeys).length > 0));
    if (!hasAnchor) return 'a person record needs an email, a phone or a provider identifier';
  }
  if (record.entityType === 'account') {
    const a = record.account;
    const hasAnchor = !!a && (isNonEmpty(a.externalId ?? '') || isNonEmpty(a.domain ?? '') || isNonEmpty(a.websiteUrl ?? ''));
    if (!hasAnchor) return 'an account record needs a provider identifier, a domain or a website';
  }
  if (record.confidence != null) {
    const c = Number(record.confidence);
    if (!Number.isFinite(c) || c < 0 || c > 1) return 'confidence must be between 0 and 1';
  }
  if (record.observedAt != null && Number.isNaN(Date.parse(String(record.observedAt)))) {
    return 'observedAt is not a parseable timestamp';
  }
  return null;
}
