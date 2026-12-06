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
 * rather than ignored. Over-blocks on purpose; the owner may relax it.
 *
 * G review F-3: Shopify AcceptsEmailMarketing, Subscribed, Email Subscription,
 * Contactable, GDPR.
 */
const CONSENT_KEY_FRAGMENTS = [
  'consent', 'optin', 'optedin',
  'accepts', 'subscribed', 'subscription', 'gdpr', 'contactable',
] as const;

/** 'allow' / 'allowed' is consent only next to a channel word (AllowEmail, allow_marketing, sms_allowed). */
const ALLOW_CHANNELS = ['contact', 'email', 'marketing', 'sms', 'call'] as const;

/**
 * G review S-8: 'permission' is consent only next to a channel word (Marketing
 * permission, Permission to contact, email_permission) - a bare "Permissions" or
 * "Permission Level" column is an access-rights column, not consent.
 */
const PERMISSION_CHANNELS = ['contact', 'email', 'mail', 'marketing', 'sms', 'call', 'phone', 'newsletter'] as const;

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
  if (CONSENT_KEY_FRAGMENTS.some((f) => normalized.includes(f))) return 'consent';
  if (normalized.includes('allow') && ALLOW_CHANNELS.some((c) => normalized.includes(c))) return 'consent';
  if (normalized.includes('permission') && PERMISSION_CHANNELS.some((c) => normalized.includes(c))) return 'consent';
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
