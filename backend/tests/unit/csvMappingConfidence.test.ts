/**
 * CSV import AI mapping (owner brief 2026-12-07) - the evidence-based confidence and its bands.
 *
 *   (a) the % is computed from deterministic evidence; the model's self-report is one capped input and never
 *       the basis of GREEN; band boundaries 49/50/89/90 pinned; a model-only 0.99 is NOT green (no number at all).
 *   (b) a governance (opt-out / restriction) column is never auto-accepted at any confidence.
 *   (c) template: an approved-template column on a CHANGED layout (engine schema_drift question) is not green.
 */

import {
  AMBER_FLOOR,
  GREEN_FLOOR,
  WEIGHTS,
  bandForPercent,
  columnConfidence,
} from '../../../lib/prospects/import/mappingConfidence';
import type { FieldMappingProposalView } from '../../../lib/prospects/import/types';

const proposal = (over: Partial<FieldMappingProposalView> & { evidence?: string[]; target?: string; self?: number | null }): FieldMappingProposalView => {
  const { evidence = [], target = 'jobTitle', self = null, ...rest } = over;
  return {
    sourceField: 'Title',
    status: 'high_confidence_suggestion',
    candidate: { target, entity: 'contact', score: 0.99, evidence, dataTypeCompatibility: 'compatible', transformation: 'trim' },
    alternatives: [],
    ambiguity: null,
    reasoning: 'r',
    requiresTenantApproval: false,
    provenance: 'deterministic',
    validation: null,
    model: self === null ? null : { selfReportedConfidence: self, reasoning: null },
    ...rest,
  };
};

describe('(a) band boundaries', () => {
  it.each([
    [49, true, 'red'], [50, true, 'amber'], [89, true, 'amber'], [90, true, 'green'], [100, true, 'green'],
    [90, false, 'amber'], [0, true, 'red'],
  ] as const)('%i%% (green allowed: %s) -> %s', (p, allowed, band) => {
    expect(bandForPercent(p, allowed)).toBe(band);
  });

  it('the floors are the owner\'s numbers', () => {
    expect([AMBER_FLOOR, GREEN_FLOOR]).toEqual([50, 90]);
  });
});

describe('(a) the percentage is evidence, not the model', () => {
  it('RED-FIRST CONTROL: a model-only 0.99 (engine score 0.99, no name or value evidence) shows NO number and is not green', () => {
    const c = columnConfidence(proposal({ evidence: ['model_vote'], self: 0.99 }));
    expect(c.percent).toBeNull();
    expect(c.band).toBe('review');
    expect(c.label).toBe('Review required');
    expect(c.requiresDecision).toBe(true);
  });

  it('the engine\'s own score is not what is shown (0.99 with no evidence -> no number)', () => {
    expect(columnConfidence(proposal({ evidence: [] })).percent).toBeNull();
  });

  it('exact column name + conforming values, auto-applied by the engine -> 90, GREEN, no decision required', () => {
    const c = columnConfidence(proposal({ evidence: ['exact_synonym', 'samples_conform'] }));
    expect(c).toMatchObject({ percent: 90, band: 'green', label: 'High confidence', requiresDecision: false, governance: false });
  });

  it('the AI adds at most 10 points: an exact name alone (55) + AI 0.99 is AMBER, never green', () => {
    const c = columnConfidence(proposal({ status: 'review_required', evidence: ['exact_synonym', 'model_vote'], self: 0.99 }));
    expect(c.percent).toBe(65);
    expect(c.band).toBe('amber');
    expect(c.requiresDecision).toBe(true);
  });

  it('a partial name + AI at full self-confidence stays RED', () => {
    const c = columnConfidence(proposal({ status: 'review_required', evidence: ['token_overlap:0.50', 'model_vote'], self: 1 }));
    expect(c.percent).toBe(28); // 17.5 + 10
    expect(c.band).toBe('red');
  });

  it('a self-reported confidence WITHOUT a vote adds nothing', () => {
    const a = columnConfidence(proposal({ status: 'review_required', evidence: ['exact_synonym'], self: 1 }));
    expect(a.percent).toBe(55);
  });

  it('incompatible values pull a matching name down to RED', () => {
    const c = columnConfidence(proposal({ status: 'review_required', evidence: ['exact_synonym', 'samples_incompatible'] }));
    expect(c.percent).toBe(15);
    expect(c.band).toBe('red');
  });

  it('a high score the engine still questions (identity-critical) is capped at 89 with the reason', () => {
    const c = columnConfidence(proposal({
      target: 'email', status: 'review_required', evidence: ['exact_synonym', 'samples_conform', 'model_vote'], self: 0.9,
      ambiguity: { reason: 'identity_critical', question: '"Email" would be used to decide who this record IS.', options: [] },
    }));
    expect(c.percent).toBe(89);
    expect(c.band).toBe('amber');
    expect(c.cap).toMatch(/who this record IS/);
  });

  it('a refused (validation_failed) suggestion is RED even with a matching name', () => {
    const c = columnConfidence(proposal({
      status: 'validation_failed', evidence: ['exact_synonym', 'samples_conform'],
      validation: { samplesConsidered: 5, samplesFailed: 1, failureKind: 'email_shape' },
    }));
    expect(c.band).toBe('red');
    expect(c.percent).toBeLessThan(50);
  });

  it('no candidate: an unmapped ordinary column is "No match - not imported", no number, no decision forced', () => {
    const c = columnConfidence(proposal({ status: 'unmapped', candidate: null }));
    expect(c).toMatchObject({ percent: null, band: 'none', requiresDecision: false });
  });
});

describe('(b) governance is never auto-accepted', () => {
  it.each([
    ['an opt-out destination at 100%', proposal({ sourceField: 'Unsubscribe', target: 'optOut', status: 'approved_profile_match', evidence: ['exact_synonym', 'samples_conform', 'approved_profile'] })],
    ['an exact-name restriction column', proposal({ sourceField: 'emailOptOut', target: 'emailOptOut', evidence: ['canonical_key_match', 'samples_conform'] })],
    ['an opt-out HEADING mapped elsewhere', proposal({ sourceField: 'Unsubscribed', target: 'jobTitle', evidence: ['token_overlap:1.00', 'samples_conform'] })],
    ['an opt-out heading with no candidate', proposal({ sourceField: 'Do Not Contact', status: 'unmapped', candidate: null })],
  ])('%s -> governance, requires a decision', (_l, p) => {
    const c = columnConfidence(p);
    expect(c.governance).toBe(true);
    expect(c.requiresDecision).toBe(true);
  });

  it('CONTROL: the same 100% on an ordinary column needs no decision', () => {
    const c = columnConfidence(proposal({ sourceField: 'Job Title', status: 'approved_profile_match', evidence: ['exact_synonym', 'samples_conform', 'approved_profile'] }));
    expect(c).toMatchObject({ percent: 100, band: 'green', governance: false, template: true, requiresDecision: false });
  });
});

describe('(c) templates', () => {
  it('an approved template on an UNCHANGED layout is green (name + values + template)', () => {
    const c = columnConfidence(proposal({ status: 'approved_profile_match', evidence: ['exact_synonym', 'samples_conform', 'approved_profile'] }));
    expect(c.band).toBe('green');
    expect(c.template).toBe(true);
  });

  it('a template column on a CHANGED layout (engine schema_drift question) is re-reviewed, never green', () => {
    const c = columnConfidence(proposal({
      status: 'review_required', evidence: ['exact_synonym', 'samples_conform'],
      ambiguity: { reason: 'schema_drift', question: "This file's columns differ from the ones you approved before.", options: [] },
    }));
    expect(c.band).toBe('amber');
    expect(c.requiresDecision).toBe(true);
    expect(c.cap).toMatch(/differ from the ones you approved/);
  });
});

describe('owner 2026-12-08: the AI vote adds points only in proportion to its own self-reported confidence', () => {
  // The owner's case: an approved template (50) + conforming values (35) = 85, auto-applied by the engine.
  const templateConform = (self: number | null) => columnConfidence(proposal({
    status: 'approved_profile_match', evidence: ['approved_profile', 'samples_conform', 'model_vote'], self,
  }));

  it('the scenario exists: without any AI vote the evidence is exactly 85, AMBER', () => {
    const c = columnConfidence(proposal({ status: 'approved_profile_match', evidence: ['approved_profile', 'samples_conform'] }));
    expect(c).toMatchObject({ percent: 85, band: 'amber' });
  });

  it('RED-FIRST: a zero-confidence vote adds nothing - stays 85 AMBER (was lifted to 90 GREEN)', () => {
    expect(templateConform(0)).toMatchObject({ percent: 85, band: 'amber', requiresDecision: true });
    expect(templateConform(0).reasons).toContain('AI suggested it');
  });

  it('CONTROL: a full-confidence vote keeps today\'s score (+10 -> 95, GREEN)', () => {
    expect(templateConform(1)).toMatchObject({ percent: 95, band: 'green' });
  });

  it('RED-FIRST: a half-confidence vote scales (+5 -> 90, GREEN; was 93)', () => {
    expect(templateConform(0.5)).toMatchObject({ percent: 90, band: 'green' });
  });

  it('a non-number confidence counts as 0; out-of-range values are clamped to 0..1', () => {
    expect(templateConform(null)).toMatchObject({ percent: 85, band: 'amber' }); // model echo absent
    expect(columnConfidence(proposal({
      status: 'approved_profile_match', evidence: ['approved_profile', 'samples_conform', 'model_vote'],
      model: { selfReportedConfidence: Number.NaN, reasoning: null },
    }))).toMatchObject({ percent: 85 });
    expect(templateConform(-0.5)).toMatchObject({ percent: 85 });
    expect(templateConform(7)).toMatchObject({ percent: 95 });
  });

  it('the AI maximum stays +10', () => {
    expect(WEIGHTS.aiMax).toBe(10);
  });
});

describe('G-2 F-7: any failed sample disqualifies GREEN (defence in depth)', () => {
  const failing = { samplesConsidered: 8, samplesFailed: 1, failureKind: 'email_shape' };

  it('RED-FIRST: 85 from evidence (one of 8 samples failed) + a full AI vote (10 x 1 = 10 -> 95) is NOT lifted to GREEN', () => {
    const c = columnConfidence(proposal({ evidence: ['exact_synonym', 'samples_conform', 'model_vote'], self: 1, validation: failing }));
    expect(c.band).toBe('amber');
    expect(c.percent).toBe(89);
    expect(c.requiresDecision).toBe(true);
    expect(c.cap).toBe('some sample values failed validation');
  });

  it('RED-FIRST: the 89/90 boundary - exactly 90 points with a failed sample shows 89, AMBER', () => {
    // 85 from evidence + a half-confidence vote (10 x 0.5 = 5) = exactly 90 (owner 2026-12-08 scaling).
    const c = columnConfidence(proposal({ evidence: ['exact_synonym', 'samples_conform', 'model_vote'], self: 0.5, validation: failing }));
    expect(c.percent).toBe(GREEN_FLOOR - 1);
    expect(c.band).toBe('amber');
  });

  it('CONTROL: the same evidence and half-confidence vote with NO failed sample is 95 (55 + 35 + 10 x 0.5), GREEN; name + values alone is 90, GREEN; the failed sample alone (85, no AI) stays AMBER', () => {
    // 55 exact name + 35 conforming values = 90; + the vote 10 x 0.5 = 5 -> 95. With one of 8 samples failed,
    // -40 x 1/8 = -5 -> 85 from evidence (the two RED-FIRST tests above).
    expect(columnConfidence(proposal({ evidence: ['exact_synonym', 'samples_conform', 'model_vote'], self: 0.5 }))).toMatchObject({ percent: 95, band: 'green' });
    expect(columnConfidence(proposal({ evidence: ['exact_synonym', 'samples_conform'], validation: { samplesConsidered: 8, samplesFailed: 0, failureKind: 'email_shape' } }))).toMatchObject({ percent: 90, band: 'green' });
    expect(columnConfidence(proposal({ evidence: ['exact_synonym', 'samples_conform'], validation: failing }))).toMatchObject({ percent: 85, band: 'amber' });
  });
});

describe('G-2 F-5: governance is decided by heading / value detection / the CURRENT restriction, not an AI suggestion alone', () => {
  it('RED-FIRST: a weak optOut suggestion on an ordinary heading, column not set to it -> not governance', () => {
    const p = proposal({ sourceField: 'Org', target: 'optOut', status: 'review_required', evidence: ['token_overlap:0.20', 'model_vote'], self: 0.9 });
    expect(columnConfidence(p, null).governance).toBe(false);
  });

  it('CONTROL: the same column SET to the restriction, an opt-out heading, or value-detected IS governance', () => {
    const p = proposal({ sourceField: 'Org', target: 'optOut', status: 'review_required', evidence: ['token_overlap:0.20', 'model_vote'], self: 0.9 });
    expect(columnConfidence(p, 'optOut').governance).toBe(true);
    expect(columnConfidence(p, null, { optOutDetected: true }).governance).toBe(true);
    expect(columnConfidence({ ...p, sourceField: 'Unsubscribe' }, null).governance).toBe(true);
  });
});
