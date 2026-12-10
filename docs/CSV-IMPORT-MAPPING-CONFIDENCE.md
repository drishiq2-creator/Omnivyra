# CSV import: mapping confidence

Owner brief 2026-12-07 ("AI maps, the user reviews"). The source of truth is
`lib/prospects/import/mappingConfidence.ts`; this note restates it.

## Inputs

Only what the existing mapping engine already returns for each column (`/api/lead-ingestion/mapping-proposal`):

- the deterministic evidence tokens from `backend/services/leadMapping/mappingScorer.ts` (`scoreCandidate`):
  `exact_synonym`, `canonical_key_match`, `token_overlap:r`, `samples_conform`, `samples_coercible`,
  `samples_incompatible`, `approved_profile`, `value_shape`, `enum_match:r`, `description_agreement:r`, `model_vote`;
- the engine's status (`high_confidence_suggestion`, `approved_profile_match`, `review_required`,
  `validation_failed`, `rejected_by_tenant`, `unmapped`), its escalation question (`ambiguity`) and its sample
  validation;
- the model's self-reported confidence (`model.selfReportedConfidence`) - one small, capped input.

The engine's own `candidate.score` is not shown. No server, engine, parser or schema change.

## Formula (points, clamped to 0..100)

| evidence | points |
|---|---|
| exact synonym or canonical key | 55 |
| token overlap r | 35 x r |
| sample values conform / coercible / incompatible | 35 / 15 / -40 |
| this tenant's approved template | 50 |
| value shape check | 10 |
| enum hit rate r | 5 x r |
| source description agreement r | 5 x r |
| engine sample validation failed f of n | -40 x f/n |
| AI proposed it | 10 x the vote's own self-reported confidence c (0..1, clamped; not a number = 0). A zero-confidence vote adds nothing (owner 2026-12-08) |

## Bands

- GREEN >= 90: applied, % shown, changeable, no confirmation required. Also requires: column-name evidence or the
  tenant's template, conforming values (or the template), nothing incompatible, and the engine itself
  auto-applied it with no escalation question. Otherwise the % is capped at 89 and the reason is shown.
- AMBER 50-89: pre-selected, % shown, the tenant confirms or corrects.
- RED < 50: nothing selected, alternatives offered, an explicit decision is required. A `validation_failed` or
  previously rejected suggestion is capped at 49.
- "Review required" (no number): no deterministic evidence at all (no candidate, or only the AI's vote). A
  model-only 0.99 is therefore never GREEN and never shows a number.
- "No match - not imported": the engine found no destination for an ordinary column; it is left out unless the
  tenant chooses one.

## Governance

A contact restriction (by destination: opt-out, email/phone opt-out, consent withdrawn; or by a heading the
shared opt-out screen recognises) is never auto-accepted at any %: the tenant confirms its meaning, scope and
value interpretation explicitly, per column and per destination. It never offers "Ignore". A blank or "no" is
never read as consent. `contactPreferenceGuard` is unchanged and still refuses an unmapped opt-out column.

## Templates

Approved templates are the existing tenant-scoped mapping profiles (`mappingProfileStore`, queried with
`scope='tenant' AND organization_id=<tenant>`). A changed layout (engine `schema_drift`) caps every column at
AMBER; a governance column from a template still needs confirmation.

## Confirmation state (owner brief section 6)

One state per column, computed once in `ImportWizard` (`columnStates`) and used by the row, the counts, the
filters, the file summary and Continue:

- `decidedByUser`: the tenant's own decision is in force (for a restriction: its meaning confirmed for the
  CURRENT destination). The row then shows "User confirmed" (green, with text) and the original AI confidence
  separately ("Original AI confidence: N%"); no prompt or confirm control remains.
- `needsAction`: the band or governance still requires the tenant. Changing a restriction column's destination
  clears its confirmation and asks again; changing an ordinary column is itself the tenant's new decision.

Filters: automatically mapped, user confirmed, review required, unresolved, governance-sensitive.
