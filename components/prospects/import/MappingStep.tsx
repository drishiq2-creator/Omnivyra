/**
 * Step 2 — review, question, correct.
 *
 * ─── THE ACCEPTANCE PROPERTY LIVES HERE ───────────────────────────────────
 * Every control on this screen mutates `decisions`, which is plain React state
 * in the wizard above. The parsed rows are retained separately, so a
 * correction triggers a recomputation of the preview and the validation
 * forecast and NOTHING ELSE. There is no code path from this component back to
 * the file input, and no request is made when a destination changes.
 *
 * Re-asking the server is a SEPARATE, explicit action ("Re-check with the
 * answers above"), offered only because answering an ambiguity can legitimately
 * change what the engine would propose for OTHER columns — a competing-fields
 * question being the obvious case. It re-posts the same headings and the same
 * retained samples. It still does not touch the file.
 *
 * ─── IT NEVER CLAIMS AI IT DID NOT USE ────────────────────────────────────
 * The header badge is driven by `aiAssisted` from the proposal response, which
 * is false whenever the gateway was unreachable. The engine degrades silently
 * and completes deterministically by design, so "AI-assisted" has to be
 * reported from evidence rather than assumed from the fact that we asked.
 */

import React, { useMemo, useState } from 'react';
import { RefreshCw, Sparkles, Terminal } from 'lucide-react';
import { describeRowIssue, type ColumnOutcome, type RowIssue } from '@/lib/prospects/import/applyMapping';
import type { ContactPreferenceBlock } from '@/lib/prospects/import/contactPreferenceGuard';
import type {
  AllowedTargetView,
  MappingProposalResponse,
} from '@/lib/prospects/import/types';
import type { CsvDiagnostic } from '@/lib/leadIngestion/csvParser';
import { contactPreferenceHeadingKind } from '@/lib/leadIngestion/contactPreferenceKeys';
import type { ImportRowCounts } from '@/lib/prospects/import/importRowCounts';
import type { ColumnConfidence } from '@/lib/prospects/import/mappingConfidence';
import MappingPreviewTable from './MappingPreviewTable';
import MappingRow from './MappingRow';
import { aiMappingNotice } from './aiMappingNotices';
import ValidationSummary from './ValidationSummary';

/** How many per-row issues are listed before "and N more". */
const ROW_ISSUES_SHOWN = 50;

type Category = 'auto' | 'confirmed' | 'review' | 'unresolved' | 'notMapped';
type Filter = 'all' | Exclude<Category, 'notMapped'> | 'governance';
const FILTERS: ReadonlyArray<{ key: Filter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'auto', label: 'Automatically mapped' },
  { key: 'confirmed', label: 'User confirmed' },
  { key: 'review', label: 'Review required' },
  { key: 'unresolved', label: 'Unresolved' },
  { key: 'governance', label: 'Governance-sensitive' },
];

export interface ColumnState {
  decidedByUser: boolean;
  needsAction: boolean;
  /** G-2 F-4: an opt-out block or an unsubmittable destination holds this column back. */
  blocked?: boolean;
}

/**
 * Which group a column is in, from THE confirmation state (owner brief §6) and its confidence. A tenant's own
 * decision always wins; a column still needing action is review (AMBER / governance) or unresolved (RED / no
 * evidence); otherwise a GREEN column was mapped automatically.
 */
export function columnCategory(c: ColumnConfidence | undefined, state: ColumnState | undefined): Category {
  if (state?.decidedByUser) return 'confirmed';
  if (state?.blocked) return 'unresolved';
  if (state?.needsAction) return !c || c.band === 'red' || c.band === 'review' || c.band === 'none' ? 'unresolved' : 'review';
  if (c?.band === 'green') return 'auto';
  return 'notMapped';
}

/** The tenant's effective decision for one column. */
export interface Decision {
  target: string | null;
  /** True once the tenant has touched this column, so "unanswered" is knowable. */
  answered: boolean;
  keepAsNote: boolean;
  /** The TENANT made this decision (vs. an automatic GREEN seed). Owner brief §6. */
  byUser?: boolean;
  /** G-2 F-1: the decision before "keep as a note" was ticked, restored when it is unticked. */
  beforeNote?: Decision;
}

export default function MappingStep({
  proposal,
  decisions,
  samples,
  columnOutcomes,
  previewRecords,
  recordCount,
  counts,
  emptyRows,
  diagnostics,
  metadataTruncated,
  blockedByColumn,
  unansweredCount,
  canContinue,
  optOutBlocks = [],
  notOptOutColumns = [],
  onConfirmNotOptOut,
  rowIssues = [],
  confidences = {},
  governanceConfirmed = {},
  columnStates = {},
  optOutColumns = [],
  onGovernanceConfirm,
  reproposing,
  onDecision,
  onKeepAsNote,
  onRepropose,
  onBack,
  onContinue,
}: {
  proposal: MappingProposalResponse;
  decisions: Readonly<Record<string, Decision>>;
  samples: Readonly<Record<string, string[]>>;
  columnOutcomes: readonly ColumnOutcome[];
  previewRecords: ReadonlyArray<Record<string, unknown>>;
  recordCount: number;
  /** Owner UAT 6: the one set of row counts (importRowCounts over the same applied result). */
  counts?: ImportRowCounts;
  emptyRows: number;
  diagnostics: readonly CsvDiagnostic[];
  metadataTruncated: boolean;
  blockedByColumn: Readonly<Record<string, string>>;
  unansweredCount: number;
  canContinue: boolean;
  /** G-2: opt-out-like columns not mapped to a restriction. Each blocks Continue. */
  optOutBlocks?: readonly ContactPreferenceBlock[];
  /** Owner Q3: value-detected columns the tenant confirmed are not opt-outs. */
  notOptOutColumns?: readonly string[];
  onConfirmNotOptOut?: (sourceField: string, confirmed: boolean) => void;
  /** Per-row problems, named by file row number. */
  rowIssues?: readonly RowIssue[];
  /** Evidence-based confidence of each column's AI suggestion (mappingConfidence.ts). */
  confidences?: Readonly<Record<string, ColumnConfidence>>;
  /** Governance: the restriction each column's meaning was explicitly confirmed for. */
  governanceConfirmed?: Readonly<Record<string, string>>;
  onGovernanceConfirm?: (sourceField: string, target: string | null) => void;
  /** Owner brief §6: THE per-column confirmation state, from the wizard. */
  columnStates?: Readonly<Record<string, ColumnState>>;
  /** G-2 F-5: columns the opt-out guard detects by heading or VALUES (never by an AI suggestion alone). */
  optOutColumns?: readonly string[];
  reproposing: boolean;
  onDecision: (sourceField: string, target: string | null) => void;
  onKeepAsNote: (sourceField: string, keep: boolean) => void;
  onRepropose: () => void;
  onBack: () => void;
  onContinue: () => void;
}) {
  const needsReview = useMemo(
    () => proposal.proposals.filter((p) => p.ambiguity !== null),
    [proposal.proposals],
  );

  // Owner UAT 5: an opt-out HEADING (or an exact restriction field name) can never be ignored or kept as a note -
  // the guard (contactPreferenceGuard 'heading') refuses it - so the row does not offer either. The guard itself
  // is unchanged and still refuses such a column whenever it is unmapped.
  // G-2 F-5: likewise for a column the guard detects by its VALUES. An AI restriction suggestion ALONE does not
  // remove Ignore (a weak guess on an ordinary heading must stay ignorable); the column's band still asks for a decision.
  const ignoreRefusedReason = (sourceField: string): string | null => {
    const kind = contactPreferenceHeadingKind(sourceField);
    return kind === 'opt_out' || kind === 'exact' || optOutColumns.includes(sourceField)
      ? 'This looks like an opt-out column, so it cannot be ignored or kept as a note: dropping it would import people who opted out as contactable. Map it to one of the opt-out destinations.'
      : null;
  };

  // G-2 F-2: ONE reading of the server's aiStatus - badge, tooltip and note.
  const ai = aiMappingNotice(proposal);

  const mappedCount = Object.values(decisions).filter((d) => d.target !== null).length;

  const [filter, setFilter] = useState<Filter>('all');
  const categoryCounts = useMemo(() => {
    const counts: Record<Category | 'governance', number> = { auto: 0, confirmed: 0, review: 0, unresolved: 0, notMapped: 0, governance: 0 };
    for (const p of proposal.proposals) {
      counts[columnCategory(confidences[p.sourceField], columnStates[p.sourceField])] += 1;
      if (confidences[p.sourceField]?.governance) counts.governance += 1;
    }
    return counts;
  }, [proposal.proposals, confidences, columnStates]);
  const visibleProposals = useMemo(
    () => proposal.proposals.filter((p) =>
      filter === 'all' ? true
        : filter === 'governance' ? confidences[p.sourceField]?.governance === true
          : columnCategory(confidences[p.sourceField], columnStates[p.sourceField]) === filter),
    [filter, proposal.proposals, confidences, columnStates],
  );
  const targetsByKey = useMemo(() => {
    const map = new Map<string, AllowedTargetView>();
    for (const t of proposal.allowedTargets) map.set(t.key, t);
    return map;
  }, [proposal.allowedTargets]);

  // Two columns pointing at one destination is not refused — the orchestrator
  // takes the record as given — but it is almost always a mistake, and it is
  // cheap to say so here rather than let one column silently win.
  const collisions = useMemo(() => {
    const counts = new Map<string, string[]>();
    for (const [sourceField, decision] of Object.entries(decisions)) {
      if (decision.target === null) continue;
      counts.set(decision.target, [...(counts.get(decision.target) ?? []), sourceField]);
    }
    return [...counts.entries()].filter(([, fields]) => fields.length > 1);
  }, [decisions]);

  return (
    <section className="space-y-6">
      <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Check the destinations</h2>
            <p className="mt-1 max-w-2xl text-sm text-gray-600">
              {mappedCount} of {proposal.proposals.length} columns will be imported. Change any
              destination below — the preview updates immediately and your file does not need to be
              uploaded again.
            </p>
          </div>

          {ai.assisted ? (
            <span
              className="inline-flex items-center gap-1.5 rounded-full bg-purple-100 px-3 py-1 text-xs font-semibold text-purple-700"
              title={ai.tooltip}
              data-testid="ai-status-badge"
              data-ai-state={ai.state}
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              {ai.badge}
            </span>
          ) : (
            <span
              className="inline-flex items-center gap-1.5 rounded-full bg-gray-100 px-3 py-1 text-xs font-semibold text-gray-600"
              title={ai.tooltip}
              data-testid="ai-status-badge"
              data-ai-state={ai.state}
              data-ai-reason={ai.reason ?? ''}
            >
              <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
              {ai.badge}
            </span>
          )}
        </div>

        {/* Saved-mapping state. A read FAILURE is never shown as "none saved":
            `profileRead` says which one happened (PI-LDB D). */}
        {proposal.profile === null && proposal.profileRead === 'unavailable' ? (
          <p className="mt-4 rounded-lg bg-amber-50 px-4 py-2 text-xs text-amber-800" data-testid="saved-mapping-unavailable">
            Your saved mappings could not be checked just now, so none was applied. Please confirm
            these destinations; you can save them again for reuse.
          </p>
        ) : proposal.profile === null ? (
          <p className="mt-4 rounded-lg bg-gray-50 px-4 py-2 text-xs text-gray-600">
            No saved mapping for this file layout yet. Once you confirm these destinations you can
            save them, and the next file with the same columns will reuse them.
          </p>
        ) : proposal.profile.state === 'drifted' ? (
          <p className="mt-4 rounded-lg bg-amber-50 px-4 py-2 text-xs text-amber-800">
            Your saved mapping (version {proposal.profile.version}) was not applied because this
            file&apos;s columns have changed.
            {proposal.profile.addedHeaders.length > 0
              ? ` New: ${proposal.profile.addedHeaders.join(', ')}.`
              : ''}
            {proposal.profile.removedHeaders.length > 0
              ? ` Missing: ${proposal.profile.removedHeaders.join(', ')}.`
              : ''}
          </p>
        ) : proposal.profile.state === 'applied' ? (
          <p className="mt-4 rounded-lg bg-emerald-50 px-4 py-2 text-xs text-emerald-800">
            Reusing the mapping you approved for this file layout (version {proposal.profile.version}
            ).
          </p>
        ) : null}
      </div>

      {/* ONE compact, editable mapping table (owner brief 2026-12-07): replaces the per-question cards. */}
      <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="mapping-review">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-gray-900">Review the mapping</h3>
            <p className="mt-1 text-sm text-gray-600" data-testid="mapping-source-note">
              {/* Owner brief §4 / G-2 F-2: never present deterministic mappings as AI; THE one AI-status message. */}
              {ai.note}{' '}
              High-confidence columns are applied and can be changed; the others need your confirmation or a decision.
              Opt-out columns always need you to confirm what they mean.
            </p>
          </div>
        </div>

        <p className="mt-3 text-sm text-gray-700" data-testid="mapping-category-counts">
          {proposal.proposals.length} column{proposal.proposals.length === 1 ? '' : 's'}: {categoryCounts.auto} automatically mapped ·{' '}
          {categoryCounts.confirmed} user confirmed · {categoryCounts.review} review required ·{' '}
          {categoryCounts.unresolved} unresolved · {categoryCounts.notMapped} not mapped ·{' '}
          {categoryCounts.governance} governance-sensitive
        </p>

        <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Filter columns">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              aria-pressed={filter === f.key}
              onClick={() => setFilter(f.key)}
              className={`rounded-full border px-3 py-1 text-xs font-medium ${
                filter === f.key ? 'border-purple-500 bg-purple-50 text-purple-800' : 'border-gray-300 text-gray-700 hover:bg-gray-50'
              }`}
            >
              {f.label} ({f.key === 'all' ? proposal.proposals.length : categoryCounts[f.key]})
            </button>
          ))}
        </div>

        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500">
                <th scope="col" className="py-2 pr-3 font-medium">CSV column</th>
                <th scope="col" className="py-2 pr-3 font-medium">Destination</th>
                <th scope="col" className="py-2 pr-3 font-medium">Confidence</th>
                <th scope="col" className="py-2 pr-3 font-medium">Your action</th>
                <th scope="col" className="py-2 pr-3 font-medium">Why</th>
              </tr>
            </thead>
            <tbody>
              {visibleProposals.map((p) => {
                const decision = decisions[p.sourceField];
                const target = decision?.target ?? null;
                return (
                  <MappingRow
                    key={p.sourceField}
                    proposal={p}
                    allowedTargets={proposal.allowedTargets}
                    selected={target}
                    samples={samples[p.sourceField] ?? []}
                    blockedReason={blockedByColumn[p.sourceField] ?? null}
                    keepAsNote={decision?.keepAsNote ?? false}
                    ignoreRefusedReason={ignoreRefusedReason(p.sourceField)}
                    confidence={confidences[p.sourceField]}
                    answered={decision?.answered ?? false}
                    governanceConfirmed={target !== null && governanceConfirmed[p.sourceField] === target}
                    decidedByUser={columnStates[p.sourceField]?.decidedByUser}
                    needsAction={columnStates[p.sourceField]?.needsAction}
                    blocked={columnStates[p.sourceField]?.blocked === true}
                    onChange={(next) => onDecision(p.sourceField, next)}
                    onKeepAsNoteChange={(keep) => onKeepAsNote(p.sourceField, keep)}
                    onConfirm={() => onDecision(p.sourceField, target)}
                    onGovernanceConfirm={(checked) => onGovernanceConfirm?.(p.sourceField, checked ? target : null)}
                  />
                );
              })}
            </tbody>
          </table>
          {visibleProposals.length === 0 ? (
            <p className="mt-3 text-sm text-gray-500">No columns in this group.</p>
          ) : null}
        </div>

        {needsReview.length > 0 ? (
          <div className="mt-4">
            <button
              type="button"
              onClick={onRepropose}
              disabled={reproposing}
              className="inline-flex items-center gap-2 rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw className={`h-4 w-4 ${reproposing ? 'animate-spin' : ''}`} aria-hidden="true" />
              {reproposing ? 'Re-checking…' : 'Re-check the other columns with these answers'}
            </button>
            <p className="mt-1 text-xs text-gray-500">
              Optional. Your file is not uploaded again — only the column names and a few sample values are sent.
            </p>
          </div>
        ) : null}

        {collisions.length > 0 ? (
          <div className="mt-4 rounded-lg bg-amber-50 px-4 py-3 text-xs text-amber-800">
            {collisions.map(([collided, fields]) => (
              <p key={collided}>
                <strong>{fields.join(' and ')}</strong> both point at{' '}
                {targetsByKey.get(collided)?.label ?? collided}. Only one value per row can be stored
                there — ignore one, or pick a different destination.
              </p>
            ))}
          </div>
        ) : null}
      </div>

      {/* Forecast. */}
      <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <h3 className="text-base font-semibold text-gray-900">What will happen</h3>
        <div className="mt-3">
          <ValidationSummary
            columns={columnOutcomes}
            recordCount={recordCount}
            counts={counts}
            emptyRows={emptyRows}
            diagnostics={diagnostics}
            degraded={proposal.degraded}
            metadataTruncated={metadataTruncated}
          />
        </div>

        {rowIssues.length > 0 ? (
          <details className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-4" open data-testid="row-issues">
            <summary className="cursor-pointer text-sm font-semibold text-amber-800">
              {rowIssues.length.toLocaleString()} row-level issue{rowIssues.length === 1 ? '' : 's'}
            </summary>
            <ul className="mt-2 space-y-1 text-sm text-amber-900">
              {rowIssues.slice(0, ROW_ISSUES_SHOWN).map((issue, i) => (
                <li key={`${issue.row}-${issue.kind}-${issue.sourceField ?? ''}-${i}`}>{describeRowIssue(issue)}</li>
              ))}
            </ul>
            {rowIssues.length > ROW_ISSUES_SHOWN ? (
              <p className="mt-2 text-xs text-amber-800">
                …and {(rowIssues.length - ROW_ISSUES_SHOWN).toLocaleString()} more.
              </p>
            ) : null}
          </details>
        ) : null}
      </div>

      {/* Preview. */}
      <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <h3 className="text-base font-semibold text-gray-900">Preview</h3>
        <div className="mt-3">
          <MappingPreviewTable
            records={previewRecords}
            allowedTargets={proposal.allowedTargets}
            totalRecords={recordCount}
          />
        </div>
      </div>

      {optOutBlocks.length > 0 ? (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4" data-testid="opt-out-blocks">
          <p className="text-sm font-semibold text-rose-800">
            {optOutBlocks.length} column{optOutBlocks.length === 1 ? '' : 's'} may record that people must not be contacted
          </p>
          <ul className="mt-2 space-y-1 text-sm text-rose-700">
            {optOutBlocks.map((b) => (
              <li key={b.sourceField}>
                {b.message}
                {/* Owner Q3: ONLY a yes/no VALUE detection can be overridden -
                    never a heading match, an exact field name or consent. */}
                {b.overridable && onConfirmNotOptOut ? (
                  <label className="mt-1 flex items-center gap-2 text-xs font-medium text-rose-800">
                    <input
                      type="checkbox"
                      aria-label={`Column '${b.sourceField}' is not an opt-out`}
                      checked={false}
                      onChange={(e) => onConfirmNotOptOut(b.sourceField, e.target.checked)}
                    />
                    This column is not an opt-out
                  </label>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {notOptOutColumns.length > 0 ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" data-testid="not-opt-out-confirmed">
          {notOptOutColumns.map((field) => (
            <label key={field} className="flex items-center gap-2">
              <input
                type="checkbox"
                aria-label={`Column '${field}' is not an opt-out`}
                checked
                onChange={(e) => onConfirmNotOptOut?.(field, e.target.checked)}
              />
              You confirmed column &apos;{field}&apos; is not an opt-out.
            </label>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
        >
          ← Change file
        </button>

        <div className="flex items-center gap-3">
          {unansweredCount > 0 ? (
            <span className="text-xs font-medium text-amber-700">
              {unansweredCount} column{unansweredCount === 1 ? '' : 's'} still need{unansweredCount === 1 ? 's' : ''} a decision
            </span>
          ) : null}
          <button
            type="button"
            onClick={onContinue}
            disabled={!canContinue}
            className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-purple-700 disabled:cursor-not-allowed disabled:bg-gray-300"
          >
            Continue
          </button>
        </div>
      </div>
    </section>
  );
}
