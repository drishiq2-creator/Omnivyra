/**
 * TPIG Phase B, Workstream D - immutable agreement documents (renderer + private store + signed access).
 * The database and storage are doubled at the ownedDbTable / supabase seam by an in-memory table that HONOURS the
 * filters (eq / is / in / like / limit), so a tenant filter that is dropped really returns another tenant's row.
 * Every "passes" assertion is paired with a closed/failing control in the same test.
 */
export {};

type Row = Record<string, unknown>;
type Res = { data: unknown; error: unknown; status: number };

const mockTables: Record<string, Row[]> = {};
const mockStorage = {
  objects: new Map<string, Buffer>(),
  uploads: [] as Array<{ bucket: string; path: string; opts: Record<string, unknown> }>,
  signs: [] as Array<{ bucket: string; path: string; ttl: number }>,
  failUpload: null as null | { statusCode?: string; status?: number; message: string },
};
const mockUpdates: Array<{ table: string; payload: Row; filters: Array<[string, unknown[]]> }> = [];

function mockMatch(r: Row, filters: Array<[string, unknown[]]>): boolean {
  return filters.every(([m, a]) => {
    if (m === 'eq') return r[a[0] as string] === a[1];
    if (m === 'is') return (r[a[0] as string] ?? null) === a[1];
    if (m === 'in') return (a[1] as unknown[]).includes(r[a[0] as string]);
    if (m === 'like') {
      const p = String(a[1]);
      return p.endsWith('%') ? String(r[a[0] as string] ?? '').startsWith(p.slice(0, -1)) : r[a[0] as string] === p;
    }
    return true;
  });
}

function mockBuilder(table: string) {
  const filters: Array<[string, unknown[]]> = [];
  let op: 'select' | 'update' | 'insert' = 'select';
  let payload: Row | null = null;
  let lim = Infinity;
  const b: Record<string, unknown> = {};
  for (const m of ['eq', 'is', 'in', 'like']) b[m] = (...a: unknown[]) => { filters.push([m, a]); return b; };
  b.select = () => b;
  b.order = () => b;
  b.limit = (n: number) => { lim = n; return b; };
  b.update = (p: Row) => { op = 'update'; payload = p; return b; };
  b.insert = (p: Row) => { op = 'insert'; payload = p; return b; };
  b.then = (res: (v: Res) => unknown, rej: (e: unknown) => unknown) => {
    const rows = (mockTables[table] ??= []);
    let out: Res;
    if (op === 'update') {
      mockUpdates.push({ table, payload: payload as Row, filters: [...filters] });
      const hit = rows.filter((r) => mockMatch(r, filters));
      for (const r of hit) Object.assign(r, payload);
      out = { data: hit.map((r) => ({ ...r })), error: null, status: 200 };
    } else if (op === 'insert') {
      rows.push({ ...(payload as Row) });
      out = { data: [payload], error: null, status: 201 };
    } else {
      out = { data: rows.filter((r) => mockMatch(r, filters)).slice(0, lim).map((r) => ({ ...r })), error: null, status: 200 };
    }
    return Promise.resolve(out).then(res, rej);
  };
  return b;
}

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockBuilder(t), ownedDbRpc: jest.fn() }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (t: string) => mockBuilder(t),
    rpc: jest.fn(async () => ({ data: null, error: null })),
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, body: Buffer, opts: Record<string, unknown>) => {
          mockStorage.uploads.push({ bucket, path, opts });
          if (mockStorage.failUpload) return { data: null, error: mockStorage.failUpload };
          const key = `${bucket}/${path}`;
          if (mockStorage.objects.has(key) && opts.upsert !== true) {
            return { data: null, error: { statusCode: '409', message: 'The resource already exists' } };
          }
          mockStorage.objects.set(key, Buffer.from(body));
          return { data: { path }, error: null };
        },
        download: async (path: string) => {
          const o = mockStorage.objects.get(`${bucket}/${path}`);
          return o ? { data: new Blob([new Uint8Array(o)]), error: null } : { data: null, error: { message: 'not found' } };
        },
        createSignedUrl: async (path: string, ttl: number) => {
          mockStorage.signs.push({ bucket, path, ttl });
          return { data: { signedUrl: `https://storage.example.test/sign/${bucket}/${path}?token=t&ttl=${ttl}` }, error: null };
        },
        getPublicUrl: () => { throw new Error('public URL must never be requested'); },
      }),
    },
  },
}));

import { renderAgreementText, sha256Hex, getAgreementCatalogue } from '../../services/tpig/agreementCatalogue';
import type { AgreementDocumentRow } from '../../services/tpig/integrationAgreementLedger';
import {
  ACCEPTED_TEXT_ATTACHMENT, formatInTimezone, renderAgreementDocumentPdf, sha256Buffer, verifyStoredDocument,
} from '../../services/tpig/agreementDocumentRenderer';
import {
  AGREEMENT_DOCUMENTS_BUCKET, documentRenderHook, renderPendingDocuments, signedDocumentUrl, storeAgreementDocument,
  TpigDocumentStoreFailed,
} from '../../services/tpig/agreementDocumentStore';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const DOC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DOC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const CONSENT = '44444444-4444-4444-8444-444444444444';

// Non-ASCII on purpose (em dash, curly quotes, rupee sign): the embedded copy must keep every byte.
const TEXT = renderAgreementText({
  agreementId: 'provider-social-linkedin', version: 'v1', title: 'LinkedIn — synthetic “test” agreement ₹',
  sections: [{ heading: 'Scope', body: 'Synthetic test text for example.test only.' }],
});

const docRow = (over: Partial<AgreementDocumentRow> = {}): AgreementDocumentRow => ({
  id: DOC_A, organization_id: ORG_A, consent_record_id: CONSENT, agreement_kind: 'provider', provider_key: 'social:linkedin',
  integration_name: 'LinkedIn publishing', provider_display_name: 'LinkedIn', agreement_id: 'provider-social-linkedin', agreement_version: 'v1',
  agreement_status: 'approved', accepted_text: TEXT, text_sha256: sha256Hex(TEXT), accepted_scopes: ['openid', 'w_member_social'],
  declarations: null, accepted_by: ADMIN, accepted_by_name: 'Synthetic Admin', accepted_by_role: 'COMPANY_ADMIN',
  legal_company_name: 'Example Test Pvt Ltd', authority_declaration: 'I confirm that I am authorised to accept this agreement and bind Example Test Pvt Ltd to its applicable terms.',
  accepted_at: '2027-03-15T12:00:00.000Z', accepted_timezone: 'Asia/Kolkata', storage_bucket: null, storage_path: null,
  document_sha256: null, rendered_at: null, created_at: '2027-03-15T12:00:00.100Z', ...over,
});

/** The visible page text: pdfkit writes each run as hex glyph codes inside TJ arrays (WinAnsi for Helvetica). */
function visibleText(pdf: Buffer): string {
  const src = pdf.toString('latin1');
  const out: string[] = [];
  for (const m of src.matchAll(/\[([^\]]*)\] TJ/g)) {
    out.push([...m[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''));
  }
  return out.join('\n');
}

beforeEach(() => {
  for (const k of Object.keys(mockTables)) delete mockTables[k];
  mockStorage.objects.clear(); mockStorage.uploads.length = 0; mockStorage.signs.length = 0; mockStorage.failUpload = null;
  mockUpdates.length = 0;
});

describe('renderer', () => {
  it('generates a PDF carrying every required field (and the control: an absent value is really absent)', async () => {
    const { pdf } = await renderAgreementDocumentPdf(docRow());
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const t = visibleText(pdf);
    for (const v of [DOC_A, ORG_A, CONSENT, 'Example Test Pvt Ltd', 'LinkedIn', 'social:linkedin', 'LinkedIn publishing',
      'provider-social-linkedin', 'v1', ADMIN, 'Synthetic Admin', 'COMPANY_ADMIN', '2027-03-15T12:00:00.000Z',
      '2027-03-15 17:30:00 (Asia/Kolkata, GMT+05:30)', 'bind Example Test Pvt Ltd', 'openid, w_member_social',
      sha256Hex(TEXT), 'Third-party platform', 'Integration provided by: Omnivyra']) {
      expect(t).toContain(v);
    }
    // Control: the extractor is not vacuous - a value that is not on the page is not found.
    expect(t).not.toContain(ORG_B);
  });

  it('retains the EXACT accepted text byte-for-byte (embedded attachment) - a one-character change is detected', async () => {
    const { pdf } = await renderAgreementDocumentPdf(docRow());
    const exact = Buffer.from(TEXT, 'utf8');
    expect(pdf.includes(exact)).toBe(true);
    expect(pdf.toString('latin1')).toContain(`(${ACCEPTED_TEXT_ATTACHMENT})`);
    // Control: a different text is not in this PDF.
    expect(pdf.includes(Buffer.from(TEXT.replace('Synthetic', 'Synthetik'), 'utf8'))).toBe(false);
    // The visible copy is verbatim too for the WinAnsi-drawable lines.
    expect(visibleText(pdf)).toContain('Synthetic test text for example.test only.');
  });

  it('is deterministic: two renders of the same row are byte-identical; a different accepted_at is not', async () => {
    const a = await renderAgreementDocumentPdf(docRow());
    const b = await renderAgreementDocumentPdf(docRow());
    expect(a.sha256).toBe(b.sha256);
    expect(a.pdf.equals(b.pdf)).toBe(true);
    expect(a.sha256).toBe(sha256Buffer(a.pdf));
    // Pinned dates: the info dictionary carries accepted_at, never the wall clock.
    expect(a.pdf.toString('latin1')).toContain('D:20270315120000Z');
    const c = await renderAgreementDocumentPdf(docRow({ accepted_at: '2027-03-15T12:00:01.000Z' }));
    expect(c.sha256).not.toBe(a.sha256);
  });

  it('fingerprint verifies; tampered text FAILS verification and is never rendered', async () => {
    expect(verifyStoredDocument(docRow())).toBe(true);
    const tampered = docRow({ accepted_text: TEXT.replace('only', 'mostly') });
    expect(verifyStoredDocument(tampered)).toBe(false);
    await expect(renderAgreementDocumentPdf(tampered)).rejects.toThrow(/does not match/);
    await expect(storeAgreementDocument(tampered)).rejects.toMatchObject({ reason: 'text_fingerprint_mismatch' });
    expect(mockStorage.uploads).toHaveLength(0);
  });

  it('never carries anything outside the enumerated record (a stray secret-like column stays out)', async () => {
    const leaky = { ...docRow(), access_token: 'SYNTHETIC-SECRET-TOKEN-123', client_secret: 'SYNTHETIC-CLIENT-SECRET' } as unknown as AgreementDocumentRow;
    const { pdf } = await renderAgreementDocumentPdf(leaky);
    const all = `${pdf.toString('latin1')}\n${visibleText(pdf)}`;
    expect(all).not.toContain('SYNTHETIC-SECRET-TOKEN-123');
    expect(all).not.toContain('SYNTHETIC-CLIENT-SECRET');
    // Control: the same check finds a value that IS rendered.
    expect(all).toContain('Synthetic Admin');
  });

  it('formats the signer timezone numerically (and an unknown zone falls back to UTC, not a guess)', () => {
    expect(formatInTimezone('2027-03-15T12:00:00.000Z', 'Asia/Kolkata')).toBe('2027-03-15 17:30:00 (Asia/Kolkata, GMT+05:30)');
    expect(formatInTimezone('2027-03-15T12:00:00.000Z', 'Not/AZone')).toMatch(/^2027-03-15T12:00:00\.000Z \(UTC;/);
  });
});

describe('store', () => {
  it('uploads with upsert:false to a tenant-prefixed, content-addressed path in the private bucket and records once', async () => {
    mockTables.integration_agreement_documents = [docRow() as unknown as Row];
    const out = await storeAgreementDocument(docRow(), { now: () => new Date('2027-03-15T12:00:05.000Z') });
    expect(out.status).toBe('recorded');
    expect(mockStorage.uploads).toHaveLength(1);
    const up = mockStorage.uploads[0];
    expect(up.bucket).toBe('integration-agreements');
    expect(up.opts.upsert).toBe(false);
    expect(up.opts.contentType).toBe('application/pdf');
    const sha = (out as { documentSha256: string }).documentSha256;
    expect(up.path).toBe(`${ORG_A}/${DOC_A}/${sha}.pdf`);
    // The stored bytes hash to the path's sha.
    expect(sha256Buffer(mockStorage.objects.get(`integration-agreements/${up.path}`)!)).toBe(sha);
    // The record is filtered by id AND organization_id AND storage_path IS NULL.
    const u = mockUpdates.find((x) => x.table === 'integration_agreement_documents')!;
    expect(u.filters).toEqual(expect.arrayContaining([['eq', ['id', DOC_A]], ['eq', ['organization_id', ORG_A]], ['is', ['storage_path', null]]]));
    expect(u.payload).toEqual({ storage_bucket: AGREEMENT_DOCUMENTS_BUCKET, storage_path: up.path, document_sha256: sha, rendered_at: '2027-03-15T12:00:05.000Z' });
    // Control: a second call on the now-recorded row neither re-renders nor uploads again.
    const again = await storeAgreementDocument(mockTables.integration_agreement_documents[0] as unknown as AgreementDocumentRow);
    expect(again).toEqual({ status: 'already_recorded', storagePath: up.path });
    expect(mockStorage.uploads).toHaveLength(1);
  });

  it('a retry finding the object already stored records it ONLY when its bytes match; a mismatching object is refused', async () => {
    mockTables.integration_agreement_documents = [docRow() as unknown as Row];
    const { pdf, sha256 } = await renderAgreementDocumentPdf(docRow());
    const key = `integration-agreements/${ORG_A}/${DOC_A}/${sha256}.pdf`;
    mockStorage.objects.set(key, pdf); // crash after upload, before record
    const ok = await storeAgreementDocument(docRow());
    expect(ok).toMatchObject({ status: 'recorded', reusedExistingObject: true });
    expect(mockStorage.objects.get(key)!.equals(pdf)).toBe(true);

    // Control: different bytes already at that path -> refused, nothing recorded.
    mockTables.integration_agreement_documents = [docRow() as unknown as Row];
    mockStorage.objects.set(key, Buffer.from('not the pdf'));
    mockUpdates.length = 0;
    await expect(storeAgreementDocument(docRow())).rejects.toMatchObject({ reason: 'existing_object_mismatch' });
    expect(mockUpdates).toHaveLength(0);
  });

  it('a non-conflict upload error is a failure, never a recorded reference', async () => {
    mockTables.integration_agreement_documents = [docRow() as unknown as Row];
    mockStorage.failUpload = { status: 500, message: 'storage down' };
    await expect(storeAgreementDocument(docRow())).rejects.toBeInstanceOf(TpigDocumentStoreFailed);
    expect(mockUpdates).toHaveLength(0);
  });

  it('documentRenderHook loads the row tenant-scoped; another tenant id for the same document finds nothing', async () => {
    mockTables.integration_agreement_documents = [docRow() as unknown as Row];
    const hook = documentRenderHook();
    const ctx = (org: string) => ({ organizationId: org, kind: 'provider' as const, providerKey: 'social:linkedin', result: { replayed: false, consentRecordId: CONSENT, documentId: DOC_A } });
    await expect(hook.run(ctx(ORG_B))).rejects.toMatchObject({ reason: 'row_not_found' });
    expect(mockStorage.uploads).toHaveLength(0);
    await expect(hook.run(ctx(ORG_A))).resolves.toMatchObject({ status: 'recorded' });
  });

  it('renderPendingDocuments renders a HISTORICAL row from its stored text, never from the current template', async () => {
    const catalogueText = getAgreementCatalogue().agreements.get('provider-social-linkedin')!.text;
    const historical = TEXT; // differs from the current catalogue wording
    expect(historical).not.toBe(catalogueText);
    mockTables.integration_agreement_documents = [
      docRow() as unknown as Row,
      docRow({ id: DOC_B, storage_bucket: 'integration-agreements', storage_path: `${ORG_A}/${DOC_B}/${'0'.repeat(64)}.pdf`, document_sha256: '0'.repeat(64), rendered_at: '2027-03-15T12:00:00.000Z' }) as unknown as Row,
    ];
    const out = await renderPendingDocuments(10);
    expect(out).toMatchObject({ scanned: 1, recorded: 1, failed: [] });
    expect(mockStorage.uploads.map((u) => u.path)).toEqual([expect.stringMatching(new RegExp(`^${ORG_A}/${DOC_A}/`))]);
    const stored = [...mockStorage.objects.values()][0];
    expect(stored.includes(Buffer.from(historical, 'utf8'))).toBe(true);
    // Control: the current template's text is NOT what was stored.
    expect(stored.includes(Buffer.from(catalogueText, 'utf8'))).toBe(false);
  });

  it('renderPendingDocuments reports a tampered row as failed and stores nothing for it', async () => {
    mockTables.integration_agreement_documents = [docRow({ accepted_text: TEXT + 'x' }) as unknown as Row];
    const out = await renderPendingDocuments(10);
    expect(out).toMatchObject({ scanned: 1, recorded: 0, failed: [{ id: DOC_A, reason: 'text_fingerprint_mismatch' }] });
    expect(mockStorage.uploads).toHaveLength(0);
  });
});

describe('signed access', () => {
  const rendered = () => docRow({
    storage_bucket: 'integration-agreements', storage_path: `${ORG_A}/${DOC_A}/${'a'.repeat(64)}.pdf`,
    document_sha256: 'a'.repeat(64), rendered_at: '2027-03-15T12:00:05.000Z',
  });

  it('signs a short URL for the owning tenant; ANOTHER tenant asking for the same id gets not_found and no signature', async () => {
    mockTables.integration_agreement_documents = [rendered() as unknown as Row];
    const other = await signedDocumentUrl(ORG_B, DOC_A);
    expect(other).toEqual({ status: 'not_found' });
    expect(mockStorage.signs).toHaveLength(0);
    // Control: the owner gets a URL for exactly that object, 60 s by default.
    const own = await signedDocumentUrl(ORG_A, DOC_A);
    expect(own).toMatchObject({ status: 'ok', expiresInSeconds: 60 });
    expect(mockStorage.signs).toEqual([{ bucket: 'integration-agreements', path: `${ORG_A}/${DOC_A}/${'a'.repeat(64)}.pdf`, ttl: 60 }]);
  });

  it('caps the TTL, refuses an unrendered row, and refuses a path outside the tenant prefix', async () => {
    mockTables.integration_agreement_documents = [rendered() as unknown as Row];
    await expect(signedDocumentUrl(ORG_A, DOC_A, 3600)).resolves.toMatchObject({ status: 'ok', expiresInSeconds: 300 });
    mockTables.integration_agreement_documents = [docRow() as unknown as Row];
    await expect(signedDocumentUrl(ORG_A, DOC_A)).resolves.toEqual({ status: 'not_rendered' });
    mockTables.integration_agreement_documents = [docRow({ storage_bucket: 'integration-agreements', storage_path: `${ORG_B}/${DOC_A}/x.pdf`, document_sha256: 'a'.repeat(64), rendered_at: 'x' }) as unknown as Row];
    mockStorage.signs.length = 0;
    await expect(signedDocumentUrl(ORG_A, DOC_A)).resolves.toEqual({ status: 'not_found' });
    expect(mockStorage.signs).toHaveLength(0);
  });

  it('no module of Workstream D asks for a public URL', () => {
    const fs = jest.requireActual('fs') as typeof import('fs');
    for (const f of ['agreementDocumentStore.ts', 'agreementDocumentRenderer.ts']) {
      const src = fs.readFileSync(`${process.cwd()}/backend/services/tpig/${f}`, 'utf8');
      expect(src).not.toMatch(/getPublicUrl\(/);
    }
    // Control: the same pattern does match a call.
    expect('supabase.storage.from(b).getPublicUrl(path)').toMatch(/getPublicUrl\(/);
  });
});

