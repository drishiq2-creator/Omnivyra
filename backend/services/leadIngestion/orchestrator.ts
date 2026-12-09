/**
 * LI-4D — the source-neutral ingestion orchestrator.
 *
 * This is the single path every prospect record takes into the platform:
 *
 *   adapter.translate
 *     -> validate
 *     -> identity          (W1  resolveUnifiedPerson)
 *     -> account           (W4  resolveOrCreateAccount / attachPersonToAccount)
 *     -> prospect          (WS-1 resolveOrCreateProspect)
 *     -> provenance        (LI-2 ingestSourceRecord)
 *     -> duplicate parking (LI-4C detectAndParkDuplicates)
 *
 * ─── NO PROVIDER BRANCHES ─────────────────────────────────────────────────
 * There is no `if (source === 'apollo')` here and there never may be. The
 * orchestrator knows only the normalized contract; everything provider-specific
 * lives behind `LeadSourceAdapter.translate`. A test asserts this file mentions
 * no provider name, because the rule is only worth anything if it is enforced.
 *
 * ─── IT REUSES, IT DOES NOT REIMPLEMENT ───────────────────────────────────
 * Identity is W1's resolver — the sole resolve-or-create path. Provenance is
 * LI-2's boundary — the sole evidence store. Accounts are W4's resolver.
 * Duplicates are LI-4C's detector. This module owns the ORDER and the error
 * semantics, and not one of the rules.
 *
 * ─── PER-RECORD, NOT PER-BATCH ────────────────────────────────────────────
 * Every record succeeds or fails on its own. There is no transaction spanning a
 * batch: one malformed row out of five thousand must not discard the other
 * 4,999, and a partial success is reported as exactly that. No step is allowed
 * to report success it did not achieve.
 */

import { ingestSourceRecord } from '../prospectIdentity/ingestionBoundary';
import { toPublicGateReason } from './publicGateReason';
import { resolveUnifiedPerson, normalizeEmail, normalizePhone, type IdentityConflictError } from '../identityResolutionService';
// G-2: opt-outs carried by an import are recorded through the ONE existing
// suppression engine (canonical contact_governance_records + legacy mirror).
// `isSuppressed` (the read every send path uses) and `addSuppression` only:
// the ingestion path never releases one.
import {
  addSuppression,
  isSuppressed,
  isSuppressionReason,
  toGovernanceType,
  type SuppressionReason,
} from '../execution/suppressionService';
// The governance vocabulary, taken from suppressionService's own mapping rather than imported from
// contactGovernance: ingestion never imports the governance evaluator (LI-4D pin, li4dIngestionFoundation 15).
type GovernanceType = ReturnType<typeof toGovernanceType>;

/**
 * G-2 (review C-1) - the ONLY existing verdicts that stand in for an import's
 * opt-out: the person's own refusal or a do-not-contact. An ALLOW-LIST, so an
 * unknown or future type writes the opt-out rather than silently covering it.
 *
 * Exactly contactGovernance's refusal bands (GATE_BAND 3-4): dnc_permanent;
 * dnc_channel / unsubscribe / consent_withdrawn / complaint. NOT band 5
 * (invalid_contact, bounce_hard: "a broken address a correction fixes ... our
 * data is wrong, not their refusal"), NOT band 6 (deferred: "an invitation,
 * not a refusal") and NOT campaign_exclusion ("one campaign, not the
 * relationship"): each of those can be corrected or lapse while the opt-out
 * must hold, so the opt-out is recorded behind them.
 *
 * A LEGACY answer carries suppressionService's reason vocabulary; it covers
 * only when that service's own `toGovernanceType` maps it into this set
 * (dsar / legal_hold / manual -> dnc_*, unsubscribe, consent_withdrawn,
 * complaint). Legacy 'bounce' maps to bounce_hard, so it does not.
 */
const OBJECTION_GOVERNANCE_TYPES: ReadonlySet<string> = new Set<GovernanceType>([
  'dnc_permanent', 'dnc_channel', 'unsubscribe', 'consent_withdrawn', 'complaint',
]);

function coversImportOptOut(store: unknown, reason: string, channel: string): boolean {
  if (store === 'canonical') return OBJECTION_GOVERNANCE_TYPES.has(reason);
  if (store === 'legacy') return isSuppressionReason(reason) && OBJECTION_GOVERNANCE_TYPES.has(toGovernanceType(reason, channel));
  return false;   // an answer that does not say which store spoke is not trusted to cover anything
}

const isIdentityConflict = (e: unknown): e is IdentityConflictError =>
  (e as { name?: unknown } | null)?.name === 'IdentityConflictError';
import { resolveOrCreateAccount, attachPersonToAccount } from '../prospectIdentity/accountResolution';
import { resolveOrCreateProspect } from '../prospectIdentity/prospectResolution';
import { piProspectCandidateKeys, recordPiIngestionContribution } from '../prospectProvenance/ingestion/piIngestionContribution';
import type { AssertionMappingProvenance, ProviderSourceRecord } from '../prospectIdentity/ingestionBoundary';

type ProviderSourceCategory = ProviderSourceRecord['sourceCategory'];
import { planProspectEnrichment, type EnrichmentPorts } from '../enrichment/service';
import { ingestionEnrichmentCoverage } from './enrichmentCoverage';
import { detectAndParkDuplicates } from '../prospectIdentity/personDuplicates';
import type { AccountAttributes } from '../prospectIdentity/attributes';
import {
  validateNormalizedRecord,
  type AdapterResult,
  type IngestionBatchResult,
  type IngestionRecordOutcome,
  type NormalizedAccount,
  type NormalizedIngestionRecord,
} from './contracts';
import { getLeadSourceAdapter, UnsupportedSourceError } from './registry';
// PI-LDB-4. The durable lead store and the canonical ingestion pipeline that
// writes it already existed and had NO caller from this path: `assemble()`,
// `ingestCanonicalLead` and `durableLeadIntelligenceSink` were all wired to
// each other and to the read service, and nothing invoked them. A prospect
// therefore reached `canonical_leads` and never reached the store the Lead
// Database reads, so it surfaced only through the legacy bridge — which reads
// name and email columns that `canonical_leads` deliberately does not have.
import {
  ingestCanonicalLead,
  buildAttributionContract,
  canonicalProspectSource,
  resolveCanonicalSource,
  failed,
  needsAttention,
  pendingReconciliation,
  projectionFailureFrom,
  skipped,
  type LeadIntelligenceSink,
  type LeadProjectionResult,
} from '../../../lib/leadIntelligence';
import type { CanonicalLeadInput, IdentityResolverPort } from '../../../lib/leadIntelligence';
import { isSourceCategory } from '../../../lib/prospectProvenance/contract';
import { durableLeadIntelligenceSink } from '../leadIntelligence/durableLeadIntelligenceSink';
import { evaluateFeatureFlag } from '../featureFlagService';
import type { ImportFileReference } from '../../../lib/prospects/import/importFileReference';

/**
 * Records per SYNCHRONOUS ingestion request. NOT a maximum CSV size —
 * a larger file is submitted in chunks of this size by `submitChunks`.
 *
 * D4 (owner ruling, 2026-11-07): 100, down from 1,000.
 *
 * WHY, measured rather than guessed. This path is fully synchronous
 * (`ingestLeadBatch` awaits `ingestNormalizedRecord` per record in a
 * sequential loop) and the 2F audit counted the PostgREST round trips a single
 * record costs: ~18-20 for a lean row, ~52-55 for a first-import row carrying
 * employer attributes, because source assertions are written one INSERT per
 * attribute. `vercel.json` declares no `functions.maxDuration` and this
 * repository holds NO evidence of a plan entitlement, so the effective limit is
 * a platform default that cannot be verified from here. 1,000 records could not
 * fit any defensible budget; the only safe move is to reduce the work per
 * request rather than to assume more time, which is why this is a smaller
 * number and not a larger `maxDuration`.
 *
 * `lib/prospects/import/submitChunks.ts` restates this value so the client
 * never provokes the 413. The two MUST stay equal; a test pins that.
 */
export const MAX_BATCH_SIZE = 100;

/**
 * The ingestion capability switch. Default OFF — absent, empty or unrecognised
 * all mean disabled, so a misconfiguration cannot open the write surface.
 *
 * Read on every call rather than captured at module load, so flipping the
 * variable takes effect on the next request in a warm process.
 *
 * Parsing is the repository's existing enablement convention
 * (`isCreatorRenderingEnabled`, `isCreatorWorkspaceLifecycleEnabled`): trimmed,
 * lower-cased, `'1'` or `'true'`. Not restated anywhere else — the HTTP routes
 * and the per-record gate below both call THIS function.
 */
export function isLeadIngestionEnabled(): boolean {
  const raw = String(process.env.ENABLE_LEAD_INGESTION ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * The ONE flag key that governs prospect ingestion per tenant.
 *
 * Declared once and exported so an operator, a route and a test all name the
 * same string. A second spelling anywhere would silently enable nobody.
 */
export const LEAD_INGESTION_FLAG_KEY = 'lead_ingestion';

/** Why ingestion was permitted or refused for one tenant. */
export interface IngestionGateDecision {
  readonly allowed: boolean;
  /** Machine-readable. Stable strings, safe to log. */
  readonly reason: string;
}

/**
 * THE canonical ingestion gate: the global kill switch AND the tenant's flag.
 *
 * ─── TWO SWITCHES, IN SERIES ──────────────────────────────────────────────
 * `ENABLE_LEAD_INGESTION` remains the outer kill switch and is checked FIRST,
 * because it is free: an operator who turns it off closes every tenant at once
 * without a single database read. Only when it is on does the tenant's own
 * `lead_ingestion` flag decide, so enabling one organisation never enables the
 * other thirty-nine.
 *
 * ─── IT INTRODUCES NO FLAG SYSTEM ─────────────────────────────────────────
 * Evaluation is `featureFlagService.evaluateFeatureFlag` over the existing
 * org-scoped `feature_flags` table — the same mechanism billing already uses in
 * production, with its own activation/rollback audit. Nothing here is
 * PI-specific inside that service, and no schema is added.
 *
 * ─── IT FAILS CLOSED, ALWAYS ──────────────────────────────────────────────
 * A missing tenant, a missing flag row, a disabled flag and a THROWN evaluation
 * error all return `allowed: false`. An ingestion gate that opened because a
 * lookup failed would be the one failure mode worth preventing above all
 * others, so the catch below denies rather than propagating.
 */
export async function resolveLeadIngestionGate(
  organizationId: string | null | undefined,
  // PL-165: the availability status passes featureFlagService.evaluateFeatureFlagStrict so a read error surfaces as
  // flag_evaluation_failed. Every other caller passes nothing and gets the unchanged reader.
  deps: { evaluate?: typeof evaluateFeatureFlag } = {},
): Promise<IngestionGateDecision> {
  if (!isLeadIngestionEnabled()) {
    return { allowed: false, reason: 'global_kill_switch_off' };
  }
  const org = String(organizationId ?? '').trim();
  if (!org) {
    // A tenant-scoped gate cannot answer without a tenant. Refusing is the only
    // safe answer: the alternative is a global "yes" wearing tenant clothes.
    return { allowed: false, reason: 'organization_required' };
  }

  try {
    const result = await (deps.evaluate ?? evaluateFeatureFlag)({
      organizationId: org,
      flagKey: LEAD_INGESTION_FLAG_KEY,
      // Ingestion is per-ORGANISATION, not per-user, so there is no cohort key
      // to hash. A percentage rollout on this flag therefore resolves to
      // `cohort_key_required_for_percent_rollout` — a refusal, which is the
      // correct direction for a write surface.
      cohortKey: null,
    });
    return result.enabled
      ? { allowed: true, reason: `tenant_flag:${result.reason}` }
      : { allowed: false, reason: `tenant_flag:${result.reason}` };
  } catch (e) {
    return {
      allowed: false,
      reason: `flag_evaluation_failed:${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * CSV GA (B-1): evaluates a route-supplied tenant gate, fail-closed. The kill switch comes first (free, and it must
 * close every tenant whatever a route decided); a thrown error or any answer other than `allowed === true` refuses.
 */
async function resolveRouteTenantGate(gate: () => Promise<IngestionGateDecision>): Promise<IngestionGateDecision> {
  if (!isLeadIngestionEnabled()) return { allowed: false, reason: 'global_kill_switch_off' };
  try {
    const d = await gate();
    const reason = typeof d?.reason === 'string' && d.reason ? d.reason : 'malformed_answer';
    return d?.allowed === true ? { allowed: true, reason: `route_gate:${reason}` } : { allowed: false, reason: `route_gate:${reason}` };
  } catch (e) {
    return { allowed: false, reason: `route_gate:evaluation_failed:${e instanceof Error ? e.message : String(e)}` };
  }
}

export interface IngestBatchInput {
  /** TENANT. Authoritative; a record claiming a different tenant is rejected. */
  organizationId: string;
  source: string;
  /** Verbatim provider records. Translated one at a time by the adapter. */
  records: Array<Record<string, unknown>>;
  /** Operational correlation only; carries no foreign key. */
  ingestionRunId?: string | null;
  /** Injected instant, so a run is reproducible. */
  now?: string;
  /**
   * PI-LDB D: field-level mapping provenance for the WHOLE batch (one import =
   * one mapping), already VERIFIED server-side (importMappingProvenance.ts).
   * Keyed per entity by attribute column. Never built from a request as-is.
   */
  mappingProvenance?: BatchMappingProvenance;
  /**
   * Owner UAT 3 (CSV): the original file name (already sanitized by the route) and the file's batch reference.
   * Recorded ONLY in this tenant's prospect_source_contributions.source_metadata (existing jsonb).
   */
  importFile?: ImportFileReference;
  /**
   * CSV GA (B-1): the CALLING ROUTE's own tenant gate (e.g. the prospect-import gate, which under general
   * availability admits an entitled company that has no per-company `lead_ingestion` row). When supplied it
   * REPLACES `resolveLeadIngestionGate` for this batch; it is still evaluated here, once, at batch time (a fresh
   * read, so a suspension between the route check and the batch still stops it). Only a gated route passes it.
   * It never widens access: the global kill switch is checked first, and a refusing, throwing or malformed answer
   * fails the whole batch closed. Absent = exactly today's gate.
   */
  tenantGate?: () => Promise<IngestionGateDecision>;
}

/** Per-entity, per-attribute-column provenance (see ingestionBoundary). */
export interface BatchMappingProvenance {
  person: Readonly<Record<string, AssertionMappingProvenance>>;
  account: Readonly<Record<string, AssertionMappingProvenance>>;
}

const fail = (
  externalId: string | null,
  rejection: IngestionRecordOutcome['rejection'],
  error: unknown,
): IngestionRecordOutcome => ({
  externalId,
  ok: false,
  rejection,
  error: error instanceof Error ? error.message : String(error),
});

/**
 * The employer attributes a normalized record carries, in LI-1's vocabulary.
 *
 * ONE mapping, used by both the account-entity path and the person-entity
 * employer pass. Two copies would drift, and a firmographic silently dropped on
 * one path but not the other is the kind of divergence nothing would catch.
 */
function toAccountAttributeInput(account: NormalizedAccount | null | undefined): AccountAttributes {
  return {
    industry: account?.industry ?? null,
    employeeCount: account?.employeeCount ?? null,
    employeeBand: account?.employeeBand ?? null,
    countryCode: account?.countryCode ?? null,
    region: account?.region ?? null,
    city: account?.city ?? null,
    description: account?.description ?? null,
    annualRevenue: account?.annualRevenue ?? null,
    revenueBand: account?.revenueBand ?? null,
    foundedYear: account?.foundedYear ?? null,
    technologies: account?.technologies ?? null,
    fundingStage: account?.fundingStage ?? null,
    lastFundingAt: account?.lastFundingAt ?? null,
  };
}

/**
 * Whether the source said anything about the employer worth recording.
 *
 * Identity fields (`externalId`, `name`, `domain`, `websiteUrl`) are deliberately
 * NOT counted: they are what resolved the account, not claims about it. Without
 * this check every person record with an employer would write an empty source
 * record asserting nothing.
 */
function hasAccountAttributes(account: NormalizedAccount | null | undefined): boolean {
  if (!account) return false;
  return Object.values(toAccountAttributeInput(account)).some((v) => v !== null && v !== undefined);
}

/**
 * Resolve the prospect's EMPLOYER, when the source said anything about one.
 *
 * Returns `null` rather than throwing on insufficient evidence: most sources say
 * nothing useful about the employer, and that is not an ingestion failure. A
 * genuine resolver error IS a failure and propagates.
 */
async function resolveAccount(
  record: NormalizedIngestionRecord,
  at: string,
): Promise<string | null> {
  const a = record.account;
  if (!a) return null;
  if (!a.externalId && !a.domain && !a.websiteUrl) return null;

  const resolution = await resolveOrCreateAccount(record.organizationId, {
    source: record.source,
    sourceReference: a.externalId ?? null,
    domain: a.domain ?? null,
    name: a.name ?? null,
    legalName: a.legalName ?? null,
    websiteUrl: a.websiteUrl ?? null,
  }, at);

  // W4 refuses to act when the evidence points at more than one account. That
  // refusal is preserved here: an ambiguous employer is not silently picked.
  return resolution.outcome === 'ambiguous' ? null : resolution.accountId;
}

/**
 * Ingest ONE already-translated record through the full chain.
 *
 * Exported so a caller can drive a single record without constructing a batch;
 * the batch path uses it unchanged, so both take exactly the same route.
 */
export async function ingestNormalizedRecord(
  result: AdapterResult,
  options: {
    ingestionRunId?: string | null;
    now?: string;
    /** PI-LDB D: verified batch mapping provenance (see IngestBatchInput). */
    mappingProvenance?: BatchMappingProvenance;
    /** Owner UAT 3: see IngestBatchInput.importFile. */
    importFile?: ImportFileReference;
    /**
     * WS-2 seam ports. OPTIONAL by design: without them no enrichment planning
     * happens and ingestion behaves exactly as before, so wiring the planner
     * adds no reads to the hot path and no new failure mode for callers that
     * do not want it. Enrichment is never a prerequisite for the canonical
     * Prospect — the plan is produced AFTER the Prospect already exists.
     */
    enrichmentPorts?: EnrichmentPorts;
    /** Attributes the caller's next action needs. Absent by default: inventing
     *  one here would be downstream sales logic WS-5/WS-8/WS-9 own. */
    requiredForNextAction?: readonly string[];
    /** Freshness policy. Absent means WS-2's documented default; WS-4 invents
     *  no business freshness period of its own. */
    stalenessDays?: number;
    /**
     * The batch's already-resolved tenant gate. Supplied by `ingestLeadBatch`
     * so one database read serves the whole batch instead of one per record.
     * Omitted by a caller driving a single record, in which case the gate is
     * resolved here — the surface is never left ungated either way.
     */
    gateDecision?: IngestionGateDecision;
  } = {},
): Promise<IngestionRecordOutcome> {
  const record = result.normalized;
  const at = options.now ?? new Date().toISOString();
  const externalId = record?.externalId ?? null;

  // ── CAPABILITY GATE ─────────────────────────────────────────────────────
  // Defence in depth, and the reason it lives HERE rather than in
  // `ingestLeadBatch`: this function is the single funnel every record passes
  // through, and it is exported for callers who drive one record without a
  // batch. Guarding the batch alone would leave that surface open.
  //
  // Evaluated per record and BEFORE the identity resolver — the first write of
  // the chain — so a flag flipped mid-batch stops the next record rather than
  // interrupting one already part-written. Nothing here is a rollback: it is
  // simply a boundary the write path has not yet crossed.
  //
  // The KILL SWITCH is re-read per record because it is free, which is what
  // preserves the mid-batch-flip guarantee exactly as before. The TENANT flag
  // is a database read, so a batch resolves it once and passes it in via
  // `gateDecision`; a caller driving a single record without a batch supplies
  // nothing and it is resolved here, so that surface stays closed.
  if (!isLeadIngestionEnabled()) {
    return fail(externalId, 'ingestion_disabled', new Error('lead ingestion is disabled'));
  }

  const gate = options.gateDecision
    ?? await resolveLeadIngestionGate(record?.organizationId);
  if (!gate.allowed) {
    return fail(
      externalId,
      'ingestion_disabled',
      new Error(`lead ingestion is not enabled for this tenant (${gate.reason})`),
    );
  }

  const invalid = validateNormalizedRecord(record);
  if (invalid) return fail(externalId, 'validation_failed', invalid);

  // ── CONTACT RESTRICTIONS (G-2) ──────────────────────────────────────────
  // BEFORE identity, the first write of the chain, so a restriction that
  // cannot be recorded leaves nothing behind: no person, no prospect, no
  // evidence. An opted-out person is never imported as contactable. Placed
  // ahead of identity rather than just ahead of the prospect (the design's
  // minimum) because `addSuppression` anchors on the address, not the person,
  // so it needs nothing identity produces.
  //
  // ONE-WAY: only a TRUE value writes. A false or absent value is the source
  // saying nothing, so an existing restriction - this tenant's, from any path -
  // is never released, overwritten or bypassed by an import.
  let suppressionsRecorded = 0;
  let suppressionsPreserved = 0;
  if (record.contactPreferences) {
    const restricted = await recordSourceRestrictions(record);
    if (restricted.ok === false) return fail(externalId, 'suppression_write_failed', restricted.error);
    suppressionsRecorded = restricted.count;
    suppressionsPreserved = restricted.preserved;
  }

  // ── IDENTITY ────────────────────────────────────────────────────────────
  // Resolved FIRST so the evidence can be stored already linked to its person.
  // W1's resolver is the sole resolve-or-create path; nothing here re-derives it.
  let personId: string | null = null;
  let identityReview: IngestionRecordOutcome['identityReview'];
  if (record.entityType === 'person') {
    try {
      const identity = await resolveUnifiedPerson({
        companyId: record.organizationId,
        email: record.person?.email ?? null,
        phone: record.person?.phone ?? null,
        // The as-typed form of a number the adapter combined with an explicit country code, so a person
        // stored before the code was supplied is still found (no duplicate person for one phone).
        phoneAlternates: record.person?.phoneAlternates ?? null,
        externalKeys: (record.person?.externalKeys ?? {}) as Record<string, { external_id?: string }>,
        // Operator-asserted evidence is refused, not attached, when it
        // contradicts the person it matched. Declared by the adapter on the
        // record, so this file still names no source.
        conflictGuard: record.operatorAsserted ? { fullName: record.person?.fullName ?? null } : null,
      });
      personId = identity.unifiedPersonId;
      if (identity.review && identity.matchedBy !== 'created') {
        identityReview = { reason: identity.review.reason, personId, matchedBy: identity.matchedBy };
      }
    } catch (e) {
      // By name, not `instanceof`: a refusal must be recognised even where the
      // resolver module is substituted (tests mock it), and a missed match would
      // mislabel a deliberate refusal as an identity FAILURE.
      if (isIdentityConflict(e)) {
        return {
          ...fail(externalId, 'identity_conflict', e),
          identityConflict: { reason: e.reason, conflictingPersonId: e.conflictingPersonId, matchedBy: e.matchedBy },
        };
      }
      return fail(externalId, 'identity_failed', e);
    }
  }

  // ── EMPLOYER ────────────────────────────────────────────────────────────
  let accountId: string | null = null;
  try {
    accountId = await resolveAccount(record, at);
    if (accountId && personId) await attachPersonToAccount(record.organizationId, personId, accountId);
  } catch (e) {
    return fail(externalId, 'account_resolution_failed', e);
  }

  // ── PROSPECT (WS-1) ─────────────────────────────────────────────────────
  // C-2 froze `canonical_leads` as the canonical Prospect, and until now this
  // orchestrator never produced one: it resolved a person, an account and
  // provenance and returned no prospect id, so BR-01 was unsatisfiable by
  // intake. This step closes that, and does nothing else — the rules live in
  // WS-1's resolver and are not restated here.
  //
  // Placed AFTER identity and employer so the Prospect can be anchored to an
  // already-resolved person, and BEFORE provenance so the source record is
  // written once the canonical row it describes exists.
  //
  // A record with no `externalId` yields `insufficient_evidence` and a null
  // prospectId. That is NOT a failure: partial records must still ingest, and
  // WS-1 refuses to synthesise an identity key precisely because a fabricated
  // one would mint a new Prospect on every replay. Only a genuine resolver
  // error fails the record, matching how employer resolution already behaves.
  //
  // The provider-namespaced key (`apollo:<id>`) is tried first and the legacy
  // raw key second, so prospects created before namespacing are matched, not
  // duplicated. Provider knowledge stays in the provenance helper.
  let prospectId: string | null = null;
  let prospect: Awaited<ReturnType<typeof resolveOrCreateProspect>> | null = null;
  const keys = piProspectCandidateKeys(record.source, record.externalId);
  try {
    prospect = await resolveOrCreateProspect(record.organizationId, {
      externalLeadKey: keys.externalLeadKey,
      namespacedExternalLeadKey: keys.namespacedExternalLeadKey,
      provenance: keys.provenance,
      source: record.source,
      personId,
      email: record.person?.email ?? null,
      phone: record.person?.phone ?? null,
      fullName: record.person?.fullName ?? null,
      // An operator reference is free text: its raw legacy key may only adopt
      // a prospect the SAME source wrote. Provider ids keep the established
      // source-blind legacy fallback (legacy CRM rows carry a free-text source).
      legacyMatchRequiresSameSource: record.operatorAsserted === true,
    }, at);
    prospectId = prospect.prospectId;
  } catch (e) {
    return fail(externalId, 'prospect_resolution_failed', e);
  }
  // Round 30 review F-2: a failure AFTER this point leaves the prospect resolved (and, on 'created', the
  // canonical_leads row already inserted), so those failures still report the prospect verdict - otherwise a
  // prospect created just before a provenance failure is never counted as new (the retry answers 'matched').
  const prospectVerdict = () => (prospect ? { prospectId, prospectOutcome: prospect.outcome } : {});

  // ── ENRICHMENT PLAN (WS-2 seam) ─────────────────────────────────────────
  // Planning runs only when the caller supplied ports, and only once a
  // canonical Prospect exists — a plan is about a Prospect, and there is
  // nothing to plan for a record that resolved to none.
  //
  // It NEVER fails the record. A planning failure means we could not decide
  // what to enrich; the person, employer and evidence are still durable and
  // the record is still a successful ingestion. Reporting it as a failure
  // would discard good intake over an advisory step.
  let enrichmentPlan: IngestionRecordOutcome['enrichmentPlan'];
  if (options.enrichmentPorts && prospectId) {
    try {
      const { plan } = await planProspectEnrichment({
        organizationId: record.organizationId,
        prospectId,
        // Derived from the catalogue, never declared here. Today the enrichment
        // group holds no available source, so every gap is honestly reported as
        // no_available_source rather than pointed at an intake adapter.
        coverage: ingestionEnrichmentCoverage(),
        requiredForNextAction: options.requiredForNextAction,
        stalenessDays: options.stalenessDays,
        now: at,
      }, options.enrichmentPorts);
      enrichmentPlan = {
        planned: plan.toEnrich.length,
        counts: plan.counts,
        noAvailableSource: plan.fields.filter((f) => f.action === 'no_available_source').length,
        needsResolution: plan.fields.filter((f) => f.action === 'needs_resolution').length,
      };
    } catch (e) {
      enrichmentPlan = { planned: 0, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // ── PROVENANCE ──────────────────────────────────────────────────────────
  // LI-2 owns redaction, payload hashing, assertion recording and the canonical
  // update rules. A provenance failure fails the record: evidence recorded
  // nowhere is a prospect nobody can explain.
  let ingestion;
  try {
    ingestion = await ingestSourceRecord({
      organizationId: record.organizationId,
      provider: record.source,
      entityType: record.entityType,
      sourceRecordId: record.externalId,
      rawPayload: result.raw ?? {},
      personId,
      accountId,
      observedAt: record.observedAt ?? null,
      ingestionRunId: options.ingestionRunId ?? null,
      personAttributes: record.entityType === 'person' ? {
        fullName: record.person?.fullName ?? null,
        firstName: record.person?.firstName ?? null,
        lastName: record.person?.lastName ?? null,
        jobTitle: record.person?.jobTitle ?? null,
        department: record.person?.department ?? null,
        seniority: record.person?.seniority ?? null,
        countryCode: record.person?.countryCode ?? null,
        region: record.person?.region ?? null,
        city: record.person?.city ?? null,
        timezone: record.person?.timezone ?? null,
      } : undefined,
      accountAttributes: record.entityType === 'account' ? toAccountAttributeInput(record.account) : undefined,
      confidence: record.confidence ?? null,
      sourceCategory: (keys.provenance?.sourceCategory ?? null) as ProviderSourceCategory,
      platform: keys.provenance?.platform ?? null,
      ...(options.mappingProvenance
        ? { mappingProvenance: record.entityType === 'person' ? options.mappingProvenance.person : options.mappingProvenance.account }
        : {}),
    }, at);
  } catch (e) {
    return { ...fail(externalId, 'provenance_failed', e), ...prospectVerdict() };
  }

  // ── EMPLOYER FIRMOGRAPHICS (P2C) ────────────────────────────────────────
  // A person record carries what the source said about the EMPLOYER too, and
  // the call above cannot store it: `ingestSourceRecord` is single-entity by
  // design — one entityType, one target table, one allowed column set. So the
  // employer's attributes get their own pass through the SAME boundary.
  //
  // This is not a second writer. It is the sanctioned writer, invoked a second
  // time for the second entity, and the schema was built for it: the source
  // record key is (organization_id, provider, source_entity_type,
  // source_record_id), so a person-entity row and an account-entity row coexist
  // by design rather than by collision.
  //
  // Two person records naming the same employer therefore produce two account
  // assertions. That is correct, not duplication: if they agree LI-2's RULE A
  // applies the value once, and if they disagree RULE B withholds it — which is
  // exactly the arbitration this evidence model exists to perform.
  if (accountId && record.entityType === 'person' && hasAccountAttributes(record.account)) {
    try {
      await ingestSourceRecord({
        organizationId: record.organizationId,
        provider: record.source,
        entityType: 'account',
        // The employer's OWN provider id when the source gave one; otherwise the
        // person record that asserted it, so the claim stays traceable to the
        // evidence that made it rather than being attributed to nothing.
        sourceRecordId: record.account?.externalId?.trim() || record.externalId,
        rawPayload: result.raw ?? {},
        personId: null,
        accountId,
        observedAt: record.observedAt ?? null,
        ingestionRunId: options.ingestionRunId ?? null,
        accountAttributes: toAccountAttributeInput(record.account),
        confidence: record.confidence ?? null,
        ...(options.mappingProvenance ? { mappingProvenance: options.mappingProvenance.account } : {}),
      }, at);
    } catch (e) {
      // Consistent with the employer resolution above, which already fails a
      // record rather than proceeding with a half-known employer.
      return { ...fail(externalId, 'provenance_failed', e), ...prospectVerdict() };
    }
  }

  // ── SOURCE CONTRIBUTION ─────────────────────────────────────────────────
  // Lead-level provenance: which source originated this prospect and which
  // contributed later. Never fails the record — the helper counts and logs
  // its own outcome — because the evidence above is already durable.
  if (prospect) {
    await recordPiIngestionContribution({
      organizationId: record.organizationId,
      adapterSource: record.source,
      externalId: record.externalId,
      prospect,
      sourceRecordId: ingestion.sourceRecordId,
      observedAt: record.observedAt ?? null,
      ingestedAt: at,
      ingestionRunId: options.ingestionRunId ?? null,
      personId,
      accountId,
      ...(options.importFile ? { importFile: options.importFile } : {}),
    });
  }

  // ── IDENTITY RECONCILIATION (closure-B) ─────────────────────────────────
  // A community author may have been seen (person-less, handle-anchored
  // prospect) before this discovery resolved the person. When that handle is
  // VERIFIED to this person by the existing rule (one active, linked
  // identity_claims external_id row in this tenant), the prospects of that one
  // identity are folded onto ONE survivor by an append-only alias — nothing is
  // deleted, re-keyed or re-originated. Lazily loaded and fail-open: it never
  // fails the record (the evidence above is durable), and it reports its own
  // failures. No verified handle ⇒ one read, no write.
  if (personId && prospectId) {
    try {
      const { reconcileVerifiedPersonIdentities } = await import('../prospectProvenance/identityReconciliation');
      await reconcileVerifiedPersonIdentities(record.organizationId, personId);
    } catch { /* fail-open: reconciliation reports its own outcome */ }
  }

  // ── DUPLICATE PARKING ───────────────────────────────────────────────────
  // LI-4C surfaces duplicates for review. It NEVER merges, and this call does
  // not change that: it parks candidates and reports how many.
  let duplicatesParked = 0;
  let duplicatesAlreadyOpen = 0;
  if (personId) {
    try {
      const dup = await detectAndParkDuplicates({
        organizationId: record.organizationId,
        personId,
        email: record.person?.email ?? null,
        phone: record.person?.phone ?? null,
        externalKeys: record.person?.externalKeys ?? null,
        sourceRecordId: ingestion.sourceRecordId,
      });
      duplicatesParked = dup.parked;
      duplicatesAlreadyOpen = dup.alreadyOpen;
    } catch (e) {
      // The evidence and the person are already durable, so this is NOT a
      // silent swallow: the record is reported as failed with the reason, and
      // the operator can see that detection — not ingestion — is what broke.
      return {
        externalId,
        ok: false,
        rejection: 'duplicate_detection_failed',
        error: e instanceof Error ? e.message : String(e),
        sourceRecordId: ingestion.sourceRecordId,
        personId,
        accountId,
        prospectId,
        ...(prospect ? { prospectOutcome: prospect.outcome } : {}),
      };
    }
  }

  // ── DURABLE LEAD PROJECTION (PI-LDB-4) ──────────────────────────────────
  // Makes the prospect VISIBLE. Everything above made it true and auditable;
  // without this step it appears on no surface with a name.
  //
  // Placed last on purpose: this is a read-model projection of a prospect that
  // is already durable, so it must run after identity, employer, the canonical
  // Prospect and provenance have all committed. Running it earlier would risk
  // publishing a lead whose evidence then failed to record.
  //
  // FAIL-OPEN, and reported. A projection failure leaves the prospect, person,
  // employer and evidence exactly as they are — all durable — so failing the
  // record here would discard good intake over a display concern. But the
  // outcome carries the failure, because a fail-open nobody is told about is
  // how a channel comes to look operational while the screen stays empty.
  let leadProjection: IngestionRecordOutcome['leadProjection'];
  if (!prospectId) {
    // No canonical Prospect means there is nothing to project. WS-1 returns a
    // null prospectId for a record with no `externalId` rather than minting one,
    // so this is the same legitimate partial-record case, not a fault.
    leadProjection = skipped('no_prospect');
  } else {
    try {
      // Identity is ALREADY resolved above. This port hands back that answer
      // instead of resolving again: a second resolution could return a
      // different person for the same record and split one prospect across two
      // identities, and identity resolution is not this step's job.
      const resolvedIdentity: IdentityResolverPort = {
        resolve: async () => ({ unifiedPersonId: personId, matchedBy: 'ingestion_orchestrator' }),
      };

      const identityHints = {
        email: record.person?.email ?? null,
        phone: record.person?.phone ?? null,
        unifiedPersonId: personId,
        externalKeys: record.person?.externalKeys ?? undefined,
      };

      const input: CanonicalLeadInput = {
        organizationId: record.organizationId,
        // The free-text provider key mapped onto the ONE canonical taxonomy by
        // its own resolver, rather than cast here. `csv` resolves to `import`,
        // which is why an imported prospect is labelled Import and answers the
        // `?source=import` filter.
        // `canonicalProspectSource`, NOT `resolveCanonicalSource`: this row's
        // `sourceRef` is the canonical prospect, so its source must match what
        // the reader's `canonical_leads` bridge computes for that same row, or
        // the two views get different dedupe keys and one prospect is listed
        // twice. See the helper's comment for the measured failure.
        source: canonicalProspectSource({ rawSource: record.source }),
        identity: identityHints,
        // The provider's record verbatim. `buildAttributionContract` keeps every
        // key it does not map in `sourceMetadata`, which is what preserves the
        // original data alongside the canonical interpretation.
        attribution: buildAttributionContract(result.raw ?? {}, identityHints),
        status: null,
        occurredAt: record.observedAt ?? at,
        // The human-readable label. This is the whole reason PI-LDB-4 exists:
        // the person's name and job title have nowhere else to go on the read
        // path, because `canonical_leads` stores no person attributes.
        display: {
          name: record.person?.fullName ?? null,
          title: record.person?.jobTitle ?? null,
          contentText: null,
        },
        sourceRef: { table: 'canonical_leads', id: prospectId },
        // PROVENANCE ON THE WRITE PATH (Prompt 2B).
        //
        // `lead_captured` (+15, "Submitted a lead form") is now decided by
        // `origin.category` rather than by display-source membership, so the
        // category has to reach the lead being written or the rule is
        // fail-closed for everything and right only by accident.
        //
        // Nothing new is computed here. This is the SAME
        // `keys.provenance.sourceCategory` already handed to
        // `ingestSourceRecord` above, from the explicit `PI_ADAPTER_PROFILES`
        // table, so the durable row and the contribution cannot disagree
        // about what originated this prospect. `isSourceCategory` guards the
        // boundary because that field is typed as the provider vocabulary,
        // and an unmapped adapter must land on `null` - "nobody recorded
        // evidence" - never on a guessed category.
        //
        // No adapter on this path maps to `inbound_form`, and that is the
        // correct outcome rather than an omission: `apollo` is `pi_discovery`,
        // `csv` is `csv`, `crm` is `crm`, `manual` is `manual`. None of them
        // is a person submitting a form, so none of them earns the claim.
        // D2/D3 (owner ruling, 2026-11-07). Two things changed here.
        //
        // `provenance: 'asserted'` is what lets this category be PERSISTED.
        // It is the one place in the tree entitled to say so: the value comes
        // from the explicit `PI_ADAPTER_PROFILES` table, not from a label. The
        // adapters in adapters.ts build an `origin` too, by inference, and
        // they deliberately do not set this - so their hint still displays and
        // never reaches the column.
        //
        // `observedAt` is now the INGESTION CLOCK, not `record.observedAt`.
        // D3 defines the persisted observation as "when Omnivyra first
        // accepted the evidence establishing the current classification", and
        // names the source event's own time as one of the four things it must
        // NOT be. `record.observedAt` is exactly that - the provider's or the
        // source row's event time - and it is still carried on `occurredAt`
        // just above, which is the field that means it. On a re-ingestion the
        // database trigger keeps the FIRST acceptance time, so this value is
        // used only when the classification is new or superseded.
        ...(keys.provenance
          ? {
            origin: {
              category: isSourceCategory(keys.provenance.sourceCategory)
                ? keys.provenance.sourceCategory
                : null,
              platform: keys.provenance.platform ?? null,
              observedAt: at,
              provenance: 'asserted' as const,
            },
          }
          : {}),
      };

      // PI-LDB P0. The sink's verdict is the ONLY evidence that a row landed,
      // so it is captured rather than discarded.
      //
      // It has to be captured through a wrapper because `ingestCanonicalLead`
      // returns the lead it CONSTRUCTED, not the row that was written — a
      // distinction that is the whole defect in miniature. Wrapping the sink
      // here, rather than widening the pipeline's return type, leaves the pure
      // `ingestCanonicalLead`/`ingestFromSource` signatures and every other
      // caller of them exactly as they are.
      const observed: { verdict: LeadProjectionResult | null } = { verdict: null };
      const observedSink: LeadIntelligenceSink = {
        async emit(l) {
          const result = await durableLeadIntelligenceSink.emit(l);
          observed.verdict = result;
          return result;
        },
      };

      await ingestCanonicalLead(input, { identity: resolvedIdentity, sink: observedSink, now: () => at });

      // No verdict means the sink was never reached. Pessimistic deliberately:
      // a later change that stops calling the sink degrades to "unconfirmed",
      // never to "success". Defaulting the other way is precisely the bug.
      leadProjection = observed.verdict
        ?? pendingReconciliation('no_row_returned', 'the durable sink was not reached');
    } catch (e) {
      // A typed failure carries the classified verdict; unwrap it rather than
      // flattening everything to `write_failed`, or an operator reading
      // "the write failed" would go looking at the data when the real answer is
      // an unapplied migration.
      leadProjection = projectionFailureFrom(e)
        ?? failed('write_failed', e instanceof Error ? e.message : String(e));
    }
  }

  return {
    externalId,
    ok: true,
    sourceRecordId: ingestion.sourceRecordId,
    personId,
    accountId,
    prospectId,
    // Round 30 / P0-2: the prospect verdict, reported alongside the evidence verdict (never inferred from it).
    ...(prospect ? { prospectOutcome: prospect.outcome } : {}),
    leadProjection,
    enrichmentPlan,
    provenanceOutcome: ingestion.outcome,
    canonicalApplied: ingestion.canonicalApplied,
    canonicalWithheld: ingestion.canonicalWithheld,
    duplicatesParked,
    duplicatesAlreadyOpen,
    ...(identityReview ? { identityReview } : {}),
    ...(suppressionsRecorded ? { suppressionsRecorded } : {}),
    ...(suppressionsPreserved ? { suppressionsPreserved } : {}),
  };
}

/**
 * G-2 - record the contact restrictions a source row carried, through the
 * existing suppressionService. One write per (channel, address):
 *   optOut            -> '*'     on the email and the phone, reason unsubscribe
 *   consentWithdrawn  -> '*'     on the email and the phone, reason consent_withdrawn
 *   emailOptOut       -> 'email' on the email,               reason unsubscribe
 *   phoneOptOut       -> 'phone' on the phone,               reason unsubscribe
 *
 * FAILS CLOSED. A restriction with no address to anchor it to, a write that
 * throws, and a write `addSuppression` reports as incomplete (legacy mirror
 * refused) all refuse the record. The canonical write is idempotent on its
 * key and the legacy one upserts, so a retry or a re-import converges on the
 * same rows instead of adding one per import.
 *
 * NEVER OVERWRITES. `addSuppression` upserts the legacy row on (tenant,
 * channel, address), so writing over an existing restriction would rewrite its
 * reason, metadata and author (a dsar becoming an unsubscribe). Each write is
 * therefore preceded by `isSuppressed` for the same tenant, channel and
 * address: a standing restriction already in force on that channel or on '*'
 * is LEFT EXACTLY AS IT IS and counted as preserved - but only an objection or
 * do-not-contact counts (`OBJECTION_GOVERNANCE_TYPES`, review C-1); any other
 * verdict gets the opt-out written behind it. A read that could not
 * complete - the service's `*_failclosed` answers, a malformed answer, or a
 * throw - refuses the record; it is never read as "nothing there".
 *
 * The tenant is the record's own, which the batch has already proven equals
 * the verified tenant. Errors carry a code, never the database message, which
 * can quote the address.
 */
async function recordSourceRestrictions(
  record: NormalizedIngestionRecord,
): Promise<{ ok: true; count: number; preserved: number } | { ok: false; error: Error }> {
  const prefs = record.contactPreferences ?? {};
  const email = normalizeEmail(record.person?.email ?? null);
  const phone = normalizePhone(record.person?.phone ?? null);
  const writes = new Map<string, { channel: string; target: string; reason: SuppressionReason }>();
  const add = (channel: string, target: string, reason: SuppressionReason) =>
    writes.set(`${channel}|${target}|${reason}`, { channel, target, reason });

  for (const [wanted, reason] of [[prefs.optOut, 'unsubscribe'], [prefs.consentWithdrawn, 'consent_withdrawn']] as const) {
    if (wanted !== true) continue;
    if (!email && !phone) return { ok: false, error: new Error('an all-channel opt-out has no email or phone to record it against') };
    if (email) add('*', email, reason);
    if (phone) add('*', phone, reason);
  }
  if (prefs.emailOptOut === true) {
    if (!email) return { ok: false, error: new Error('an email opt-out has no email address to record it against') };
    add('email', email, 'unsubscribe');
  }
  if (prefs.phoneOptOut === true) {
    if (!phone) return { ok: false, error: new Error('a phone opt-out has no phone number to record it against') };
    add('phone', phone, 'unsubscribe');
  }

  let count = 0;
  let preserved = 0;
  // G-S delta LOW (pre-existing race): a restriction skipped as "preserved" is RE-CHECKED after the other writes
  // (see the loop below). Without it, a releaseSuppression of that standing restriction between this read and the
  // end of the record lost the import's own opt-out: nothing was written because something stronger "was there".
  const preservedWrites: Array<{ channel: string; target: string; reason: SuppressionReason }> = [];
  const write = async (w: { channel: string; target: string; reason: SuppressionReason }): Promise<Error | null> => {
    try {
      const written = await addSuppression({
        companyId: record.organizationId,
        channel: w.channel,
        target: w.target,
        reason: w.reason,
        actor: null,
        metadata: { source: `${record.source}_import` },
      });
      if (written?.complete !== true) {
        return new Error(`the suppression was not recorded completely (${written?.legacyError ?? 'incomplete'})`);
      }
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      return new Error(`the suppression write failed (${typeof code === 'string' && code ? code : (e as Error)?.name ?? 'error'})`);
    }
    return null;
  };
  for (const w of writes.values()) {
    // ── READ BEFORE WRITE: an existing restriction is never rewritten ──
    let existing: Awaited<ReturnType<typeof isSuppressed>>;
    try {
      existing = await isSuppressed(record.organizationId, w.channel, w.target);
    } catch (e) {
      return { ok: false, error: new Error(`the existing suppression state could not be read (${(e as Error)?.name ?? 'error'})`) };
    }
    if (existing?.suppressed === true) {
      const reason = typeof existing.reason === 'string' ? existing.reason : '';
      if (!reason || reason.endsWith('_failclosed')) {
        return { ok: false, error: new Error(`the existing suppression state could not be read (${reason || 'no_reason'})`) };
      }
      if (coversImportOptOut(existing.store, reason, w.channel)) { preservedWrites.push(w); continue; }
    } else if (existing?.suppressed !== false) {
      return { ok: false, error: new Error('the existing suppression state could not be read (malformed_answer)') };
    }
    const failed = await write(w);
    if (failed) return { ok: false, error: failed };
    count += 1;
  }

  // The re-check. A restriction that STILL covers the import's opt-out is left exactly as it is (never overwritten:
  // a stronger reason stays the reason). One that was released meanwhile - or whose state can no longer be read as
  // covering - is no longer a reason to skip, so the import's own opt-out is written now. A failed re-read refuses
  // the record (fail closed), exactly as the first read does. The window that remains is the time between this
  // re-read and the write itself, instead of the whole record.
  for (const w of preservedWrites) {
    let again: Awaited<ReturnType<typeof isSuppressed>>;
    try {
      again = await isSuppressed(record.organizationId, w.channel, w.target);
    } catch (e) {
      return { ok: false, error: new Error(`the existing suppression state could not be read (${(e as Error)?.name ?? 'error'})`) };
    }
    const againReason = typeof again?.reason === 'string' ? again.reason : '';
    if (again?.suppressed === true && againReason && !againReason.endsWith('_failclosed') && coversImportOptOut(again.store, againReason, w.channel)) {
      preserved += 1;
      continue;
    }
    if (again?.suppressed === true && (!againReason || againReason.endsWith('_failclosed'))) {
      return { ok: false, error: new Error(`the existing suppression state could not be read (${againReason || 'no_reason'})`) };
    }
    if (again?.suppressed !== true && again?.suppressed !== false) {
      return { ok: false, error: new Error('the existing suppression state could not be read (malformed_answer)') };
    }
    const failed = await write(w);
    if (failed) return { ok: false, error: failed };
    count += 1;
  }
  return { ok: true, count, preserved };
}

/**
 * Ingest a batch from one source.
 *
 * Records are processed independently and sequentially. Sequential is
 * deliberate: concurrent writes for the same person would race on the identity
 * resolver's create path, and the database would resolve it via `23505`, but
 * doing it in order keeps the outcome list meaningful and the load predictable.
 */
export async function ingestLeadBatch(input: IngestBatchInput): Promise<IngestionBatchResult> {
  const { organizationId, source } = input;
  if (!organizationId?.trim()) {
    throw new Error('ingestLeadBatch: organizationId is required — ingestion is never tenant-less');
  }
  if (!source?.trim()) {
    throw new Error('ingestLeadBatch: source is required');
  }
  const records = Array.isArray(input.records) ? input.records : [];
  if (records.length > MAX_BATCH_SIZE) {
    throw new Error(`ingestLeadBatch: ${records.length} records exceeds the ${MAX_BATCH_SIZE} limit for one batch`);
  }

  const at = input.now ?? new Date().toISOString();
  const outcomes: IngestionRecordOutcome[] = [];

  // ── TENANT GATE, ONCE PER BATCH ─────────────────────────────────────────
  // Resolved here rather than per record because it is a database read, and
  // passed down so every record is judged by the same decision. A refused
  // tenant fails the WHOLE batch before a single adapter runs — there is
  // nothing to translate for a tenant that may not ingest.
  const gateDecision = input.tenantGate
    ? await resolveRouteTenantGate(input.tenantGate)
    : await resolveLeadIngestionGate(organizationId);
  if (!gateDecision.allowed) {
    // G1 item (5): the outcomes are returned to the caller, so they carry only the stable code; the detail
    // (a thrown DB message, if any) is logged once by toPublicGateReason.
    const publicReason = toPublicGateReason(gateDecision.reason, { organizationId, source });
    return {
      organizationId,
      source,
      total: records.length,
      succeeded: 0,
      failed: records.length,
      projected: 0,
      notProjected: 0,
      outcomes: records.map(() => fail(
        null,
        'ingestion_disabled',
        new Error(`lead ingestion is not enabled for this tenant (${publicReason})`),
      )),
    };
  }

  // An unsupported source fails the WHOLE batch, and before anything is written:
  // there is no adapter, so not one record could be translated anyway.
  let adapter;
  try {
    adapter = getLeadSourceAdapter(source);
  } catch (e) {
    if (e instanceof UnsupportedSourceError) {
      return {
        organizationId,
        source,
        total: records.length,
        succeeded: 0,
        failed: records.length,
        projected: 0,
        notProjected: 0,
        outcomes: records.map(() => fail(null, 'unsupported_source', e)),
      };
    }
    throw e;
  }

  // Unmapped input keys are REPORTED per record, never silently dropped. Only
  // adapters that declare a vocabulary can say what they ignore; a failure to
  // compute the list is not allowed to change the record's outcome.
  const withIgnored = (o: IngestionRecordOutcome, raw: Record<string, unknown>): IngestionRecordOutcome => {
    let ignored: string[] = [];
    try { ignored = adapter.unmappedFields?.(raw ?? {}) ?? []; } catch { ignored = []; }
    return ignored.length ? { ...o, ignoredColumns: ignored } : o;
  };

  for (const raw of records) {
    let translated: AdapterResult;
    try {
      translated = adapter.translate(raw ?? {}, organizationId);
    } catch (e) {
      outcomes.push(withIgnored(fail(null, 'normalization_failed', e), raw));
      continue;
    }

    // The batch's tenant is authoritative. An adapter that returns a different
    // one is a bug or an attack, and either way the record is refused rather
    // than written into whichever tenant it named.
    if (translated?.normalized?.organizationId !== organizationId) {
      outcomes.push(withIgnored(fail(
        translated?.normalized?.externalId ?? null,
        'validation_failed',
        `adapter returned tenant '${translated?.normalized?.organizationId}' for a batch owned by '${organizationId}'`,
      ), raw));
      continue;
    }
    // Likewise the source: provenance must name the adapter that produced it.
    if (translated.normalized.source !== adapter.source) {
      outcomes.push(withIgnored(fail(
        translated.normalized.externalId ?? null,
        'validation_failed',
        `adapter '${adapter.source}' returned source '${translated.normalized.source}'`,
      ), raw));
      continue;
    }

    // ── ONE RECORD MUST NOT BE ABLE TO DISCARD THE BATCH (Prompt 2B) ────
    // Every classified failure inside is RETURNED, never thrown - which is
    // why this call had no guard. But `ingestNormalizedRecord` has no
    // top-level catch-all, so anything unforeseen (a port that rejects
    // outside the paths it is expected on, a programming error, a throw from
    // a lazily loaded module) propagated out of here and took the whole
    // batch with it: `outcomes` was a local, so every record already
    // processed lost its outcome, and the caller got an exception instead of
    // a result it could account for.
    //
    // On the discovery path that was the expensive shape of the bug. The
    // provider had already been called and billed for the page; the records
    // ahead of the throw may have been fully written; and the executor's
    // ledger row was left open holding its lease, because nothing closed it.
    //
    // So the unexpected case now behaves like every classified one: the
    // record is reported failed BY NAME and the batch continues. The outcome
    // is pushed before the loop moves on, so the counters below - `succeeded`,
    // `projected`, `notProjected` - stay arithmetically complete over all
    // `records.length` records, which is what makes the batch result
    // trustworthy at all.
    try {
      outcomes.push(withIgnored(await ingestNormalizedRecord(translated, {
        ingestionRunId: input.ingestionRunId ?? null,
        now: at,
        // One decision for the batch. The kill switch is still re-read per
        // record inside, so a mid-batch flip still stops the next one.
        gateDecision,
        ...(input.mappingProvenance ? { mappingProvenance: input.mappingProvenance } : {}),
        ...(input.importFile ? { importFile: input.importFile } : {}),
      }), raw));
    } catch (e) {
      outcomes.push(withIgnored(fail(translated.normalized.externalId ?? null, 'unexpected_failure', e), raw));
    }
  }

  const succeeded = outcomes.filter((o) => o.ok).length;
  // Reported ALONGSIDE `succeeded`, not folded into it. An ingested record
  // whose projection did not confirm really did ingest — but a batch in which
  // not one row reached `lead_intelligence` must not be able to answer
  // `succeeded === total` and nothing else, which is how this defect looked
  // from the outside.
  const projected = outcomes.filter((o) => o.leadProjection?.status === 'persisted').length;
  const notProjected = outcomes.filter(
    (o) => o.leadProjection !== undefined && needsAttention(o.leadProjection),
  ).length;
  return {
    organizationId,
    source,
    total: records.length,
    succeeded,
    failed: outcomes.length - succeeded,
    projected,
    notProjected,
    outcomes,
  };
}
