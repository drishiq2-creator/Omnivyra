/**
 * CSV import owner UAT (2026-12-07) - ONE file summary, shown on every step after a file is read
 * (mapping, confirm, results), so the tenant always knows which file, which company and where they are.
 *
 * The row counts come from `importRowCounts` over the wizard's single `applyMapping` result, so this line
 * reads the same on every page and always reconciles: total = importable + rejected + not sent.
 *
 * "Change file" is offered only while it is safe (mapping / confirm, nothing running). It discards every
 * file-derived decision; the wizard owns that reset.
 */

import React from 'react';
import { Building2, FileText } from 'lucide-react';
import type { ImportRowCounts } from '@/lib/prospects/import/importRowCounts';

export type ImportStage = 'map' | 'preview' | 'confirm' | 'running' | 'results';

/** Owner brief §9: Upload -> Mapping -> Validation -> Preview -> Confirmation -> Results. */
const STEPS = ['Upload', 'Mapping', 'Validation', 'Preview', 'Confirmation', 'Results'] as const;
const CURRENT_STEP: Readonly<Record<ImportStage, (typeof STEPS)[number]>> = {
  map: 'Mapping',
  preview: 'Preview',
  confirm: 'Confirmation',
  running: 'Confirmation',
  results: 'Results',
};
const STAGE_LABELS: Readonly<Record<ImportStage, string>> = {
  map: 'Mapping',
  preview: 'Preview',
  confirm: 'Confirmation',
  running: 'Confirmation - importing',
  results: 'Results',
};

/** Bytes as a person reads them. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export default function ImportFileSummary({
  fileName,
  fileSize = 0,
  columnCount,
  excludedRows = 0,
  companyName,
  stage,
  unresolvedCount,
  counts,
  onChangeFile,
}: {
  fileName: string;
  /** The original file's size in bytes. */
  fileSize?: number;
  columnCount: number;
  /** Rows the file check left out before mapping (more values than headings). Not part of `counts`. */
  excludedRows?: number;
  /** As CompanyContext already knows it; never invented. */
  companyName?: string;
  stage: ImportStage;
  /** Columns that still need a decision or block the import. */
  unresolvedCount: number;
  counts: ImportRowCounts;
  /** Present only when changing the file is safe. */
  onChangeFile?: () => void;
}) {
  return (
    <section
      className="rounded-2xl border border-gray-200 bg-white px-5 py-4 shadow-sm"
      aria-label="Import summary"
      data-testid="import-file-summary"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="flex items-center gap-2 text-sm font-semibold text-gray-900">
            <FileText className="h-4 w-4 shrink-0 text-purple-500" aria-hidden="true" />
            <span className="truncate" title={fileName} data-testid="summary-file-name">{fileName}</span>
          </p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-600">
            <span data-testid="summary-file-size">{formatFileSize(fileSize)}</span>
            <span data-testid="summary-rows">
              {plural(counts.total, 'row', 'rows')}
              {excludedRows > 0 ? ` (+${plural(excludedRows, 'row', 'rows')} left out by the file check)` : ''}
            </span>
            <span data-testid="summary-columns">{plural(columnCount, 'column', 'columns')}</span>
            <span className="inline-flex items-center gap-1" data-testid="summary-company">
              <Building2 className="h-3.5 w-3.5 text-gray-400" aria-hidden="true" />
              {companyName && companyName.trim() !== '' ? companyName : 'The selected company'}
            </span>
          </p>
        </div>

        <div className="flex items-center gap-3">
          <span
            className="rounded-full bg-purple-100 px-3 py-1 text-xs font-semibold text-purple-700"
            data-testid="summary-stage"
          >
            {STAGE_LABELS[stage]}
          </span>
          {onChangeFile ? (
            <button
              type="button"
              onClick={onChangeFile}
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 transition hover:bg-gray-50"
            >
              Change file
            </button>
          ) : null}
        </div>
      </div>

      <ol className="mt-3 flex flex-wrap items-center gap-1 text-xs" aria-label="Import stages" data-testid="summary-steps">
        {STEPS.map((step, i) => {
          const current = STEPS.indexOf(CURRENT_STEP[stage]);
          const state = i < current ? 'done' : i === current ? 'current' : 'todo';
          return (
            <li
              key={step}
              aria-current={state === 'current' ? 'step' : undefined}
              className={`rounded-full px-2 py-0.5 ${
                state === 'current' ? 'bg-purple-600 font-semibold text-white'
                  : state === 'done' ? 'bg-purple-50 text-purple-800' : 'bg-gray-100 text-gray-500'
              }`}
            >
              {state === 'done' ? '✓ ' : ''}{step}
            </li>
          );
        })}
      </ol>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-gray-100 pt-3 text-xs">
        <p className="text-gray-700" data-testid="import-row-counts">
          <span className="font-semibold" data-testid="count-total">{counts.total.toLocaleString()}</span>
          {counts.total === 1 ? ' row = ' : ' rows = '}
          <span className="font-semibold text-emerald-700" data-testid="count-importable">{counts.importable.toLocaleString()}</span>
          {' importable + '}
          <span className="font-semibold text-rose-700" data-testid="count-rejected">{counts.rejected.toLocaleString()}</span>
          {' will be rejected + '}
          <span className="font-semibold text-amber-700" data-testid="count-withheld">{counts.withheld.toLocaleString()}</span>
          {' will not be sent'}
        </p>
        <p className="text-gray-600" data-testid="import-row-overlaps">
          Of the {counts.importable.toLocaleString()} importable: {counts.suppressed.toLocaleString()} marked do-not-contact
          (imported as suppressed) · {counts.needsReview.toLocaleString()} with values to review
          {counts.suppressedAndNeedsReview > 0 ? ` (${counts.suppressedAndNeedsReview.toLocaleString()} in both)` : ''} ·
          duplicates are checked during the import. A blank opt-out is never treated as consent.
        </p>
        <p
          className={unresolvedCount > 0 ? 'font-medium text-amber-700' : 'text-gray-500'}
          data-testid="summary-unresolved"
        >
          {unresolvedCount === 0
            ? 'No columns need a decision'
            : `${plural(unresolvedCount, 'column needs', 'columns need')} a decision`}
        </p>
      </div>
    </section>
  );
}
