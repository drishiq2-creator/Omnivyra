/**
 * WS-10 — the Prospect Intelligence READ surface.
 *
 * Every PI capability now has a service seam, and none of them has a consumer:
 * `readProspectEngagementIntelligence`, `aggregateAccountIntelligence`,
 * `buildProspectIntelligenceContext`, `assessOutreachReadiness` and
 * `readProspectOutcomeCorpus` are all reachable only from tests. This module is
 * the composition the API needs, and deliberately nothing more.
 *
 * ─── IT DECIDES NOTHING ───────────────────────────────────────────────────
 * No score, no threshold, no weight, no channel rule, no action vocabulary, no
 * suppression evaluation. It calls seams and reshapes what they return. Every
 * value below is traceable to the service that produced it, and a test asserts
 * this file contains no scoring or decision primitive — because an API layer
 * that starts deciding is a second business-logic layer, and then two answers
 * exist for one question.
 *
 * ─── UNAVAILABLE IS A VALUE, NOT AN ABSENCE ───────────────────────────────
 * The frozen model distinguishes null, unavailable, not-evaluated, conflicting,
 * stale, failed, suppressed and abstained. Collapsing any of them into `0`,
 * `false` or an empty 200 is how a UI comes to show "0% fit" for a prospect
 * nobody has evaluated. So every dimension is wrapped: it carries a `state`
 * alongside its value, and the four dimensions the platform has not implemented
 * report `not_implemented` rather than a number.
 *
 * ─── THE FOUR MISSING DIMENSIONS ARE NAMED, NOT FILLED ────────────────────
 * Problem Fit, Account Potential, Buying Role and Relationship Strength are not
 * in `SCORE_DIMENSIONS` and have no defined representation or weight. They are
 * emitted with `state: 'not_implemented'` and a reason, so a UI can show why a
 * panel is empty instead of showing a fabricated zero. Buying Role as an
 * OBSERVED ATTRIBUTE is a different thing and IS available — it comes from
 * WS-7's roster and is reported separately.
 *
 * ─── PARTIAL FAILURE IS REPORTED, NOT SWALLOWED ───────────────────────────
 * A prospect detail composes five independent seams. One of them failing does
 * not make the others unknowable, so each section is attempted separately and a
 * failure becomes `state: 'failed'` with its reason. What is NOT done is
 * turning a failure into an empty success — a caller must be able to tell "we
 * looked and there is nothing" from "we could not look".
 */

import { ownedDbTable } from '../../db/writeOwner';
import { QUALIFICATION_SCORE_MARKER, readQualificationScore } from '../../../lib/prospectProvenance/scoreSemantics';
import { readProspectEngagementIntelligence } from '../../services/engagement/prospectEngagementIntelligence';
import { aggregateAccountIntelligence } from '../../services/prospectIdentity/accountIntelligence';
import { buildProspectIntelligenceContext } from '../../services/leadUnderstanding/prospectContext';
import { assembleLeadUnderstanding } from '../../services/leadUnderstanding/engines/assembly';
import { assessOutreachReadiness } from '../../services/prospectOutreach/readiness';
import { readProspectOutcomeCorpus } from '../../services/prospectOutcomes/corpus';
import { planProspectEnrichment, type EnrichmentPorts } from '../../services/enrichment/service';
import { ingestionEnrichmentCoverage } from '../../services/leadIngestion/enrichmentCoverage';
// A6 — the production execution boundary. Every one of these is an EXISTING
// production singleton or the existing canonical executor; none is new.
import { executePlannedField, type PlanFieldExecution } from '../../services/enrichment/execution';
// A7K — the canonical production composition, assembled once in the service
// layer and re-exported below under the name this boundary already used.
import { makeProductionEnrichmentPorts } from '../../services/enrichment/productionPorts';
import type { AttemptRecorder } from '../../services/enrichment/recordedExecution';
import { readPersonLocators } from '../../services/enrichment/personLocators';
import {
  tenantCredentialPort,
  listSourceStatus,
  getProvider,
  ACQUISITION_SOURCES,
} from '../../services/enrichment/providers';
import type {
  ExecuteEnrichmentPorts,
  SourceStatus,
  EnrichmentProviderAdapter,
} from '../../services/enrichment/providers';
import { SCORE_DIMENSIONS } from '../../services/leadUnderstanding/types';
import { latestScoreEvaluation } from '../../services/leadUnderstanding/scoreEvaluationStore';
import { SCORING_RULES_VERSION } from '../../services/intelligence/canonical/scoring';
import type { TenantIntegrationRow } from '../../services/integrations/dataSourceCatalogue';

/** Bumped when the API shape changes, so a client can pin what it parsed. */
export const PROSPECT_API_VERSION = 'ws10.1';

/** Bound so one request cannot be used to exhaust the platform. */
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 25;

/**
 * The semantic states the API preserves. Each one means something a client must
 * be able to act on differently, which is exactly why they are not collapsed.
 */
export type SectionState =
  | 'available'        // the seam answered and there is data
  | 'empty'            // the seam answered and there is genuinely nothing
  | 'not_evaluated'    // the seam abstained — insufficient evidence
  | 'not_implemented'  // the platform has no implementation for this
  | 'failed';          // the seam could not be reached; NOT the same as empty

export interface Section<T> {
  readonly state: SectionState;
  readonly reason: string;
  readonly data: T | null;
}

const section = <T, >(state: SectionState, reason: string, data: T | null = null): Section<T> =>
  ({ state, reason, data });

/**
 * Run one seam and turn a throw into `failed` rather than letting it collapse
 * the whole response. The reason travels with it — a section that failed
 * silently is indistinguishable from one that found nothing.
 */
async function attempt<T>(
  label: string,
  run: () => Promise<Section<T>>,
): Promise<Section<T>> {
  try {
    return await run();
  } catch (e) {
    return section<T>('failed', `${label} could not be read: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// LIST
// ─────────────────────────────────────────────────────────────────────────────

export interface ProspectListRow {
  readonly prospectId: string;
  readonly personId: string | null;
  readonly source: string | null;
  readonly externalLeadKey: string | null;
  readonly createdAt: string | null;
  /**
   * `canonical_leads.qualification_score`, reported VERBATIM (NULL stays null).
   * `scored` states availability (closure C, lib/prospectProvenance/scoreSemantics):
   * NULL is unscored; a 0 counts as a score only with the `qualificationScoring`
   * marker — a bare 0 is the pre-20270109000002 column default, not a verdict.
   */
  readonly qualificationScore: number | null;
  readonly scored: boolean;
}

export interface ProspectListResult {
  readonly version: string;
  readonly organizationId: string;
  readonly rows: readonly ProspectListRow[];
  readonly page: { readonly limit: number; readonly offset: number; readonly returned: number };
  /** Gap (c): the filter the CALLER asked for (null = none), echoed so a page can say what it shows. */
  readonly filter: { readonly source: string | null; readonly runId: string | null };
  /**
   * G review Q4: true when the run filter used only the first RUN_FILTER_MAX_PERSONS persons of the run's evidence
   * (the run has more) - never a silent truncation; the page says so. Always false without a run filter.
   */
  readonly truncated: boolean;
}

/** Gap (c): the most person ids a run filter resolves (one page of a run's evidence; the list itself is paged). */
export const RUN_FILTER_MAX_PERSONS = 1000;

const text = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s === '' ? null : s;
};

const numberOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * List the tenant's canonical Prospects.
 *
 * A plain tenant-scoped, ordered page over `canonical_leads`. It applies no
 * qualification rule, no ranking and no filter the caller did not ask for —
 * ordering by `created_at` is a stable presentation choice, not a judgement
 * about which prospects matter.
 *
 * Gap (c), CT 2026-12-04: two OPTIONAL, read-only filters the caller may ask for (the Sales Navigator run monitor
 * links with them): `source` = canonical_leads.source; `runId` = the persons whose EVIDENCE (source_records, where the
 * ingestion run id lives) came from that run in THIS company. Both stay inside the tenant boundary.
 */
export async function listProspects(input: {
  organizationId: string; limit?: number; offset?: number; source?: string | null; runId?: string | null;
}): Promise<ProspectListResult> {
  if (!input.organizationId?.trim()) {
    throw new Error('organizationId is required to list prospects');
  }
  const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? DEFAULT_PAGE_SIZE)), MAX_PAGE_SIZE);
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const source = text(input.source);
  const runId = text(input.runId);
  const filter = { source, runId };

  // gap (c): the run's persons, from its evidence rows in THIS company (tenant boundary on the evidence too)
  let persons: string[] | null = null;
  let truncated = false;
  if (runId) {
    // one row more than the cap: reaching it means the run has more evidence than is used (Q4: said, never silent)
    const ev = await ownedDbTable('source_records').select('person_id')
      .eq('organization_id', input.organizationId).eq('ingestion_run_id', runId).limit(RUN_FILTER_MAX_PERSONS + 1);
    if (ev.error) throw new Error(`source_records read failed: ${ev.error.message}`);
    const evidence = (ev.data ?? []) as Array<Record<string, unknown>>;
    const distinct = [...new Set(evidence.map((r) => text(r.person_id)).filter((p): p is string => !!p))];
    truncated = evidence.length > RUN_FILTER_MAX_PERSONS || distinct.length > RUN_FILTER_MAX_PERSONS;
    persons = distinct.slice(0, RUN_FILTER_MAX_PERSONS);
    if (!persons.length) {
      return { version: PROSPECT_API_VERSION, organizationId: input.organizationId, rows: [], page: { limit, offset, returned: 0 }, filter, truncated };
    }
  }

  let q = ownedDbTable('canonical_leads')
    .select(`id, unified_person_id, source, external_lead_key, created_at, qualification_score, ${QUALIFICATION_SCORE_MARKER}:lead_metadata->${QUALIFICATION_SCORE_MARKER}`)
    .eq('company_id', input.organizationId);         // tenant boundary — never optional
  if (source) q = q.eq('source', source);
  if (persons) q = q.in('unified_person_id', persons);
  const { data, error } = await q
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) throw new Error(`canonical_leads read failed: ${error.message}`);

  const rows: ProspectListRow[] = ((data ?? []) as Array<Record<string, unknown>>).map((r) => {
    const score = numberOrNull(r.qualification_score);
    return {
      prospectId: String(r.id),
      personId: text(r.unified_person_id),
      source: text(r.source),
      externalLeadKey: text(r.external_lead_key),
      createdAt: text(r.created_at),
      qualificationScore: score,
      // closure C: NULL ⇒ unscored; a bare 0 ⇒ legacy default ⇒ unscored;
      // a marked 0 or any value > 0 ⇒ scored.
      scored: readQualificationScore(r.qualification_score, { [QUALIFICATION_SCORE_MARKER]: r[QUALIFICATION_SCORE_MARKER] }).state === 'scored',
    };
  });

  return {
    version: PROSPECT_API_VERSION,
    organizationId: input.organizationId,
    rows,
    page: { limit, offset, returned: rows.length },
    filter,
    truncated,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// DETAIL
// ─────────────────────────────────────────────────────────────────────────────

/** One score dimension as the combiner produced it, or why it has no value. */
export interface DimensionView {
  readonly dimension: string;
  readonly state: SectionState;
  readonly value: number | null;
  readonly confidence: number | null;
  readonly contributors: readonly string[];
  readonly reason: string;
}

/**
 * The Playbook dimensions with no implementation. Named here so the API can
 * report them as absent WITH A REASON; they are not added to `SCORE_DIMENSIONS`
 * and no value is ever produced for them.
 */
/**
 * PI-SCORE-PROVENANCE-001 — the PERSISTED evaluation as the API reports it.
 * Named so both the found and not-found branches share ONE type; two inferred
 * shapes would differ only in their nulls and stop assigning.
 */
export interface EvaluationView {
  readonly state: 'current' | 'stale' | 'none';
  readonly evaluationId: string | null;
  readonly scoredAt: string | null;
  readonly icpId: string | null;
  readonly icpVersion: number | null;
  readonly rulesVersion: string | null;
  readonly currentRulesVersion: string;
  readonly dimensions: Record<string, number | null> | null;
  readonly overall: number | null;
  readonly confidence: number | null;
}

export const UNIMPLEMENTED_DIMENSIONS: readonly string[] = [
  'problem_fit', 'account_potential', 'buying_role', 'relationship_strength',
];

export interface ProspectDetail {
  readonly version: string;
  readonly organizationId: string;
  readonly prospectId: string;
  readonly personId: string | null;
  readonly accountId: string | null;

  readonly engagement: Section<unknown>;
  readonly account: Section<unknown>;
  readonly enrichment: Section<unknown>;
  readonly scoring: Section<{
    readonly dimensions: readonly DimensionView[];
    readonly overall: number | null;
    readonly confidence: number;
    readonly reasoning: unknown;
    readonly facets: unknown;
    readonly contextGaps: unknown;
    readonly builtAt: string;
  }>;
  /**
   * PI-SCORE-PROVENANCE-001 — the PERSISTED evaluation, kept deliberately
   * separate from `scoring` above.
   *
   * `scoring` is computed live on this request. This is what was recorded by
   * the background evaluator, with the version it was recorded under. They are
   * two different claims and merging them would let a freshly recomputed number
   * be presented as history — the precise misrepresentation this workstream
   * exists to end. GET writes nothing to produce this.
   */
  readonly evaluation: Section<EvaluationView>;
  readonly recommendation: Section<unknown>;
  readonly readiness: Section<unknown>;
  readonly outcomes: Section<unknown>;
}

export interface ProspectDetailInput {
  readonly organizationId: string;
  readonly prospectId: string;
  /** Injected. The deterministic instant every seam is anchored to. */
  readonly now: string;
  /** Caller freshness policy, forwarded verbatim. WS-10 invents none. */
  readonly stalenessDays?: number;
}

/**
 * Compose everything the platform can say about one Prospect.
 *
 * Returns null when the Prospect is not readable in this tenant — an identity
 * fact the route turns into a 404, never an empty 200.
 */
export async function getProspectDetail(
  input: ProspectDetailInput,
): Promise<ProspectDetail | null> {
  if (!input.organizationId?.trim()) throw new Error('organizationId is required');
  if (!input.prospectId?.trim()) throw new Error('prospectId is required');
  if (!input.now?.trim()) throw new Error('now is required — the API never anchors a read to ambient time');

  const common = {
    organizationId: input.organizationId,
    prospectId: input.prospectId,
    now: input.now,
    stalenessDays: input.stalenessDays,
  };

  // WS-5 first: it is the only seam that also answers "does this prospect exist
  // in this tenant", and its null is the 404.
  const engagement = await readProspectEngagementIntelligence(common);
  if (!engagement) return null;

  const personId = engagement.personId;

  // WS-6 builds the context every downstream seam needs. It is attempted once
  // and shared, so the engines see exactly one view of the evidence.
  let built: Awaited<ReturnType<typeof buildProspectIntelligenceContext>> = null;
  let contextError: string | null = null;
  try {
    built = await buildProspectIntelligenceContext({
      organizationId: input.organizationId, prospectId: input.prospectId, asOf: input.now,
    });
  } catch (e) {
    contextError = e instanceof Error ? e.message : String(e);
  }
  const accountId = built?.context.companyId ?? null;

  const accountSection = await attempt('account intelligence', async () => {
    if (!accountId) {
      return section('empty', personId
        ? 'this person is not attached to an account'
        : 'this prospect has no resolved person, so no account can be reached');
    }
    const account = await aggregateAccountIntelligence({
      organizationId: input.organizationId, accountId, now: input.now,
      stalenessDays: input.stalenessDays,
    });
    return account
      ? section('available', account.reason, account as unknown)
      : section('empty', `account ${accountId} is not readable in this tenant`);
  });

  const enrichmentSection = await attempt('enrichment plan', async () => {
    if (!personId) return section('empty', 'no resolved person, so there is nothing to enrich');
    const { plan } = await planProspectEnrichment({
      organizationId: input.organizationId,
      prospectId: input.prospectId,
      // WS-4's derived coverage, reused. WS-10 declares no coverage of its own —
      // that would be a provider claim the catalogue does not support.
      //
      // ─── AND THIS TENANT'S OWN SOURCE STATUSES ─────────────────────────
      // Supplied here too, deliberately, so the READ and the WRITE path plan
      // the same prospect the same way. `executeProspectEnrichment` below
      // plans against `tenantSourceStatuses(...)`; if this one kept planning
      // against none, one prospect would have two plans, and the page would
      // report `no_available_source` for exactly the field the enrich route
      // would go on to enrich. A read surface that contradicts the write path
      // is worse than an empty one — it tells a tenant that a provider they
      // have connected and are paying for does not exist. The asymmetry is
      // therefore closed rather than left to be discovered from a support
      // ticket.
      //
      // THE COST IS ACCEPTED WITH EYES OPEN. This runs on every prospect
      // detail view and adds credential-store reads to it. It is bounded:
      // `tenantSourceStatuses` looks up only descriptors that have BOTH a
      // credential env var and a registered adapter — a handful, not the whole
      // catalogue — and the lookups run concurrently. It sits beside the six seam
      // reads this composer already performs, inside this same `attempt`, so
      // an unreadable credential store degrades this section to `failed`
      // rather than the page — and `resolveCredential` already answers null
      // rather than throwing on a store failure, which coverage then reads as
      // "not connected", the safe direction.
      //
      // IT GRANTS NOTHING. Nothing on this path can spend: `persist` throws
      // by design, no executor is reachable from a GET, and the route has
      // already run `requireTenantAccess` for this organization. Statuses
      // make the DISPLAYED plan true; they do not make anything executable.
      coverage: ingestionEnrichmentCoverage({
        statuses: await tenantSourceStatuses(input.organizationId),
      }),
      stalenessDays: input.stalenessDays,
      now: input.now,
    }, defaultEnrichmentPorts());
    return section('available',
      `${plan.toEnrich.length} field(s) planned for enrichment`, plan as unknown);
  });

  const scoringSection = await attempt('scoring', async () => {
    if (!built) {
      return section<never>('failed',
        contextError ?? 'the intelligence context could not be built');
    }
    const { understanding } = assembleLeadUnderstanding(built.context);

    const implemented: DimensionView[] = SCORE_DIMENSIONS.map((d) => {
      const dim = understanding.score.dimensions[d];
      return {
        dimension: d,
        // An abstained dimension is NOT_EVALUATED, never zero. The combiner
        // already refuses to invent a value; this preserves that refusal.
        state: dim.abstained ? 'not_evaluated' as const : 'available' as const,
        value: dim.value,
        confidence: dim.confidence,
        contributors: dim.contributors,
        reason: dim.abstained
          ? 'no engine produced a usable contribution for this dimension'
          : `blended from ${dim.contributors.length} contributor(s)`,
      };
    });

    const missing: DimensionView[] = UNIMPLEMENTED_DIMENSIONS.map((d) => ({
      dimension: d,
      state: 'not_implemented' as const,
      value: null,
      confidence: null,
      contributors: [],
      reason: 'no representation or weight is defined for this dimension; it is an open product decision',
    }));

    return section('available', built.gaps.length
      ? `${built.gaps.length} evidence gap(s) recorded`
      : 'scored from the available evidence', {
      dimensions: [...implemented, ...missing],
      overall: understanding.score.overall,
      confidence: understanding.score.confidence,
      reasoning: understanding.reasoning,
      facets: understanding.facets,
      contextGaps: built.gaps,
      builtAt: understanding.builtAt,
    });
  });

  // WS-8 owns BOTH the recommendation reshaping and the eligibility verdict, so
  // one call produces both rather than the API composing a second opinion.
  const readinessSection = await attempt('outreach readiness', async () => {
    if (!built) {
      return section<never>('failed',
        contextError ?? 'the intelligence context could not be built');
    }
    const readiness = await assessOutreachReadiness({ built, now: input.now });
    return section('available', readiness.reason, readiness as unknown);
  });

  const recommendationSection: Section<unknown> = readinessSection.state === 'available'
    ? (() => {
      const nba = (readinessSection.data as { nextBestAction: { abstained: boolean; reason: string | null } }).nextBestAction;
      return nba.abstained
        // Abstention is preserved end to end: the canonical engine had nothing
        // to reason over, and that is reported as such rather than as no action.
        ? section('not_evaluated', 'the canonical recommendation engine abstained', nba as unknown)
        : section('available', nba.reason ?? 'recommendation produced', nba as unknown);
    })()
    : section(readinessSection.state, readinessSection.reason);

  // PI-SCORE-PROVENANCE-001 — READ the recorded evaluation. No write, no
  // recompute, no enqueue. If none exists this reports `none` with a reason
  // rather than quietly scoring on the caller's behalf and presenting the
  // result as history.
  //
  // `stale` is not a judgement about age. It means the recorded evaluation was
  // produced under a DIFFERENT scoring-rules version than the one now in force,
  // so it remains a true record of what was decided then and is no longer what
  // the platform would decide today. Elapsed time alone never makes a record
  // stale — the inputs do.
  const evaluationSection = await attempt<EvaluationView>('score evaluation', async (): Promise<Section<EvaluationView>> => {
    const stored = await latestScoreEvaluation(input.organizationId, engagement.prospectId);
    if (!stored) {
      return section<EvaluationView>('empty', 'no evaluation has been recorded for this prospect yet', {
        state: 'none' as const,
        evaluationId: null, scoredAt: null, icpId: null, icpVersion: null,
        rulesVersion: null, currentRulesVersion: SCORING_RULES_VERSION,
        dimensions: null, overall: null, confidence: null,
      });
    }
    const rulesMoved = stored.rulesVersion !== SCORING_RULES_VERSION;
    return section<EvaluationView>('available', rulesMoved
      ? `recorded under scoring rules ${stored.rulesVersion}; current rules are ${SCORING_RULES_VERSION}`
      : `recorded under scoring rules ${stored.rulesVersion}`, {
      state: (rulesMoved ? 'stale' : 'current') as 'current' | 'stale' | 'none',
      evaluationId: stored.id,
      scoredAt: stored.scoredAt,
      icpId: stored.icpId,
      icpVersion: stored.icpVersion,
      rulesVersion: stored.rulesVersion,
      currentRulesVersion: SCORING_RULES_VERSION,
      dimensions: stored.dimensions,
      overall: stored.overall,
      confidence: stored.confidence,
    });
  });

  const outcomesSection = await attempt('outcome corpus', async () => {
    const corpus = await readProspectOutcomeCorpus(common);
    if (!corpus) return section('empty', 'prospect not readable');
    return corpus.completeness.outcomes > 0
      ? section('available', corpus.reason, corpus as unknown)
      : section('empty', corpus.reason, corpus as unknown);
  });

  return {
    version: PROSPECT_API_VERSION,
    organizationId: input.organizationId,
    prospectId: engagement.prospectId,
    personId,
    accountId,
    engagement: engagement.completeness.messages > 0 || engagement.completeness.signals > 0
      ? section('available', engagement.reason, engagement as unknown)
      : section('empty', engagement.reason, engagement as unknown),
    account: accountSection,
    enrichment: enrichmentSection,
    scoring: scoringSection,
    evaluation: evaluationSection,
    recommendation: recommendationSection,
    readiness: readinessSection,
    outcomes: outcomesSection,
  };
}

/**
 * WS-2's ports, bound to the canonical spine.
 *
 * The enrichment seam takes ports because it must be testable without a
 * database; nothing in the repository binds them for production use yet, so the
 * binding lives here — at the API boundary that needs it — rather than being
 * pushed into WS-2, whose contract is frozen.
 */
function defaultEnrichmentPorts() {
  return {
    async loadSnapshot(organizationId: string, prospectId: string) {
      const lead = await ownedDbTable('canonical_leads')
        .select('unified_person_id')
        .eq('id', prospectId)
        .eq('company_id', organizationId)          // tenant boundary — never optional
        .maybeSingle();
      if (lead.error) throw new Error(`canonical_leads read failed: ${lead.error.message}`);
      if (!lead.data) return null;

      const personId = text((lead.data as { unified_person_id?: unknown }).unified_person_id);
      if (!personId) return { personId: null, accountId: null, person: null, account: null };

      const person = await ownedDbTable('unified_persons')
        .select('*')
        .eq('id', personId)
        .eq('company_id', organizationId)          // tenant boundary — never optional
        .maybeSingle();
      if (person.error) throw new Error(`unified_persons read failed: ${person.error.message}`);

      const personRow = (person.data ?? null) as Record<string, unknown> | null;
      // D7(i): the non-merging LinkedIn locator, from the person's own evidence.
      const personLocators = personRow ? await readPersonLocators(organizationId, personId) : null;
      const accountId = text(personRow?.account_id);
      if (!accountId) return { personId, accountId: null, person: personRow, account: null, personLocators };

      const account = await ownedDbTable('prospect_accounts')
        .select('*')
        .eq('id', accountId)
        .eq('organization_id', organizationId)     // tenant boundary — never optional
        .maybeSingle();
      if (account.error) throw new Error(`prospect_accounts read failed: ${account.error.message}`);

      return {
        personId,
        accountId,
        person: personRow,
        account: (account.data ?? null) as Record<string, unknown> | null,
        personLocators,
      };
    },

    async loadIntegrations(organizationId: string) {
      // `company_integrations`, read exactly as `/api/integrations/data-sources`
      // already reads it — same table, same three columns, same tenant column.
      // Inventing a different source of integration state would be a second
      // answer to "what is this tenant connected to".
      const { data, error } = await ownedDbTable('company_integrations')
        .select('id, type, status')
        .eq('company_id', organizationId);         // tenant boundary — never optional
      // An unreadable integration table means we cannot know what is connected.
      // Reporting NONE is the safe direction: the planner then answers
      // `no_available_source` rather than selecting a provider we cannot verify.
      if (error) return [];
      return (data ?? []) as TenantIntegrationRow[];
    },

    async loadConflicts() {
      // LI-2's disagreement verdict is not yet exposed as a per-attribute read.
      // Reporting none is honest: the planner then treats fields as missing or
      // stale rather than as conflicting, which understates rather than
      // overstates what we know.
      return [];
    },

    async persist(): Promise<{ canonicalWithheld: readonly { attribute: string; reason: string }[] }> {
      // The READ surface never writes an enrichment result. `applyEnrichmentResult`
      // is the sanctioned path and it is not reachable from a GET.
      throw new Error('the prospect read surface does not persist enrichment results');
    },
  };
}

// ─── A6 — the production ENRICHMENT EXECUTION boundary ──────────────────────
//
// The audits established that every piece of the executor already exists and is
// correct, and that exactly two things were missing: a composition of the four
// real production ports, and one write-capable entry point. This is the first.
//
// It lives here, beside `defaultEnrichmentPorts`, for the reason that function
// already records: the seams take ports so they are testable without a database,
// so the binding belongs at the API boundary that needs it rather than inside a
// frozen contract. No container, no framework, no second execution engine.
//
// ─── WHY THE IDENTITY OF THESE FOUR MATTERS ────────────────────────────────
// `findRecentObservation` is the executor's only defence against paying a
// provider for evidence already on file. Thirteen `async () => null` stubs
// satisfy its type perfectly and disable it completely, and they are the most
// copied shape in the repository. TypeScript can prove the port is PRESENT; it
// cannot prove it is REAL. `a6ExecutorBoundary.test.ts` asserts function
// identity against these exact singletons for that reason — a shape assertion
// would pass for a stub and is deliberately not what is written there.

/**
 * The production `ExecuteEnrichmentPorts`.
 *
 * A7K — this is no longer a composition, it is the SAME FUNCTION as
 * `makeProductionEnrichmentPorts`, re-exported under the name A6's boundary and
 * its tests already use. Every member is still the existing production
 * singleton, referenced — never re-implemented, wrapped or approximated:
 *
 *   authorizeCost / releaseCost  `tenantFundedExecutionPort` (= `defaultCostPort`),
 *                                which `execute.ts` itself names as the default
 *   resolveCredential            `tenantCredentialPort` — THIS tenant's key, never
 *                                `process.env`
 *   findRecentObservation        `defaultFindRecentObservation` — fail-closed
 *   persistObservation           `defaultPersistObservation` — LI-2's write
 *
 * ─── WHY A RE-EXPORT AND NOT A SECOND ASSEMBLY ────────────────────────────
 * A7A introduced the same set as an executor DEFAULT, so the platform briefly
 * had two functions building one dependency graph. They agreed behaviourally
 * and differed in instance identity, which is the worst shape for this: the
 * suppression lookup, the credential resolver and the cost port were all real
 * in both, so nothing would fail, and a later edit to one would silently apply
 * to only half the production paths.
 *
 * The composition therefore lives in the service layer, where both this handler
 * and the executors can reach it — a service must not import an API handler to
 * obtain its own dependencies — and this name is bound to it. Aliasing rather
 * than delegating is deliberate: a wrapper would be a distinct function object,
 * and `a6ExecutorBoundary.test.ts` asserts these are the same one. A `const`
 * binding rather than `export { … as … }`, because `executeProspectEnrichment`
 * below calls it by this name too and an export alias creates no local binding.
 */
export const defaultExecuteEnrichmentPorts = makeProductionEnrichmentPorts;

/**
 * Live source states for this tenant.
 *
 * `listSourceStatus` asks whether a credential is present by ENV VAR because it
 * has no tenant. We do, so the answer is taken from the tenant credential store
 * and mapped back onto the descriptor's env var. Passing `hasCredential` (the
 * platform-wide `process.env` check) here would re-create the A3V defect where a
 * source reported `connected` on the strength of Omnivyra's own key.
 */
export async function tenantSourceStatuses(organizationId: string): Promise<readonly SourceStatus[]> {
  const withTenantCredential = new Set<string>();
  await Promise.all(ACQUISITION_SOURCES.map(async (source) => {
    if (!source.credentialEnvVar || !getProvider(source.id)) return;
    const key = await tenantCredentialPort
      .resolveCredential({ organizationId, providerId: source.id })
      .catch(() => null);
    if (key) withTenantCredential.add(source.credentialEnvVar);
  }));
  return listSourceStatus(
    (id) => Boolean(getProvider(id)),
    (envVar) => Boolean(envVar && withTenantCredential.has(envVar)),
  );
}

export interface ExecuteProspectEnrichmentInput {
  readonly organizationId: string;
  readonly prospectId: string;
  /** The attribute to enrich. Named by the caller — never chosen here. */
  readonly attribute: string;
  readonly subject: 'person' | 'account';
  readonly now: string;
  readonly stalenessDays?: number;
  /** Test seams. Production supplies neither. */
  readonly ports?: ExecuteEnrichmentPorts;
  readonly adapter?: EnrichmentProviderAdapter;
}

export type ExecuteProspectEnrichmentResult =
  | { readonly status: 'not_planned'; readonly reason: string }
  | { readonly status: 'executed'; readonly execution: PlanFieldExecution };

/**
 * Execute ONE planned enrichment field.
 *
 * This is an entry point, not a second orchestrator. It plans, locates the field
 * the caller named, and hands both to `executePlannedField`. Ordering, refusal
 * taxonomy, suppression, cost, attempt claim and terminal state all stay where
 * they already live.
 *
 * ─── THE ATTRIBUTE IS THE CALLER'S CHOICE ─────────────────────────────────
 * It does not scan the plan and pick something to spend on. A caller names one
 * attribute; if the planner did not mark that attribute for enrichment, this
 * refuses and reports the planner's own reason. Choosing here would be a
 * scheduling policy, and no scheduler exists yet.
 */
export async function executeProspectEnrichment(
  input: ExecuteProspectEnrichmentInput,
): Promise<ExecuteProspectEnrichmentResult> {
  // ─── PI-DEFECT-001 — THE PLANNER IS TOLD WHAT THIS TENANT CAN CALL ────────
  // This line used to read `coverage: ingestionEnrichmentCoverage()`, and the
  // statuses it needed were resolved twenty lines below — for the executor,
  // never for the planner. `statuses` is optional and ABSENT MEANS NONE; that
  // default is a safety property and is deliberately NOT changed here, because
  // a caller that has not resolved this tenant's provider credentials must not
  // be able to publish a global capability as a tenant one. But this caller had
  // resolved them. It simply asked the question too late to matter.
  //
  // The consequence was total and silent. With no statuses the coverage is
  // `{ marketPulse: [], external: {}, verifiedExternal: [] }` — every
  // catalogued enrichment source is `available: false`, and MarketPulse
  // covers no attribute of an external company — so `selectSource` found no
  // candidate, EVERY field's action became `no_available_source`, and the
  // `action !== 'enrich'` guard below returned `not_planned` before
  // `executePlannedField` could ever be reached. A tenant holding a working,
  // credentialled provider could not enrich one field, and the refusal read as
  // an honest planner verdict rather than as a missing argument. The whole
  // enrichment subsystem was unreachable behind it.
  //
  // RESOLVED ONCE, AND FED TO BOTH. The planner decides WHETHER a source may
  // be called and the executor then calls it, so the two must be answering
  // from the same facts. A second lookup for the executor would put two
  // credential reads on a paid path and could return two different answers
  // inside one execution — the plan authorising a source the executor then
  // refuses, or worse, the reverse.
  //
  // The tenant boundary is untouched. This asks only about
  // `input.organizationId`, which the route has already put through
  // `requireTenantAccess`, and it is resolved through `tenantCredentialPort`
  // — this tenant's own key, never `process.env`. Ordering is safe: a blank
  // tenant is refused by `resolveCredential` before it reaches the store, so
  // no query widens, and `planProspectEnrichment` still raises its own
  // `organizationId is required` a moment later.
  const statuses = await tenantSourceStatuses(input.organizationId);

  const { plan, snapshot } = await planProspectEnrichment({
    organizationId: input.organizationId,
    prospectId: input.prospectId,
    coverage: ingestionEnrichmentCoverage({ statuses }),
    stalenessDays: input.stalenessDays,
    now: input.now,
  }, defaultEnrichmentPorts());

  const field = plan.fields.find(
    (f) => f.attribute === input.attribute && f.subject === input.subject);
  if (!field) {
    return { status: 'not_planned', reason: `${input.subject}.${input.attribute} is not in this plan` };
  }
  if (field.action !== 'enrich') {
    // The planner's verdict, quoted rather than overridden.
    return { status: 'not_planned', reason: `${field.action}: ${field.reason}` };
  }

  const execution = await executePlannedField({
    plan,
    field,
    snapshot,
    // The SAME resolution the plan above was built from. Re-reading here would
    // let the plan and the call it authorises disagree about what this tenant
    // has connected.
    statuses,
    // ─── A4J (B1) — the mandatory safety configuration ────────────────────
    // Automated production execution must not proceed to provider egress when
    // the attempt record cannot be established. The default is fail-OPEN, which
    // is right for a user-initiated action and wrong here: a lost attempt row
    // would become an unrecorded paid call, understating the tenant's spend in
    // exactly the case a scheduler creates.
    //
    // A6C — `lease` IS now forwarded by `executePlannedField`, and it is the
    // stronger guarantee: it CLAIMS the work item against the live partial
    // unique index, so of two racing workers exactly one proceeds, and an
    // expired lease makes work abandoned by a dead process reclaimable.
    //
    // This route deliberately does not take one. It is user-initiated: there
    // is no worker identity to claim as, and a person is present to read a
    // refusal and decide whether to ask again. `requireAttemptRecord` is the
    // right guarantee here — it throws BEFORE adapter, credential,
    // suppression, cost and egress, so a lost attempt row can never become an
    // unrecorded paid call. An AUTOMATED caller is the one that needs the
    // lease, and it should pass `lease: { claimedBy, ttlMs }` here.
    requireAttemptRecord: true,
    adapter: input.adapter,
  }, input.ports ?? defaultExecuteEnrichmentPorts());

  return { status: 'executed', execution };
}

// ─── Batch enrichment: a CAPPED, user-initiated run over several prospects ──

/** Prospects per run. Matches the capture batch, so "enrich this capture" fits one run. */
export const MAX_ENRICHMENT_BATCH_PROSPECTS = 25;
/** Hard ceiling on provider calls per run, whatever the caller asks for. */
export const MAX_ENRICHMENT_BATCH_PROVIDER_CALLS = 50;

export interface ExecuteProspectEnrichmentBatchInput {
  readonly organizationId: string;
  readonly prospectIds: readonly string[];
  /** The provider to enrich from. Named by the caller, never chosen here. */
  readonly sourceId: string;
  /**
   * The most provider calls this run may make. Required: a batch over paid
   * calls has no safe default. Clamped to `MAX_ENRICHMENT_BATCH_PROVIDER_CALLS`.
   */
  readonly maxProviderCalls: number;
  readonly subjects?: readonly ('person' | 'account')[];
  /**
   * OPTIONAL narrowing, per subject: only these attributes may be fetched (R1:
   * the tenant's chosen field groups). Absent means no narrowing. It can only
   * REMOVE planned fields, never add one the planner did not mark `enrich`.
   */
  readonly allowedAttributes?: { readonly person?: readonly string[]; readonly account?: readonly string[] };
  readonly now: string;
  readonly stalenessDays?: number;
  /** Test seams. Production supplies none. */
  readonly ports?: ExecuteEnrichmentPorts;
  readonly adapter?: EnrichmentProviderAdapter;
  readonly planPorts?: EnrichmentPorts;
  readonly statuses?: readonly SourceStatus[];
  readonly recorder?: AttemptRecorder;
}

export interface BatchEnrichmentRow {
  readonly prospectId: string;
  readonly subject: 'person' | 'account';
  readonly status: 'executed' | 'nothing_planned' | 'skipped_budget' | 'failed';
  readonly attributes?: readonly string[];
  readonly outcome?: string | null;
  readonly refusal?: string | null;
  readonly providerCalled?: boolean;
  /** Error NAME only on `failed`; never a message, which could carry data. */
  readonly error?: string;
}

export interface ExecuteProspectEnrichmentBatchResult {
  readonly providerCalls: number;
  readonly budgetExhausted: boolean;
  readonly rows: readonly BatchEnrichmentRow[];
}

/**
 * The planned fields ONE provider call would carry for a prospect and subject.
 * Shared by the run and its preview, so an estimate can never describe a
 * different selection from the one the run then makes.
 */
export function selectBatchFields(
  plan: { fields: readonly import('../../services/enrichment/planner').PlannedField[] },
  subject: 'person' | 'account',
  sourceId: string,
  allowed?: { readonly person?: readonly string[]; readonly account?: readonly string[] },
): import('../../services/enrichment/planner').PlannedField[] {
  const allow = allowed ? allowed[subject] ?? [] : null;
  return plan.fields.filter((f) =>
    f.subject === subject && f.action === 'enrich' && String(f.source ?? '') === sourceId
    && (allow === null || allow.includes(f.attribute)));
}

/**
 * Enrich several prospects from ONE named provider, under a hard call budget.
 *
 * It composes, and does not re-implement. `executeProspectEnrichment`'s path is
 * reused: one tenant-statuses resolution feeds both the planner and the
 * executor, and `executePlannedField` makes every call with
 * `requireAttemptRecord`. What it adds is batching:
 *
 *  - ONE provider call per prospect per subject. The planned `enrich` fields
 *    for that subject and source go as one attribute set (`alsoFields`), so a
 *    provider that answers a whole person in one paid call is paid once.
 *  - a BUDGET. Counted from the executor's own `providerCalled`, so a refusal
 *    before egress costs nothing. Once the budget is spent, the remaining work
 *    is reported `skipped_budget`, never silently dropped.
 *  - SEQUENTIAL execution, so the budget check is exact and a tenant's provider
 *    rate limit is never hammered in parallel.
 *
 * Fields the planner did not mark `enrich` from this source are never
 * executed: the planner's verdict is quoted, never overridden.
 */
export async function executeProspectEnrichmentBatch(
  input: ExecuteProspectEnrichmentBatchInput,
): Promise<ExecuteProspectEnrichmentBatchResult> {
  const sourceId = String(input.sourceId ?? '').trim();
  if (!sourceId) throw new Error('executeProspectEnrichmentBatch: sourceId is required');
  const ids = [...new Set((input.prospectIds ?? []).map((p) => String(p ?? '').trim()).filter(Boolean))];
  if (ids.length === 0) throw new Error('executeProspectEnrichmentBatch: at least one prospectId is required');
  if (ids.length > MAX_ENRICHMENT_BATCH_PROSPECTS) {
    throw new Error(`executeProspectEnrichmentBatch: at most ${MAX_ENRICHMENT_BATCH_PROSPECTS} prospects per run`);
  }
  const requested = Number(input.maxProviderCalls);
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error('executeProspectEnrichmentBatch: maxProviderCalls must be a positive integer');
  }
  const budget = Math.min(requested, MAX_ENRICHMENT_BATCH_PROVIDER_CALLS);
  const subjects = input.subjects?.length ? [...new Set(input.subjects)] : (['person', 'account'] as const);

  // Resolved ONCE for the run and fed to both planner and executor (see
  // PI-DEFECT-001 in `executeProspectEnrichment`).
  const statuses = input.statuses ?? await tenantSourceStatuses(input.organizationId);
  const planPorts = input.planPorts ?? defaultEnrichmentPorts();
  const ports = input.ports ?? defaultExecuteEnrichmentPorts();

  const rows: BatchEnrichmentRow[] = [];
  let providerCalls = 0;
  let budgetExhausted = false;

  for (const prospectId of ids) {
    if (budgetExhausted) {
      for (const subject of subjects) rows.push({ prospectId, subject, status: 'skipped_budget' });
      continue;
    }
    let planned: Awaited<ReturnType<typeof planProspectEnrichment>>;
    try {
      planned = await planProspectEnrichment({
        organizationId: input.organizationId,
        prospectId,
        coverage: ingestionEnrichmentCoverage({ statuses }),
        stalenessDays: input.stalenessDays,
        now: input.now,
      }, planPorts);
    } catch (e) {
      for (const subject of subjects) {
        rows.push({ prospectId, subject, status: 'failed', error: e instanceof Error ? e.name : 'Error' });
      }
      continue;
    }
    const { plan, snapshot } = planned;

    for (const subject of subjects) {
      const fields = selectBatchFields(plan, subject, sourceId, input.allowedAttributes);
      if (fields.length === 0) { rows.push({ prospectId, subject, status: 'nothing_planned' }); continue; }
      if (providerCalls >= budget) {
        budgetExhausted = true;
        rows.push({ prospectId, subject, status: 'skipped_budget' });
        continue;
      }
      try {
        const execution = await executePlannedField({
          plan,
          field: fields[0],
          alsoFields: fields.slice(1),
          snapshot,
          statuses,
          // User-initiated, like the single-field route: no lease, but a lost
          // attempt row must never become an unrecorded paid call.
          requireAttemptRecord: true,
          adapter: input.adapter,
          recorder: input.recorder,
        }, ports);
        if (execution.providerCalled) providerCalls += 1;
        rows.push({
          prospectId,
          subject,
          status: 'executed',
          attributes: execution.attributes ?? [execution.attribute],
          outcome: execution.outcome,
          refusal: execution.refusal,
          providerCalled: execution.providerCalled,
        });
      } catch (e) {
        // `AttemptRecordRequiredError` is thrown BEFORE adapter, credential and
        // egress by contract, so it spent nothing. Any other throw may have
        // happened after egress and is counted: an over-count stops early, an
        // under-count overspends.
        // `EnrichmentOperatorReviewRequired` likewise refuses before any egress
        // (a previously paid answer was not stored: the rule sends it to review).
        if (!(e instanceof Error && (e.name === 'AttemptRecordRequiredError' || e.name === 'EnrichmentOperatorReviewRequired'))) {
          providerCalls += 1;
        }
        rows.push({ prospectId, subject, status: 'failed', error: e instanceof Error ? e.name : 'Error' });
      }
    }
  }

  return { providerCalls, budgetExhausted, rows };
}

export interface BatchEnrichmentEstimate {
  /** Provider calls the run would make, at most: one per prospect per subject with work, capped by the budget. */
  readonly estimatedProviderCalls: number;
  readonly calls: ReadonlyArray<{ readonly prospectId: string; readonly subject: 'person' | 'account'; readonly attributes: readonly string[] }>;
  /** Prospects whose plan could not be read; they would fail the same way in the run. */
  readonly unreadable: readonly string[];
  /** Echoed back by the run; a run whose recomputed estimate differs is refused. */
  readonly estimateHash: string;
}

/**
 * PREVIEW a batch run: plan every prospect exactly as the run would, make NO
 * provider call, and report the calls and attribute sets the run would use.
 * Selection is `selectBatchFields`, shared with the run.
 */
export async function previewProspectEnrichmentBatch(
  input: Omit<ExecuteProspectEnrichmentBatchInput, 'ports' | 'adapter' | 'recorder'>,
): Promise<BatchEnrichmentEstimate> {
  const sourceId = String(input.sourceId ?? '').trim();
  const ids = [...new Set((input.prospectIds ?? []).map((p) => String(p ?? '').trim()).filter(Boolean))];
  if (!sourceId || ids.length === 0 || ids.length > MAX_ENRICHMENT_BATCH_PROSPECTS) {
    throw new Error('previewProspectEnrichmentBatch: invalid input');
  }
  const requested = Number(input.maxProviderCalls);
  if (!Number.isInteger(requested) || requested < 1) throw new Error('previewProspectEnrichmentBatch: maxProviderCalls must be a positive integer');
  const budget = Math.min(requested, MAX_ENRICHMENT_BATCH_PROVIDER_CALLS);
  const subjects = input.subjects?.length ? [...new Set(input.subjects)] : (['person', 'account'] as const);
  const statuses = input.statuses ?? await tenantSourceStatuses(input.organizationId);
  const planPorts = input.planPorts ?? defaultEnrichmentPorts();

  const calls: Array<{ prospectId: string; subject: 'person' | 'account'; attributes: string[] }> = [];
  const unreadable: string[] = [];
  for (const prospectId of ids) {
    let plan;
    try {
      plan = (await planProspectEnrichment({
        organizationId: input.organizationId, prospectId,
        coverage: ingestionEnrichmentCoverage({ statuses }),
        stalenessDays: input.stalenessDays, now: input.now,
      }, planPorts)).plan;
    } catch {
      unreadable.push(prospectId);
      continue;
    }
    for (const subject of subjects) {
      const fields = selectBatchFields(plan, subject, sourceId, input.allowedAttributes);
      if (fields.length) calls.push({ prospectId, subject, attributes: [...new Set(fields.map((f) => f.attribute))].sort() });
    }
  }
  const capped = calls.slice(0, budget);
  const { createHash } = await import('crypto');
  const estimateHash = createHash('sha256').update(JSON.stringify({
    org: input.organizationId, sourceId, budget, calls: capped, unreadable,
  })).digest('hex');
  return { estimatedProviderCalls: capped.length, calls: capped, unreadable, estimateHash };
}
