/**
 * CSV GA §12 — CSV import history and batch provenance on EXISTING structures (telemetry_events,
 * source_records.ingestion_run_id, prospect_source_contributions). No migration.
 *
 * Pinned here:
 *   1. the WRITER: the CSV route's existing batch event now carries the sanitised original file name, the chunk
 *      position and the outcome breakdown — counts only, never a row value;
 *   2. the READER is tenant-isolated IN THE QUERY (red controls: a reader that forgot the tenant filter would
 *      return tenant A's batches to tenant B, and these tests would fail), aggregates chunks into one batch, and
 *      reports a read failure as a failure (503), never as "no history";
 *   3. the batch -> Prospect Intelligence records lookup is tenant-isolated too, by guessed batch reference.
 */
export {};

type Row = Record<string, unknown>;
type Filter = { kind: 'eq' | 'in'; column: string; value: unknown };

const db = {
  tables: {} as Record<string, Row[]>,
  queries: [] as Array<{ table: string; filters: Filter[] }>,
  failTable: null as string | null,
};

/** Honours eq / in, including PostgREST's `metadata->>key` JSON path, and records every filter. */
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const filters: Filter[] = [];
    let cap = Infinity;
    db.queries.push({ table, filters });
    const value = (r: Row, col: string): unknown => {
      const m = /^(\w+)->>(\w+)$/.exec(col);
      if (m) {
        const obj = r[m[1]] as Record<string, unknown> | null | undefined;
        const v = obj ? obj[m[2]] : undefined;
        return v === undefined || v === null ? null : String(v);
      }
      return r[col];
    };
    const exec = async () => {
      if (db.failTable === table) return { data: null, error: { message: 'boom' } };
      const rows = (db.tables[table] ?? []).filter((r) => filters.every((f) =>
        f.kind === 'eq' ? value(r, f.column) === f.value : (f.value as unknown[]).includes(value(r, f.column))));
      return { data: rows.slice(0, cap), error: null };
    };
    const api: Record<string, unknown> = {
      select: () => api,
      eq: (column: string, v: unknown) => { filters.push({ kind: 'eq', column, value: v }); return api; },
      in: (column: string, v: unknown[]) => { filters.push({ kind: 'in', column, value: v }); return api; },
      order: () => api,
      limit: (n: number) => { cap = n; return api; },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => exec().then(res, rej),
    };
    return api;
  },
}));

// Route collaborators (the history route + the CSV writer route).
const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const trackEvent = jest.fn();
const ingestLeadBatch = jest.fn();
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: (...a: unknown[]) => enforceCompanyAccess(...a) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => requireCapability(...a) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: (...a: unknown[]) => trackEvent(...a) }));
jest.mock('../../services/leadIngestion/orchestrator', () => ({
  isLeadIngestionEnabled: () => true,
  ingestLeadBatch: (...a: unknown[]) => ingestLeadBatch(...a),
  MAX_BATCH_SIZE: 100,
}));
jest.mock('../../services/leadIngestion/prospectImportGate', () => ({
  resolveProspectImportGate: async () => ({ allowed: true, reason: 'test' }),
  prospectImportClosedMessage: () => 'closed',
  isProspectImportGateEvaluationFailure: () => false,
  resolveProspectImportAvailability: async () => ({ allowed: true, reason: 'test' }),
}));
jest.mock('../../services/leadIngestion', () => ({ registerBuiltInLeadSources: () => undefined }));
jest.mock('../../services/leadMapping/mappingProfileStore', () => ({ loadActiveProfile: async () => null }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import {
  csvBatchHistoryMetadata,
  getCsvBatchRecords,
  listCsvImportHistory,
  parseCsvImportContext,
  sanitiseImportFileName,
  MAX_FILE_NAME_CHARS,
} from '../../services/leadIngestion/csvImportHistory';
import historyHandler from '../../../pages/api/lead-ingestion/import-history';
import csvHandler from '../../../pages/api/lead-ingestion/csv';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';
const USER_A = '00000000-0000-4000-8000-0000000000a1';
const USER_B = '00000000-0000-4000-8000-0000000000b1';

const event = (org: string, over: Row = {}, meta: Row = {}): Row => ({
  organization_id: org, event_type: 'lead.ingestion_batch', actor_id: org === ORG_A ? USER_A : USER_B,
  entity_id: 'run-a1', dedup_key: `k-${Math.random()}`, occurred_at: '2026-12-07T10:00:00.000Z',
  metadata: { source: 'csv', total: 2, succeeded: 2, failed: 0, created: 1, matched: 1, rejected: 0, duplicatesParked: 0, recordsWithSuppression: 1, ...meta },
  ...over,
});

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
const makeRes = (): Res => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  return r as Res;
};
const run = async (h: unknown, req: Partial<NextApiRequest>) => {
  const res = makeRes();
  await (h as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)({ headers: {}, ...req } as NextApiRequest, res);
  return res;
};

beforeEach(() => {
  db.tables = {}; db.queries = []; db.failTable = null;
  jest.clearAllMocks();
  enforceCompanyAccess.mockResolvedValue({ userId: USER_A });
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: USER_A } });
});

describe('the writer — the CSV batch event carries the history facts, counts only', () => {
  it('sanitises the original file name: last path segment, no controls / bidi overrides, bounded', () => {
    expect(sanitiseImportFileName('C:\\Users\\dana\\Leads Q4.csv')).toBe('Leads Q4.csv');
    expect(sanitiseImportFileName('/home/x/leads.csv')).toBe('leads.csv');
    expect(sanitiseImportFileName('evil\u202Efdp.csv')).toBe('evilfdp.csv');
    expect(sanitiseImportFileName('a\u0000b\nc.csv')).toBe('abc.csv');
    expect(sanitiseImportFileName('x'.repeat(500) + '.csv')!.length).toBe(MAX_FILE_NAME_CHARS);
    for (const bad of ['', '   ', '\u202E', 42, null, undefined, {}]) expect(sanitiseImportFileName(bad)).toBeNull();
  });

  it('importContext is display metadata: malformed parts become null, never a refusal', () => {
    expect(parseCsvImportContext({ fileName: 'a.csv', chunkIndex: 1, chunkCount: 3 })).toEqual({ fileName: 'a.csv', chunkIndex: 1, chunkCount: 3 });
    expect(parseCsvImportContext({ chunkIndex: 5, chunkCount: 3 })).toEqual({ fileName: null, chunkIndex: null, chunkCount: 3 });
    expect(parseCsvImportContext('nonsense')).toEqual({ fileName: null, chunkIndex: null, chunkCount: null });
  });

  it('the outcome breakdown: created / matched / rejected / duplicates / suppression, from the canonical tally', () => {
    const meta = csvBatchHistoryMetadata([
      { ok: true, prospectId: 'p1', prospectOutcome: 'created', provenanceOutcome: 'created', suppressionsRecorded: 2 },
      { ok: true, prospectId: 'p2', prospectOutcome: 'matched', provenanceOutcome: 'unchanged', duplicatesParked: 1 },
      { ok: true, prospectId: 'p3', prospectOutcome: 'matched', provenanceOutcome: 'changed', suppressionsPreserved: 1 },
      { ok: false },
    ], { fileName: 'a.csv', chunkIndex: 0, chunkCount: 1 });
    expect(meta).toEqual({
      fileName: 'a.csv', chunkIndex: 0, chunkCount: 1,
      created: 1, matched: 2, withoutProspect: 0, rejected: 1,
      duplicatesParked: 1, recordsWithSuppression: 2, suppressionsRecorded: 2, suppressionsPreserved: 1,
    });
  });

  it('the CSV ROUTE writes them on its existing event, and no cell value reaches telemetry', async () => {
    ingestLeadBatch.mockResolvedValue({
      source: 'csv', total: 1, succeeded: 1, failed: 0, projected: 1, notProjected: 0,
      outcomes: [{ ok: true, externalId: 'csv:x', prospectId: 'p1', prospectOutcome: 'created', provenanceOutcome: 'created' }],
    });
    const res = await run(csvHandler, {
      method: 'POST', query: { company_id: ORG_A }, url: '/api/lead-ingestion/csv',
      body: { records: [{ email: 'dana@example.com' }], ingestionRunId: 'run-a1', importContext: { fileName: 'C:\\x\\Q4 leads.csv', chunkIndex: 0, chunkCount: 1 } },
    });
    expect(res._status).toBe(200);
    const ev = trackEvent.mock.calls[0][0];
    expect(ev).toMatchObject({ type: 'lead.ingestion_batch', organizationId: ORG_A, actorId: USER_A, entityId: 'run-a1' });
    expect(ev.metadata).toMatchObject({ source: 'csv', fileName: 'Q4 leads.csv', chunkIndex: 0, chunkCount: 1, created: 1, matched: 0, rejected: 0 });
    expect(JSON.stringify(ev)).not.toContain('dana@example.com');
  });

  it('CONTROL: an import without importContext is still admitted, and the event simply has no file name', async () => {
    ingestLeadBatch.mockResolvedValue({ source: 'csv', total: 1, succeeded: 1, failed: 0, projected: 1, notProjected: 0, outcomes: [] });
    const res = await run(csvHandler, { method: 'POST', query: { company_id: ORG_A }, url: '/x', body: { records: [{ email: 'a@b.co' }], ingestionRunId: 'r' } });
    expect(res._status).toBe(200);
    expect(trackEvent.mock.calls[0][0].metadata).not.toHaveProperty('fileName');
  });
});

describe('the reader — history is tenant-isolated in the query, and honest about what it does not know', () => {
  beforeEach(() => {
    db.tables.telemetry_events = [
      event(ORG_A, { entity_id: 'run-a1', occurred_at: '2026-12-07T10:00:00.000Z' }, { fileName: 'a.csv', chunkIndex: 0, chunkCount: 2 }),
      event(ORG_A, { entity_id: 'run-a1', occurred_at: '2026-12-07T10:00:05.000Z' }, { chunkIndex: 1, chunkCount: 2, failed: 1, succeeded: 1, rejected: 1, created: 0, matched: 1 }),
      event(ORG_B, { entity_id: 'run-b1' }, { fileName: 'tenant-b-secret.csv' }),
      // Another source's batch for tenant A: not a CSV import.
      event(ORG_A, { entity_id: 'run-crm' }, { source: 'crm' }),
    ];
    db.tables.users = [
      { id: USER_A, name: 'Ana Admin', email: 'ana@a.test' },
      { id: USER_B, name: 'Bo B', email: 'bo@b.test' },
    ];
  });

  it("SCENARIO EXISTS: tenant B's batch is in the table", () => {
    expect(db.tables.telemetry_events.some((r) => r.organization_id === ORG_B)).toBe(true);
  });

  it("tenant A sees its own CSV batch only, chunks aggregated into ONE entry, with file name, importer and counts", async () => {
    const page = await listCsvImportHistory({ organizationId: ORG_A });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({
      batchRef: 'run-a1', fileName: 'a.csv', companyId: ORG_A,
      importedBy: { userId: USER_A, name: 'Ana Admin', email: 'ana@a.test' },
      importedAt: '2026-12-07T10:00:00.000Z', total: 4, succeeded: 3, failed: 1,
      created: 1, matched: 2, rejected: 1, status: 'completed_with_rejections', chunksRecorded: 2, chunksExpected: 2,
    });
    expect(JSON.stringify(page)).not.toContain('tenant-b-secret');
    expect(JSON.stringify(page)).not.toContain('bo@b.test');
  });

  it('every telemetry read is filtered by the verified tenant and the CSV source IN THE QUERY', async () => {
    await listCsvImportHistory({ organizationId: ORG_B });
    const q = db.queries.find((x) => x.table === 'telemetry_events')!;
    expect(q.filters).toEqual(expect.arrayContaining([
      { kind: 'eq', column: 'organization_id', value: ORG_B },
      { kind: 'eq', column: 'event_type', value: 'lead.ingestion_batch' },
      { kind: 'eq', column: 'metadata->>source', value: 'csv' },
    ]));
  });

  it('a missing chunk is INCOMPLETE, and a pre-breakdown event leaves the breakdown unknown (null), not zero', async () => {
    db.tables.telemetry_events = [
      event(ORG_A, { entity_id: 'run-x' }, { chunkIndex: 0, chunkCount: 3 }),
      event(ORG_A, { entity_id: 'run-old', dedup_key: 'old' }, { created: undefined, matched: undefined, rejected: undefined }),
    ];
    const page = await listCsvImportHistory({ organizationId: ORG_A });
    const byRef = new Map(page.entries.map((e) => [e.batchRef, e]));
    expect(byRef.get('run-x')!.status).toBe('incomplete');
    expect(byRef.get('run-old')).toMatchObject({ created: null, matched: null, rejected: null, fileName: null });
  });

  it('a read failure THROWS (route: 503), never an empty history', async () => {
    db.failTable = 'telemetry_events';
    await expect(listCsvImportHistory({ organizationId: ORG_A })).rejects.toMatchObject({ kind: 'read_failed' });
  });

  it('importer names that cannot be read are REPORTED as unavailable; the history still renders with ids', async () => {
    db.failTable = 'users';
    const page = await listCsvImportHistory({ organizationId: ORG_A });
    expect(page.actorNamesUnavailable).toBe(true);
    expect(page.entries[0].importedBy).toEqual({ userId: USER_A, name: null, email: null });
  });
});

describe('batch -> Prospect Intelligence records, tenant-isolated even for a guessed batch reference', () => {
  beforeEach(() => {
    db.tables.source_records = [
      { id: 'sr-a', organization_id: ORG_A, provider: 'csv', ingestion_run_id: 'run-a1', source_entity_type: 'person', person_id: 'per-a', account_id: null },
      { id: 'sr-b', organization_id: ORG_B, provider: 'csv', ingestion_run_id: 'run-a1', source_entity_type: 'person', person_id: 'per-b', account_id: null },
      { id: 'sr-sn', organization_id: ORG_A, provider: 'salesnav', ingestion_run_id: 'run-a1', source_entity_type: 'person', person_id: 'per-sn', account_id: null },
    ];
    db.tables.prospect_source_contributions = [
      { organization_id: ORG_A, source_category: 'csv', ingestion_run_id: 'run-a1', canonical_lead_id: 'lead-a', contribution_role: 'originating' },
      { organization_id: ORG_B, source_category: 'csv', ingestion_run_id: 'run-a1', canonical_lead_id: 'lead-b', contribution_role: 'originating' },
    ];
  });

  it('SCENARIO EXISTS: tenant B has records under the SAME batch reference', () => {
    expect(db.tables.source_records.some((r) => r.organization_id === ORG_B && r.ingestion_run_id === 'run-a1')).toBe(true);
  });

  it("tenant A gets only its own CSV records of the batch, with the originating attribution", async () => {
    const out = await getCsvBatchRecords({ organizationId: ORG_A, batchRef: 'run-a1' });
    expect(out.sourceRecords.map((r) => r.sourceRecordId)).toEqual(['sr-a']);
    expect(out.prospects).toEqual([{ prospectId: 'lead-a', role: 'originating' }]);
  });

  it('tenant B, guessing tenant A\'s batch reference, gets ONLY its own rows', async () => {
    const out = await getCsvBatchRecords({ organizationId: ORG_B, batchRef: 'run-a1' });
    expect(out.sourceRecords.map((r) => r.sourceRecordId)).toEqual(['sr-b']);
    expect(out.prospects.map((p) => p.prospectId)).toEqual(['lead-b']);
  });

  it('refuses a malformed batch reference before any read', async () => {
    await expect(getCsvBatchRecords({ organizationId: ORG_A, batchRef: "x' or 1=1" })).rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(db.queries).toHaveLength(0);
  });
});

describe('the history ROUTE', () => {
  beforeEach(() => {
    db.tables.telemetry_events = [event(ORG_A, {}, { fileName: 'a.csv' }), event(ORG_B, { entity_id: 'run-b1' }, { fileName: 'b.csv' })];
    db.tables.users = [];
  });

  it('answers the VERIFIED company only (company B member asking for B sees B, never A)', async () => {
    enforceCompanyAccess.mockResolvedValue({ userId: USER_B });
    requireCapability.mockResolvedValue({ ok: true, principal: { userId: USER_B } });
    const res = await run(historyHandler, { method: 'GET', query: { company_id: ORG_B } });
    expect(res._status).toBe(200);
    const entries = res._json.entries as Array<{ fileName: string }>;
    expect(entries.map((e) => e.fileName)).toEqual(['b.csv']);
  });

  it('a non-member is stopped by the membership check before any history read', async () => {
    enforceCompanyAccess.mockResolvedValue(null);
    await run(historyHandler, { method: 'GET', query: { company_id: ORG_A } });
    expect(db.queries).toHaveLength(0);
  });

  it('without the capability, nothing is read', async () => {
    requireCapability.mockResolvedValue({ ok: false });
    await run(historyHandler, { method: 'GET', query: { company_id: ORG_A } });
    expect(db.queries).toHaveLength(0);
  });

  it('a read failure is 503 IMPORT_HISTORY_UNAVAILABLE, not an empty 200', async () => {
    db.failTable = 'telemetry_events';
    const res = await run(historyHandler, { method: 'GET', query: { company_id: ORG_A } });
    expect(res._status).toBe(503);
    expect(res._json.code).toBe('IMPORT_HISTORY_UNAVAILABLE');
  });

  it('GET only; a body naming another tenant is irrelevant (the tenant is the query company)', async () => {
    expect((await run(historyHandler, { method: 'POST', query: { company_id: ORG_A } }))._status).toBe(405);
  });
});
