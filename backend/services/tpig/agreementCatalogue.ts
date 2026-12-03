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
import socialLinkedin from '../../../config/integration-agreements/agreements/provider-social-linkedin.json';
import crmHubspot from '../../../config/integration-agreements/agreements/provider-crm-hubspot.json';
import salesNav from '../../../config/integration-agreements/agreements/provider-salesnav-linkedin_sales_navigator.json';

export const PROVIDER_CATEGORIES = [
  'social', 'community', 'crm', 'cms', 'webhook', 'data_vendor', 'custom_api', 'sending_domain', 'salesnav', 'analytics',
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

export interface AgreementSection { heading: string; body: string }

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
}

interface RawAgreement {
  agreementId: string; kind: string; providerKey: string | null; version: string; status: string;
  publishedAt: string; material?: boolean; title: string; sections: Array<{ heading: string; body: string }>;
  scopes?: string[];
}

/** Registered agreement texts. Counsel-approved text = a new JSON file (new version, status 'approved') + one line here. */
export const AGREEMENT_SOURCES: readonly RawAgreement[] = [
  tpigGeneral as RawAgreement, socialLinkedin as RawAgreement, crmHubspot as RawAgreement, salesNav as RawAgreement,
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
  // Only the exact token 'approved' is approved; anything else (missing, 'APPROVED', 'pending') is a draft.
  const status: 'approved' | 'draft' = raw.status === 'approved' ? 'approved' : 'draft';
  const text = renderAgreementText(raw);
  return {
    agreementId: raw.agreementId, kind: raw.kind, providerKey: raw.kind === 'provider' ? raw.providerKey : null,
    version: raw.version, status, publishedAt: raw.publishedAt, material: raw.material !== false,
    title: raw.title, sections: raw.sections.map((s) => ({ heading: s.heading, body: s.body })),
    scopes: Array.isArray(raw.scopes) ? raw.scopes.filter((x) => typeof x === 'string') : [],
    text, textSha256: sha256Hex(text),
    placeholder: isPlaceholderAgreement(raw),
  };
}

interface RawCatalogue {
  version: number;
  general: { agreementId: string };
  providers: Array<Omit<ProviderEntry, 'immediateSuspension'> & { immediateSuspension?: boolean }>;
  transition: { graceDays: number | null; startsAt: string | null };
  onboardingPlatforms: { selection: string[] | null; candidates: Record<string, { source: string; platforms: string[] }> };
}

export function loadAgreementCatalogue(
  raw: RawCatalogue = catalogueJson as unknown as RawCatalogue,
  sources: readonly RawAgreement[] = AGREEMENT_SOURCES,
): AgreementCatalogue {
  const keys = new Set<string>();
  const providers: ProviderEntry[] = raw.providers.map((p) => {
    if (!/^[a-z_]+:[a-z0-9_]+$/.test(p.key)) throw new Error(`tpig catalogue: bad provider key '${p.key}'`);
    if (!(PROVIDER_CATEGORIES as readonly string[]).includes(p.category) || !p.key.startsWith(`${p.category}:`)) {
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
 * Normalise before matching (F2): NFKC (fullwidth -> ASCII), remove zero-width characters and soft hyphens, turn NBSP and
 * every other whitespace run into one space, upper-case.
 */
export function normaliseAgreementText(s: unknown): string {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/[\s\u00A0\u2007\u202F]+/g, ' ')
    .toUpperCase()
    .trim();
}

/**
 * RUNTIME markers (F1a): explicit sentinels ONLY. Ordinary words ("placeholder records", a defined term "TBD", "pending
 * counsel review") are legitimate legal prose and must never block a provider for every tenant at runtime; they are
 * caught at REGISTRATION instead (registrationDraftFindings + tpigAgreementRegistration.test.ts, where a human fixes the
 * file). Matched against normaliseAgreementText output.
 */
export const PLACEHOLDER_SENTINELS: readonly RegExp[] = Object.freeze([
  /\[ ?DRAFT[ -]FIXTURE/,
  /\bNOT AGREEMENT TEXT\b/,
  /\bNOT COUNSEL[- ]APPROVED\b/,
  /\[\[ ?OMNIVYRA-PLACEHOLDER ?\]\]/,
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
  const parts = agreementParts(a).map(normaliseAgreementText);
  // no agreement wording at all: every section BODY is empty once invisible characters are removed
  const bodies = (Array.isArray(a?.sections) ? a.sections : []).map((x) => normaliseAgreementText(x?.body));
  if (bodies.every((x) => !x)) return true;
  return parts.some((x) => PLACEHOLDER_SENTINELS.some((re) => re.test(x)));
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
    const n = normaliseAgreementText(part);
    for (const re of [...PLACEHOLDER_SENTINELS, ...REGISTRATION_DRAFT_WORDS]) {
      const m = n.match(re);
      if (m) out.push(`draft marker "${m[0]}"`);
    }
    for (const m of part.match(/\[[^\]\n]{1,200}\]/g) ?? []) out.push(`unresolved choice ${m}`);
  }
  return Array.from(new Set(out));
}

