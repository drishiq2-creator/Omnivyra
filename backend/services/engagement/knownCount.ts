/**
 * NP-3 G follow-up F1 (CT 2026-12-11): THE rule for "did the platform give a number". A count the provider returned
 * (a non-negative integer, or its digit string) is known; anything else - missing, null, blank, negative, fractional,
 * not a number - is UNKNOWN and is null, never 0. An unknown count is not sent to the merge writer, so it can never
 * overwrite a count another writer knows (merge_engagement_message keeps the stored value). Send 0 only when the
 * platform said 0.
 */
export function knownCount(v: unknown): number | null {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 ? v : null;
  if (typeof v === 'string' && /^\d{1,15}$/.test(v)) return Number(v);
  return null;
}
