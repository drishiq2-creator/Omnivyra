/**
 * G-2 - the wizard's fail-safe for opt-out columns.
 *
 * An opt-out-like column has exactly TWO outcomes: it is mapped to one of the
 * four contact-restriction fields, or the import does not continue. It is never
 * "ignored" and never "kept as a note" - either would drop it before the server
 * could see it (the server's key screen only sees keys that are SENT), and an
 * opted-out person would import as contactable.
 *
 * Detectors, all client-side:
 *   1. by HEADING - the SAME screen the server applies to record keys
 *      (`lib/leadIngestion/contactPreferenceKeys`, one list for both), plus a
 *      heading that is literally one of the four field names. A CONSENT heading
 *      refuses the file outright (owner Q1).
 *   2. by opt-out WORDS in any value (G review F-2): a status column mixing
 *      states ("subscribed / unsubscribed / cleaned") refuses the file; a pure
 *      yes/no column containing one must be mapped. No override for either.
 *   3. by yes/no VALUES - a column not mapped to a restriction whose non-empty
 *      values are mostly yes/no tokens (F-4: whatever else it is mapped to).
 *      The ONLY detector the tenant may override ("not an opt-out", owner Q3).
 *   4. two columns feeding ONE restriction (F-1) - never last-wins.
 *
 * Over-blocking is deliberate: a false positive costs the tenant one mapping
 * decision or one column removed from the file; a false negative contacts
 * somebody who asked not to be contacted.
 */

import {
  CONTACT_PREFERENCE_FIELDS,
  contactPreferenceHeadingKind,
  isConsentMetadataHeading,
  isContactPreferenceField,
  isNumericConsentMetadataValue,
  isYesNoLikeValue,
} from '@/lib/leadIngestion/contactPreferenceKeys';
import { CONTACT_PREFERENCE_LABELS, OPT_OUT_TOKENS } from './applyMapping';
import { parseCallingCode } from '@/lib/leadIngestion/phoneNumber';

export { CONTACT_PREFERENCE_LABELS };

const FOUR = CONTACT_PREFERENCE_FIELDS.map((f) => CONTACT_PREFERENCE_LABELS[f] ?? f).join(', ');

/** Share of non-empty values that must be yes/no tokens for the yes/no detector to fire. */
export const YES_NO_SHARE = 0.8;

/** The server's limits for recorded "not an opt-out" confirmations (csv route). */
export const MAX_CONFIRMATIONS = 50;
export const MAX_CONFIRMATION_COLUMN_CHARS = 200;

/**
 * G-C C-2: DETECTION tokens are punctuation-tolerant ("Y.", "N.", "yes!") and
 * include "x" (a tick column). This only decides whether a column LOOKS like a
 * yes/no column. Whether a value will be ACCEPTED is decided by the server's
 * strict parseOptOutValue, mirrored by applyMapping's isReadableOptOutValue:
 * "Y." or "x" mapped to a restriction is forecast "will be rejected".
 */
const TOKENS = new Set([...OPT_OUT_TOKENS, 'x']);
const tokenOf = (v: string) =>
  v.toLowerCase().replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim();

/**
 * OWNER C-1a ("tighten it") as corrected by G-C (b0fbc4dae, findings 2 + 3): word detection REFUSES a
 * column when ANY value carrying an opt-out word reads as an opt-out STATUS. Status-likeness is decided
 * from those values alone - never from the rest of the column (its other values' number or length):
 *   - at most STATUS_MAX_WORDS words ("unsubscribed", "opted out", "DNC", "hard bounced", "No consent");
 *   - or a known status phrase ("Do not contact", "Do not call", ...);
 *   - or an opt-out status word FIRST, followed by a date or a via / on / at / by qualifier
 *     ("Unsubscribed on 2026-03-01 via email", "Opted out via form", "Suppressed 01/03/2026").
 * Anything else is free text ("Do not call before 10am", "Bounced back once"): an overridable block the
 * tenant may tick "not an opt-out". Known residual: a status written as a longer sentence that does not
 * START with the status word ("Customer asked to be unsubscribed") reads as free text (overridable).
 */
export const STATUS_MAX_WORDS = 2;
const STATUS_PHRASES: ReadonlySet<string> = new Set([
  'do not contact', 'do not call', 'do not email', 'do not mail', 'do not phone', 'do not text', 'do not sms',
  'do not message', 'do not whatsapp', 'opted out of email', 'opted out of sms', 'opted out of calls',
  'unsubscribed from all', 'unsubscribed from email', 'no marketing consent',
]);
// G-C f5b232c7b 5 + G 9f880df01 items 3 and 5 + G 1ce2a0adb 5: any list of leading CHANNEL words joined by and / & / , is
// allowed ("Email unsubscribed on 2026-03-01", "Email and SMS opted out via form"); a month counts as a
// date qualifier only as a WHOLE month name or 3-4 letter abbreviation ("March 2026", "Sept"), never inside
// a word ('decided', 'market', 'junior'); 'may' only next to a day or year number ("3 May", "May 2026").
const STATUS_CHANNEL = '(?:email|e-mail|sms|text|phone|call|whatsapp|mail|marketing|newsletter|push)';
const STATUS_MONTH =
  '\\b(?:january|february|march|april|june|july|august|september|october|november|december|' +
  'jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\\b|\\b\\d{1,2}\\s+may\\b|\\bmay\\s+\\d{1,4}\\b';
const LEADING_STATUS_WITH_QUALIFIER = new RegExp(
  `^(?:${STATUS_CHANNEL}(?:\\s*(?:,\\s*and|and|&|,)\\s*${STATUS_CHANNEL})*\\s+)?` +
    '(unsubscri\\w*|unsub(?:bed)?|opted[ -]?out|opt[ -]?out|dnc|blacklisted|blocklisted|suppressed|cleaned|bounced|hard[ -]bounced?)\\b' +
    `.*(\\d{4}-\\d{2}|\\d{1,2}[/.-]\\d{1,2}|\\bvia\\b|\\bon\\b|\\bat\\b|\\bby\\b|${STATUS_MONTH})`,
);

/** Is this value (already known to carry an opt-out word) an opt-out STATUS rather than a free-text note? */
function isStatusValue(normalized: string): boolean {
  const plain = normalized.replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (plain === '') return false;
  if (plain.split(' ').length <= STATUS_MAX_WORDS) return true;
  if (STATUS_PHRASES.has(plain)) return true;
  return LEADING_STATUS_WITH_QUALIFIER.test(normalized);
}

/**
 * G review F-2: words that mark a VALUE as an opt-out status (Mailchimp
 * "unsubscribed" / "cleaned", Pipedrive "No consent", list-hygiene states).
 * Matched against `normalizeValueForWords`. One hit anywhere in the column is
 * enough. Over-matches on purpose ("do not" in a free-text note).
 */
const OPT_OUT_VALUE_WORDS: readonly RegExp[] = [
  /unsubscri/, /\bunsub(?:bed)?\b/, /opted[ -]?out/, /opt[ -]?out/, /do[ -]not/, /\bdnc\b/, /blacklist/, /blocklist/,
  /suppress/, /bounced/, /no consent/, /cleaned/,
];

/** NFKC, diacritics and invisible format characters removed, any dash -> '-', lower-case, single spaces. */
const normalizeValueForWords = (v: string): string =>
  v
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\p{Pd}/gu, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

export interface ContactPreferenceBlock {
  sourceField: string;
  /**
   * 'heading'               - the heading reads as an opt-out (or is one of the four names):
   *                           satisfied only by mapping it to one of the four.
   * 'consent'               - the heading reads as consent / opt-in (owner 2026-12-06): the
   *                           FILE is refused whatever the mapping.
   * 'status_values'         - a value contains an opt-out word but the column is not pure
   *                           yes/no (a status column): the FILE is refused (F-2).
   * 'word_values'           - pure yes/no values including an opt-out word ("unsubscribed"):
   *                           must be mapped to one of the four; no override (F-2).
   * 'values'                - mostly yes/no values: map to one of the four, or the Q3 override.
   * 'duplicate_restriction' - two columns feed one restriction (F-1).
   * 'confirmation_limit'    - the Q3 confirmations exceed the server's limits (F-6).
   */
  reason:
    | 'heading' | 'consent' | 'consent_values' | 'status_values' | 'word_values' | 'word_freetext' | 'values'
    | 'duplicate_restriction' | 'confirmation_limit';
  /**
   * True ONLY for 'values', 'word_freetext' and 'consent_values' (owner C-1a; G 9f880df01 item 2): the tenant may
   * confirm "this column is not an opt-out".
   */
  overridable: boolean;
  message: string;
}

/**
 * G 9f880df01 item 2: the yes/no answers (isYesNoLikeValue, as the server reads them, heading-aware) among
 * a column's non-empty values. A metadata consent heading is refused as consent only when they are the
 * MAJORITY; a minority (a stray 'x' in "Allowed Email Domains") is an overridable block naming them.
 */
const PLACEHOLDER_VALUES: ReadonlySet<string> = new Set([
  'n/a', 'na', 'n.a.', 'unknown', 'pending', '-', '--', '—', 'none', 'null', 'tbd', '?',
]);

function yesNoValuesOf(
  rows: readonly (readonly string[])[],
  index: number,
): { filled: number; yesNo: string[] } {
  let filled = 0;
  const yesNo: string[] = [];
  for (const row of rows) {
    const v = (row[index] ?? '').trim();
    // G 1ce2a0adb non-blocking 3: placeholders (N/A, unknown, pending, -, none) are no answer at all and
    // must not dilute the yes/no majority.
    if (v === '' || PLACEHOLDER_VALUES.has(v.toLowerCase())) continue;
    filled += 1;
    if (isYesNoLikeValue(v)) yesNo.push(v);
  }
  return { filled, yesNo };
}

/** True when most non-empty values of the column are yes/no tokens. */
export function looksLikeYesNoColumn(rows: readonly (readonly string[])[], index: number): boolean {
  let filled = 0;
  let yesNo = 0;
  for (const row of rows) {
    const v = row[index] ?? '';
    if (v.trim() === '') continue;
    filled += 1;
    if (TOKENS.has(tokenOf(v))) yesNo += 1;
  }
  return filled > 0 && yesNo / filled >= YES_NO_SHARE;
}

/**
 * A value carrying an opt-out word (a STATUS one when there is any, so the
 * message quotes it), whether EVERY non-empty value is a yes/no token, and
 * whether any value carrying an opt-out word is an opt-out status (G-C 2 + 3:
 * decided from those values only, see isStatusValue).
 */
function scanValues(
  rows: readonly (readonly string[])[],
  index: number,
): { wordHit: string | null; allYesNo: boolean; statusLike: boolean } {
  let wordHit: string | null = null;
  let allYesNo = true;
  let statusLike = false;
  const quote = (v: string) => (v.length > 60 ? `${v.slice(0, 60)}…` : v);
  for (const row of rows) {
    const v = (row[index] ?? '').trim();
    if (v === '') continue;
    if (!TOKENS.has(tokenOf(v))) allYesNo = false;
    const n = normalizeValueForWords(v);
    if (!OPT_OUT_VALUE_WORDS.some((w) => w.test(n))) continue;
    if (!statusLike && isStatusValue(n)) {
      statusLike = true;
      wordHit = quote(v);
    } else if (wordHit === null) {
      wordHit = quote(v);
    }
  }
  return { wordHit, allYesNo, statusLike };
}

const quoteList = (names: readonly string[]): string => {
  const q = names.map((n) => `'${n}'`);
  return q.length <= 2 ? q.join(' and ') : `${q.slice(0, -1).join(', ')} and ${q[q.length - 1]}`;
};

/**
 * Every column that blocks Continue, each with a message naming it.
 * `targets` is the tenant's current destination per heading (null = ignored or
 * kept as a note). `notOptOut` holds the headings the tenant confirmed are NOT
 * an opt-out; it can clear a 'values' block and nothing else.
 */
export function contactPreferenceBlocks(
  parsed: { headers: readonly string[]; rows: readonly (readonly string[])[] },
  targets: Readonly<Record<string, string | null | undefined>>,
  notOptOut: ReadonlySet<string> = new Set(),
): ContactPreferenceBlock[] {
  const blocks: ContactPreferenceBlock[] = [];
  const byRestriction = new Map<string, string[]>();

  parsed.headers.forEach((heading, index) => {
    const target = targets[heading] ?? null;
    let kind = contactPreferenceHeadingKind(heading);
    // G-C f5b232c7b 4 + G 9f880df01 item 2: a metadata-named consent heading ("Consent Status Date") whose
    // values are MOSTLY yes/no answers is consent after all; a minority of yes/no values is overridable.
    // G 1ce2a0adb BLOCKING: that overridable block is only PENDING here. Every stricter check below
    // (status values, opt-out word values) runs first and wins; it is pushed only at the very end, when
    // nothing stricter matched - an overridable reason can never mask a non-overridable one.
    let strayConsent: string | null = null;
    if (kind === null && isConsentMetadataHeading(heading)) {
      const { filled, yesNo } = yesNoValuesOf(parsed.rows, index);
      // OWNER 2026-12-07 ("keep refusing digits"): a NUMBER under a numeric consent-metadata heading
      // (Consent Version / Count / Level / Source) refuses the column, no override - as main does.
      const hasNumber = parsed.rows.some((row) => isNumericConsentMetadataValue((row[index] ?? '').trim(), heading));
      if (hasNumber || (yesNo.length > 0 && yesNo.length * 2 > filled)) {
        kind = 'consent';
      } else if (yesNo.length > 0) {
        strayConsent = [...new Set(yesNo)].slice(0, 3).map((v) => `'${v}'`).join(', ');
      }
    }

    // Owner Q1: consent reads the opposite way to an opt-out and has no field
    // of its own, so it is not mappable at all - not even to the four.
    if (kind === 'consent') {
      blocks.push({
        sourceField: heading,
        reason: 'consent',
        overridable: false,
        message:
          `Column '${heading}' records consent (the opposite of an opt-out). Remove it or convert it to an ` +
          'opt-out column (yes = do not contact), then upload again.',
      });
      return;
    }

    // F-2: a status column mixing states cannot be read as a yes/no restriction
    // (the server would refuse every row it reaches), so the FILE is refused.
    const { wordHit, allYesNo, statusLike } = scanValues(parsed.rows, index);
    if (wordHit !== null && !allYesNo && statusLike) {
      blocks.push({
        sourceField: heading,
        reason: 'status_values',
        overridable: false,
        message: `Column '${heading}' contains opt-out statuses (e.g. '${wordHit}'). Convert it to a yes/no opt-out column, then upload again.`,
      });
      return;
    }

    if (target !== null && isContactPreferenceField(target)) {
      byRestriction.set(target, [...(byRestriction.get(target) ?? []), heading]);
      return;
    }

    if (kind !== null) {
      blocks.push({
        sourceField: heading,
        reason: 'heading',
        overridable: false,
        message:
          `Column '${heading}' may be an opt-out column. Map it to one of: ${FOUR}. ` +
          'It cannot be ignored or kept as a note: dropping it would import people who opted out as contactable.',
      });
      return;
    }

    if (wordHit !== null && !allYesNo) {
      // C-1a: free text mentioning an opt-out word - not refused; the tenant
      // maps it, removes it, or confirms it is not an opt-out.
      if (!notOptOut.has(heading)) {
        // G 1ce2a0adb: one tick must be an INFORMED confirmation of everything it clears - name both.
        const consentNote = strayConsent
          ? ` It also looks like consent details with yes/no answers (${strayConsent}); confirming means it records neither opt-outs nor consent.`
          : '';
        blocks.push({
          sourceField: heading,
          reason: 'word_freetext',
          overridable: true,
          message:
            `Column '${heading}' mentions opt-out words (e.g. '${wordHit}'). If it records opt-outs, convert it to a ` +
            'yes/no opt-out column and upload again; otherwise confirm below that it is not an opt-out.' + consentNote,
        });
      }
      return;
    }

    if (wordHit !== null) {
      blocks.push({
        sourceField: heading,
        reason: 'word_values',
        overridable: false,
        message: `Column '${heading}' holds opt-out values (e.g. '${wordHit}'). Map it to one of: ${FOUR}.`,
      });
      return;
    }

    // F-4: applies whatever the column is mapped to, unless it is a restriction -
    // or a phone calling-code column whose every value IS a calling code (an
    // all-US file's "1"s; a 0/1 opt-out column fails this, '0' is no code).
    const allCallingCodes = target === 'phoneCountryCode' && parsed.rows.every((row) => {
      const v = (row[index] ?? '').trim();
      return v === '' || parseCallingCode(v) !== null;
    });
    if (!allCallingCodes && !notOptOut.has(heading) && looksLikeYesNoColumn(parsed.rows, index)) {
      blocks.push({
        sourceField: heading,
        reason: 'values',
        overridable: true,
        message:
          `Column '${heading}' holds yes/no values, so it may be an opt-out. Map it to one of: ${FOUR}, ` +
          'remove the column from your file and upload it again, or confirm below that it is not an opt-out.',
      });
      return;
    }

    // G 1ce2a0adb: the pending consent_values block, reached only when no stricter check matched.
    if (strayConsent !== null && !notOptOut.has(heading)) {
      blocks.push({
        sourceField: heading,
        reason: 'consent_values',
        overridable: true,
        message:
          `Column '${heading}' looks like consent details but has yes/no answers (${strayConsent}). If it records ` +
          'consent, remove it and upload again; otherwise confirm below that it records neither consent nor opt-outs.',
      });
    }
  });

  // F-1: one restriction fed by two columns would let the last one win.
  for (const [target, headings] of byRestriction) {
    if (headings.length < 2) continue;
    blocks.push({
      sourceField: headings.join(' + '),
      reason: 'duplicate_restriction',
      overridable: false,
      message:
        `Columns ${quoteList(headings)} both point at ${CONTACT_PREFERENCE_LABELS[target] ?? target}. ` +
        'Map each to its own restriction, or combine them in your file (yes if any says yes), then upload again.',
    });
  }
  return blocks;
}

/**
 * F-6: the server records at most 50 confirmations of at most 200 characters
 * each. Over either limit the import is BLOCKED with this message - the list is
 * never cut silently.
 */
export function confirmationLimitProblem(confirmed: readonly string[]): string | null {
  if (confirmed.length > MAX_CONFIRMATIONS) {
    return `You confirmed ${confirmed.length} columns as "not an opt-out"; at most ${MAX_CONFIRMATIONS} can be recorded with one import. Remove the extra columns from your file, then upload again.`;
  }
  const long = confirmed.find((c) => c.length > MAX_CONFIRMATION_COLUMN_CHARS);
  if (long !== undefined) {
    return `A column you confirmed as "not an opt-out" has a name longer than ${MAX_CONFIRMATION_COLUMN_CHARS} characters, so the confirmation cannot be recorded. Shorten the heading, then upload again.`;
  }
  return null;
}
