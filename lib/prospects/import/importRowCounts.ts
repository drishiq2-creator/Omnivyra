/**
 * CSV import owner UAT (2026-12-07) - the ONE source of truth for the row counts the wizard shows.
 *
 * Every page (mapping preview, confirm, results) reads these numbers from this helper over the SAME
 * `applyMapping` output, so they cannot disagree. They always reconcile:
 *
 *   total = importable + rejected + withheld
 *
 *   sent        records that will be POSTed (`applied.records`)
 *   rejected    sent rows the server is expected to refuse (no identity, an unreadable opt-out value, a refused
 *               phone) - each row counted once however many reasons it has
 *   importable  sent - rejected
 *   withheld    rows that are NOT sent: a yes/no disagreement between two opt-out columns (never last-wins), or
 *               nothing in the row could be used
 *
 * Advisory, like every forecast in applyMapping: the server validates independently and is the authority.
 */

import type { ApplyMappingResult, RowIssue } from './applyMapping';

export interface ImportRowCounts {
  total: number;
  importable: number;
  rejected: number;
  withheld: number;
  /** Of `withheld`: rows whose opt-out columns disagree. */
  withheldConflicting: number;
  /** Of `withheld`: rows with nothing usable in them. */
  withheldEmpty: number;
  /** importable + rejected: the records that will be sent. */
  sent: number;
}

/** Row issues that mean the SERVER will refuse a sent row (applyMapping's "will be rejected" forecasts). */
const REJECTED_KINDS: ReadonlySet<RowIssue['kind']> = new Set<RowIssue['kind']>([
  'no_identity',
  'opt_out_unreadable',
  'phone_refused',
]);

export function importRowCounts(
  applied: Pick<ApplyMappingResult, 'records' | 'rowNumbers' | 'rowIssues' | 'emptyRows'>,
): ImportRowCounts {
  const sentRows = new Set(applied.rowNumbers);
  const rejectedRows = new Set<number>();
  const conflictRows = new Set<number>();
  for (const issue of applied.rowIssues) {
    if (issue.kind === 'opt_out_conflict') conflictRows.add(issue.row);
    else if (REJECTED_KINDS.has(issue.kind) && sentRows.has(issue.row)) rejectedRows.add(issue.row);
  }
  const sent = applied.records.length;
  const rejected = rejectedRows.size;
  const withheldConflicting = conflictRows.size;
  const withheldEmpty = applied.emptyRows;
  const withheld = withheldConflicting + withheldEmpty;
  return {
    total: sent + withheld,
    importable: sent - rejected,
    rejected,
    withheld,
    withheldConflicting,
    withheldEmpty,
    sent,
  };
}
