/**
 * Sales Navigator location text -> country / state-or-province / city (round32 OWNER-BRIEF section 9, Package F).
 *
 * The page shows ONE free-text location ("Bengaluru, Karnataka, India", "Greater London Area", "Germany"). The ORIGINAL
 * text is always kept, verbatim, in the lead's raw evidence (source_records.raw_payload.location; ingestAdapter
 * toRawEvidence). This module only derives the separate fields that PI already models on the canonical person
 * (unified_persons.country_code / region / city, LI-1) - through the EXISTING country normaliser
 * (backend/utils/countryNormalization.ts, ICU-derived, equality only). It NEVER invents a value:
 *   - the country is set only when the LAST comma part is EXACTLY a recognised country (name or alpha-2 code);
 *   - city and region are set only for the unambiguous three-part shape "City, Region, Country";
 *     "X, Country" is ambiguous (X may be a city or a region), so both stay null;
 *   - a metropolitan / area label ("Greater London Area", "San Francisco Bay Area") is not a city: null;
 *   - anything unrecognised, oversized or containing digits / markup -> null (confidence 'none' or 'low').
 * Low confidence therefore gives NULL fields plus the original text, never a guess.
 */
import { countryCodeOf } from '../../utils/countryNormalization';

export interface SalesNavLocation {
  /** The text exactly as the page showed it (null when absent or blank). */
  readonly original: string | null;
  readonly countryCode: string | null;
  readonly region: string | null;
  readonly city: string | null;
  /** 'high': country + region + city; 'low': country only; 'none': nothing derived. */
  readonly confidence: 'high' | 'low' | 'none';
}

const MAX_TEXT = 300;
const MAX_PART = 80;
/** A place-name part: letters (any script), spaces and . ' - only. */
const PLACE = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*$/u;
const AREA = /\b(area|metropolitan|metro|greater|region|county area)\b/i;

const none = (original: string | null): SalesNavLocation => ({ original, countryCode: null, region: null, city: null, confidence: 'none' });

export function normalizeSalesNavLocation(raw: unknown): SalesNavLocation {
  if (typeof raw !== 'string' || !raw.trim()) return none(null);
  const original = raw;
  if (raw.length > MAX_TEXT) return none(original);
  const parts = raw.normalize('NFKC').split(',').map((p) => p.replace(/\s+/g, ' ').trim());
  if (parts.some((p) => !p || p.length > MAX_PART || !PLACE.test(p))) return none(original);
  const countryCode = countryCodeOf(parts[parts.length - 1]);
  if (!countryCode) return none(original);
  if (parts.length === 3) {
    const [city, region] = parts;
    const cityOk = !AREA.test(city);
    const regionOk = !AREA.test(region);
    if (cityOk && regionOk) return { original, countryCode, region, city, confidence: 'high' };
    // an area label: keep only what is not an area, never promote it to a city
    return { original, countryCode, region: regionOk ? region : null, city: null, confidence: 'low' };
  }
  return { original, countryCode, region: null, city: null, confidence: 'low' };
}
