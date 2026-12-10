/**
 * PI-LDB — the client-side mapping applier.
 *
 * Turns a retained parse result plus a tenant-confirmed mapping into the
 * `records[]` array that `/api/lead-ingestion/csv` already accepts.
 *
 * ─── WHY THIS RUNS IN THE BROWSER ─────────────────────────────────────────
 * Because the approved design says the file never reaches the server
 * (`pages/api/lead-ingestion/csv.ts` header). The browser holds the rows, so
 * the browser is the only place that can turn them into records. The important
 * consequence is the one this whole flow is built around: once the file is
 * parsed, CHANGING A MAPPING IS A PURE RECOMPUTATION. No upload, no re-read,
 * no round trip. A tenant can correct an ambiguous column and see the effect
 * immediately, as many times as they like, on one upload.
 *
 * ─── IT IS NOT A SECOND VALIDATOR OF RECORD ───────────────────────────────
 * The counts this module produces are ADVISORY — they exist so a tenant learns
 * "412 of 5 000 rows have an unusable email address" BEFORE committing, rather
 * than discovering it in 412 per-record rejections afterwards. The deciding
 * authorities are unchanged and both server-side: `validateManualInput` /
 * `validateNormalizedRecord` in the ingestion contract, and the column
 * allowlist in `prospectIdentity/ingestionBoundary`. If this module and the
 * server ever disagree, the server is right and the import simply reports more
 * failures than were predicted.
 *
 * ─── IT CANNOT NAME A DATABASE COLUMN ─────────────────────────────────────
 * Every destination is a `CsvLeadInput` property name checked against
 * `SUBMITTABLE_TARGETS`. A target outside that set is refused here and reported
 * to the tenant; it is never guessed at, and never passed through hoping the
 * server will cope.
 */

import type { CsvParseResult } from '@/lib/leadIngestion/csvParser';
import { asSuppliedPhone, combinePhone } from '@/lib/leadIngestion/phoneNumber';
import {
  isSubmittableTarget,
  nonSubmittableReason,
  type SubmittableTarget,
} from './submittableTargets';

/**
 * The closed transformation vocabulary, restated structurally rather than
 * imported, because `TransformationName` lives in a backend module and this
 * file is bundled into the browser. The names are the engine's; a name it
 * sends that is not handled here falls back to `trim`, which is lossless.
 */
export type TransformationName =
  | 'none'
  | 'trim'
  | 'lowercase_email'
  | 'digits_only_phone'
  | 'url_to_domain'
  | 'split_full_name'
  | 'parse_integer'
  | 'parse_date'
  | 'split_delimited_list'
  | 'match_enum_value';

/** The canonical data types, for advisory validation only. */
export type CanonicalDataType =
  | 'text'
  | 'email'
  | 'phone'
  | 'url'
  | 'domain'
  | 'integer'
  | 'date'
  | 'enum'
  | 'text[]';

/** One confirmed decision about one source column. */
export interface ResolvedColumn {
  /** The heading exactly as it appears in the file. */
  sourceField: string;
  /** `null` means the tenant chose to ignore this column. */
  target: string | null;
  transformation: TransformationName;
  /** The destination's declared type, used for the advisory checks. */
  dataType: CanonicalDataType | null;
  /** True when the tenant asked for this column to be kept as a note. */
  keepAsNote?: boolean;
}

export interface ResolvedMapping {
  columns: readonly ResolvedColumn[];
}

/** What a column's values did when applied to its destination. */
export interface ColumnOutcome {
  sourceField: string;
  target: string | null;
  /** Rows that had a value for this column at all. */
  populated: number;
  /** Rows whose value could not be used for the destination's type. */
  failed: number;
  /** A type or rule name. NEVER a failing value — those are tenant data. */
  failureKind: string | null;
  /** Set when the destination is recognised but cannot be imported. */
  blockedReason: string | null;
}

/**
 * A problem with ONE row, named by its FILE row number so the tenant can find
 * it in their spreadsheet. Advisory, like every count here.
 */
export interface RowIssue {
  /** The file row number (header = row 1). */
  row: number;
  kind:
    /** A value failed its destination's check and is NOT sent; the row still imports. */
    | 'value_dropped'
    /** The row will be sent but the server will refuse it: no email, phone or reference survived. */
    | 'no_identity'
    /** The row will be sent but the server will refuse it: an opt-out value is not a yes/no. */
    | 'opt_out_unreadable'
    /** Nothing in the row could be used, so it is not sent at all. */
    | 'not_sent'
    /**
     * G review F-1 / G-C C-3: two columns feeding ONE restriction disagree (one
     * says opted out, the other not). The row is NOT SENT - never last-wins.
     */
    | 'opt_out_conflict'
    /** Owner phone feature: the phone was combined with its code column (informational). */
    | 'phone_combined'
    /** Owner phone feature: a national number with no code - saved exactly as entered. */
    | 'phone_no_code'
    /** The phone's code column held something that is not a calling code - phone saved as entered. */
    | 'phone_bad_code'
    /** The phone code contradicts the number, or the number may already contain it: the server refuses the row. */
    | 'phone_refused';
  sourceField?: string;
  target?: string;
  failureKind?: string;
  /** The offending value, shortened. Shown only to the tenant, in their own browser. */
  value?: string;
  /** The identity fields the row still imports on (`value_dropped` only). */
  importedOn?: string[];
  /** The other column of an `opt_out_conflict`. */
  otherSourceField?: string;
  /** `phone_combined`: the number that will be stored. `phone_refused`: the server's reason. */
  detail?: string;
}

export interface ApplyMappingResult {
  /** One per data row, in file order. Ready to POST as `records[]`. */
  records: Array<Record<string, unknown>>;
  /**
   * The FILE row number of each entry in `records` (parallel, same length).
   * CLIENT-ONLY: kept beside the records, never inside them, so it cannot be
   * sent to the server by accident.
   */
  rowNumbers: number[];
  /** Per-row problems, in file order. */
  rowIssues: RowIssue[];
  /**
   * Owner phone feature: the phone each record will be STORED with (parallel to
   * `records`), computed by the same `combinePhone` the server uses - E.164 when
   * a code column was combined, otherwise today's digits. Client-only.
   */
  phonePreview: Array<string | null>;
  /** Per-column advisory outcome, in the mapping's column order. */
  columns: ColumnOutcome[];
  /** Rows that produced no usable field at all and would be rejected. */
  emptyRows: number;
  /** Destinations the tenant approved that cannot be submitted. */
  blocked: Array<{ sourceField: string; target: string; reason: string }>;
  /** Headings packed into `metadata` rather than a canonical field. */
  notedFields: string[];
  /** True when `metadata` had to be truncated to respect the contract's cap. */
  metadataTruncated: boolean;
}

/**
 * The contract's own ceiling. `manualAdapter` refuses a larger `metadata`
 * object outright, so the applier trims to fit rather than letting every record
 * in the batch fail validation for the same structural reason.
 */
const MAX_METADATA_BYTES = 2_048;

/** Targets that take a list rather than a scalar. */
const LIST_TARGETS = new Set<string>(['technologies']);

/** Targets the contract accepts as a number or a numeric string. */
const NUMERIC_TARGETS = new Set<string>([
  'employeeCount',
  'annualRevenue',
  'foundedYear',
]);

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * The server's phone floor (manualAdapter `PHONE_DIGITS`: optional +, then
 * 8-15 digits). A client floor below it would forecast as importable a number
 * the server refuses.
 */
const PHONE_MIN_DIGITS = 8;
const PHONE_MAX_DIGITS = 15;

/** The fields the server accepts as an identity (manualAdapter `validateManualInput`). */
const IDENTITY_FIELDS = ['email', 'phone', 'referenceId'] as const;

/** The opt-out destinations. Their values are passed through trimmed and unchecked. */
const OPT_OUT_TARGETS = new Set<string>(['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn']);

/**
 * The yes/no tokens the server's `parseOptOutValue` accepts (manualAdapter.ts),
 * restated because this bundle cannot import the server module. A contract test
 * (`csvClientOptOutContract.test.ts`) proves every token here parses on the
 * server and that a value outside it is refused there. Used ONLY to FORECAST a
 * refusal: the value is still sent unchanged and the server decides.
 */
export const OPT_OUT_TOKENS: readonly string[] = [
  'true', 'yes', 'y', '1', 'opted out', 'unsubscribed',
  'false', 'no', 'n', '0',
];
const OPT_OUT_TOKEN_SET = new Set(OPT_OUT_TOKENS);

/** The subset of `OPT_OUT_TOKENS` the server reads as TRUE (opted out). */
export const OPT_OUT_TRUE_TOKENS: readonly string[] = ['true', 'yes', 'y', '1', 'opted out', 'unsubscribed'];
const OPT_OUT_TRUE_SET = new Set(OPT_OUT_TRUE_TOKENS);

/** Tenant-facing names of the four restriction destinations. */
export const CONTACT_PREFERENCE_LABELS: Readonly<Record<string, string>> = {
  optOut: 'Opted out (all channels)',
  emailOptOut: 'Opted out of email',
  phoneOptOut: 'Opted out of calls',
  consentWithdrawn: 'Consent withdrawn',
};

/** How the server will read an opt-out value (same normalisation as the server). */
function optOutClass(raw: string): 'true' | 'false' | 'unreadable' {
  const token = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (OPT_OUT_TRUE_SET.has(token)) return 'true';
  if (token === '' || OPT_OUT_TOKEN_SET.has(token)) return 'false';
  return 'unreadable';
}

/** True when the server will read `raw` as a yes/no (same normalisation as the server). */
export function isReadableOptOutValue(raw: string): boolean {
  const token = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  return token === '' || OPT_OUT_TOKEN_SET.has(token);
}

const MAX_SHOWN_VALUE = 60;
const shorten = (v: string): string => (v.length > MAX_SHOWN_VALUE ? `${v.slice(0, MAX_SHOWN_VALUE)}…` : v);
const DIGITS = /\d/g;

/* ────────────────────────────────────────────────────────────────────────────
 * Transformations. A CLOSED set, each a named pure function. There is no
 * "apply this expression" path, by construction: a mapping decision can never
 * become code execution.
 * ──────────────────────────────────────────────────────────────────────────*/

function digitsOnly(raw: string): string {
  const plus = raw.trimStart().startsWith('+') ? '+' : '';
  const digits = raw.match(DIGITS)?.join('') ?? '';
  return digits ? `${plus}${digits}` : '';
}

function urlToDomain(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  // Tolerate a bare domain, which is what most exports actually contain.
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const host = new URL(candidate).hostname.toLowerCase();
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch {
    return '';
  }
}

function splitDelimitedList(raw: string): string[] {
  return raw
    .split(/[,;|]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Splits a combined name for a first/last destination.
 *
 * Deliberately simple: first token is the given name, the remainder is the
 * family name. It does not attempt particles, suffixes or ordering
 * conventions, because a clever guess that is wrong for a whole file is worse
 * than a plain rule a tenant can see and correct per column.
 */
function splitFullName(raw: string, target: string): string {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (target === 'firstName') return parts[0];
  if (target === 'lastName') return parts.length > 1 ? parts.slice(1).join(' ') : '';
  return raw.trim();
}

/** Applies one named transformation. Returns `null` when the value is unusable. */
function transform(
  raw: string,
  transformation: TransformationName,
  target: string,
): string | string[] | number | null {
  const value = raw.trim();
  if (value === '') return null;

  switch (transformation) {
    case 'lowercase_email':
      return value.toLowerCase();
    case 'digits_only_phone': {
      const digits = digitsOnly(value);
      return digits === '' ? null : digits;
    }
    case 'url_to_domain': {
      const domain = urlToDomain(value);
      return domain === '' ? null : domain;
    }
    case 'split_full_name': {
      const part = splitFullName(value, target);
      return part === '' ? null : part;
    }
    case 'parse_integer': {
      const digits = value.replace(/[^\d-]/g, '');
      if (digits === '' || digits === '-') return null;
      const n = Number(digits);
      return Number.isFinite(n) ? n : null;
    }
    case 'parse_date': {
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    case 'split_delimited_list': {
      const list = splitDelimitedList(value);
      return list.length === 0 ? null : list;
    }
    // `match_enum_value` resolves against the destination's enum, which lives
    // in the server-side registry. Trimming is the honest client-side share of
    // that work; the server decides whether the value is a member.
    case 'match_enum_value':
    case 'trim':
    case 'none':
    default:
      return value;
  }
}

/**
 * Advisory type check, run AFTER the transformation. Returns a rule name when
 * the value will not survive the server's own validation, or `null` when it
 * looks usable.
 */
function typeFailure(
  value: string | string[] | number,
  dataType: CanonicalDataType | null,
  target: string,
): string | null {
  if (dataType === 'email' || target === 'email') {
    return typeof value === 'string' && EMAIL_SHAPE.test(value) ? null : 'email_shape';
  }
  if (dataType === 'phone' || target === 'phone') {
    const digits = typeof value === 'string' ? value.replace(/\D/g, '') : '';
    // The server's own floor and ceiling: 8-15 digits.
    return digits.length >= PHONE_MIN_DIGITS && digits.length <= PHONE_MAX_DIGITS ? null : 'phone_digits';
  }
  if (dataType === 'integer' || NUMERIC_TARGETS.has(target)) {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? null : 'not_an_integer';
  }
  if (dataType === 'date') {
    const d = new Date(typeof value === 'number' ? value : String(value));
    return Number.isNaN(d.getTime()) ? null : null;
  }
  if (dataType === 'domain' || dataType === 'url') {
    return typeof value === 'string' && value.includes('.') ? null : 'not_a_domain';
  }
  return null;
}

/** Keeps `metadata` inside the contract's byte ceiling without failing records. */
function fitMetadata(notes: Record<string, string>): {
  metadata: Record<string, string> | null;
  truncated: boolean;
} {
  const keys = Object.keys(notes);
  if (keys.length === 0) return { metadata: null, truncated: false };

  let current = { ...notes };
  let truncated = false;
  // Drop the longest note first — losing one verbose column is better than
  // losing every short one, and better than the whole record being refused.
  while (
    keys.length > 0 &&
    new TextEncoder().encode(JSON.stringify(current)).length > MAX_METADATA_BYTES
  ) {
    const longest = Object.entries(current).sort((a, b) => b[1].length - a[1].length)[0];
    if (!longest) break;
    delete current[longest[0]];
    truncated = true;
    if (Object.keys(current).length === 0) {
      current = {};
      break;
    }
  }

  return {
    metadata: Object.keys(current).length > 0 ? current : null,
    truncated,
  };
}

/**
 * Applies a confirmed mapping to a retained parse result.
 *
 * `organizationId` is NOT set here. The route derives the tenant from the
 * authenticated `company_id` query parameter and REFUSES a body that names
 * one (`pages/api/lead-ingestion/csv.ts`), so putting it on a record would
 * make every request a 400. The adapter receives the verified tenant from the
 * orchestrator instead.
 */
export function applyMapping(
  parsed: Pick<CsvParseResult, 'headers' | 'rows'> & { rowNumbers?: readonly number[] },
  mapping: ResolvedMapping,
): ApplyMappingResult {
  const blocked: ApplyMappingResult['blocked'] = [];
  const notedFields: string[] = [];

  // Resolve each decision to a column index once, so the row loop does no
  // lookups and a 50 000-row file costs one pass.
  interface Plan {
    index: number;
    sourceField: string;
    target: SubmittableTarget | null;
    transformation: TransformationName;
    dataType: CanonicalDataType | null;
    keepAsNote: boolean;
    outcome: ColumnOutcome;
  }

  const plans: Plan[] = [];
  const outcomes: ColumnOutcome[] = [];

  for (const column of mapping.columns) {
    const index = parsed.headers.indexOf(column.sourceField);
    const outcome: ColumnOutcome = {
      sourceField: column.sourceField,
      target: column.target,
      populated: 0,
      failed: 0,
      failureKind: null,
      blockedReason: null,
    };

    // A heading the mapping names but the file does not have. Reported, not
    // thrown: the other columns' work is still good.
    if (index === -1) {
      outcome.blockedReason = 'This column is not in the uploaded file.';
      outcomes.push(outcome);
      continue;
    }

    const keepAsNote = column.keepAsNote === true;
    if (keepAsNote) notedFields.push(column.sourceField);

    if (column.target === null) {
      outcomes.push(outcome);
      plans.push({
        index,
        sourceField: column.sourceField,
        target: null,
        transformation: column.transformation,
        dataType: column.dataType,
        keepAsNote,
        outcome,
      });
      continue;
    }

    if (!isSubmittableTarget(column.target)) {
      const reason =
        nonSubmittableReason(column.target) ??
        `"${column.target}" is not a destination this import can write to.`;
      outcome.blockedReason = reason;
      blocked.push({ sourceField: column.sourceField, target: column.target, reason });
      outcomes.push(outcome);
      continue;
    }

    outcomes.push(outcome);
    plans.push({
      index,
      sourceField: column.sourceField,
      target: column.target,
      transformation: column.transformation,
      dataType: column.dataType,
      keepAsNote,
      outcome,
    });
  }

  const records: Array<Record<string, unknown>> = [];
  const phonePreview: Array<string | null> = [];
  const rowNumbers: number[] = [];
  const rowIssues: RowIssue[] = [];
  let emptyRows = 0;
  let metadataTruncated = false;

  parsed.rows.forEach((row, rowIndex) => {
    // Header is row 1, so the first data row is row 2 when the parser gave no numbers.
    const fileRow = parsed.rowNumbers?.[rowIndex] ?? rowIndex + 2;
    const record: Record<string, unknown> = {};
    const notes: Record<string, string> = {};
    const dropped: RowIssue[] = [];
    const unreadableOptOut: RowIssue[] = [];
    const conflicts: RowIssue[] = [];
    /** Which column supplied each restriction value in this row. */
    const restrictionFrom: Record<string, string> = {};
    let assigned = 0;
    let phonePlan: { plan: Plan; raw: string } | null = null;

    for (const plan of plans) {
      const raw = row[plan.index] ?? '';
      if (raw.trim() === '') continue;
      plan.outcome.populated += 1;

      if (plan.keepAsNote) {
        notes[plan.sourceField] = raw.trim();
      }

      if (plan.target === null) continue;

      // Opt-out values: trimmed and sent as they are. NO client type check -
      // the server's strict parser is the only one, so a value the browser
      // dislikes is never dropped (dropping would import the person as
      // contactable). An unreadable one is only FORECAST as a refusal.
      if (OPT_OUT_TARGETS.has(plan.target)) {
        // G review F-1: a second column for the SAME restriction never simply
        // overwrites the first. Agreement keeps the value; an unreadable value
        // is kept so the server refuses the row; a yes/no DISAGREEMENT keeps the
        // "opted out" value (any-true) AND withholds the row - it is not sent.
        const previous = record[plan.target];
        if (typeof previous === 'string') {
          const before = optOutClass(previous);
          const now = optOutClass(raw);
          if (before === 'unreadable') {
            // keep the value the server will refuse
          } else if (now === 'unreadable') {
            record[plan.target] = raw.trim();
            restrictionFrom[plan.target] = plan.sourceField;
          } else if (before !== now) {
            if (now === 'true') {
              record[plan.target] = raw.trim();
            }
            conflicts.push({
              row: fileRow, kind: 'opt_out_conflict', target: plan.target,
              sourceField: restrictionFrom[plan.target], otherSourceField: plan.sourceField,
            });
          }
        } else {
          record[plan.target] = raw.trim();
          restrictionFrom[plan.target] = plan.sourceField;
          assigned += 1;
        }
        if (!isReadableOptOutValue(raw)) {
          unreadableOptOut.push({
            row: fileRow, kind: 'opt_out_unreadable', sourceField: plan.sourceField,
            target: plan.target, value: shorten(raw.trim()),
          });
        }
        continue;
      }

      const value = transform(raw, plan.transformation, plan.target);
      if (value === null) {
        plan.outcome.failed += 1;
        plan.outcome.failureKind = plan.outcome.failureKind ?? 'not_transformable';
        dropped.push({
          row: fileRow, kind: 'value_dropped', sourceField: plan.sourceField, target: plan.target,
          failureKind: 'not_transformable', value: shorten(raw.trim()),
        });
        continue;
      }

      // The phone is checked AFTER the row, once its code column is known: the
      // server validates the COMBINED number (owner phone feature).
      const failure = plan.target === 'phone' ? null : typeFailure(value, plan.dataType, plan.target);
      if (plan.target === 'phone') phonePlan = { plan, raw };
      if (failure) {
        plan.outcome.failed += 1;
        plan.outcome.failureKind = plan.outcome.failureKind ?? failure;
        dropped.push({
          row: fileRow, kind: 'value_dropped', sourceField: plan.sourceField, target: plan.target,
          failureKind: failure, value: shorten(raw.trim()),
        });
        continue;
      }

      // A list destination accumulates across repeated columns rather than the
      // last one winning, which is what a file with `Tech 1` / `Tech 2` means.
      if (LIST_TARGETS.has(plan.target)) {
        const list = Array.isArray(value) ? value : [String(value)];
        const existing = record[plan.target];
        record[plan.target] = Array.isArray(existing) ? [...existing, ...list] : list;
      } else {
        record[plan.target] = value;
      }
      assigned += 1;
    }

    // ── Owner phone feature: the same combine the server applies ───────────
    const phoneIssues: RowIssue[] = [];
    let storedPhone: string | null = null;
    if (phonePlan && typeof record.phone === 'string') {
      const { plan, raw } = phonePlan;
      const code = typeof record.phoneCountryCode === 'string' && record.phoneCountryCode.trim() !== ''
        ? record.phoneCountryCode
        : undefined;
      const r = combinePhone(record.phone, { callingCode: code });
      if (r?.kind === 'refused') {
        // Sent unchanged so the SERVER refuses the row with this reason.
        storedPhone = asSuppliedPhone(record.phone);
        phoneIssues.push({ row: fileRow, kind: 'phone_refused', sourceField: plan.sourceField, value: shorten(raw.trim()), detail: r.message });
      } else {
        const effective = r && code !== undefined && r.kind !== 'unchanged' ? r.phone : record.phone;
        const failure = typeFailure(effective, 'phone', 'phone');
        if (failure) {
          plan.outcome.failed += 1;
          plan.outcome.failureKind = plan.outcome.failureKind ?? failure;
          dropped.push({
            row: fileRow, kind: 'value_dropped', sourceField: plan.sourceField, target: 'phone',
            failureKind: failure, value: shorten(raw.trim()),
          });
          delete record.phone;
          assigned -= 1;
        } else {
          storedPhone = asSuppliedPhone(effective);
          if (r?.kind === 'combined' && code !== undefined) {
            phoneIssues.push({ row: fileRow, kind: 'phone_combined', sourceField: plan.sourceField, value: shorten(raw.trim()), detail: r.phone });
          } else if (r?.kind === 'unchanged' && r.why === 'bad_code') {
            phoneIssues.push({ row: fileRow, kind: 'phone_bad_code', sourceField: plan.sourceField, value: shorten(String(code)) });
          } else if (r?.kind === 'unchanged' && !record.phone.trim().startsWith('+')) {
            phoneIssues.push({ row: fileRow, kind: 'phone_no_code', sourceField: plan.sourceField });
          }
        }
      }
    }
    // A code with no phone to apply it to is not data on its own.
    if (record.phoneCountryCode !== undefined && record.phone === undefined) {
      delete record.phoneCountryCode;
      assigned -= 1;
    }

    const fitted = fitMetadata(notes);
    if (fitted.truncated) metadataTruncated = true;
    if (fitted.metadata) record.metadata = fitted.metadata;

    if (assigned === 0) {
      emptyRows += 1;
      rowIssues.push(...dropped, { row: fileRow, kind: 'not_sent' });
      return;
    }
    if (conflicts.length > 0) {
      // Withheld: the file contradicts itself about this person's opt-out.
      rowIssues.push(...dropped, ...unreadableOptOut, ...conflicts);
      return;
    }
    records.push(record);
    rowNumbers.push(fileRow);
    phonePreview.push(storedPhone);

    const importedOn = IDENTITY_FIELDS.filter((k) => record[k] !== undefined);
    for (const issue of dropped) rowIssues.push({ ...issue, importedOn: [...importedOn] });
    rowIssues.push(...phoneIssues);
    rowIssues.push(...unreadableOptOut);
    if (importedOn.length === 0) rowIssues.push({ row: fileRow, kind: 'no_identity' });
  });

  return {
    records,
    rowNumbers,
    rowIssues,
    phonePreview,
    columns: outcomes,
    emptyRows,
    blocked,
    notedFields,
    metadataTruncated,
  };
}

/** Plain words for an identity field, for "imported on …". */
const IDENTITY_WORDS: Readonly<Record<string, string>> = {
  email: 'email',
  phone: 'phone',
  referenceId: 'your reference',
};

/** One line per issue, naming the file row. */
export function describeRowIssue(issue: RowIssue): string {
  const column = issue.sourceField ?? issue.target ?? 'a column';
  switch (issue.kind) {
    case 'value_dropped': {
      const on = issue.importedOn ?? [];
      const tail = on.length > 0
        ? `imported on ${on.map((k) => IDENTITY_WORDS[k] ?? k).join(' and ')}`
        : 'the row has no other identity (see below)';
      return `Row ${issue.row}: ${column} '${issue.value ?? ''}' is not valid, dropped; ${tail}`;
    }
    case 'no_identity':
      return `Row ${issue.row} will be rejected: no usable identity (needs an email, a phone or your reference)`;
    case 'phone_combined':
      return `Row ${issue.row}: phone ${issue.value ?? ''} → ${issue.detail ?? ''}`;
    case 'phone_no_code':
      return `Row ${issue.row}: phone has no country code; saved as entered`;
    case 'phone_bad_code':
      return `Row ${issue.row}: phone country code '${issue.value ?? ''}' is not a calling code; phone saved as entered`;
    case 'phone_refused':
      return `Row ${issue.row} will be rejected: phone '${issue.value ?? ''}': ${issue.detail ?? ''}`;
    case 'opt_out_conflict':
      return `Row ${issue.row} will not be sent: '${issue.sourceField ?? ''}' and '${issue.otherSourceField ?? ''}' disagree about ${
        CONTACT_PREFERENCE_LABELS[issue.target ?? ''] ?? issue.target
      }`;
    case 'opt_out_unreadable':
      return `Row ${issue.row} will be rejected: ${column} '${issue.value ?? ''}' is not a yes/no value, and an opt-out is never guessed`;
    case 'not_sent':
    default:
      return `Row ${issue.row} will not be sent: nothing in it could be used`;
  }
}
