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

/**
 * Round 32 A2 (owner: "never use the existing empty or placeholder agreement as a valid instrument"). A text that
 * carries a placeholder / draft marker is NOT agreement wording, whatever its declared status. parseAgreement already
 * refuses EMPTY headings and bodies; this catches the non-empty stand-ins (the repository's draft fixtures, a pasted
 * "DRAFT, NOT COUNSEL-APPROVED" proposal, TODO / TBD / lorem ipsum). A placeholder can never be accepted
 * (acceptanceService: agreement_placeholder), never decides allowed (governanceService: draft_agreement) and its text
 * is never served (agreementHistoryService). Counsel-approved text simply does not contain these markers.
 */
export const PLACEHOLDER_MARKERS: readonly RegExp[] = Object.freeze([
  /\[\s*DRAFT FIXTURE/i,
  /\bPLACEHOLDER\b/i,
  /\bNOT AGREEMENT TEXT\b/i,
  /\bPENDING COUNSEL\b/i,
  /\bNOT\s+COUNSEL[-\s]APPROVED\b/i,
  /\bLOREM IPSUM\b/i,
  /\bTODO\b/,
  /\bTBD\b/,
]);
export function isPlaceholderAgreement(a: Pick<AgreementVersion, 'title' | 'sections'>): boolean {
  const parts = [a?.title ?? '', ...(Array.isArray(a?.sections) ? a.sections.flatMap((x) => [x?.heading ?? '', x?.body ?? '']) : [])];
  if (parts.every((x) => !String(x).trim())) return true;               // nothing to accept is a placeholder too
  return parts.some((x) => PLACEHOLDER_MARKERS.some((re) => re.test(String(x))));
}

/** Round 32 F1(b) - RED stub (tests first). */
export function registrationDraftFindings(_raw: { status?: string; title?: string; sections?: ReadonlyArray<{ heading?: string; body?: string }> }): string[] { return []; }
