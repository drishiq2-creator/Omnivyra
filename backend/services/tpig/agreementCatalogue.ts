/**
 * TPIG agreement catalogue (owner directive 2026-11-27, Phase B).
 *
 * Reads config/integration-agreements/: the provider catalogue (catalogue.json) and the versioned agreement texts
 * (agreements/*.json, registered in AGREEMENT_SOURCES below). Pure and synchronous; no database.
 *
 * - Every provider maps to its OWN agreement id (D-5: no generic agreement for every provider).
 * - The ACCEPTED TEXT is a deterministic plain-text rendering of an agreement version (renderAgreementText); its
 *   fingerprint is sha256(utf8(text)), checkable with any sha256 tool against the text in the stored document.
 * - A missing agreement is 'agreement_unavailable'; a draft is 'draft' - neither can satisfy a gate (governance
 *   service). Nothing here decides; it only resolves.
 * - The onboarding platform list (D-1) and the existing-company transition (D-4) are read from catalogue.json and are
 *   UNRESOLVED there (null); this module never substitutes a default list or duration.
 */
import { createHash } from 'crypto';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import tpigGeneral from '../../../config/integration-agreements/agreements/tpig-general.json';
import socialPlatforms from '../../../config/integration-agreements/agreements/social-platforms.json';
import crmHubspot from '../../../config/integration-agreements/agreements/provider-crm-hubspot.json';
import salesNav from '../../../config/integration-agreements/agreements/provider-salesnav-linkedin_sales_navigator.json';

/**
 * The provider categories (TPIG_ENFORCED_CATEGORIES tokens). P1b (G S1, agreed with SN-82): 'community' is NOT a
 * category any more - community:* connectors are category 'social' through categoryAliases - so the token
 * 'community' in TPIG_ENFORCED_CATEGORIES is an UNKNOWN token (ignored WITH the unknown-token warning and listed in
 * tpigEnforcementStatus().ignoredTokens) instead of silently enforcing nothing.
 */
export const PROVIDER_CATEGORIES = [
  'social', 'crm', 'cms', 'webhook', 'data_vendor', 'custom_api', 'sending_domain', 'salesnav', 'analytics',
] as const;
export type ProviderCategory = (typeof PROVIDER_CATEGORIES)[number];

export interface ProviderEntry {
  key: string;
  category: ProviderCategory;
  name: string;
  integrationName: string;
  agreementId: string;
  /** A provider/legal restriction that forbids any transition grace period (D-4 exception). */
  immediateSuspension: boolean;
  entryPoints: readonly string[];
}

/**
 * P1b (CT D2=(a), for SN-82's P2): a section's ROLE, so a consumer selects a section by meaning, never by index.
 * 'seat_attestation' = the SN agreement section served as the per-member seat attestation. Rules (loader): only on a
 * provider agreement, at most one section per role, an unknown role is refused, absent = an ordinary section.
 * The role is NOT part of the accepted text (renderAgreementText = heading + body), so it never changes textSha256.
 * Therefore MOVING the role to another section is a wording change for the attestation that the agreement fingerprint
 * does not see: bump the agreement VERSION when you move it. (G N2: today attestSeat checks the attestation text's own
 * version/hash, not this section; SN-82's P2 will hash the ROLE section - heading + body - and pin "role moved =>
 * version changed". Until P2 lands, nothing reads this role.)
 */
export const AGREEMENT_SECTION_ROLES = ['seat_attestation'] as const;
export type AgreementSectionRole = (typeof AGREEMENT_SECTION_ROLES)[number];

export interface AgreementSection { heading: string; body: string; role?: AgreementSectionRole }

export interface AgreementVersion {
  agreementId: string;
  kind: 'general' | 'provider';
  providerKey: string | null;
  version: string;
  status: 'approved' | 'draft';
  publishedAt: string;
  /** A material version requires renewed acceptance; an immaterial one keeps earlier acceptances current. */
  material: boolean;
  title: string;
  sections: readonly AgreementSection[];
  /** The scopes / functionality keys this version covers (a request outside them is a material change). */
  scopes: readonly string[];
  /** The exact accepted text and its fingerprint. */
  text: string;
  textSha256: string;
  /** Round 32: carries a placeholder / draft marker (isPlaceholderAgreement) - never a valid instrument. */
  placeholder: boolean;
}

export interface TransitionPolicy {
  /** null = no grace period configured (D-4 unresolved): the mechanism exists and is inactive. */
  graceDays: number | null;
  /** The defined start event: the instant enforcement starts for existing tenants. null = not set. */
  startsAt: string | null;
}

export interface OnboardingPlatformConfig {
  /** null = D-1 unresolved: no list is selected and the declaration cannot be completed. */
  selection: readonly string[] | null;
  candidates: Record<string, { source: string; platforms: readonly string[] }>;
}

export interface AgreementCatalogue {
  version: number;
  generalAgreementId: string;
  providers: readonly ProviderEntry[];
  agreements: ReadonlyMap<string, AgreementVersion>;
  transition: TransitionPolicy;
  onboardingPlatforms: OnboardingPlatformConfig;
  /**
   * P1b (CT decision A): category -> its UMBRELLA provider key (e.g. social -> 'social:all'). Every provider of such a
   * category points at the umbrella's agreement and is decided under the umbrella key (agreementKeyFor).
   */
  categoryAgreements: Readonly<Record<string, string>>;
  /** P1b: key prefix -> category, only into an umbrella category (community -> social). Read by tpigRequestCategory. */
  categoryAliases: Readonly<Record<string, string>>;
}

interface RawAgreement {
  agreementId: string; kind: string; providerKey: string | null; version: string; status: string;
  publishedAt: string; material?: boolean; title: string; sections: Array<{ heading: string; body: string; role?: unknown }>;
  scopes?: string[];
}

/** Registered agreement texts. Counsel-approved text = a new JSON file (new version, status 'approved') + one line here. */
export const AGREEMENT_SOURCES: readonly RawAgreement[] = [
  tpigGeneral as RawAgreement, socialPlatforms as RawAgreement, crmHubspot as RawAgreement, salesNav as RawAgreement,
];

/** Deterministic plain-text rendering: the EXACT text a signer sees, stores and later verifies. */
export function renderAgreementText(a: Pick<RawAgreement, 'agreementId' | 'version' | 'title' | 'sections'>): string {
  const lines = [`${a.title}`, `Agreement: ${a.agreementId}`, `Version: ${a.version}`, ''];
  for (const s of a.sections) lines.push(s.heading, s.body, '');
  return lines.join('\n').replace(/\r\n?/g, '\n').trimEnd() + '\n';
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Independent verification: does this stored text match this fingerprint? */
export function verifyAgreementFingerprint(text: string, expectedSha256: string): boolean {
  return typeof text === 'string' && /^[0-9a-f]{64}$/.test(expectedSha256) && sha256Hex(text) === expectedSha256;
}

export function parseAgreement(raw: RawAgreement): AgreementVersion {
  if (!raw?.agreementId?.trim() || !raw.version?.trim() || !raw.title?.trim()) throw new Error('tpig agreement: agreementId, version and title are required');
  if (raw.kind !== 'general' && raw.kind !== 'provider') throw new Error(`tpig agreement ${raw.agreementId}: kind must be general|provider`);
  if (raw.kind === 'provider' && !raw.providerKey) throw new Error(`tpig agreement ${raw.agreementId}: a provider agreement needs providerKey`);
  if (!Array.isArray(raw.sections) || raw.sections.length === 0 || raw.sections.some((s) => !s?.heading?.trim() || !s?.body?.trim())) {
    throw new Error(`tpig agreement ${raw.agreementId}: sections must be non-empty heading/body pairs`);
  }
  if (!Number.isFinite(Date.parse(raw.publishedAt))) throw new Error(`tpig agreement ${raw.agreementId}: publishedAt is not a date`);
  const roles = new Set<string>();
  for (const s of raw.sections) {
    if (!('role' in s) || s.role === undefined) continue;
    if (typeof s.role !== 'string' || !(AGREEMENT_SECTION_ROLES as readonly string[]).includes(s.role)) {
      throw new Error(`tpig agreement ${raw.agreementId}: unknown section role '${String(s.role)}'`);
    }
    if (raw.kind !== 'provider') throw new Error(`tpig agreement ${raw.agreementId}: a section role is allowed only on a provider agreement`);
    if (roles.has(s.role)) throw new Error(`tpig agreement ${raw.agreementId}: more than one section with role '${s.role}'`);
    roles.add(s.role);
  }
  // Only the exact token 'approved' is approved; anything else (missing, 'APPROVED', 'pending') is a draft.
  const status: 'approved' | 'draft' = raw.status === 'approved' ? 'approved' : 'draft';
  const text = renderAgreementText(raw);
  // The TYPED sections, built once after validation (CI TS2345 on 88880c5dd: the raw role is `unknown`); the role
  // is kept only when it is a validated AgreementSectionRole.
  const sections: AgreementSection[] = raw.sections.map((s) => {
    const role = AGREEMENT_SECTION_ROLES.find((r) => r === s.role);
    return role ? { heading: s.heading, body: s.body, role } : { heading: s.heading, body: s.body };
  });
  return {
    agreementId: raw.agreementId, kind: raw.kind, providerKey: raw.kind === 'provider' ? raw.providerKey : null,
    version: raw.version, status, publishedAt: raw.publishedAt, material: raw.material !== false,
    title: raw.title,
    sections,
    scopes: Array.isArray(raw.scopes) ? raw.scopes.filter((x) => typeof x === 'string') : [],
    text, textSha256: sha256Hex(text),
    placeholder: isPlaceholderAgreement({ title: raw.title, sections }),
  };
}

interface RawCatalogue {
  version: number;
  general: { agreementId: string };
  providers: Array<Omit<ProviderEntry, 'immediateSuspension'> & { immediateSuspension?: boolean }>;
  transition: { graceDays: number | null; startsAt: string | null };
  onboardingPlatforms: { selection: string[] | null; candidates: Record<string, { source: string; platforms: string[] }> };
  categoryAgreements?: Record<string, string>;
  categoryAliases?: Record<string, string>;
}

/**
 * A declaration map without its "$comment" key; every value must be a string. G N1: a NULL-PROTOTYPE object, so a
 * lookup with a key like 'constructor' / '__proto__' / 'toString' never reaches Object.prototype; read it with
 * declared() / Object.hasOwn only.
 */
function declarationMap(raw: unknown, name: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`tpig catalogue: ${name} must be an object`);
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '$comment') continue;
    if (typeof v !== 'string') throw new Error(`tpig catalogue: ${name}.${k} must be a string`);
    out[k] = v;
  }
  return out;
}

/** G N1: an OWN declared entry of a declaration map, else undefined (never an inherited property). */
export function declared(map: Readonly<Record<string, string>> | undefined, key: string): string | undefined {
  return map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

export function loadAgreementCatalogue(
  raw: RawCatalogue = catalogueJson as unknown as RawCatalogue,
  sources: readonly RawAgreement[] = AGREEMENT_SOURCES,
): AgreementCatalogue {
  const categoryAgreements = declarationMap(raw.categoryAgreements, 'categoryAgreements');
  const categoryAliases = declarationMap(raw.categoryAliases, 'categoryAliases');
  // P1b: an alias may only map a key prefix INTO a category that has an umbrella (narrow, data-declared exception).
  // G S1 / N1: the alias PREFIX must NOT itself be a category (it is a key prefix only - e.g. 'community'), so a
  // category can never be re-routed ({ social: 'crm' } is refused) and the prefix has no providers of its own.
  for (const [prefix, target] of Object.entries(categoryAliases)) {
    if (declared(categoryAgreements, target) === undefined || (PROVIDER_CATEGORIES as readonly string[]).includes(prefix)) {
      throw new Error(`tpig catalogue: categoryAliases.${prefix} -> '${target}' is not a key prefix aliased into an umbrella category`);
    }
  }
  const keys = new Set<string>();
  const providers: ProviderEntry[] = raw.providers.map((p) => {
    if (!/^[a-z_]+:[a-z0-9_]+$/.test(p.key)) throw new Error(`tpig catalogue: bad provider key '${p.key}'`);
    const prefix = p.key.split(':')[0];
    // The category is the key's prefix, or the prefix's declared alias (community -> social). Nothing else.
    if (!(PROVIDER_CATEGORIES as readonly string[]).includes(p.category) || p.category !== (declared(categoryAliases, prefix) ?? prefix)) {
      throw new Error(`tpig catalogue: provider '${p.key}' has category '${p.category}'`);
    }
    if (keys.has(p.key)) throw new Error(`tpig catalogue: duplicate provider '${p.key}'`);
    keys.add(p.key);
    return { ...p, immediateSuspension: p.immediateSuspension === true, entryPoints: [...(p.entryPoints ?? [])] };
  });
  const agreements = new Map<string, AgreementVersion>();
  for (const s of sources) {
    const a = parseAgreement(s);
    if (agreements.has(a.agreementId)) throw new Error(`tpig catalogue: two current versions of '${a.agreementId}'`);
    agreements.set(a.agreementId, a);
  }
  // P1b umbrella rules: the umbrella key is a catalogued provider OF that category; every provider of the category
  // points at the umbrella's agreement; the umbrella agreement (when present) carries the umbrella key; and NO other
  // agreement may claim a provider key of an umbrella category (a per-provider social agreement cannot coexist).
  for (const [category, umbrellaKey] of Object.entries(categoryAgreements)) {
    const u = providers.find((p) => p.key === umbrellaKey);
    if (!u || u.category !== category) throw new Error(`tpig catalogue: categoryAgreements.${category} -> '${umbrellaKey}' is not a ${category} provider`);
    for (const p of providers) {
      if (p.category === category && p.agreementId !== u.agreementId) {
        throw new Error(`tpig catalogue: provider '${p.key}' must use the ${category} umbrella agreement '${u.agreementId}'`);
      }
      // G N4: the umbrella agreement covers ITS category only - a provider of another category cannot point at it.
      if (p.category !== category && p.agreementId === u.agreementId) {
        throw new Error(`tpig catalogue: provider '${p.key}' (${p.category}) cannot use the ${category} umbrella agreement '${u.agreementId}'`);
      }
    }
    const ua = agreements.get(u.agreementId);
    if (ua && (ua.kind !== 'provider' || ua.providerKey !== umbrellaKey)) {
      throw new Error(`tpig catalogue: umbrella agreement '${u.agreementId}' must be a provider agreement for '${umbrellaKey}'`);
    }
    for (const a of agreements.values()) {
      const owner = a.providerKey ? providers.find((p) => p.key === a.providerKey) : null;
      const keyPrefix = a.providerKey ? a.providerKey.split(':')[0] : '';
      const claimsCategory = owner ? owner.category === category : !!a.providerKey && (declared(categoryAliases, keyPrefix) ?? keyPrefix) === category;
      if (claimsCategory && a.agreementId !== u.agreementId) {
        throw new Error(`tpig catalogue: agreement '${a.agreementId}' (${a.providerKey}) conflicts with the ${category} umbrella '${u.agreementId}'`);
      }
    }
  }
  const g = raw.transition?.graceDays;
  const graceDays = g === null || g === undefined ? null : Number.isInteger(g) && g >= 0 ? g : null;
  const startsAt = raw.transition?.startsAt && Number.isFinite(Date.parse(raw.transition.startsAt)) ? raw.transition.startsAt : null;
  const sel = raw.onboardingPlatforms?.selection;
  return {
    version: raw.version,
    generalAgreementId: raw.general.agreementId,
    providers,
    agreements,
    transition: { graceDays, startsAt },
    onboardingPlatforms: {
      selection: Array.isArray(sel) && sel.length > 0 && sel.every((x) => typeof x === 'string') ? [...sel] : null,
      candidates: raw.onboardingPlatforms?.candidates ?? {},
    },
    categoryAgreements,
    categoryAliases,
  };
}

let cached: AgreementCatalogue | null = null;
/** The repository catalogue (parsed once). Throws on a malformed file: a broken catalogue must not load silently. */
export function getAgreementCatalogue(): AgreementCatalogue {
  if (!cached) cached = loadAgreementCatalogue();
  return cached;
}

export function resolveProvider(c: AgreementCatalogue, providerKey: unknown): ProviderEntry | null {
  if (typeof providerKey !== 'string') return null;
  return c.providers.find((p) => p.key === providerKey) ?? null;
}

/** The provider for an entry point id (e.g. 'oauth:linkedin'); null when none or AMBIGUOUS (never a guess). */
export function resolveProviderForEntryPoint(c: AgreementCatalogue, entryPoint: string): ProviderEntry | null {
  const hits = c.providers.filter((p) => p.entryPoints.includes(entryPoint));
  return hits.length === 1 ? hits[0] : null;
}

export function resolveAgreement(c: AgreementCatalogue, agreementId: string): AgreementVersion | null {
  return c.agreements.get(agreementId) ?? null;
}

/** The section of `a` carrying `role` (at most one, loader-enforced), or null. */
export function agreementSectionByRole(a: Pick<AgreementVersion, 'sections'>, role: AgreementSectionRole): AgreementSection | null {
  return a.sections.find((s) => s.role === role) ?? null;
}

/**
 * P1b: the provider key a provider is DECIDED and RECORDED under - its category's umbrella key when the category has
 * one (every social:* / community:* -> 'social:all', ledger platform 'tpig:social:all'), else its own key (D-5).
 */
export function agreementKeyFor(c: AgreementCatalogue, p: Pick<ProviderEntry, 'key' | 'category'>): string {
  return declared(c.categoryAgreements, p.category) ?? p.key;
}

/**
 * G S3: an UMBRELLA key (a categoryAgreements value, e.g. 'social:all') is an agreement handle, not a platform. Gate
 * decisions refuse it as provider_unresolved (socialProviderKey('all') must never ride the umbrella); acceptance,
 * admin requests and the history view may still use it.
 */
export function isUmbrellaKey(c: Pick<AgreementCatalogue, 'categoryAgreements'>, providerKey: string): boolean {
  return Object.values(c.categoryAgreements ?? {}).includes(providerKey);
}

/** P1b: every catalogued provider key decided under the same agreement key as `providerKey` (itself included). */
export function providersCoveredBy(c: AgreementCatalogue, providerKey: string): string[] {
  const p = resolveProvider(c, providerKey);
  if (!p) return [providerKey];
  const k = agreementKeyFor(c, p);
  return c.providers.filter((x) => agreementKeyFor(c, x) === k).map((x) => x.key);
}

/** The ledger 'platform' value for an acceptance. */
export const TPIG_GENERAL_PLATFORM = 'tpig';
export const tpigProviderPlatform = (providerKey: string): string => `tpig:${providerKey}`;

/** The authority declaration (D-2, owner wording), with the legal company name substituted. */
export function authorityDeclaration(legalCompanyName: string): string {
  return `I confirm that I am authorised to accept this agreement and bind ${legalCompanyName} to its applicable terms.`;
}

// ── Placeholder / draft detection (round 32 A2; G conditions F1, F2) ─────────────────────────────────────────────

/** The dedicated sentinel for a deliberately incomplete agreement text. It never occurs in real legal prose. */
export const OMNIVYRA_PLACEHOLDER_SENTINEL = '[[OMNIVYRA-PLACEHOLDER]]' as const;

/**
 * Normalise before matching (F2, N3): NFKC (fullwidth -> ASCII), remove zero-width characters and soft hyphens, map
 * every Unicode dash / hyphen (U+2010-2015, U+2212, U+FE63, U+FF0D) to "-", turn NBSP and every other whitespace run
 * into one space, and (unless keepCase) upper-case.
 */
export function normaliseAgreementText(s: unknown, opts: { keepCase?: boolean } = {}): string {
  const n = String(s ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/[\u2010-\u2015\u2212\uFE63\uFF0D]/g, '-')
    .replace(/[\s\u00A0\u2007\u202F]+/g, ' ')
    .trim();
  return opts.keepCase ? n : n.toUpperCase();
}

/**
 * N3: common Cyrillic and Greek lookalikes of Latin letters, folded ONLY for sentinel matching (never stored, never
 * shown). Known limit, stated: rarer lookalikes (other scripts, symbols that survive NFKC) are not folded; this runtime
 * rule is a secondary net - the primary net is the registration check and human review of every approved text.
 */
const HOMOGLYPHS: Readonly<Record<string, string>> = Object.freeze({
  // Cyrillic capitals
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041A': 'K', '\u041C': 'M', '\u041D': 'H', '\u041E': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T', '\u0423': 'Y', '\u0425': 'X', '\u0406': 'I', '\u0408': 'J', '\u0405': 'S',
  // Cyrillic small
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y', '\u0445': 'x', '\u0456': 'i', '\u0458': 'j', '\u0455': 's',
  // Greek capitals
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I', '\u039A': 'K', '\u039C': 'M', '\u039D': 'N', '\u039F': 'O', '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X',
  // Greek small
  '\u03BF': 'o',
});
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join('')}]`, 'g');
export function foldHomoglyphs(s: string): string {
  return s.replace(HOMOGLYPH_RE, (c) => HOMOGLYPHS[c] ?? c);
}

/**
 * REGISTRATION sentinels (matched on upper-cased normalised text) - every sentinel spelling a human must remove before an
 * approved text ships.
 */
export const PLACEHOLDER_SENTINELS: readonly RegExp[] = Object.freeze([
  /\[ ?DRAFT[ -]FIXTURE/,
  /\bNOT AGREEMENT TEXT\b/,
  /\bNOT COUNSEL[- ]APPROVED\b/,
  /\[\[ ?OMNIVYRA-PLACEHOLDER ?\]\]/,
]);

/**
 * RUNTIME sentinels (F1a, N1). Explicit sentinels ONLY; ordinary legal words are caught at registration, never here.
 *  - the bracketed forms match in any case;
 *  - the phrase forms match ONLY in upper case ("NOT AGREEMENT TEXT", "NOT COUNSEL-APPROVED"), so prose such as
 *    "...are not agreement text..." never blocks a provider at runtime.
 * Matched against foldHomoglyphs(normaliseAgreementText(x, { keepCase: true })).
 */
export const RUNTIME_BRACKET_SENTINELS: readonly RegExp[] = Object.freeze([
  /\[ ?DRAFT[ -]FIXTURE/i,
  /\[\[ ?OMNIVYRA-PLACEHOLDER ?\]\]/i,
]);
export const RUNTIME_PHRASE_SENTINELS: readonly RegExp[] = Object.freeze([
  /\bNOT AGREEMENT TEXT\b/,
  /\bNOT COUNSEL[- ]APPROVED\b/,
]);

function agreementParts(a: { title?: unknown; sections?: unknown } | null | undefined): string[] {
  const secs = Array.isArray(a?.sections) ? a!.sections as Array<{ heading?: unknown; body?: unknown }> : [];
  return [a?.title, ...secs.flatMap((x) => [x?.heading, x?.body])].map((x) => String(x ?? ''));
}

/**
 * Round 32 A2 (owner: "never use the existing empty or placeholder agreement as a valid instrument"). True when the text
 * is empty after normalisation or carries an explicit sentinel. A placeholder can never be accepted
 * (acceptanceService: agreement_placeholder), never decides allowed (governanceService: draft_agreement) and its text is
 * never served (agreementHistoryService).
 */
export function isPlaceholderAgreement(a: Pick<AgreementVersion, 'title' | 'sections'>): boolean {
  // no agreement wording at all: every section BODY is empty once invisible characters are removed
  const bodies = (Array.isArray(a?.sections) ? a.sections : []).map((x) => normaliseAgreementText(x?.body));
  if (bodies.every((x) => !x)) return true;
  const kept = agreementParts(a).map((x) => foldHomoglyphs(normaliseAgreementText(x, { keepCase: true })));
  return kept.some((x) => RUNTIME_BRACKET_SENTINELS.some((re) => re.test(x)) || RUNTIME_PHRASE_SENTINELS.some((re) => re.test(x)));
}

/** REGISTRATION-only draft words (F1b): reported for a human to fix before an approved text ships; never a runtime rule. */
export const REGISTRATION_DRAFT_WORDS: readonly RegExp[] = Object.freeze([
  /\bTODO\b/, /\bTBD\b/, /\bPLACE-?HOLDER\b/, /\bPENDING COUNSEL\b/, /\bLOREM IPSUM\b/,
]);

/**
 * F1b: what is wrong with an APPROVED agreement source before it can be registered: a sentinel, a draft word, or an
 * unresolved "[...]" choice. A draft source answers [] (drafts are refused at runtime anyway).
 */
export function registrationDraftFindings(raw: { status?: unknown; title?: unknown; sections?: unknown }): string[] {
  if (raw?.status !== 'approved') return [];
  const out: string[] = [];
  for (const part of agreementParts(raw)) {
    const n = foldHomoglyphs(normaliseAgreementText(part));
    for (const re of [...PLACEHOLDER_SENTINELS, ...REGISTRATION_DRAFT_WORDS]) {
      const m = n.match(re);
      if (m) out.push(`draft marker "${m[0]}"`);
    }
    for (const m of part.matchAll(/\[[^\]\n]{1,200}\]/g)) {
      if (!isRecognisedCitation(part, m.index ?? 0, m[0])) out.push(`unresolved choice ${m[0]}`);
    }
  }
  return Array.from(new Set(out));
}


/**
 * Round 32 N5 (owner 2026-12-04: "resolve it within engineering"). The registration rule reports every "[...]" group
 * as an unresolved choice EXCEPT a recognised legal citation:
 *  - neutral citation    [YYYY] COURT N        e.g. [2019] UKSC 5, [2020] EWCA Civ 123, [2018] EWHC 1234 (Ch)
 *  - law-report citation [YYYY] (N) REPORTER N e.g. [2019] 1 WLR 100, [2004] 2 All ER 1, [1932] AC 562
 * The bracket must hold ONLY a four-digit year (1800-2099), and it must be followed by one to four capitalised court /
 * reporter tokens (optionally preceded by a volume number) and a number. Anything else - [TBD], [XX], [Company Name],
 * [INSERT ...], [DRAFT ...], [[...]], a year followed by prose, [20XX] - stays an unresolved choice. Statute and
 * section references are written without brackets and never reach this rule. The runtime sentinels are unchanged.
 */
const CITATION_YEAR = /^(18|19|20)\d{2}$/;
const CITATION_TAIL = /^\s+(?:\d{1,3}\s+)?(?:[A-Z][A-Za-z.&]{0,9}\s+){1,4}\d{1,6}\b/;
export function isRecognisedCitation(text: string, groupStart: number, group: string): boolean {
  if (typeof text !== 'string' || typeof group !== 'string') return false;
  const inner = group.slice(1, -1);
  if (!CITATION_YEAR.test(inner)) return false;
  if (groupStart > 0 && text[groupStart - 1] === '[') return false;          // part of a [[...]] sentinel
  return CITATION_TAIL.test(text.slice(groupStart + group.length));
}
