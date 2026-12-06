/**
 * G-2 - the wizard's fail-safe for opt-out columns.
 *
 * An opt-out-like column has exactly TWO outcomes: it is mapped to one of the
 * four contact-restriction fields, or the import does not continue. It is never
 * "ignored" and never "kept as a note" - either would drop it before the server
 * could see it (the server's key screen only sees keys that are SENT), and an
 * opted-out person would import as contactable.
 *
 * Two detectors, both client-side:
 *   1. by HEADING - the SAME screen the server applies to record keys
 *      (`lib/leadIngestion/contactPreferenceKeys`, one list for both), plus a
 *      heading that is literally one of the four field names;
 *   2. by VALUES - an UNMAPPED column whose non-empty values are mostly yes/no
 *      tokens. A heading like "Flag" or "Status_2" would pass detector 1.
 *
 * Over-blocking is deliberate: a false positive costs the tenant one mapping
 * decision or one column removed from the file; a false negative contacts
 * somebody who asked not to be contacted.
 */

import {
  CONTACT_PREFERENCE_FIELDS,
  contactPreferenceHeadingKind,
  isContactPreferenceField,
} from '@/lib/leadIngestion/contactPreferenceKeys';
import { OPT_OUT_TOKENS } from './applyMapping';

/** Tenant-facing names of the four destinations, in the server's order. */
export const CONTACT_PREFERENCE_LABELS: Readonly<Record<string, string>> = {
  optOut: 'Opted out (all channels)',
  emailOptOut: 'Opted out of email',
  phoneOptOut: 'Opted out of calls',
  consentWithdrawn: 'Consent withdrawn',
};

const FOUR = CONTACT_PREFERENCE_FIELDS.map((f) => CONTACT_PREFERENCE_LABELS[f] ?? f).join(', ');

/** Share of non-empty values that must be yes/no tokens for detector 2 to fire. */
export const YES_NO_SHARE = 0.8;

const TOKENS = new Set(OPT_OUT_TOKENS);
const tokenOf = (v: string) => v.trim().toLowerCase().replace(/\s+/g, ' ');

export interface ContactPreferenceBlock {
  sourceField: string;
  reason: 'heading' | 'values';
  message: string;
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
 * Every column that blocks Continue, each with a message naming it.
 * `targets` is the tenant's current destination per heading (null = ignored or
 * kept as a note).
 */
export function contactPreferenceBlocks(
  parsed: { headers: readonly string[]; rows: readonly (readonly string[])[] },
  targets: Readonly<Record<string, string | null | undefined>>,
): ContactPreferenceBlock[] {
  const blocks: ContactPreferenceBlock[] = [];
  parsed.headers.forEach((heading, index) => {
    const target = targets[heading] ?? null;
    if (target !== null && isContactPreferenceField(target)) return;

    if (contactPreferenceHeadingKind(heading) !== null) {
      blocks.push({
        sourceField: heading,
        reason: 'heading',
        message:
          `Column '${heading}' may be an opt-out or consent column. Map it to one of: ${FOUR}. ` +
          'It cannot be ignored or kept as a note: dropping it would import people who opted out as contactable.',
      });
      return;
    }

    if (target === null && looksLikeYesNoColumn(parsed.rows, index)) {
      blocks.push({
        sourceField: heading,
        reason: 'values',
        message:
          `Column '${heading}' holds yes/no values, so it may be an opt-out. Map it to one of: ${FOUR}, ` +
          'or remove the column from your file and upload it again.',
      });
    }
  });
  return blocks;
}

/**
 * A consent / opt-in heading that IS mapped to a restriction reads the other
 * way round: "consent = no" means opted out, but "no" is read as "no
 * restriction". Named so the tenant can check before importing.
 */
export function consentPolarityWarnings(
  headers: readonly string[],
  targets: Readonly<Record<string, string | null | undefined>>,
): string[] {
  return headers
    .filter((h) => contactPreferenceHeadingKind(h) === 'consent')
    .filter((h) => {
      const t = targets[h] ?? null;
      return t !== null && isContactPreferenceField(t);
    })
    .map(
      (h) =>
        `Column '${h}' looks like a consent or opt-in column. These fields read "yes" as OPTED OUT. ` +
        `If '${h}' = yes means the person agreed to be contacted, the values are backwards: invert them in your file first.`,
    );
}
