/**
 * TPIG acceptance, withdrawal and admin-routing (owner directive 2026-11-27, Phase B; D-2 approved).
 *
 * ACCEPT (D-2): only an active COMPANY_ADMIN of THAT company (isTenantCompanyAdmin - the data-controller precedent;
 * Super Admin excluded; ordinary permissions such as integration.manage never confer authority) who:
 *   - echoes the agreement version + text hash they were SHOWN (a stale screen is refused),
 *   - confirms the authority declaration for the stated legal company name,
 *   - gives their name and an IANA timezone.
 * Only an APPROVED agreement can be accepted (a draft fixture never). The consent row and the document row are written
 * in ONE database transaction that re-checks the admin role (recordTpigAcceptance). Idempotent per (company, user,
 * client key): a retry returns the first acceptance and never creates a second.
 * AFTER the commit (never before) the post-commit hooks run: render/store the document, queue the admin emails,
 * resolve a pending admin request. A hook failure never undoes or duplicates the acceptance; it is reported.
 *
 * GENERAL acknowledgement: additionally needs an explicit declaration for EVERY configured onboarding platform
 * (connect_now | connect_later | not_intended). While D-1 is unresolved (no platform selection) it is refused:
 * nothing is completed against an invented list. A declaration never authorises a provider.
 *
 * REQUEST (D-2): an employee who may not accept routes the provider agreement to the company's admins.
 */
import {
  type AgreementCatalogue, agreementKeyFor, authorityDeclaration, getAgreementCatalogue, providersCoveredBy, resolveAgreement,
  resolveProvider, tpigProviderPlatform, TPIG_GENERAL_PLATFORM,
} from './agreementCatalogue';
import {
  LEDGER_UNREADABLE, readCurrentPairRows, readTpigRows, type RecordAcceptanceResult, recordTpigAcceptance, TPIG_GENERAL_CAPABILITY,
  TPIG_PROVIDER_CAPABILITY, TpigLedgerWriteFailed, withdrawTpigAcceptance,
} from './integrationAgreementLedger';
import { findCurrentAcceptance, readRowsForDecision } from './governanceService';
import { ACK_UNREADABLE, isTenantCompanyAdmin } from '../compliance/tenantDataAck';
import { ownedDbTable } from '../../db/writeOwner';

export const DECLARATION_STATES = ['connect_now', 'connect_later', 'not_intended'] as const;
export type DeclarationState = (typeof DECLARATION_STATES)[number];

export type AcceptRefusal =
  | 'tenant_unresolved' | 'no_user' | 'provider_unresolved' | 'agreement_unavailable' | 'agreement_not_approved'
  | 'stale_text' | 'authority_not_confirmed' | 'legal_name_required' | 'name_required' | 'invalid_timezone'
  | 'invalid_idempotency_key' | 'platform_selection_unresolved' | 'declarations_incomplete' | 'scope_not_covered'
  | 'membership_unknown' | 'not_company_admin' | 'idempotency_conflict' | 'write_failed'
  /** Round 32: the registered text is a placeholder / draft stand-in (isPlaceholderAgreement), never agreement wording. */
  | 'agreement_placeholder'
  /** SN B1: the company already holds a CURRENT, non-withdrawn acceptance of this exact version (governanceService rule). */
  | 'already_accepted_current_version'
  /** SN B1: the company's acceptance ledger could not be read, so "already accepted?" is unknown (fail closed). */
  | 'acceptance_state_unreadable';

export class TpigAcceptRefused extends Error {
  constructor(readonly code: AcceptRefusal) { super(`tpig acceptance refused: ${code}`); this.name = 'TpigAcceptRefused'; }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length < 1 || tz.length > 100) return false;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}

export interface AcceptInput {
  organizationId: string;
  userId: string;
  kind: 'general' | 'provider';
  providerKey?: string;
  shownVersion: string;
  shownTextSha256: string;
  legalCompanyName: string;
  /** The explicit tick of the authority declaration. Only the boolean true confirms. */
  authorityConfirmed: unknown;
  acceptedByName: string;
  timezone: string;
  /** Scopes/functionality the integration will use; must be covered by the agreement version. */
  requestedScopes?: readonly string[];
  /** General acknowledgement only: one state per configured onboarding platform. */
  declarations?: Record<string, unknown>;
  idempotencyKey: string;
}

export interface PostCommitContext {
  organizationId: string;
  /** 'unknown' after a withdrawal: the hook reads the kind/provider from the stored document, never from a guess. */
  kind: 'general' | 'provider' | 'unknown';
  providerKey: string | null;
  result: RecordAcceptanceResult;
}

export interface AcceptDeps {
  catalogue?: AgreementCatalogue;
  isAdmin?: typeof isTenantCompanyAdmin;
  record?: typeof recordTpigAcceptance;
  /** SN B1: the company's acceptance rows for the agreement's ledger platform (default: readTpigRows). Tests only. */
  readRows?: typeof readTpigRows;
  /** The bounded current-pair read (default readCurrentPairRows), consulted when the window is full. Tests only. */
  readPair?: typeof readCurrentPairRows;
  now?: () => Date;
  /** Post-commit hooks (documents, notifications, request resolution). Each failure is reported, never thrown. */
  afterCommit?: ReadonlyArray<{ name: string; run: (ctx: PostCommitContext) => Promise<unknown> }>;
}

export interface AcceptResult extends RecordAcceptanceResult {
  agreementId: string;
  agreementVersion: string;
  postCommit: Record<string, 'ok' | 'failed'>;
}

export async function acceptIntegrationAgreement(input: AcceptInput, deps: AcceptDeps = {}): Promise<AcceptResult> {
  const c = deps.catalogue ?? getAgreementCatalogue();
  if (typeof input.organizationId !== 'string' || !UUID.test(input.organizationId)) throw new TpigAcceptRefused('tenant_unresolved');
  if (typeof input.userId !== 'string' || !UUID.test(input.userId)) throw new TpigAcceptRefused('no_user');

  let providerKey: string | null = null;
  let integrationName: string | null = null;
  let providerDisplayName: string | null = null;
  let agreementId: string;
  if (input.kind === 'provider') {
    const p = resolveProvider(c, input.providerKey);
    if (!p) throw new TpigAcceptRefused('provider_unresolved');
    // P1b: accepting through ANY provider of an umbrella category (e.g. the Threads connect button) records the
    // UMBRELLA ('social:all', ledger 'tpig:social:all') under its own name - one acceptance for the whole category.
    const recordAs = resolveProvider(c, agreementKeyFor(c, p)) ?? p;
    providerKey = recordAs.key; integrationName = recordAs.integrationName; providerDisplayName = recordAs.name; agreementId = p.agreementId;
  } else if (input.kind === 'general') {
    agreementId = c.generalAgreementId;
  } else {
    throw new TpigAcceptRefused('agreement_unavailable');
  }
  const a = resolveAgreement(c, agreementId);
  if (!a || a.kind !== input.kind || (input.kind === 'provider' && a.providerKey !== providerKey)) throw new TpigAcceptRefused('agreement_unavailable');
  if (a.status !== 'approved') throw new TpigAcceptRefused('agreement_not_approved');
  if (a.placeholder === true) throw new TpigAcceptRefused('agreement_placeholder');
  if (input.shownVersion !== a.version || input.shownTextSha256 !== a.textSha256) throw new TpigAcceptRefused('stale_text');
  if (input.authorityConfirmed !== true) throw new TpigAcceptRefused('authority_not_confirmed');
  const legal = typeof input.legalCompanyName === 'string' ? input.legalCompanyName.trim() : '';
  if (legal.length < 1 || legal.length > 300) throw new TpigAcceptRefused('legal_name_required');
  const name = typeof input.acceptedByName === 'string' ? input.acceptedByName.trim() : '';
  if (name.length < 1 || name.length > 300) throw new TpigAcceptRefused('name_required');
  if (!isValidTimezone(input.timezone)) throw new TpigAcceptRefused('invalid_timezone');
  if (typeof input.idempotencyKey !== 'string' || !/^[A-Za-z0-9_.:-]{8,200}$/.test(input.idempotencyKey)) {
    throw new TpigAcceptRefused('invalid_idempotency_key');
  }

  let declarations: Record<string, DeclarationState> | null = null;
  if (input.kind === 'general') {
    const selection = c.onboardingPlatforms.selection;
    if (!selection) throw new TpigAcceptRefused('platform_selection_unresolved');
    const d = input.declarations ?? {};
    declarations = {};
    for (const platform of selection) {
      const v = d[platform];
      if (!(DECLARATION_STATES as readonly unknown[]).includes(v)) throw new TpigAcceptRefused('declarations_incomplete');
      declarations[platform] = v as DeclarationState;
    }
    // Nothing outside the configured list is recorded (no silent extra platforms).
    if (Object.keys(d).some((k) => !selection.includes(k))) throw new TpigAcceptRefused('declarations_incomplete');
  }

  const covered = new Set(a.scopes);
  if ((input.requestedScopes ?? []).some((s) => !covered.has(s))) throw new TpigAcceptRefused('scope_not_covered');

  const admin = await (deps.isAdmin ?? isTenantCompanyAdmin)(input.userId, input.organizationId);
  if (admin === ACK_UNREADABLE || (admin !== true && admin !== false)) throw new TpigAcceptRefused('membership_unknown');
  if (!admin) throw new TpigAcceptRefused('not_company_admin');

  const now = (deps.now ?? (() => new Date()))();
  const acceptedAt = now.toISOString();
  const declaration = authorityDeclaration(legal);
  const idem = `${input.userId}:${input.idempotencyKey}`;
  const platform = input.kind === 'general' ? TPIG_GENERAL_PLATFORM : tpigProviderPlatform(providerKey as string);

  // SN B1 (once per version): a company that already holds a CURRENT, non-withdrawn acceptance of THIS exact version
  // is not asked to accept it again - a new key is refused. "Current" is THE shared rule (governanceService
  // findCurrentAcceptance, option (i): ANY live approved acceptance of this agreement at the current version and text,
  // the same key as the DB index of 20270316000100; a withdrawn row never counts). The SAME key is
  // left to the database, which replays the stored acceptance exactly as before. Unreadable -> refused (fail closed).
  // The window + (when full) the bounded current-pair read, so an acceptance older than the window is still seen.
  const rows = await readRowsForDecision(
    input.organizationId, input.kind === 'general' ? TPIG_GENERAL_CAPABILITY : TPIG_PROVIDER_CAPABILITY, platform, a,
    { read: deps.readRows, readPair: deps.readPair },
  );
  if (rows === LEDGER_UNREADABLE || !Array.isArray(rows)) throw new TpigAcceptRefused('acceptance_state_unreadable');
  const sameKey = rows.some((r) => {
    const m = r?.metadata;
    return !!m && typeof m === 'object' && (m as Record<string, unknown>).idempotency_key === idem;
  });
  if (!sameKey && findCurrentAcceptance(a, rows) !== null) {
    throw new TpigAcceptRefused('already_accepted_current_version');
  }
  let result: RecordAcceptanceResult;
  try {
    result = await (deps.record ?? recordTpigAcceptance)({
      organization_id: input.organizationId,
      accepted_by: input.userId,
      agreement_kind: input.kind,
      platform,
      provider_key: providerKey,
      integration_name: integrationName,
      provider_display_name: providerDisplayName,
      agreement_id: a.agreementId,
      agreement_version: a.version,
      agreement_status: 'approved',
      accepted_text: a.text,
      text_sha256: a.textSha256,
      accepted_scopes: [...a.scopes],
      declarations,
      accepted_by_name: name,
      legal_company_name: legal,
      authority_declaration: declaration,
      accepted_at: acceptedAt,
      accepted_timezone: input.timezone,
      idempotency_key: idem,
      consent_metadata: {
        text_sha256: a.textSha256, agreement_id: a.agreementId, agreement_status: 'approved',
        legal_company_name: legal, authority_declaration: declaration, authority_confirmed: true,
        accepted_by_name: name, accepted_by_role: 'COMPANY_ADMIN', accepted_timezone: input.timezone,
        idempotency_key: idem, ...(providerKey ? { provider_key: providerKey } : {}),
        ...(declarations ? { declarations } : {}),
      },
    });
  } catch (e) {
    if (e instanceof TpigLedgerWriteFailed && e.reason === 'not_company_admin') throw new TpigAcceptRefused('not_company_admin');
    if (e instanceof TpigLedgerWriteFailed && e.reason === 'idempotency_conflict') throw new TpigAcceptRefused('idempotency_conflict');
    // 20270316000100: a concurrent request recorded this version and text first (DB TP410) - the same refusal as above.
    if (e instanceof TpigLedgerWriteFailed && e.reason === 'already_accepted_current_version') throw new TpigAcceptRefused('already_accepted_current_version');
    throw new TpigAcceptRefused('write_failed');
  }

  const postCommit: Record<string, 'ok' | 'failed'> = {};
  for (const hook of deps.afterCommit ?? []) {
    try {
      await hook.run({ organizationId: input.organizationId, kind: input.kind, providerKey, result });
      postCommit[hook.name] = 'ok';
    } catch {
      postCommit[hook.name] = 'failed';
    }
  }
  // Review SF-1: answer with the STORED acceptance's agreement (identical for a true replay; the DB refuses a mismatch).
  return { ...result, agreementId: result.agreementId ?? a.agreementId, agreementVersion: result.agreementVersion ?? a.version, postCommit };
}

// ── Withdrawal ───────────────────────────────────────────────────────────────────────────────────────────────────

export async function withdrawIntegrationAgreement(
  input: { organizationId: string; userId: string; consentRecordId: string },
  deps: { isAdmin?: typeof isTenantCompanyAdmin; withdraw?: typeof withdrawTpigAcceptance; afterCommit?: AcceptDeps['afterCommit'] } = {},
): Promise<{ outcome: 'withdrawn' | 'not_found_or_already_withdrawn'; postCommit: Record<string, 'ok' | 'failed'> }> {
  if (!UUID.test(String(input.organizationId))) throw new TpigAcceptRefused('tenant_unresolved');
  if (!UUID.test(String(input.userId))) throw new TpigAcceptRefused('no_user');
  if (!UUID.test(String(input.consentRecordId))) throw new TpigAcceptRefused('agreement_unavailable');
  const admin = await (deps.isAdmin ?? isTenantCompanyAdmin)(input.userId, input.organizationId);
  if (admin === ACK_UNREADABLE || (admin !== true && admin !== false)) throw new TpigAcceptRefused('membership_unknown');
  if (!admin) throw new TpigAcceptRefused('not_company_admin');
  let outcome: 'withdrawn' | 'not_found_or_already_withdrawn';
  try {
    outcome = await (deps.withdraw ?? withdrawTpigAcceptance)({ organizationId: input.organizationId, consentRecordId: input.consentRecordId, withdrawnBy: input.userId });
  } catch {
    throw new TpigAcceptRefused('write_failed');
  }
  const postCommit: Record<string, 'ok' | 'failed'> = {};
  if (outcome === 'withdrawn') {
    for (const hook of deps.afterCommit ?? []) {
      try {
        await hook.run({ organizationId: input.organizationId, kind: 'unknown', providerKey: null, result: { replayed: false, consentRecordId: input.consentRecordId, documentId: '' } });
        postCommit[hook.name] = 'ok';
      } catch { postCommit[hook.name] = 'failed'; }
    }
  }
  return { outcome, postCommit };
}

// ── Routing to an authorised Company Admin (D-2) ─────────────────────────────────────────────────────────────────

export type RequestRefusal = 'tenant_unresolved' | 'no_user' | 'provider_unresolved' | 'agreement_not_approved' | 'not_a_member' | 'membership_unknown' | 'write_failed';
export class TpigRequestRefused extends Error {
  constructor(readonly code: RequestRefusal) { super(`tpig request refused: ${code}`); this.name = 'TpigRequestRefused'; }
}

/** Is the user an ACTIVE member (any role) of this company? 'unreadable' when the read did not answer. */
export async function isActiveCompanyMember(userId: string, organizationId: string): Promise<boolean | 'unreadable'> {
  try {
    const res = await ownedDbTable('user_company_roles').select('role')
      .eq('user_id', userId).eq('company_id', organizationId).eq('status', 'active').limit(1);
    const { data, error, status } = res as { data: unknown; error: unknown; status?: number };
    if (error || (status !== 200 && status !== 206) || !Array.isArray(data)) return 'unreadable';
    return data.length > 0;
  } catch {
    return 'unreadable';
  }
}

export interface AgreementRequestRow {
  id: string; organization_id: string; provider_key: string; requested_by: string; requested_at: string;
  note: string | null; status: string; resolved_by: string | null; resolved_at: string | null; consent_record_id: string | null;
}

/** An employee routes a provider agreement to the admins. One pending request per (company, provider). */
export async function requestAgreementFromAdmins(
  input: { organizationId: string; userId: string; providerKey: string; note?: string | null },
  deps: { catalogue?: AgreementCatalogue; isMember?: typeof isActiveCompanyMember; notify?: (row: AgreementRequestRow) => Promise<unknown> } = {},
): Promise<{ request: AgreementRequestRow; created: boolean; notified: 'ok' | 'failed' | 'skipped' }> {
  if (!UUID.test(String(input.organizationId))) throw new TpigRequestRefused('tenant_unresolved');
  if (!UUID.test(String(input.userId))) throw new TpigRequestRefused('no_user');
  const c = deps.catalogue ?? getAgreementCatalogue();
  const p = resolveProvider(c, input.providerKey);
  if (!p) throw new TpigRequestRefused('provider_unresolved');
  // Review nit: no admin is asked to accept something that cannot be accepted (missing or draft agreement).
  const pa = resolveAgreement(c, p.agreementId);
  if (!pa || pa.status !== 'approved' || pa.placeholder === true) throw new TpigRequestRefused('agreement_not_approved');
  const member = await (deps.isMember ?? isActiveCompanyMember)(input.userId, input.organizationId);
  if (member === 'unreadable') throw new TpigRequestRefused('membership_unknown');
  if (!member) throw new TpigRequestRefused('not_a_member');
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 1000) : null;

  const existing = await ownedDbTable('integration_agreement_requests').select('*')
    .eq('organization_id', input.organizationId).eq('provider_key', p.key).eq('status', 'pending').limit(1);
  if (existing.error || (existing.status !== 200 && existing.status !== 206) || !Array.isArray(existing.data)) throw new TpigRequestRefused('write_failed');
  if (existing.data.length > 0) return { request: existing.data[0] as AgreementRequestRow, created: false, notified: 'skipped' };

  const ins = await ownedDbTable('integration_agreement_requests')
    .insert({ organization_id: input.organizationId, provider_key: p.key, requested_by: input.userId, note })
    .select('*');
  if (ins.error || (ins.status !== 200 && ins.status !== 201) || !Array.isArray(ins.data) || ins.data.length !== 1) {
    // A concurrent identical request won the one-pending index: answer with it.
    const again = await ownedDbTable('integration_agreement_requests').select('*')
      .eq('organization_id', input.organizationId).eq('provider_key', p.key).eq('status', 'pending').limit(1);
    if (!again.error && (again.status === 200 || again.status === 206) && Array.isArray(again.data) && again.data.length > 0) return { request: again.data[0] as AgreementRequestRow, created: false, notified: 'skipped' };
    throw new TpigRequestRefused('write_failed');
  }
  const row = ins.data[0] as AgreementRequestRow;
  let notified: 'ok' | 'failed' | 'skipped' = 'skipped';
  if (deps.notify) {
    try { await deps.notify(row); notified = 'ok'; } catch { notified = 'failed'; }
  }
  return { request: row, created: true, notified };
}

/**
 * Post-commit hook: mark this company's pending requests answered by the acceptance as accepted. P1b: a request keeps
 * the provider the employee asked for (e.g. social:threads); an umbrella acceptance ('social:all') resolves the
 * pending requests of EVERY provider it covers, never another category's.
 */
export function resolvePendingRequestHook(resolvedBy: string, deps: { catalogue?: AgreementCatalogue } = {}) {
  return {
    name: 'resolve_pending_request',
    run: async (ctx: PostCommitContext) => {
      if (ctx.kind !== 'provider' || !ctx.providerKey || ctx.result.replayed) return;
      const covered = providersCoveredBy(deps.catalogue ?? getAgreementCatalogue(), ctx.providerKey);
      const { error } = await ownedDbTable('integration_agreement_requests')
        .update({ status: 'accepted', resolved_by: resolvedBy, resolved_at: new Date().toISOString(), consent_record_id: ctx.result.consentRecordId })
        .eq('organization_id', ctx.organizationId).in('provider_key', covered).eq('status', 'pending');
      if (error) throw new Error('request resolution failed');
    },
  };
}
