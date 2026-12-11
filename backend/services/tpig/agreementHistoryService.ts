/**
 * TPIG tenant agreement views (Phase B, Workstream F): the catalogue view for a company and its agreement HISTORY.
 *
 * Everything here is tenant-scoped by the VERIFIED company id the route got from the server-side tenant guard. The
 * reads are the ledger module's own (listTpigConsentRows / listAgreementDocuments / getAgreementDocument); decisions
 * come from the central governance service (decideIntegrationAgreement / decideGeneralAcknowledgement), fed from ONE
 * prefetched ledger read so the catalogue view does not issue one query per provider.
 *
 * VISIBILITY (server side, never a client filter): a Company Admin sees every field; any other member sees
 * status-only fields - no accepted text, no names (signer name, legal company name), no user ids, no document id.
 * A read that did not answer is 'unreadable' (the route answers 503), never an empty history.
 */
import {
  type AgreementCatalogue, type AgreementVersion, agreementKeyFor, authorityDeclaration, getAgreementCatalogue, isUmbrellaKey,
  resolveAgreement, resolveProvider, tpigProviderPlatform, TPIG_GENERAL_PLATFORM,
} from './agreementCatalogue';
import {
  decideFromRows, decideGeneralAcknowledgement, decideIntegrationAgreement, type TpigDecision, type TpigState,
} from './governanceService';
import {
  type AgreementDocumentRow, LEDGER_UNREADABLE, type LedgerUnreadable, listAgreementDocuments, listTpigConsentRows,
  TPIG_GENERAL_CAPABILITY, TPIG_PROVIDER_CAPABILITY, type TpigLedgerRow,
} from './integrationAgreementLedger';
import { DECLARATION_STATES } from './acceptanceService';

export type ConsentRowWithPlatform = TpigLedgerRow & { platform: string; capability: string; revoked_by: string | null };

export interface HistoryDeps {
  catalogue?: AgreementCatalogue;
  listRows?: (organizationId: string) => Promise<ConsentRowWithPlatform[] | LedgerUnreadable>;
  listDocuments?: (organizationId: string) => Promise<AgreementDocumentRow[] | LedgerUnreadable>;
  now?: () => Date;
}

const meta = (r: TpigLedgerRow): Record<string, unknown> =>
  (r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? r.metadata : {}) as Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** The exact declaration text split around the legal company name, so a client renders authorityDeclaration(name). */
export function authorityDeclarationTemplate(): { prefix: string; suffix: string } {
  const marker = '\u0000LEGAL_COMPANY_NAME\u0000';
  const full = authorityDeclaration(marker);
  const at = full.indexOf(marker);
  return { prefix: full.slice(0, at), suffix: full.slice(at + marker.length) };
}

function agreementView(a: AgreementVersion | null) {
  if (!a) return null;
  return {
    agreementId: a.agreementId, version: a.version, status: a.status, title: a.title, publishedAt: a.publishedAt,
    material: a.material, scopes: [...a.scopes],
    // A DRAFT is never shown to a customer as agreement wording (CT integration fix): its text and hash are withheld,
    // so nothing can be read, or echoed back for acceptance, until counsel approves the version.
    // round 32: a placeholder is withheld exactly like a draft, and says it is one
    placeholder: a.placeholder === true,
    text: a.status === 'approved' && a.placeholder !== true ? a.text : null,
    textSha256: a.status === 'approved' && a.placeholder !== true ? a.textSha256 : null,
  };
}

function decisionView(d: TpigDecision) {
  return {
    allowed: d.allowed, state: d.state, agreementVersion: d.agreementVersion, acceptedVersion: d.acceptedVersion,
    consentRecordId: d.consentRecordId, acceptedAt: d.acceptedAt, graceEndsAt: d.graceEndsAt, missingScopes: [...d.missingScopes],
  };
}

// ── Catalogue view ───────────────────────────────────────────────────────────────────────────────────────────────

export async function buildAgreementsView(organizationId: string, deps: HistoryDeps = {}) {
  const c = deps.catalogue ?? getAgreementCatalogue();
  const rows = await (deps.listRows ?? listTpigConsentRows)(organizationId);
  // Serve the governance service's per-provider read from the ONE prefetched list (newest first is preserved).
  const read = async (_org: string, capability: string, platform: string) =>
    rows === LEDGER_UNREADABLE || !Array.isArray(rows)
      ? LEDGER_UNREADABLE
      : rows.filter((r) => r.capability === capability && r.platform === platform);
  const gdeps = { catalogue: c, read: read as never, now: deps.now };

  const general = resolveAgreement(c, c.generalAgreementId);
  const generalDecision = await decideGeneralAcknowledgement(organizationId, gdeps);
  const selection = c.onboardingPlatforms.selection;
  const providers = [];
  for (const p of c.providers) {
    // G S3: the gate refuses an umbrella key ('social:all') as a platform; the view shows the umbrella's state by
    // deciding through a provider it covers (same agreement, same ledger key 'tpig:social:all').
    const decideAs = isUmbrellaKey(c, p.key)
      ? (c.providers.find((x) => x.key !== p.key && agreementKeyFor(c, x) === p.key)?.key ?? p.key)
      : p.key;
    const d = await decideIntegrationAgreement({ organizationId, providerKey: decideAs }, gdeps);
    providers.push({
      key: p.key, category: p.category, name: p.name, integrationName: p.integrationName, agreementId: p.agreementId,
      agreement: agreementView(resolveAgreement(c, p.agreementId)),
      decision: decisionView(d),
    });
  }
  return {
    readable: rows !== LEDGER_UNREADABLE,
    general: { agreementId: c.generalAgreementId, agreement: agreementView(general), decision: decisionView(generalDecision) },
    onboardingPlatforms: {
      selection: selection ? [...selection] : null,
      status: selection ? 'configured' as const : 'configuration_pending' as const,
      declarationStates: [...DECLARATION_STATES],
    },
    providers,
    authorityDeclaration: authorityDeclarationTemplate(),
  };
}

// ── History ──────────────────────────────────────────────────────────────────────────────────────────────────────

export type HistoryStatus = 'current' | 'superseded' | 'withdrawn';

export interface HistoryEntryStatusOnly {
  consentRecordId: string;
  kind: 'general' | 'provider';
  providerKey: string | null;
  providerName: string | null;
  integrationName: string | null;
  agreementId: string | null;
  version: string;
  status: HistoryStatus;
  /** The group's governance state, on the row it is about: the live row matching the current (version, text)
   *  (option (i)), else the newest row; null on every other row. */
  decisionState: TpigState | null;
  acceptedAt: string;
  timezone: string | null;
  fingerprint: string | null;
  documentAvailable: boolean;
  documentRendered: boolean;
  withdrawn: boolean;
  withdrawnAt: string | null;
}

export interface HistoryEntryAdmin extends HistoryEntryStatusOnly {
  acceptedBy: string | null;
  acceptedByName: string | null;
  legalCompanyName: string | null;
  authorityDeclaration: string | null;
  declarations: Record<string, unknown> | null;
  scopes: string[];
  documentId: string | null;
  withdrawnBy: string | null;
}

export type HistoryView =
  | { readable: false }
  | { readable: true; audience: 'company_admin'; entries: HistoryEntryAdmin[] }
  | { readable: true; audience: 'member'; entries: HistoryEntryStatusOnly[] };

/** PURE: join consent rows + document rows into history entries (admin shape; the caller narrows for members). */
export function buildHistoryEntries(
  rows: readonly ConsentRowWithPlatform[], docs: readonly AgreementDocumentRow[], c: AgreementCatalogue, now: Date,
): HistoryEntryAdmin[] {
  const docByConsent = new Map<string, AgreementDocumentRow>();
  for (const d of docs) if (d && typeof d.consent_record_id === 'string') docByConsent.set(d.consent_record_id, d);

  // Group by (capability, platform); rows arrive newest first and stay in that order.
  const groups = new Map<string, ConsentRowWithPlatform[]>();
  for (const r of rows) {
    if (r.capability !== TPIG_GENERAL_CAPABILITY && r.capability !== TPIG_PROVIDER_CAPABILITY) continue;
    const k = `${r.capability}|${r.platform}`;
    const g = groups.get(k) ?? [];
    g.push(r);
    groups.set(k, g);
  }
  const sorted = (g: ConsentRowWithPlatform[]) =>
    [...g].sort((x, y) => (Date.parse(y.granted_at) || 0) - (Date.parse(x.granted_at) || 0));

  const out: HistoryEntryAdmin[] = [];
  for (const [, g0] of groups) {
    const g = sorted(g0);
    const first = g[0];
    const kind: 'general' | 'provider' = first.capability === TPIG_GENERAL_CAPABILITY ? 'general' : 'provider';
    const providerKey = kind === 'provider' && first.platform.startsWith('tpig:') ? first.platform.slice(5) : null;
    const provider = providerKey ? resolveProvider(c, providerKey) : null;
    const agreementId = kind === 'general' ? c.generalAgreementId : provider?.agreementId ?? null;
    const agreement = agreementId ? resolveAgreement(c, agreementId) : null;
    // The group's governance decision (the central rule), computed purely from the group's rows.
    const platformOk = kind === 'general' ? first.platform === TPIG_GENERAL_PLATFORM : !!provider && tpigProviderPlatform(provider.key) === first.platform;
    const agreementOk = !!agreement && agreement.kind === kind && (kind === 'general' || agreement.providerKey === providerKey);
    const groupDecision = decideFromRows({ agreement: platformOk && agreementOk ? agreement : null, providerKey, rows: g, now });

    // The row the decision is about: the live row matching the current (version, text) when there is one (option (i),
    // governanceService.findCurrentAcceptance), else the newest row - never a second copy of the rule here.
    const decidedId = groupDecision?.consentRecordId ?? g[0]?.id ?? null;
    g.forEach((r) => {
      const m = meta(r);
      const doc = docByConsent.get(r.id) ?? null;
      const isDecided = r.id === decidedId;
      let status: HistoryStatus;
      if (r.revoked_at) status = 'withdrawn';
      else if (isDecided && groupDecision?.allowed) status = 'current';
      else status = 'superseded';
      out.push({
        consentRecordId: r.id,
        kind,
        providerKey,
        providerName: provider?.name ?? null,
        integrationName: doc?.integration_name ?? provider?.integrationName ?? null,
        agreementId: doc?.agreement_id ?? str(m.agreement_id) ?? agreementId,
        version: r.consent_version,
        status,
        decisionState: isDecided ? groupDecision?.state ?? null : null,
        acceptedAt: r.granted_at,
        timezone: doc?.accepted_timezone ?? str(m.accepted_timezone),
        fingerprint: doc?.text_sha256 ?? str(m.text_sha256),
        documentAvailable: !!doc,
        documentRendered: !!(doc && doc.storage_path && doc.rendered_at),
        withdrawn: !!r.revoked_at,
        withdrawnAt: r.revoked_at ?? null,
        acceptedBy: doc?.accepted_by ?? r.granted_by ?? null,
        acceptedByName: doc?.accepted_by_name ?? str(m.accepted_by_name),
        legalCompanyName: doc?.legal_company_name ?? str(m.legal_company_name),
        authorityDeclaration: doc?.authority_declaration ?? str(m.authority_declaration),
        declarations: (doc?.declarations && typeof doc.declarations === 'object' ? doc.declarations as Record<string, unknown> : null)
          ?? (m.declarations && typeof m.declarations === 'object' ? m.declarations as Record<string, unknown> : null),
        scopes: Array.isArray(r.scope_snapshot) ? (r.scope_snapshot as unknown[]).filter((s): s is string => typeof s === 'string') : [],
        documentId: doc?.id ?? null,
        withdrawnBy: r.revoked_by ?? null,
      });
    });
  }
  out.sort((x, y) => (Date.parse(y.acceptedAt) || 0) - (Date.parse(x.acceptedAt) || 0));
  return out;
}

/** The status-only projection for a non-admin member: an explicit ALLOW-list, so a new field never leaks by default. */
export function toStatusOnly(e: HistoryEntryAdmin): HistoryEntryStatusOnly {
  return {
    consentRecordId: e.consentRecordId, kind: e.kind, providerKey: e.providerKey, providerName: e.providerName,
    integrationName: e.integrationName, agreementId: e.agreementId, version: e.version, status: e.status,
    decisionState: e.decisionState, acceptedAt: e.acceptedAt, timezone: e.timezone, fingerprint: e.fingerprint,
    documentAvailable: e.documentAvailable, documentRendered: e.documentRendered, withdrawn: e.withdrawn,
    withdrawnAt: e.withdrawnAt,
  };
}

export async function buildHistoryView(organizationId: string, isCompanyAdmin: boolean, deps: HistoryDeps = {}): Promise<HistoryView> {
  const c = deps.catalogue ?? getAgreementCatalogue();
  const [rows, docs] = await Promise.all([
    (deps.listRows ?? listTpigConsentRows)(organizationId),
    (deps.listDocuments ?? ((o: string) => listAgreementDocuments(o)))(organizationId),
  ]);
  if (rows === LEDGER_UNREADABLE || !Array.isArray(rows) || docs === LEDGER_UNREADABLE || !Array.isArray(docs)) return { readable: false };
  // The reads are already scoped by organization_id; defence in depth for the documents (which carry it).
  const ownDocs = docs.filter((d) => d.organization_id === organizationId);
  const entries = buildHistoryEntries(rows, ownDocs, c, (deps.now ?? (() => new Date()))());
  return isCompanyAdmin
    ? { readable: true, audience: 'company_admin', entries }
    : { readable: true, audience: 'member', entries: entries.map(toStatusOnly) };
}

/** The document record a Company Admin may read (the stored text and its metadata). */
export function documentRecordView(d: AgreementDocumentRow, verify: (text: string, sha: string) => boolean) {
  return {
    id: d.id, consentRecordId: d.consent_record_id, kind: d.agreement_kind, providerKey: d.provider_key,
    integrationName: d.integration_name, agreementId: d.agreement_id, agreementVersion: d.agreement_version,
    agreementStatus: d.agreement_status, acceptedText: d.accepted_text, textSha256: d.text_sha256,
    fingerprintVerified: verify(d.accepted_text, d.text_sha256),
    acceptedScopes: Array.isArray(d.accepted_scopes) ? d.accepted_scopes : [], declarations: d.declarations ?? null,
    acceptedBy: d.accepted_by, acceptedByName: d.accepted_by_name, acceptedByRole: d.accepted_by_role,
    legalCompanyName: d.legal_company_name, authorityDeclaration: d.authority_declaration, acceptedAt: d.accepted_at,
    acceptedTimezone: d.accepted_timezone, rendered: !!(d.storage_path && d.rendered_at), documentSha256: d.document_sha256,
    renderedAt: d.rendered_at, createdAt: d.created_at,
  };
}
