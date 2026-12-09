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
 * OVERLAPPING sub-counts of `importable` (owner brief 2026-12-07: "overlaps distinguished"), never added to the total:
 *   suppressed   importable rows carrying an opt-out value the server reads as YES - imported as do-not-contact
 *                (a blank or "no" is NOT consent and is never counted as anything but "no restriction from this file")
 *   needsReview  importable rows that import with a value dropped or a phone saved as entered
 *   suppressedAndNeedsReview  rows in both
 * Duplicates are NOT forecast: the platform checks them during import, so the results page reports them.
 *
 * Advisory, like every forecast in applyMapping: the server validates independently and is the authority.
 */

import { OPT_OUT_TRUE_TOKENS, type ApplyMappingResult, type RowIssue } from './applyMapping';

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
  /** Of `importable`: imported as do-not-contact (an opt-out value read as yes). */
  suppressed: number;
  /** Of `importable`: imported with a value dropped / a phone saved as entered - worth a look. */
  needsReview: number;
  /** Of `importable`: in both of the above. */
  suppressedAndNeedsReview: number;
}

const RESTRICTIONS = ['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn'] as const;
const TRUE_TOKENS = new Set(OPT_OUT_TRUE_TOKENS);
const REVIEW_KINDS: ReadonlySet<RowIssue['kind']> = new Set<RowIssue['kind']>(['value_dropped', 'phone_no_code', 'phone_bad_code']);

/** Same normalisation as the server's yes/no reading (applyMapping optOutClass). */
const readsYes = (v: unknown): boolean =>
  typeof v === 'string' && TRUE_TOKENS.has(v.trim().toLowerCase().replace(/\s+/g, ' '));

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
  const reviewRows = new Set<number>();
  for (const issue of applied.rowIssues) if (REVIEW_KINDS.has(issue.kind)) reviewRows.add(issue.row);
  let suppressed = 0;
  let needsReview = 0;
  let both = 0;
  applied.records.forEach((record, i) => {
    const row = applied.rowNumbers[i];
    if (rejectedRows.has(row)) return;
    const s = RESTRICTIONS.some((k) => readsYes(record[k]));
    const r = reviewRows.has(row);
    if (s) suppressed += 1;
    if (r) needsReview += 1;
    if (s && r) both += 1;
  });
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
    suppressed,
    needsReview,
    suppressedAndNeedsReview: both,
  };
}
