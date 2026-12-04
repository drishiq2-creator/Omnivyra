/**
 * LI-4E — the manual entry adapter. The first real adapter on the LI-4D
 * foundation, and deliberately the least capable one possible.
 *
 * A human types a prospect's details into a form. There is no provider, no
 * credential, no network call and no pagination — which is exactly why this is
 * the right first adapter: it exercises the entire chain (translate → identity →
 * employer → provenance → duplicate parking) with nothing that could fail for a
 * reason unrelated to the pipeline itself. If a record does not arrive
 * correctly, the pipeline is wrong, not the provider.
 *
 * ─── IT TRANSLATES. THAT IS ALL. ──────────────────────────────────────────
 * `translate` is synchronous by the LI-4D contract, so this module cannot await
 * a database, a fetch or a credential lookup even if someone tried. It creates
 * no person, no source record and no duplicate candidate; it returns data and
 * the orchestrator does the rest.
 *
 * ─── NORMALISATION IS BORROWED, NEVER REBUILT ─────────────────────────────
 * `normalizeEmail`, `normalizePhone`, `normalizeDisplayText` and
 * `normalizeCountryCode` are the platform's existing rules and are imported, not
 * reimplemented. A second spelling of "what is this address, really" is how two
 * layers come to disagree about whether two people are the same person.
 *
 * The employer DOMAIN is deliberately NOT normalised here: W4's account
 * resolver owns domain normalisation and accepts a bare host, a URL or an email
 * to take the domain from. Pre-chewing it would be the second normalizer this
 * comment exists to prevent.
 */

import { createHash } from 'node:crypto';
import { normalizeEmail, normalizePhone } from '../../identityResolutionService';
import { normalizeCountryCode, normalizeDisplayText } from '../../prospectIdentity/attributes';
import type { AdapterResult, LeadSourceAdapter, NormalizedAccount, NormalizedIngestionRecord } from '../contracts';

export const MANUAL_SOURCE = 'manual';

/** Metadata keys that would carry content rather than a note. */
const FORBIDDEN_METADATA_KEYS = new Set([
  'body', 'html', 'text', 'transcript', 'payload', 'message', 'messages',
  'raw', 'raw_email', 'email_body', 'content', 'attachment', 'attachments',
  'password', 'token', 'secret', 'api_key', 'apikey', 'authorization', 'credential',
]);

/** A note stays small. A backstop against a payload dump, not a tuning knob. */
const MAX_METADATA_BYTES = 2_048;

/** Deliberately permissive: enough to catch a typo, not a spec-compliance judge. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/;
/** E.164-ish: optional +, then 8–15 digits once separators are stripped. */
const PHONE_DIGITS = /^\+?\d{8,15}$/;

/** What a human may supply. Every field beyond the tenant is optional. */
export interface ManualLeadInput {
  organizationId: string;
  /** The operator's own reference, when they have one. */
  referenceId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  companyName?: string | null;
  companyDomain?: string | null;
  companyExternalId?: string | null;
  countryCode?: string | null;
  region?: string | null;
  city?: string | null;
  /** When the operator learned this, if not now. */
  observedAt?: string | null;
  /** Short operator notes only — never a transcript or a payload. */
  metadata?: Record<string, unknown> | null;

  // ── P2D employer firmographics ────────────────────────────────────────────
  // All optional. A record without any of them behaves exactly as before, and
  // none of them can create an employer on its own — the account is still
  // identified by name/domain/externalId, because a revenue figure attached to
  // no identifiable company is a fact about nobody.
  //
  // NAMING: these are the canonical attribute names, unprefixed, so a provider
  // maps into the same vocabulary the rest of the platform uses. The three
  // exceptions carry a `company` prefix — `countryCode`, `region` and `city`
  // already exist above and describe the PERSON. Reusing those names for the
  // employer would silently overwrite one with the other, so the employer's
  // geography follows the prefix convention `companyName`/`companyDomain`
  // already established in this contract.
  /**
   * What the EMPLOYER does, in a sentence or two.
   *
   * An employer firmographic like the rest of this block, not a note about the
   * person — `metadata` is where an operator's own notes go, and it is capped
   * and key-screened precisely because the two must not be confused. The
   * canonical field registry says the same thing in the words a tenant sees:
   * "Not a product description, and not a note about the person."
   *
   * This existed everywhere EXCEPT here: `NormalizedAccount.description`,
   * `ACCOUNT_ATTRIBUTE_COLUMNS`, the account table's `description` column
   * and the registry key were all already in place, and the mapping engine
   * could propose `description` for a `Company Overview` column. With no
   * field on this type the adapter had nothing to read, so an approved mapping
   * was dropped by an import that reported success. That is the worst shape a
   * defect can take, and it is why this is a field rather than a workaround.
   */
  description?: string | null;
  industry?: string | null;
  employeeCount?: number | string | null;
  employeeBand?: string | null;
  annualRevenue?: number | string | null;
  revenueBand?: string | null;
  foundedYear?: number | string | null;
  /** Technology names. A JSON array string is accepted too — LI-2 normalises. */
  technologies?: string[] | string | null;
  fundingStage?: string | null;
  lastFundingAt?: string | null;
  /** The EMPLOYER's geography — distinct from the person's above. */
  companyCountryCode?: string | null;
  companyRegion?: string | null;
  companyCity?: string | null;

  // ── G-2 contact restrictions (round 30B design section 2) ─────────────────
  // A STRICT yes/no each (see `parseOptOutValue`): true, yes, y, 1, "opted out",
  // "unsubscribed" / false, no, n, 0, empty. Any other value refuses the record -
  // it is never guessed. A true value is recorded as a suppression through the
  // existing suppressionService before the person is written; a false or absent
  // value is NOT consent and never releases an existing restriction.
  /** Do not contact on any channel. */
  optOut?: boolean | string | number | null;
  emailOptOut?: boolean | string | number | null;
  phoneOptOut?: boolean | string | number | null;
  consentWithdrawn?: boolean | string | number | null;
}

/**
 * Every key `ManualLeadInput` declares, at runtime. `satisfies` makes the
 * compiler refuse this object the moment the interface gains or loses a field,
 * so the list cannot drift from the type it describes. Used to REPORT the keys
 * of a submitted row that no field reads (`ignoredColumns`); it never filters
 * what is stored as the raw payload.
 */
const MANUAL_INPUT_FIELD_SET = {
  organizationId: true, referenceId: true, firstName: true, lastName: true, fullName: true,
  email: true, phone: true, jobTitle: true, department: true, companyName: true,
  companyDomain: true, companyExternalId: true, countryCode: true, region: true, city: true,
  observedAt: true, metadata: true, industry: true, employeeCount: true, employeeBand: true,
  annualRevenue: true, revenueBand: true, foundedYear: true, technologies: true,
  fundingStage: true, lastFundingAt: true, companyCountryCode: true, companyRegion: true,
  companyCity: true, description: true,
  optOut: true, emailOptOut: true, phoneOptOut: true, consentWithdrawn: true,
} as const satisfies Record<keyof ManualLeadInput, true>;

export const MANUAL_INPUT_FIELDS: readonly (keyof ManualLeadInput)[] =
  Object.freeze(Object.keys(MANUAL_INPUT_FIELD_SET) as (keyof ManualLeadInput)[]);

/** The keys of `raw` that no `ManualLeadInput` field reads, in input order. */
export function unmappedManualFields(raw: Record<string, unknown> | null | undefined): string[] {
  if (!raw || typeof raw !== 'object') return [];
  return Object.keys(raw).filter((k) => !Object.prototype.hasOwnProperty.call(MANUAL_INPUT_FIELD_SET, k));
}

export class ManualInputError extends Error {
  constructor(message: string, readonly field: string) {
    super(message);
    this.name = 'ManualInputError';
  }
}

const trimmed = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length ? t : null;
};

/** G-2 - the opt-out fields, in the order they are parsed. */
export const CONTACT_PREFERENCE_FIELDS = ['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn'] as const;
type ContactPreferenceField = (typeof CONTACT_PREFERENCE_FIELDS)[number];

const OPT_OUT_TRUE = new Set(['true', 'yes', 'y', '1', 'opted out', 'unsubscribed']);
const OPT_OUT_FALSE = new Set(['false', 'no', 'n', '0', '']);

/**
 * G-2 - a STRICT yes/no. Booleans, the numbers 1 / 0, and the listed tokens
 * (case-insensitive, surrounding and repeated inner whitespace ignored) only.
 * Anything else THROWS: a value the platform cannot read as yes or no is never
 * guessed, because guessing "no" would import an opted-out person as
 * contactable. The value itself is not echoed (it is row content).
 */
export function parseOptOutValue(value: unknown, field: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  } else if (typeof value === 'string') {
    const token = value.trim().toLowerCase().replace(/\s+/g, ' ');
    if (OPT_OUT_TRUE.has(token)) return true;
    if (OPT_OUT_FALSE.has(token)) return false;
  }
  throw new ManualInputError(`'${field}' is not a yes/no value`, field);
}

/**
 * G-2 (review C-2, delta D1-1) - fragments that mark a key as an opt-out of some
 * kind, matched against the NORMALISED key (see `normalizeKeyForScreen`). Small
 * and explicit on purpose: 'emailoptout' / 'phoneoptout' are covered by 'optout';
 * 'optedout' catches Salesforce's HasOptedOutOfEmail; 'donot' catches the
 * standard Salesforce / Dynamics DoNotCall, DoNotEmail, DoNotPhone,
 * DoNotBulkEmail and donotsms (and do_not_contact).
 */
const OPT_OUT_KEY_FRAGMENTS = ['optout', 'optedout', 'unsubscribe', 'donot', 'consentwithdrawn', 'dnc'] as const;

/**
 * G-2 (delta, SAFE DEFAULT pending an owner decision) - INVERTED-POLARITY keys:
 * a consent or opt-in field (GDPR_Consent, marketing_consent, email_opt_in,
 * OptIn) whose FALSE means "opted out". This import never reads a value as
 * consent and cannot read it as an opt-out either, so such a key is refused
 * rather than ignored. Over-blocks on purpose; the owner may relax it.
 */
const CONSENT_KEY_FRAGMENTS = ['consent', 'optin'] as const;

/** Lower-case, with spaces, '_', '-', '.' and '/' removed: Opt.Out, opt/out and opt_out all read 'optout'. */
const normalizeKeyForScreen = (key: string): string => key.toLowerCase().replace(/[\s_\-./]+/g, '');

/** Why a key is refused, or null when it is not. The four exact fields are never refused. */
function screenKey(key: string): 'opt_out' | 'consent' | null {
  if ((CONTACT_PREFERENCE_FIELDS as readonly string[]).includes(key)) return null;
  const normalized = normalizeKeyForScreen(key);
  if (OPT_OUT_KEY_FRAGMENTS.some((f) => normalized.includes(f))) return 'opt_out';
  if (CONSENT_KEY_FRAGMENTS.some((f) => normalized.includes(f))) return 'consent';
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
    if (screenKey(key)) return key;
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
 * G-2 - the record's contact restrictions, or null when it carries none that
 * are true (so a record without any keeps its exact previous shape).
 */
function contactPreferencesOf(input: ManualLeadInput): NormalizedIngestionRecord['contactPreferences'] {
  const out: Partial<Record<ContactPreferenceField, boolean>> = {};
  for (const field of CONTACT_PREFERENCE_FIELDS) {
    if (parseOptOutValue(input[field], field)) out[field] = true;
  }
  return Object.keys(out).length ? out : null;
}

function assertMetadata(metadata: Record<string, unknown>): void {
  for (const key of Object.keys(metadata)) {
    if (FORBIDDEN_METADATA_KEYS.has(key.toLowerCase())) {
      throw new ManualInputError(
        `metadata key '${key}' carries content or a credential — manual notes are summaries`,
        'metadata',
      );
    }
  }
  const size = Buffer.byteLength(JSON.stringify(metadata), 'utf8');
  if (size > MAX_METADATA_BYTES) {
    throw new ManualInputError(
      `metadata is ${size} bytes, over the ${MAX_METADATA_BYTES}-byte limit`,
      'metadata',
    );
  }
}

/**
 * Validate manual input and fail on the FIRST problem, naming the field.
 *
 * Validation is not normalisation: shape is checked here, values are normalised
 * by the platform's existing rules. An operator typing `a@@b` should be told
 * which field is wrong, not have it silently lowercased into the database.
 */
export function validateManualInput(input: ManualLeadInput): void {
  if (!input || typeof input !== 'object') {
    throw new ManualInputError('manual input must be an object', 'input');
  }
  if (!trimmed(input.organizationId)) {
    throw new ManualInputError('organizationId is required — ingestion is never tenant-less', 'organizationId');
  }

  const rawEmail = trimmed(input.email);
  if (rawEmail && !EMAIL_SHAPE.test(rawEmail)) {
    throw new ManualInputError(`'${rawEmail}' is not a usable email address`, 'email');
  }

  const rawPhone = trimmed(input.phone);
  if (rawPhone) {
    const normalized = normalizePhone(rawPhone);
    if (!normalized || !PHONE_DIGITS.test(normalized)) {
      throw new ManualInputError(`'${rawPhone}' is not a usable phone number`, 'phone');
    }
  }

  // A person with no identifier can never be resolved or matched again. The
  // operator's own reference counts: it becomes a provider identifier.
  if (!rawEmail && !rawPhone && !trimmed(input.referenceId)) {
    throw new ManualInputError(
      'a manual person needs an email, a phone or a reference id — otherwise it can never be found again',
      'identity',
    );
  }

  const ref = input.referenceId;
  if (ref !== undefined && ref !== null && !trimmed(ref)) {
    throw new ManualInputError('referenceId was supplied but is blank', 'referenceId');
  }

  if (input.observedAt != null) {
    const at = trimmed(input.observedAt);
    if (!at || Number.isNaN(Date.parse(at))) {
      throw new ManualInputError(`'${String(input.observedAt)}' is not a parseable timestamp`, 'observedAt');
    }
  }

  if (input.metadata != null) {
    if (typeof input.metadata !== 'object' || Array.isArray(input.metadata)) {
      throw new ManualInputError('metadata must be an object', 'metadata');
    }
    assertMetadata(input.metadata);
  }

  if (input.countryCode != null && trimmed(input.countryCode) && !normalizeCountryCode(input.countryCode)) {
    throw new ManualInputError(`'${String(input.countryCode)}' is not an ISO 3166-1 alpha-2 country code`, 'countryCode');
  }

  // G-2 - a malformed opt-out value refuses the record (throws).
  for (const field of CONTACT_PREFERENCE_FIELDS) parseOptOutValue(input[field], field);

  // G-2 (review C-2) - so does an opt-out under any other spelling: refused, never ignored.
  const variant = findUnsupportedOptOutKey(input as unknown as Record<string, unknown>);
  if (variant) throw new ManualInputError(unsupportedOptOutKeyMessage(variant), variant);
}

/**
 * The record's stable identity.
 *
 * The operator's reference wins when they gave one, so two deliberate entries
 * stay two records. With no reference, a deterministic hash of the tenant and
 * the identity signals is used — so re-typing the same person is idempotent
 * rather than accumulating duplicates. It is a row identity, not an email: the
 * shape LI-2's contract asks of a file-like source.
 */
export function manualExternalId(input: ManualLeadInput): string {
  const ref = trimmed(input.referenceId);
  if (ref) return ref;
  const email = normalizeEmail(input.email) ?? '';
  const phone = normalizePhone(input.phone) ?? '';
  const digest = createHash('sha256')
    .update(`${input.organizationId}|${email}|${phone}`)
    .digest('hex')
    .slice(0, 32);
  return `manual:${digest}`;
}

/**
 * Translate manual input into the LI-4D normalized record.
 *
 * Exported for direct use by a future entry API; the adapter below wraps it so
 * the orchestrator reaches it through the registry like any other source.
 */
export function toNormalizedManualRecord(input: ManualLeadInput): NormalizedIngestionRecord {
  validateManualInput(input);

  const externalId = manualExternalId(input);
  const email = trimmed(input.email);
  const phone = trimmed(input.phone);

  return {
    organizationId: input.organizationId.trim(),
    source: MANUAL_SOURCE,
    entityType: 'person',
    externalId,
    person: {
      email,
      phone,
      fullName: normalizeDisplayText(input.fullName)
        ?? normalizeDisplayText([trimmed(input.firstName), trimmed(input.lastName)].filter(Boolean).join(' ')),
      firstName: normalizeDisplayText(input.firstName),
      lastName: normalizeDisplayText(input.lastName),
      jobTitle: normalizeDisplayText(input.jobTitle),
      department: normalizeDisplayText(input.department),
      countryCode: normalizeCountryCode(input.countryCode),
      region: normalizeDisplayText(input.region),
      city: normalizeDisplayText(input.city),
      // The operator's reference is a provider identifier for this person, so a
      // later entry carrying the same reference resolves to the same person.
      externalKeys: trimmed(input.referenceId)
        ? { [MANUAL_SOURCE]: { external_id: trimmed(input.referenceId) } }
        : null,
    },
    // The employer, when the operator named one. `domain` is passed through
    // UNNORMALISED on purpose — W4 owns domain normalisation.
    account: (trimmed(input.companyName) || trimmed(input.companyDomain) || trimmed(input.companyExternalId))
      ? {
        externalId: trimmed(input.companyExternalId),
        name: normalizeDisplayText(input.companyName),
        domain: trimmed(input.companyDomain),
        // ── Firmographics, PASSED THROUGH UNNORMALISED ──────────────────────
        // Deliberate. `toAccountAttributes` owns every one of these rules —
        // the numeric coercions, the founded-year bounds, the JSON-array
        // serialisation for jsonb, the UTC instant. Normalising here would be
        // a second spelling of rules LI-2 already applies, and the two would
        // eventually disagree. `NormalizedAccount` accepts the provider forms
        // (`'250'`, a JSON string) for exactly this reason — the same posture
        // `domain` already takes, where W4 owns normalisation.
        // Pass-through, like its neighbours: `toAccountAttributes` already
        // applies `normalizeDisplayText` to this field, and spelling that
        // rule twice is how two spellings come to disagree.
        description: input.description ?? null,
        industry: input.industry ?? null,
        employeeCount: input.employeeCount ?? null,
        employeeBand: (input.employeeBand ?? null) as NormalizedAccount['employeeBand'],
        countryCode: input.companyCountryCode ?? null,
        region: input.companyRegion ?? null,
        city: input.companyCity ?? null,
        annualRevenue: input.annualRevenue ?? null,
        revenueBand: input.revenueBand ?? null,
        foundedYear: input.foundedYear ?? null,
        technologies: input.technologies ?? null,
        fundingStage: input.fundingStage ?? null,
        lastFundingAt: input.lastFundingAt ?? null,
      }
      : null,
    observedAt: trimmed(input.observedAt),
    // G-2 - spread only when present, so a record without restrictions is unchanged.
    ...(() => { const p = contactPreferencesOf(input); return p ? { contactPreferences: p } : {}; })(),
    // A human typed this. Its reference is operator free text, so a conflict
    // with an existing person is refused rather than attached (contracts.ts).
    operatorAsserted: true,
  };
}

/**
 * The adapter. Registered through the LI-4D registry so the orchestrator can
 * discover and invoke it without knowing it exists.
 *
 * CAPABILITIES, stated honestly: manual entry introduces people and employers
 * the platform did not have, so it discovers both. It fetches nothing, searches
 * nothing and enriches nothing, so it claims none of those.
 */
export const manualAdapter: LeadSourceAdapter = {
  source: MANUAL_SOURCE,
  label: 'Manual entry',
  capabilities: ['person_discovery', 'account_discovery'],

  translate(raw: Record<string, unknown>, organizationId: string): AdapterResult {
    // The batch's tenant is authoritative; a record naming another is refused by
    // the orchestrator, and is not silently rewritten here.
    const input = { ...(raw as unknown as ManualLeadInput), organizationId };
    const normalized = toNormalizedManualRecord(input);
    return { raw, normalized };
  },
};
