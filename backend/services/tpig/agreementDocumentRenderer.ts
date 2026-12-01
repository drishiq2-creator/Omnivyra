/**
 * TPIG agreement document renderer (Phase B, Workstream D).
 *
 * Renders the immutable PDF record of ONE acceptance from its integration_agreement_documents row - never from the
 * current catalogue template. Every value comes from the stored row, so a historical acceptance always renders the
 * text that was actually accepted.
 *
 * DETERMINISTIC BYTES: the same row renders the same bytes. pdfkit's only time/random inputs are the info
 * CreationDate/ModDate (pinned to accepted_at) and the file ID (derived by pdfkit from the info dictionary); the font
 * is the built-in Helvetica (no subset tags); streams are written uncompressed so the embedded accepted text is
 * present byte-for-byte and checkable with any tool.
 *
 * EXACT TEXT: the accepted text is printed verbatim AND embedded unchanged as the attachment 'accepted-text.txt'
 * (UTF-8). The built-in font can only draw WinAnsi glyphs; the attachment is the authoritative copy, and its sha256
 * is the text fingerprint printed on the page.
 *
 * Only the enumerated fields below are rendered: the row is never dumped, so nothing outside the documentary record
 * (no credential, token or key - the row holds none) can reach the PDF.
 */
import { createHash } from 'crypto';
import PDFDocument from 'pdfkit';
import type { AgreementDocumentRow } from './integrationAgreementLedger';
import { getAgreementCatalogue, resolveProvider, verifyAgreementFingerprint } from './agreementCatalogue';

export const ACCEPTED_TEXT_ATTACHMENT = 'accepted-text.txt';
export const INTEGRATION_PROVIDER_LINE = 'Integration provided by: Omnivyra — Drishiq Labs Private Limited';

/** Does the stored accepted_text still match its stored fingerprint? (independent of any template). */
export function verifyStoredDocument(row: Pick<AgreementDocumentRow, 'accepted_text' | 'text_sha256'>): boolean {
  return !!row && verifyAgreementFingerprint(row.accepted_text, row.text_sha256);
}

/** Numeric, ICU-wording-independent local time: `2027-03-15 17:30:00 (Asia/Kolkata, GMT+05:30)`. */
export function formatInTimezone(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23', timeZoneName: 'longOffset',
    }).formatToParts(d);
    const p = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
    return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}:${p('second')} (${timeZone}, ${p('timeZoneName')})`;
  } catch {
    return `${d.toISOString()} (UTC; stored timezone '${timeZone}' not recognised)`;
  }
}

/** The display name of the third-party platform (catalogue name, else the stored key; general = not platform-specific). */
export function platformDisplayName(providerKey: string | null): string {
  if (!providerKey) return 'Not platform-specific (general third-party integration acknowledgement)';
  try {
    return resolveProvider(getAgreementCatalogue(), providerKey)?.name ?? providerKey;
  } catch {
    return providerKey;
  }
}

function scopesOf(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
}

function declarationsOf(v: unknown): Array<[string, string]> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  return Object.keys(v as Record<string, unknown>).sort()
    .map((k) => [k, String((v as Record<string, unknown>)[k])] as [string, string]);
}

export interface RenderedAgreementDocument { pdf: Buffer; sha256: string }

export async function renderAgreementDocumentPdf(row: AgreementDocumentRow): Promise<RenderedAgreementDocument> {
  if (!verifyStoredDocument(row)) throw new Error('tpig document: stored accepted_text does not match text_sha256');
  const acceptedAt = new Date(row.accepted_at);
  if (!Number.isFinite(acceptedAt.getTime())) throw new Error('tpig document: accepted_at is not a timestamp');

  const doc = new PDFDocument({
    size: 'A4', margin: 50, compress: false,
    info: {
      Title: `Integration agreement acceptance ${row.id}`,
      Author: 'Omnivyra — Drishiq Labs Private Limited',
      Subject: `${row.agreement_id} ${row.agreement_version}`,
      Producer: 'Omnivyra TPIG', Creator: 'Omnivyra TPIG',
      CreationDate: acceptedAt, ModDate: acceptedAt,
    },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c) => chunks.push(c as Buffer));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const label = (k: string, v: string) => {
    doc.font('Helvetica-Bold').fontSize(9).text(`${k}: `, { continued: true }).font('Helvetica').text(v);
  };
  const heading = (h: string) => { doc.moveDown(0.6).font('Helvetica-Bold').fontSize(12).text(h).moveDown(0.2); };

  doc.font('Helvetica-Bold').fontSize(16).text('Third-party integration agreement — acceptance record');
  doc.moveDown(0.3).font('Helvetica').fontSize(9).text(INTEGRATION_PROVIDER_LINE);

  heading('Record');
  label('Document id', row.id);
  label('Consent record id', row.consent_record_id);
  label('Tenant (company) id', row.organization_id);
  label('Legal company name', row.legal_company_name);

  heading('Integration');
  // Review nit: the stored display name (as accepted), never today's catalogue; fallback = the stored provider key.
  label('Third-party platform', row.provider_display_name ?? (row.provider_key ?? 'Not platform-specific (general third-party integration acknowledgement)'));
  label('Provider key', row.provider_key ?? '(general acknowledgement)');
  label('Integration name', row.integration_name ?? '(general acknowledgement)');
  label('Agreement kind', row.agreement_kind);
  label('Agreement id', row.agreement_id);
  label('Agreement version', row.agreement_version);
  label('Agreement status at acceptance', row.agreement_status);

  heading('Acceptance');
  label('Accepted by (user id)', row.accepted_by);
  label('Accepted by (name)', row.accepted_by_name);
  label('Accepted by (role)', row.accepted_by_role);
  label('Accepted at (UTC)', acceptedAt.toISOString());
  label('Accepted at (signer timezone)', formatInTimezone(row.accepted_at, row.accepted_timezone));
  label('Authority declaration', row.authority_declaration);
  const scopes = scopesOf(row.accepted_scopes);
  label('Accepted scopes', scopes.length ? scopes.join(', ') : '(none)');
  const decl = declarationsOf(row.declarations);
  if (decl.length) label('Platform declarations', decl.map(([k, v]) => `${k}=${v}`).join(', '));

  heading('Fingerprint');
  label('Accepted text SHA-256', row.text_sha256);
  doc.font('Helvetica').fontSize(8).text(
    `The exact accepted text is embedded unchanged in this PDF as the attachment '${ACCEPTED_TEXT_ATTACHMENT}' (UTF-8). ` +
    'Its SHA-256 equals the fingerprint above and can be checked with any SHA-256 tool.',
  );

  heading('Accepted text (verbatim)');
  doc.font('Helvetica').fontSize(9).text(row.accepted_text, { lineGap: 1 });

  doc.file(Buffer.from(row.accepted_text, 'utf8'), {
    name: ACCEPTED_TEXT_ATTACHMENT, type: 'text/plain', description: `Accepted text, sha256 ${row.text_sha256}`,
    creationDate: acceptedAt, modifiedDate: acceptedAt,
  });

  doc.end();
  const pdf = await done;
  return { pdf, sha256: sha256Buffer(pdf) };
}

export function sha256Buffer(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}
