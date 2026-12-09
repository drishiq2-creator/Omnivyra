/**
 * CSV import AI mapping experience (owner brief 2026-12-07) - the confidence a tenant SEES for one column's
 * proposed destination, and the band (GREEN / AMBER / RED) that decides what they must do about it.
 *
 * ─── EVIDENCE, NEVER A MODEL'S OPINION OF ITSELF ──────────────────────────
 * The percentage is computed HERE, in the browser, from the deterministic evidence the mapping engine already
 * returns with each candidate (`mappingScorer.scoreCandidate` evidence tokens, the engine's own validation and
 * status). The engine's `candidate.score` is NOT shown and the model's self-reported confidence is at most a small
 * capped input. Formula (points, then clamped to 0..100):
 *
 *   header      exact synonym / canonical key ......................... 55
 *               token overlap r (0..1) ................................. 35 x r
 *   values      sample values conform to the destination type .......... 35
 *               coercible ............................................... 15
 *               incompatible ............................................ -40
 *   template    this tenant approved this header -> target before ..... 50   (same tenant; store-scoped)
 *   value shape engine's value-shape check (calling code / country) .. 10
 *   enum        sample values in the allowed set r ....................... 5 x r
 *   description the source's own field description agrees r ............. 5 x r
 *   validation  engine's deterministic sample validation failed f/n .... -40 x f/n
 *   AI          the model proposed this target, scaled by its own
 *               self-reported confidence c (0..1, clamped; not a number = 0) .. 10 x c   (owner 2026-12-08:
 *               a zero-confidence vote adds nothing; a self-confidence without a vote adds nothing)
 *
 * BANDS: GREEN >= 90, AMBER 50..89, RED < 50. GREEN additionally needs ALL of:
 *   - deterministic header evidence (exact synonym / canonical key) or this tenant's approved template,
 *   - sample values that conform (or the template), and none incompatible,
 *   - the engine itself auto-applied it (status high_confidence_suggestion / approved_profile_match) with no
 *     escalation question (identity-critical, competing columns, changed layout, ...).
 * When any of those is missing the shown percentage is capped at 89 (AMBER) and the reason is stated.
 * A refused (validation_failed / rejected_by_tenant) suggestion is capped at 49 (RED).
 * With NO deterministic evidence at all (no candidate, or only the AI's vote) no number is shown: the column is
 * "Review required". A model-only 0.99 therefore never shows a number, let alone GREEN.
 *
 * ─── GOVERNANCE OVERRIDES EVERY BAND ──────────────────────────────────────
 * A contact restriction (opt-out / unsubscribe / consent withdrawn) - by destination, or by a heading the shared
 * opt-out screen recognises - is NEVER auto-accepted at any confidence: it always needs an explicit confirmation
 * of meaning, scope and value interpretation. The opt-out guard (contactPreferenceGuard) is separate and unchanged.
 */

import { contactPreferenceHeadingKind, isContactPreferenceField } from '@/lib/leadIngestion/contactPreferenceKeys';
import type { FieldMappingProposalView } from './types';

export type ConfidenceBand = 'green' | 'amber' | 'red' | 'review' | 'none';

export const GREEN_FLOOR = 90;
export const AMBER_FLOOR = 50;

export const WEIGHTS = {
  headerExact: 55,
  headerOverlap: 35,
  valuesConform: 35,
  valuesCoercible: 15,
  valuesIncompatible: -40,
  template: 50,
  valueShape: 10,
  enumMatch: 5,
  description: 5,
  validationFailure: -40,
  /** The most the AI vote can add, reached only at self-reported confidence 1 (owner 2026-12-08). */
  aiMax: 10,
} as const;

/** The vote's own confidence as a 0..1 share: clamped, and a non-number (absent, NaN, Infinity) counts as 0. */
export function aiSelfShare(self: unknown): number {
  return typeof self === 'number' && Number.isFinite(self) ? Math.max(0, Math.min(1, self)) : 0;
}

export interface ColumnConfidence {
  /** Null when it cannot be established from evidence ("Review required", no number). */
  percent: number | null;
  band: ConfidenceBand;
  /** Text label for the band - never colour alone. */
  label: string;
  /** Short plain-language reasons, from the evidence. */
  reasons: string[];
  /** Why a high percentage was capped below GREEN, if it was. */
  cap: string | null;
  /** A contact restriction: always needs explicit confirmation of meaning, scope and values. */
  governance: boolean;
  /** Came from this tenant's approved template. */
  template: boolean;
  /** True unless the band is GREEN and the column is not governance-sensitive (or it simply has no match). */
  requiresDecision: boolean;
}

/** Pure: the band for a percentage, given whether every GREEN precondition holds. */
export function bandForPercent(percent: number, greenAllowed: boolean): 'green' | 'amber' | 'red' {
  if (percent >= GREEN_FLOOR && greenAllowed) return 'green';
  if (percent >= AMBER_FLOOR) return 'amber';
  return 'red';
}

const LABELS: Readonly<Record<ConfidenceBand, string>> = {
  green: 'High confidence',
  amber: 'Check this suggestion',
  red: 'Needs a decision',
  review: 'Review required',
  none: 'No match - not imported',
};

const ratio = (evidence: readonly string[], prefix: string): number => {
  const hit = evidence.find((e) => e.startsWith(`${prefix}:`));
  const n = hit ? Number(hit.slice(prefix.length + 1)) : 0;
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
};

/** Is this column governance-sensitive (a contact restriction by destination or by heading)? */
export function isGovernanceColumn(sourceField: string, target: string | null): boolean {
  if (target !== null && isContactPreferenceField(target)) return true;
  return contactPreferenceHeadingKind(sourceField) !== null;
}

/**
 * `currentTarget` is the destination the column has NOW (default: the engine's suggestion). G-2 F-5: governance is
 * decided by the heading, by the opt-out guard's VALUE detection (`opts.optOutDetected`, computed by the wizard from
 * the file) or by a restriction the column is actually set to - never by an AI suggestion the column is not set to.
 */
export function columnConfidence(
  proposal: FieldMappingProposalView,
  currentTarget: string | null = proposal.candidate?.target ?? null,
  opts: { optOutDetected?: boolean } = {},
): ColumnConfidence {
  const candidate = proposal.candidate;
  const governance = opts.optOutDetected === true || isGovernanceColumn(proposal.sourceField, currentTarget);
  const evidence = candidate?.evidence ?? [];
  const template = proposal.status === 'approved_profile_match' || evidence.includes('approved_profile');

  if (!candidate) {
    const band: ConfidenceBand = proposal.status === 'unmapped' && !governance ? 'none' : 'review';
    return {
      percent: null, band, label: LABELS[band], reasons: ['No destination matched this column name.'],
      cap: null, governance, template: false, requiresDecision: band !== 'none' || governance,
    };
  }

  const reasons: string[] = [];
  let points = 0;
  let deterministic = false;

  const headerExact = evidence.includes('exact_synonym') || evidence.includes('canonical_key_match');
  const overlap = ratio(evidence, 'token_overlap');
  if (headerExact) {
    points += WEIGHTS.headerExact; deterministic = true; reasons.push('Column name matches');
  } else if (overlap > 0) {
    points += WEIGHTS.headerOverlap * overlap; deterministic = true; reasons.push('Column name partly matches');
  }

  const conform = evidence.includes('samples_conform');
  const incompatible = evidence.includes('samples_incompatible');
  if (conform) { points += WEIGHTS.valuesConform; deterministic = true; reasons.push('sample values fit'); }
  else if (evidence.includes('samples_coercible')) { points += WEIGHTS.valuesCoercible; deterministic = true; reasons.push('sample values can be converted'); }
  else if (incompatible) { points += WEIGHTS.valuesIncompatible; deterministic = true; reasons.push('sample values do not fit'); }

  if (evidence.includes('approved_profile')) { points += WEIGHTS.template; deterministic = true; reasons.push('your approved template'); }
  if (evidence.includes('value_shape')) { points += WEIGHTS.valueShape; deterministic = true; reasons.push('value shape'); }
  const enumRate = ratio(evidence, 'enum_match');
  if (enumRate > 0) { points += WEIGHTS.enumMatch * enumRate; deterministic = true; }
  const desc = ratio(evidence, 'description_agreement');
  if (desc > 0) { points += WEIGHTS.description * desc; deterministic = true; }

  const validation = proposal.validation;
  // G-2 F-7: ANY failed sample disqualifies GREEN (below), whatever the points - so the capped AI vote can never
  // lift a column with failing values over the floor on its own.
  const anySampleFailed = validation !== null && validation !== undefined && validation.samplesFailed > 0;
  if (validation && validation.samplesConsidered > 0 && validation.samplesFailed > 0) {
    points += WEIGHTS.validationFailure * (validation.samplesFailed / validation.samplesConsidered);
    deterministic = true;
    reasons.push(`${validation.samplesFailed} of ${validation.samplesConsidered} samples failed validation`);
  }

  // AI: one capped input, never on its own.
  // Owner 2026-12-08: the vote adds points ONLY in proportion to its own self-reported confidence. A vote the model
  // itself gives 0 adds nothing (before, a flat +5 lifted template + conforming values from 85 AMBER to 90 GREEN).
  if (evidence.includes('model_vote')) {
    points += WEIGHTS.aiMax * aiSelfShare(proposal.model?.selfReportedConfidence);
    reasons.push('AI suggested it');
  }

  if (!deterministic) {
    return {
      percent: null, band: 'review', label: LABELS.review,
      reasons: [...reasons, 'no column-name or value evidence'], cap: null,
      governance, template, requiresDecision: true,
    };
  }

  let percent = Math.round(Math.max(0, Math.min(100, points)));
  let cap: string | null = null;

  const engineApplied = proposal.status === 'high_confidence_suggestion' || proposal.status === 'approved_profile_match';
  const greenEvidence = (headerExact || template) && (conform || template) && !incompatible && !anySampleFailed;
  if (proposal.status === 'validation_failed' || proposal.status === 'rejected_by_tenant') {
    if (percent >= AMBER_FLOOR) {
      percent = AMBER_FLOOR - 1;
      cap = proposal.status === 'validation_failed' ? 'its values failed validation' : 'you rejected it before';
    }
  } else if (percent >= GREEN_FLOOR && !(engineApplied && proposal.ambiguity === null && greenEvidence)) {
    percent = GREEN_FLOOR - 1;
    cap = proposal.ambiguity?.question
      ?? (anySampleFailed ? 'some sample values failed validation'
        : !greenEvidence ? 'not enough column-name and value evidence' : 'the engine asks for a check');
  }

  const band = bandForPercent(percent, engineApplied && proposal.ambiguity === null && greenEvidence);
  return {
    percent, band, label: LABELS[band], reasons, cap, governance, template,
    requiresDecision: band !== 'green' || governance,
  };
}

/** Human scope of each restriction, for the governance confirmation. */
export const RESTRICTION_SCOPE: Readonly<Record<string, string>> = {
  optOut: 'every channel',
  emailOptOut: 'email only',
  phoneOptOut: 'calls only',
  consentWithdrawn: 'every channel (consent withdrawn)',
};
