/**
 * Phone + separate country calling code -> one international number (E.164).
 *
 * OWNER (2026-12-06): "phone country code separate from the number; combine
 * when dialling", and then "DON'T GUESS": a calling code is taken ONLY from the
 * file - the number's own '+' / '00' prefix, or an explicit phone-country-code
 * column. It is NEVER inferred from the person's or the company's Country. A
 * national number with no code is kept exactly as before (today's digits-only
 * form).
 *
 * SHARED, PURE, ISOMORPHIC. The browser import wizard (preview and per-row
 * notes) and the server adapter (`manualAdapter`, used by CSV, manual entry and
 * CRM) call this same function, so they cannot disagree about the number. A
 * contract test proves it.
 *
 * ─── RULES ────────────────────────────────────────────────────────────────
 *  1. A number starting with '+' or '00' carries its own code ('00' -> '+').
 *     A separate code that AGREES with it is ignored (no double prefix); one
 *     that CONTRADICTS it refuses the row ('conflict') - never guessed.
 *  2. Otherwise an explicit calling code ("+44", "44", "0044", "+1-684") is
 *     reduced to its digits and prefixed. Before prefixing, ONE national trunk
 *     prefix is dropped:
 *       - a leading '0' - except where the 0 is part of the number
 *         (KEEPS_LEADING_ZERO below);
 *       - NANP (+1 and its sub-codes): a leading '1' on an 11-digit number;
 *       - +7 (Russia / Kazakhstan): a leading '8' on an 11-digit number.
 *     NANP sub-codes: with "+1-684", a 7-digit local number gets the 684 area
 *     code; a 10-digit number that already starts with 684 gets only the +1.
 *  3. A national number whose digits already START with the code it is given
 *     (e.g. "447700900123" with code 44) is ambiguous - it may already contain
 *     the code - and refuses the row rather than producing +4444....
 *  4. With no code, or a code that is not a calling code, the number is kept
 *     as today.
 *  5. The result must be 8-15 digits; otherwise the number is kept as today
 *     (and the server's existing check decides).
 *
 * ─── DOCUMENTED LIMITS ────────────────────────────────────────────────────
 *  - Trunk prefixes other than the ones above are NOT removed: Hungary '06',
 *    Lithuania / Belarus '8', Mongolia, and others with a non-'0' trunk code. A
 *    national number written with such a prefix plus a separate code will be
 *    combined with the prefix still in it.
 *  - KEEPS_LEADING_ZERO is limited to the countries we are sure of: Italy (39),
 *    San Marino (378), Vatican (379), Cote d'Ivoire (225, 10-digit plan since
 *    2021). Others where the 0 may be significant (e.g. Congo-Brazzaville 242,
 *    Gabon 241) are NOT listed and have their leading 0 dropped.
 *  - No numbering-plan validation beyond 8-15 digits.
 */

/** Calling codes whose national numbers KEEP their leading 0 after the code. */
export const KEEPS_LEADING_ZERO: ReadonlySet<string> = new Set(['39', '378', '379', '225']);

export type CombinePhoneResult =
  /** The number was given a code from the separate column. */
  | { kind: 'combined'; phone: string }
  /** The number already carried its own code ('+' or '00'); any separate code agreed. */
  | { kind: 'own_code'; phone: string }
  /** Kept as today: no code supplied (or not a calling code), or the result would not be 8-15 digits. */
  | { kind: 'unchanged'; phone: string; why: 'no_code' | 'bad_code' | 'invalid_result' }
  /** Refused: the separate code contradicts the number's own prefix, or the number may already contain it. */
  | { kind: 'refused'; why: 'conflict' | 'ambiguous'; message: string };

const digitsOf = (s: string) => s.replace(/\D/g, '');

/** "+44", "44", "0044", "+1-684", " 1 684 " -> "44" / "1684"; null when it is not a calling code. */
export function parseCallingCode(code: unknown): string | null {
  if (code === undefined || code === null) return null;
  const raw = String(code).trim();
  if (raw === '') return null;
  if (!/^(\+|00)?\s*\d[\d\s-]*$/.test(raw)) return null;
  let d = digitsOf(raw);
  if (raw.startsWith('00')) d = d.slice(2);
  if (d === '' || d.length > 4 || d.startsWith('0')) return null;
  return d;
}

/** Today's form, exactly as `normalizePhone` produces it: '+' kept, every other non-digit removed. */
export function asSuppliedPhone(raw: string): string {
  const t = raw.trim();
  return t.startsWith('+') ? `+${digitsOf(t.slice(1))}` : digitsOf(t);
}

const valid = (e164: string) => /^\+\d{8,15}$/.test(e164);

/**
 * Combines a phone number with a SEPARATE calling code from the same row.
 * Returns null for an empty number.
 */
export function combinePhone(number: unknown, opts: { callingCode?: unknown } = {}): CombinePhoneResult | null {
  if (typeof number !== 'string' && typeof number !== 'number') return null;
  const raw = String(number).trim();
  if (raw === '') return null;
  const today = asSuppliedPhone(raw);
  if (today === '' || today === '+') return null;

  const codeGiven = opts.callingCode !== undefined && opts.callingCode !== null && String(opts.callingCode).trim() !== '';
  const cc = parseCallingCode(opts.callingCode);

  // Rule 1: the number carries its own code.
  const own = raw.startsWith('+') ? digitsOf(raw.slice(1)) : raw.startsWith('00') ? digitsOf(raw).slice(2) : null;
  if (own !== null) {
    if (cc && !own.startsWith(cc)) {
      return {
        kind: 'refused',
        why: 'conflict',
        message: `the phone number already starts with +${own.slice(0, Math.min(3, own.length))}…, which contradicts the phone country code +${cc}`,
      };
    }
    const phone = `+${own}`;
    return valid(phone) ? { kind: 'own_code', phone } : { kind: 'unchanged', phone: today, why: 'invalid_result' };
  }

  // Rule 4: nothing (usable) to combine with.
  if (!cc) return { kind: 'unchanged', phone: today, why: codeGiven ? 'bad_code' : 'no_code' };

  let national = digitsOf(raw);
  const nanp = cc.startsWith('1');

  // Rule 2: one national trunk prefix.
  if (nanp) {
    if (national.length === 11 && national.startsWith('1')) national = national.slice(1);
  } else if (cc === '7') {
    if (national.length === 11 && national.startsWith('8')) national = national.slice(1);
  } else if (national.startsWith('0') && !KEEPS_LEADING_ZERO.has(cc)) {
    national = national.slice(1);
  }

  // Rule 3: the national digits may already contain the code.
  if (!nanp && national.startsWith(cc) && national.length - cc.length >= 7) {
    return {
      kind: 'refused',
      why: 'ambiguous',
      message: `the phone number already begins with ${cc}, the phone country code, so it may already include it; write it as +${cc}… or remove the code`,
    };
  }

  let phone: string;
  if (nanp) {
    const area = cc.slice(1); // '' for plain +1, '684' for American Samoa
    // NANP numbers are 10 digits. Plain +1 needs all 10; a sub-code (+1-684)
    // also accepts the 7-digit local number. Anything else is kept as today.
    if (national.length !== 10 && !(area && national.length === 7)) {
      return { kind: 'unchanged', phone: today, why: 'invalid_result' };
    }
    phone = national.length === 10 ? `+1${national}` : `+1${area}${national}`;
    if (area && national.length === 10 && !national.startsWith(area)) {
      return {
        kind: 'refused',
        why: 'conflict',
        message: `the 10-digit number does not start with ${area}, which contradicts the phone country code +1-${area}`,
      };
    }
  } else {
    phone = `+${cc}${national}`;
  }

  return valid(phone) ? { kind: 'combined', phone } : { kind: 'unchanged', phone: today, why: 'invalid_result' };
}
