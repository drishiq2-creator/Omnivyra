/**
 * TPIG ledger access (Phase B). The ONLY writer of the 'tpig_general_agreement' / 'tpig_provider_agreement' rows
 * in the existing append-only consent ledger (consent_records, 20270312000001) and of their documentary record
 * (integration_agreement_documents, 20270312000002).
 *
 * - Write = public.tpig_record_acceptance(jsonb): ONE transaction for the consent row + the document row, the
 *   Company Admin check repeated in the database, idempotent by (organization_id, idempotency_key).
 * - Read  = the newest rows INCLUDING withdrawn ones. Which row is "current" is decided ONLY by
 *   governanceService.findCurrentAcceptance (option (i): any live row at the current version + text); with no such row
 *   a withdrawn newest row is 'withdrawn', not 'required'. Nothing in this file decides currency.
 *   A read that did not ANSWER (error, non-2xx such as a blank 204, non-array, throw) is LEDGER_UNREADABLE -
 *   never [] (a null error is not an answer).
 * - Withdraw = the ledger's own one-way transition (revoked_at/revoked_by), scoped to the TPIG capabilities.
 *   The document row is never touched, so a withdrawal never erases evidence.
 */
import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
import { invalidateCapabilityAggregate } from '../capabilityCacheService';

export const TPIG_GENERAL_CAPABILITY = 'tpig_general_agreement' as const;
export const TPIG_PROVIDER_CAPABILITY = 'tpig_provider_agreement' as const;
export type TpigCapability = typeof TPIG_GENERAL_CAPABILITY | typeof TPIG_PROVIDER_CAPABILITY;

export const LEDGER_UNREADABLE = 'unreadable' as const;
export type LedgerUnreadable = typeof LEDGER_UNREADABLE;

export interface TpigLedgerRow {
  id: string;
  consent_version: string;
  granted_by: string | null;
  granted_at: string;
  revoked_at: string | null;
  scope_snapshot: unknown;
  metadata: unknown;
}

function answered(res: unknown): unknown[] | LedgerUnreadable {
  const { data, error, status } = (res ?? {}) as { data?: unknown; error?: unknown; status?: number };
  if (error || (status !== 200 && status !== 206) || !Array.isArray(data)) return LEDGER_UNREADABLE;
  return data;
}

/** How many newest rows readTpigRows returns. A full window may not hold every row (see readCurrentPairRows). */
export const TPIG_ROW_WINDOW = 20;
/** Cap of the pair read: the 20270316000100 index allows at most ONE live row per pair; a few more absorb drift. */
export const TPIG_PAIR_CAP = 5;
const ROW_COLUMNS = 'id, consent_version, granted_by, granted_at, revoked_at, scope_snapshot, metadata';

/**
 * BOUNDED read of exactly one (version, text) pair: the LIVE rows (revoked_at IS NULL) of this company + capability +
 * ledger platform at `version` whose metadata->>text_sha256 = `textSha256`, newest first, at most TPIG_PAIR_CAP.
 * The same key as the DB index uq_consent_tpig_live_version, so a current acceptance older than the newest-20 window
 * is never missed. Unreadable is LEDGER_UNREADABLE, never [] (a null error is not an answer).
 */
export async function readCurrentPairRows(
  organizationId: string, capability: TpigCapability, platform: string, version: string, textSha256: string,
): Promise<TpigLedgerRow[] | LedgerUnreadable> {
  try {
    const res = await ownedDbTable('consent_records')
      .select(ROW_COLUMNS)
      .eq('organization_id', organizationId)
      .eq('capability', capability)
      .eq('platform', platform)
      .eq('consent_version', version)
      .eq('metadata->>text_sha256', textSha256)
      .is('revoked_at', null)
      .order('granted_at', { ascending: false })
      .limit(TPIG_PAIR_CAP);
    const rows = answered(res);
    return rows === LEDGER_UNREADABLE ? rows : (rows as TpigLedgerRow[]);
  } catch {
    return LEDGER_UNREADABLE;
  }
}

/** The newest TPIG rows for (company, ledger platform), newest first, withdrawn rows included. */
export async function readTpigRows(
  organizationId: string, capability: TpigCapability, platform: string,
): Promise<TpigLedgerRow[] | LedgerUnreadable> {
  try {
    const res = await ownedDbTable('consent_records')
      .select(ROW_COLUMNS)
      .eq('organization_id', organizationId)
      .eq('capability', capability)
      .eq('platform', platform)
      .order('granted_at', { ascending: false })
      .limit(TPIG_ROW_WINDOW);
    const rows = answered(res);
    return rows === LEDGER_UNREADABLE ? rows : (rows as TpigLedgerRow[]);
  } catch {
    return LEDGER_UNREADABLE;
  }
}

export interface RecordAcceptancePayload {
  organization_id: string;
  accepted_by: string;
  agreement_kind: 'general' | 'provider';
  platform: string;
  provider_key: string | null;
  integration_name: string | null;
  provider_display_name: string | null;
  agreement_id: string;
  agreement_version: string;
  agreement_status: 'approved';
  accepted_text: string;
  text_sha256: string;
  accepted_scopes: string[];
  declarations: Record<string, string> | null;
  accepted_by_name: string;
  legal_company_name: string;
  authority_declaration: string;
  accepted_at: string;
  accepted_timezone: string;
  idempotency_key: string;
  consent_metadata: Record<string, unknown>;
}

export interface RecordAcceptanceResult {
  replayed: boolean; consentRecordId: string; documentId: string;
  /** The STORED acceptance's agreement (a replay answers with the first acceptance's own agreement, never the request's). */
  agreementId?: string; agreementVersion?: string;
}

export class TpigLedgerWriteFailed extends Error {
  constructor(readonly reason: 'not_company_admin' | 'idempotency_conflict' | 'already_accepted_current_version' | 'write_failed') { super(`tpig ledger write failed: ${reason}`); this.name = 'TpigLedgerWriteFailed'; }
}

/** SQLSTATE -> reason. TP410 (20270316000100): the live once-per-version index refused a second acceptance of the same
 * version and text under another key; it is a definite refusal (nothing was written), never a "try again". */
function writeFailureReason(code: unknown): TpigLedgerWriteFailed['reason'] {
  if (code === '42501') return 'not_company_admin';
  if (code === 'TP409') return 'idempotency_conflict';
  if (code === 'TP410') return 'already_accepted_current_version';
  return 'write_failed';
}

/** Record ONE acceptance atomically (consent row + document row). Replays return the first acceptance. */
export async function recordTpigAcceptance(p: RecordAcceptancePayload): Promise<RecordAcceptanceResult> {
  let res: { data?: unknown; error?: { code?: string; message?: string } | null };
  try {
    res = (await ownedDbRpc('tpig_record_acceptance', { p })) as typeof res;
  } catch {
    throw new TpigLedgerWriteFailed('write_failed');
  }
  if (res?.error) {
    throw new TpigLedgerWriteFailed(writeFailureReason(res.error.code));
  }
  const d = (res?.data ?? null) as { replayed?: unknown; consent_record_id?: unknown; document_id?: unknown; agreement_id?: unknown; agreement_version?: unknown } | null;
  if (!d || typeof d.consent_record_id !== 'string' || typeof d.document_id !== 'string' || typeof d.replayed !== 'boolean') {
    // The function returned no usable answer: the write may or may not have committed. Never claim either.
    throw new TpigLedgerWriteFailed('write_failed');
  }
  if (!d.replayed) invalidateCapabilityAggregate(p.organization_id);
  return {
    replayed: d.replayed, consentRecordId: d.consent_record_id, documentId: d.document_id,
    ...(typeof d.agreement_id === 'string' ? { agreementId: d.agreement_id } : {}),
    ...(typeof d.agreement_version === 'string' ? { agreementVersion: d.agreement_version } : {}),
  };
}

/**
 * Withdraw an acceptance: the ledger's own one-way revoke (the append-only trigger allows ONLY revoked_at/revoked_by).
 * Scoped to THIS company AND the two TPIG capabilities, so an id of another consent type (or another company) is
 * never revoked here - consentLedgerService.revokeConsent filters by id + company only, so it is not used directly.
 * The document row is untouched: a withdrawal never erases evidence.
 */
export async function withdrawTpigAcceptance(input: {
  organizationId: string; consentRecordId: string; withdrawnBy: string; now?: Date;
}): Promise<'withdrawn' | 'not_found_or_already_withdrawn'> {
  const { data, error } = await ownedDbTable('consent_records')
    .update({ revoked_at: (input.now ?? new Date()).toISOString(), revoked_by: input.withdrawnBy })
    .eq('id', input.consentRecordId)
    .eq('organization_id', input.organizationId)
    .in('capability', [TPIG_GENERAL_CAPABILITY, TPIG_PROVIDER_CAPABILITY])
    .is('revoked_at', null)
    .select('id');
  if (error || !Array.isArray(data)) throw new TpigLedgerWriteFailed('write_failed');
  if (data.length > 0) invalidateCapabilityAggregate(input.organizationId);
  return data.length > 0 ? 'withdrawn' : 'not_found_or_already_withdrawn';
}


export interface AgreementDocumentRow {
  id: string;
  organization_id: string;
  consent_record_id: string;
  agreement_kind: 'general' | 'provider';
  provider_key: string | null;
  integration_name: string | null;
  provider_display_name: string | null;
  agreement_id: string;
  agreement_version: string;
  agreement_status: string;
  accepted_text: string;
  text_sha256: string;
  accepted_scopes: unknown;
  declarations: unknown;
  accepted_by: string;
  accepted_by_name: string;
  accepted_by_role: string;
  legal_company_name: string;
  authority_declaration: string;
  accepted_at: string;
  accepted_timezone: string;
  storage_bucket: string | null;
  storage_path: string | null;
  document_sha256: string | null;
  rendered_at: string | null;
  created_at: string;
}

/** The company's documents, newest first (tenant-scoped by the caller's VERIFIED company id). */
export async function listAgreementDocuments(organizationId: string, limit = 200): Promise<AgreementDocumentRow[] | LedgerUnreadable> {
  try {
    const res = await ownedDbTable('integration_agreement_documents')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(limit);
    const rows = answered(res);
    return rows === LEDGER_UNREADABLE ? rows : (rows as AgreementDocumentRow[]);
  } catch {
    return LEDGER_UNREADABLE;
  }
}

/** One document, ONLY if it belongs to this company (a foreign id answers null, exactly like a missing one). */
export async function getAgreementDocument(organizationId: string, documentId: string): Promise<AgreementDocumentRow | null | LedgerUnreadable> {
  try {
    const res = await ownedDbTable('integration_agreement_documents')
      .select('*')
      .eq('organization_id', organizationId)
      .eq('id', documentId)
      .limit(1);
    const rows = answered(res);
    if (rows === LEDGER_UNREADABLE) return rows;
    return (rows[0] as AgreementDocumentRow | undefined) ?? null;
  } catch {
    return LEDGER_UNREADABLE;
  }
}

/** The company's consent rows for both TPIG capabilities (withdrawn included), for the history view. */
export async function listTpigConsentRows(organizationId: string): Promise<Array<TpigLedgerRow & { platform: string; capability: string; revoked_by: string | null }> | LedgerUnreadable> {
  try {
    const res = await ownedDbTable('consent_records')
      .select('id, platform, capability, consent_version, granted_by, granted_at, revoked_at, revoked_by, scope_snapshot, metadata')
      .eq('organization_id', organizationId)
      .in('capability', [TPIG_GENERAL_CAPABILITY, TPIG_PROVIDER_CAPABILITY])
      .order('granted_at', { ascending: false })
      .limit(500);
    const rows = answered(res);
    return rows === LEDGER_UNREADABLE ? rows : (rows as Array<TpigLedgerRow & { platform: string; capability: string; revoked_by: string | null }>);
  } catch {
    return LEDGER_UNREADABLE;
  }
}
