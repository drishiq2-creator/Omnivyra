/**
 * G-2 - the opt-out / consent KEY SCREEN, shared by the server adapter and the
 * browser import wizard.
 *
 * Moved verbatim from `backend/services/leadIngestion/adapters/manualAdapter.ts`
 * (which re-exports it, behaviour unchanged) so the wizard can apply the SAME
 * screen to a file's headings before anything is sent. Pure and isomorphic: no
 * Node, no DOM, no imports.
 *
 * Why the browser needs it: the server screen only sees the top-level keys of a
 * submitted record. A heading the tenant IGNORED (or kept as a note) never
 * becomes a key, so the server cannot see it - and an "Unsubscribe" column
 * would vanish while the person imported as contactable. The wizard therefore
 * refuses to continue until every heading this screen matches is mapped to one
 * of the four fields below.
 */

/** G-2 - the opt-out fields, in the order they are parsed. */
export const CONTACT_PREFERENCE_FIELDS = ['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn'] as const;
export type ContactPreferenceField = (typeof CONTACT_PREFERENCE_FIELDS)[number];

/**
 * G-2 (review C-2, delta D1-1) - fragments that mark a key as an opt-out of some
 * kind, matched against the NORMALISED key (see `normalizeKeyForScreen`). Small
 * and explicit on purpose: 'emailoptout' / 'phoneoptout' are covered by 'optout';
 * 'optedout' catches Salesforce's HasOptedOutOfEmail; 'donot' catches the
 * standard Salesforce / Dynamics DoNotCall, DoNotEmail, DoNotPhone,
 * DoNotBulkEmail and donotsms (and do_not_contact).
 *
 * Checked BEFORE the consent fragments: 'unsubscribed' contains 'subscribed'
 * and 'consentwithdrawn' contains 'consent', and both are opt-outs.
 */
const OPT_OUT_KEY_FRAGMENTS = [
  'optout', 'optedout', 'donot', 'consentwithdrawn', 'dnc',
  // 'unsub' covers unsubscribe / unsubscribed / unsubscription / unsub.
  'unsub',
  // Owner 2026-12-06: a WITHDRAWAL of consent is an opt-out.
  'withdrewconsent', 'consentrevoked',
  // G review F-5 (2026-12-06): list-hygiene and "no contact" headings
  // (Brevo EMAIL_BLACKLISTED, Suppressed, No Contact, Not contactable).
  'blacklist', 'blocklist', 'suppress', 'nocontact', 'notcontact', 'uncontactable', 'noncontactable',
  'removefrom',
  // Localised (diacritics stripped by the normaliser): de, fr, es, it, pt, nl.
  'abgemeldet', 'abbestellt', 'abmeldung', 'werbewiderspruch', 'keinewerbung', 'nichtkontaktieren',
  'desinscri', 'desabonne', 'nepascontacter',
  'dadodebaja', 'darsedebaja', 'desuscri', 'nocontactar',
  'disiscritt', 'noncontattare',
  'descadastr', 'naocontatar',
  'afgemeld', 'uitgeschreven', 'nietbenaderen',
  // G-C C-2 (2026-12-06), trivially safe heading additions: zh, ja, ru, and the
  // "no entry" emoji. KNOWN LIMIT (not in launch scope): other non-Latin
  // scripts and emoji headings are NOT recognised, and non-English VALUES
  // (是 / 否, да / нет, ja / nein) are not yes/no tokens - the server's
  // parseOptOutValue is English-only, so such values are forecast as rejected.
  '退订', '取消订阅', '配信停止', '受信拒否', 'отписк', '🚫',
] as const;

/**
 * Headings that are an opt-out only as a WHOLE word (normalised): as fragments
 * they would catch unrelated columns (Spanish 'baja' inside other words,
 * 'remove' inside 'removed_at').
 */
const OPT_OUT_EXACT_KEYS: ReadonlySet<string> = new Set(['remove', 'removed', 'removeme', 'baja', 'bajas']);

/**
 * G-2 (delta, SAFE DEFAULT pending an owner decision) - INVERTED-POLARITY keys:
 * a consent or opt-in field (GDPR_Consent, marketing_consent, email_opt_in,
 * OptIn) whose FALSE means "opted out". This import never reads a value as
 * consent and cannot read it as an opt-out either, so such a key is refused
 * rather than ignored.
 *
 * OWNER C-1b (2026-12-06, "tighten it"): a consent heading must carry a
 * contact / marketing meaning. Three tiers:
 *   - inherently consent (no channel needed): consent, opt-in, opted-in, gdpr,
 *     contactable - and a bare "Subscribed" / "IsSubscribed";
 *   - consent only NEXT TO A CHANNEL word: accepts, subscribed, subscription,
 *     allow(ed), permission ("Email subscription", "SMS subscribed", "Accepts
 *     email marketing", "Marketing permission"; NOT "Subscription Plan",
 *     "Plan subscribed", "Accepts Terms", "Permissions");
 *   - never consent when the heading names METADATA about it: a date or time,
 *     a plan / tier / level, a domain, a count, a URL or a source ("Opt-in
 *     date", "Opt in at", "Subscription Start Date", "Allowed Email Domains").
 */
const CONSENT_INHERENT_FRAGMENTS = ['consent', 'optin', 'optedin', 'gdpr', 'contactable'] as const;
const CONSENT_EXACT_KEYS: ReadonlySet<string> = new Set(['subscribed', 'issubscribed']);
const CONSENT_CHANNEL_FRAGMENTS = ['accepts', 'subscribed', 'subscription', 'allow', 'permission'] as const;
const CONSENT_CHANNELS = [
  'contact', 'email', 'mail', 'marketing', 'sms', 'text', 'call', 'phone', 'newsletter', 'whatsapp', 'push', 'promo',
] as const;
const CONSENT_METADATA_WORDS = [
  'date', 'time', 'timestamp', 'domain', 'plan', 'tier', 'level', 'count', 'version', 'url', 'source',
] as const;

/**
 * The words of the ORIGINAL heading: split on spaces, punctuation (any '_', '.', '/', dash, brackets) and
 * camelCase boundaries, each normalised like the screen (compatibility form, no diacritics or invisible
 * characters, lower-case). 'OptInDate' -> opt, in, date; 'Consent (Country)' -> consent, country.
 */
function headingWords(key: string): string[] {
  return key
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== '');
}

/**
 * G-C (b0fbc4dae) BLOCKING 1: a heading names METADATA about consent only when its LAST whole word is a
 * metadata word (or its plural) or 'at' ("Opt-in date", "Opt in at", "Allowed Email Domains"). Never a
 * substring: 'count' inside Account/Country, 'date' inside Updated, 'time' inside Lifetime and a trailing
 * 'at' in Chat/Format must not exempt a consent heading.
 */
function namesConsentMetadata(key: string): boolean {
  const words = headingWords(key);
  // G-C f5b232c7b 7: a timezone after the metadata word ("Consent Date (UTC)") keeps the exemption.
  if (words.length >= 2 && TIMEZONE_WORDS.has(words[words.length - 1])) words.pop();
  const last = words[words.length - 1];
  if (last === undefined) return false;
  if (last === 'at') return true;
  const isMeta = (w: string) => (CONSENT_METADATA_WORDS as readonly string[]).includes(w);
  return isMeta(last) || (last.endsWith('s') && isMeta(last.slice(0, -1)));
}

const TIMEZONE_WORDS: ReadonlySet<string> = new Set(['utc', 'gmt', 'ist', 'local', 'tz']);

/**
 * G-C f5b232c7b 4: VALUES that read as a yes/no answer. A consent heading that names metadata ("Consent
 * Status Date", "Consent Version") is exempt only while its values are NOT yes/no: a date passes, a
 * "yes" / "no" / "true" means the column is really consent and is refused.
 */
const YES_NO_VALUES: ReadonlySet<string> = new Set(['yes', 'no', 'y', 'n', 'true', 'false', 't', 'f', '1', '0', 'on', 'off', 'x']);
export function isYesNoLikeValue(value: unknown): boolean {
  if (typeof value === 'boolean') return true;
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const v = String(value).toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '');
  return v !== '' && YES_NO_VALUES.has(v);
}

/**
 * OWNER 2026-12-07 ("keep refusing digits"; supersedes G 9f880df01 item 1): under a consent heading whose
 * metadata is NUMERIC by nature (a version, count, level or source), a NUMBER is refused exactly as main
 * (fd9d548b1) refuses it - "Marketing Consent Level: 0" may mean "no consent", so it is never imported as
 * contactable. Text (a source name, a date) still passes under the owner's C-1b metadata rule.
 */
const NUMERIC_METADATA_WORDS: ReadonlySet<string> = new Set(['version', 'count', 'level', 'source', 'number', 'id']);
const NUMBER_VALUE = /^[+-]?\d+(?:[.,]\d+)?$/;
export function isNumericConsentMetadataValue(value: unknown, heading: string): boolean {
  if (!headingNamesNumericMetadata(heading)) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && NUMBER_VALUE.test(value.trim());
}

/** A value that makes a consent-METADATA heading consent after all: a yes/no answer, or a number under a numeric heading. */
export function isRefusedConsentMetadataValue(value: unknown, heading: string): boolean {
  return isYesNoLikeValue(value) || isNumericConsentMetadataValue(value, heading);
}

export function headingNamesNumericMetadata(key: string): boolean {
  const words = headingWords(key);
  if (words.length >= 2 && TIMEZONE_WORDS.has(words[words.length - 1])) words.pop();
  const last = words[words.length - 1];
  if (last === undefined) return false;
  return NUMERIC_METADATA_WORDS.has(last) || (last.endsWith('s') && NUMERIC_METADATA_WORDS.has(last.slice(0, -1)));
}

/**
 * A heading that is consent EXCEPT for its metadata exemption ("Consent Date", "emailConsentAt"): callers
 * refuse it when its values are yes/no (see isYesNoLikeValue). Never true for an opt-out heading.
 */
export function isConsentMetadataHeading(key: string): boolean {
  if (isContactPreferenceField(key)) return false;
  const normalized = normalizeKeyForScreen(key);
  if (OPT_OUT_KEY_FRAGMENTS.some((f) => normalized.includes(f)) || OPT_OUT_EXACT_KEYS.has(normalized)) return false;
  return namesConsentMetadata(key) && consentTiers(normalized);
}

function consentTiers(normalized: string): boolean {
  if (CONSENT_EXACT_KEYS.has(normalized)) return true;
  if (CONSENT_INHERENT_FRAGMENTS.some((f) => normalized.includes(f))) return true;
  return (
    CONSENT_CHANNEL_FRAGMENTS.some((f) => normalized.includes(f)) &&
    CONSENT_CHANNELS.some((c) => normalized.includes(c))
  );
}

/** C-1b: the consent tiers above, for a key that is not an opt-out (`normalized` is its screen form). */
function isConsentKey(key: string, normalized: string): boolean {
  if (namesConsentMetadata(key)) return false;
  return consentTiers(normalized);
}

/**
 * The screen's key normaliser. Compatibility-normalised with diacritics removed
 * (Désinscrit reads 'desinscrit', a full-width ＯｐｔＯｕｔ reads 'optout'),
 * invisible format characters removed (soft hyphen, zero-width space, BOM:
 * Opt\u00ADOut must not slip past), lower-cased, and every space, '_', '.', '/'
 * and dash of any kind (incl. U+2011 non-breaking hyphen) removed: Opt.Out,
 * opt/out and opt_out all read 'optout'.
 */
export const normalizeKeyForScreen = (key: string): string =>
  key
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .toLowerCase()
    .replace(/[\s_./\p{Pd}]+/gu, '');

/** True for exactly one of the four accepted field names. */
export function isContactPreferenceField(key: string): key is ContactPreferenceField {
  return (CONTACT_PREFERENCE_FIELDS as readonly string[]).includes(key);
}

/** Why a key is refused, or null when it is not. The four exact fields are never refused. */
export function screenContactPreferenceKey(key: string): 'opt_out' | 'consent' | null {
  if (isContactPreferenceField(key)) return null;
  const normalized = normalizeKeyForScreen(key);
  if (OPT_OUT_KEY_FRAGMENTS.some((f) => normalized.includes(f))) return 'opt_out';
  if (OPT_OUT_EXACT_KEYS.has(normalized)) return 'opt_out';
  if (isConsentKey(key, normalized)) return 'consent';
  return null;
}

/**
 * G-2 (review C-2) - the first key of `raw` that LOOKS like an opt-out (or a
 * consent / opt-in, see above) but is not one of the four exact fields, or null.
 * A variant spelling (opt_out, OptOut, Unsubscribed, DoNotCall, DNC, ...) would
 * otherwise be silently ignored and the person imported as contactable, so every
 * caller REFUSES on a hit.
 */
export function findUnsupportedOptOutKey(raw: Record<string, unknown> | null | undefined): string | null {
  if (!raw || typeof raw !== 'object') return null;
  for (const key of Object.keys(raw)) {
    if (screenContactPreferenceKey(key)) return key;
    // G-C f5b232c7b 4: a metadata-named consent key carrying a yes/no value is consent after all.
    if (isConsentMetadataHeading(key) && isRefusedConsentMetadataValue((raw as Record<string, unknown>)[key], key)) return key;
  }
  return null;
}

/**
 * The refusal text: names the key and the four accepted fields. Says "MAY be",
 * never "is": the screen deliberately over-matches (TodoNotes contains 'donot'),
 * so it must not tell the operator their column is something it is not.
 */
export function unsupportedOptOutKeyMessage(key: string): string {
  return `Column '${key}' may be an opt-out or consent field and is not supported by this import. Use one of: ${CONTACT_PREFERENCE_FIELDS.join(', ')}, or rename the column.`;
}

/**
 * Wizard rule: a FILE HEADING that must be mapped to one of the four fields.
 * Every heading the screen matches, plus a heading that is literally one of the
 * four names (the server would read it, but only if it is sent - ignoring it
 * would drop it). Returns the screen's verdict, or 'exact' for a literal name.
 */
export function contactPreferenceHeadingKind(heading: string): 'opt_out' | 'consent' | 'exact' | null {
  if (isContactPreferenceField(heading.trim())) return 'exact';
  return screenContactPreferenceKey(heading);
}
