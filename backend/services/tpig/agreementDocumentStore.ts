/**
 * TPIG agreement document store (Phase B, Workstream D).
 *
 * Stores the rendered PDF of one acceptance in the PRIVATE bucket 'integration-agreements' and records its reference
 * ONCE on the integration_agreement_documents row (the append-only trigger allows storage_bucket / storage_path /
 * document_sha256 / rendered_at to go from NULL to a value exactly once).
 *
 * - Path: `${organization_id}/${document_id}/${pdf_sha256}.pdf` (tenant-prefixed, content-addressed), upload with
 *   upsert:false - an existing object is NEVER overwritten. When the object already exists (a retry after a crash
 *   between upload and record), its bytes are downloaded and their sha256 must equal the path's sha256; only then is
 *   the reference recorded.
 * - The record is an UPDATE filtered by id AND organization_id AND storage_path IS NULL, so a second writer can never
 *   replace a recorded reference (and the trigger refuses it anyway).
 * - Re-rendering (renderPendingDocuments) works FROM THE STORED accepted_text of each row; the current catalogue
 *   template is never consulted, so a historical acceptance is never re-rendered with new wording.
 * - Access: signedDocumentUrl() signs a SHORT-LIVED URL only after loading the row tenant-scoped
 *   (getAgreementDocument(orgId, id)); a foreign or missing id answers null. No public URL is ever produced.
 */
import { supabase } from '../../db/supabaseClient';
import { ownedDbTable } from '../../db/writeOwner';
import { getAgreementDocument, LEDGER_UNREADABLE, type AgreementDocumentRow } from './integrationAgreementLedger';
import { renderAgreementDocumentPdf, sha256Buffer, verifyStoredDocument } from './agreementDocumentRenderer';
import type { PostCommitContext } from './acceptanceService';

export const AGREEMENT_DOCUMENTS_BUCKET = 'integration-agreements' as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{64}$/;

export type StoreOutcome =
  | { status: 'recorded'; storagePath: string; documentSha256: string; reusedExistingObject: boolean }
  | { status: 'already_recorded'; storagePath: string };

export class TpigDocumentStoreFailed extends Error {
  constructor(readonly reason: 'invalid_row' | 'text_fingerprint_mismatch' | 'upload_failed' | 'existing_object_mismatch'
    | 'existing_object_unreadable' | 'record_failed' | 'row_unreadable' | 'row_not_found') {
    super(`tpig document store failed: ${reason}`);
    this.name = 'TpigDocumentStoreFailed';
  }
}

export function documentObjectPath(organizationId: string, documentId: string, pdfSha256: string): string {
  if (!UUID.test(organizationId) || !UUID.test(documentId) || !SHA.test(pdfSha256)) throw new TpigDocumentStoreFailed('invalid_row');
  return `${organizationId.toLowerCase()}/${documentId.toLowerCase()}/${pdfSha256}.pdf`;
}

function isAlreadyExists(err: unknown): boolean {
  const e = (err ?? {}) as { statusCode?: unknown; status?: unknown; message?: unknown; error?: unknown };
  return String(e.statusCode) === '409' || e.status === 409
    || /already exists|duplicate/i.test(String(e.message ?? '')) || /duplicate/i.test(String(e.error ?? ''));
}

/** The sha256 of the object already stored at `path`. A read that did not answer THROWS (never "no object"). */
async function existingObjectSha(path: string): Promise<string> {
  const { data, error } = await supabase.storage.from(AGREEMENT_DOCUMENTS_BUCKET).download(path);
  if (error || !data) throw new TpigDocumentStoreFailed('existing_object_unreadable');
  const buf = Buffer.from(await (data as Blob).arrayBuffer());
  return sha256Buffer(buf);
}

/** Render + store + record ONE document row. Idempotent: an already-recorded row is never re-rendered. */
export async function storeAgreementDocument(row: AgreementDocumentRow, deps: { now?: () => Date } = {}): Promise<StoreOutcome> {
  if (!row || !UUID.test(String(row.id)) || !UUID.test(String(row.organization_id))) throw new TpigDocumentStoreFailed('invalid_row');
  if (row.storage_path) return { status: 'already_recorded', storagePath: row.storage_path };
  if (!verifyStoredDocument(row)) throw new TpigDocumentStoreFailed('text_fingerprint_mismatch');

  const { pdf, sha256 } = await renderAgreementDocumentPdf(row);
  const path = documentObjectPath(row.organization_id, row.id, sha256);

  let reusedExistingObject = false;
  let uploadError: unknown = null;
  try {
    const { error } = await supabase.storage.from(AGREEMENT_DOCUMENTS_BUCKET)
      .upload(path, pdf, { contentType: 'application/pdf', upsert: false });
    uploadError = error ?? null;
  } catch (e) {
    uploadError = e ?? new Error('upload threw');
  }
  if (uploadError) {
    if (!isAlreadyExists(uploadError)) throw new TpigDocumentStoreFailed('upload_failed');
    // A retry: the object is there. Record it ONLY when its bytes are exactly the bytes this path names.
    const existing = await existingObjectSha(path);
    if (existing !== sha256) throw new TpigDocumentStoreFailed('existing_object_mismatch');
    reusedExistingObject = true;
  }

  const { data, error } = await ownedDbTable('integration_agreement_documents')
    .update({
      storage_bucket: AGREEMENT_DOCUMENTS_BUCKET, storage_path: path, document_sha256: sha256,
      rendered_at: (deps.now ?? (() => new Date()))().toISOString(),
    })
    .eq('id', row.id)
    .eq('organization_id', row.organization_id)
    .is('storage_path', null)
    .select('id, storage_path');
  if (error || !Array.isArray(data)) throw new TpigDocumentStoreFailed('record_failed');
  if (data.length === 0) {
    // Someone recorded first (or the row is not this tenant's). Report what is recorded, never overwrite it.
    const now = await getAgreementDocument(row.organization_id, row.id);
    if (now === LEDGER_UNREADABLE) throw new TpigDocumentStoreFailed('row_unreadable');
    if (!now || !now.storage_path) throw new TpigDocumentStoreFailed('row_not_found');
    return { status: 'already_recorded', storagePath: now.storage_path };
  }
  return { status: 'recorded', storagePath: path, documentSha256: sha256, reusedExistingObject };
}

/** Post-commit hook for acceptIntegrationAgreement: render + store the document of THIS acceptance. */
export function documentRenderHook() {
  return {
    name: 'render_agreement_document',
    run: async (ctx: PostCommitContext) => {
      const row = await getAgreementDocument(ctx.organizationId, ctx.result.documentId);
      if (row === LEDGER_UNREADABLE) throw new TpigDocumentStoreFailed('row_unreadable');
      if (!row) throw new TpigDocumentStoreFailed('row_not_found');
      return storeAgreementDocument(row);
    },
  };
}

/**
 * Repair: render rows whose document was never stored (storage_path IS NULL), oldest first, FROM THEIR STORED
 * accepted_text. A row whose text no longer matches its fingerprint is reported, never rendered.
 */
export async function renderPendingDocuments(limit = 25): Promise<{
  scanned: number; recorded: number; alreadyRecorded: number; failed: Array<{ id: string; reason: string }>;
} | typeof LEDGER_UNREADABLE> {
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 25;
  let rows: AgreementDocumentRow[];
  try {
    const res = await ownedDbTable('integration_agreement_documents')
      .select('*')
      .is('storage_path', null)
      .order('created_at', { ascending: true })
      .limit(n);
    const { data, error, status } = res as { data: unknown; error: unknown; status?: number };
    if (error || (status !== 200 && status !== 206) || !Array.isArray(data)) return LEDGER_UNREADABLE;
    rows = data as AgreementDocumentRow[];
  } catch {
    return LEDGER_UNREADABLE;
  }
  const out = { scanned: rows.length, recorded: 0, alreadyRecorded: 0, failed: [] as Array<{ id: string; reason: string }> };
  for (const r of rows) {
    try {
      const o = await storeAgreementDocument(r);
      if (o.status === 'recorded') out.recorded += 1; else out.alreadyRecorded += 1;
    } catch (e) {
      out.failed.push({ id: String(r?.id), reason: e instanceof TpigDocumentStoreFailed ? e.reason : 'unexpected' });
    }
  }
  return out;
}

export type SignedDocumentUrl =
  | { status: 'ok'; url: string; expiresInSeconds: number; documentSha256: string | null }
  | { status: 'not_found' } | { status: 'not_rendered' } | { status: 'unreadable' } | { status: 'sign_failed' };

/** A short-lived signed URL for THIS company's document; another company's id answers 'not_found'. */
export async function signedDocumentUrl(organizationId: string, documentId: string, ttlSeconds = 60): Promise<SignedDocumentUrl> {
  if (!UUID.test(String(organizationId)) || !UUID.test(String(documentId))) return { status: 'not_found' };
  const ttl = Number.isInteger(ttlSeconds) && ttlSeconds > 0 ? Math.min(ttlSeconds, 300) : 60;
  const row = await getAgreementDocument(organizationId, documentId);
  if (row === LEDGER_UNREADABLE) return { status: 'unreadable' };
  if (!row || row.organization_id !== organizationId) return { status: 'not_found' };
  if (!row.storage_path || row.storage_bucket !== AGREEMENT_DOCUMENTS_BUCKET) return { status: 'not_rendered' };
  // The recorded path must be inside this tenant's prefix (defence in depth against a mis-recorded row).
  if (!row.storage_path.startsWith(`${organizationId.toLowerCase()}/${documentId.toLowerCase()}/`)) return { status: 'not_found' };
  try {
    const { data, error } = await supabase.storage.from(AGREEMENT_DOCUMENTS_BUCKET).createSignedUrl(row.storage_path, ttl);
    if (error || !data?.signedUrl) return { status: 'sign_failed' };
    return { status: 'ok', url: data.signedUrl, expiresInSeconds: ttl, documentSha256: row.document_sha256 };
  } catch {
    return { status: 'sign_failed' };
  }
}
