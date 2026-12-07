/**
 * CSV import owner UAT 3 (2026-12-07) - the original file name and an import batch reference are kept in the
 * import's history (the tenant's own `lead.ingestion_batch` telemetry event) and in source provenance (the
 * tenant's own `prospect_source_contributions.source_metadata`, an EXISTING jsonb column - no schema change).
 *
 * The file name is user content: the server re-sanitizes it (no path, no control/format characters, bounded),
 * never puts it inside a record, a dedup key or a digest, and a malformed reference never refuses an import.
 *
 * REAL: the CSV route, parseImportFileReference, recordPiIngestionContribution. DOUBLED: membership, capability,
 * gates (open), the orchestrator's batch write, telemetry, the mapping-profile read, the contribution store.
 */
const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const trackEvent = jest.fn();
const ingestLeadBatch = jest.fn();

jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: (...a: unknown[]) => enforceCompanyAccess(...a) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => requireCapability(...a) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: (...a: unknown[]) => trackEvent(...a) }));
jest.mock('../../services/leadIngestion/orchestrator', () => ({
  ingestLeadBatch: (...a: unknown[]) => ingestLeadBatch(...a),
  isLeadIngestionEnabled: () => true,
  resolveLeadIngestionGate: async () => ({ allowed: true, reason: 'test' }),
  MAX_BATCH_SIZE: 100,
}));
jest.mock('../../services/leadIngestion/prospectImportGate', () => ({
  ...jest.requireActual('../../services/leadIngestion/prospectImportGate'),
  resolveProspectImportGate: async () => ({ allowed: true, reason: 'tenant_flag:test' }),
}));
jest.mock('../../services/leadIngestion', () => ({ registerBuiltInLeadSources: () => undefined }));
// CSV GA §14 (B): the csv POST is wrapped in withIdempotency (proven in csvImportIdempotency.test.ts); this suite tests
// the handler, so the wrapper is a pass-through here - the repository's convention for wrapped routes.
jest.mock('../../middleware/withIdempotency', () => ({ withIdempotency: (h: unknown) => h }));
jest.mock('../../services/leadMapping/mappingProfileStore', () => ({ loadActiveProfile: async () => null }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/lead-ingestion/csv';
import { recordPiIngestionContribution } from '../../services/prospectProvenance/ingestion/piIngestionContribution';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const REF = 'imp_0123456789abcdef01234567';
const RECORDS = [{ email: 'dana@example.com', fullName: 'Dana' }];
const OK = { source: 'csv', total: 1, succeeded: 1, failed: 0, projected: 1, notProjected: 0, outcomes: [] };

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
const post = async (body: Record<string, unknown>) => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const req = { method: 'POST', query: { company_id: ORG_A }, body, url: '/api/lead-ingestion/csv' } as unknown as NextApiRequest;
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(req, r as Res);
  return r as Res;
};
const event = () => trackEvent.mock.calls[0][0] as { metadata: Record<string, unknown>; dedupKey: string | null; organizationId: string };

beforeEach(() => {
  jest.clearAllMocks();
  enforceCompanyAccess.mockResolvedValue({ userId: 'u-1' });
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'u-1' } });
  ingestLeadBatch.mockResolvedValue(OK);
});

describe('import history: the batch event names the file', () => {
  it('RED-FIRST: the sanitized file name and the batch reference are recorded on the tenant\'s own event', async () => {
    const res = await post({
      records: RECORDS, ingestionRunId: 'run-1',
      importFile: { fileName: 'C:\\Users\\dana\\Desktop\\spring\u0000 leads.csv', batchRef: REF },
    });
    expect(res._status).toBe(200);
    expect(event().organizationId).toBe(ORG_A);
    expect(event().metadata.importFileName).toBe('spring leads.csv');
    expect(event().metadata.importBatchRef).toBe(REF);
    // never part of the dedup key (which is the run id plus a digest of the RECORDS only)
    expect(event().dedupKey).not.toContain('spring');
  });

  it('RED-FIRST: it reaches the orchestrator for source provenance, sanitized', async () => {
    await post({ records: RECORDS, ingestionRunId: 'run-1', importFile: { fileName: '../x/leads.csv', batchRef: REF } });
    expect(ingestLeadBatch.mock.calls[0][0].importFile).toEqual({ fileName: 'leads.csv', batchRef: REF });
    // the records themselves are untouched
    expect(ingestLeadBatch.mock.calls[0][0].records).toEqual(RECORDS);
  });

  it('CONTROL: without importFile the event and the orchestrator input keep their exact previous shape', async () => {
    await post({ records: RECORDS, ingestionRunId: 'run-1' });
    expect(event().metadata).not.toHaveProperty('importFileName');
    expect(event().metadata).not.toHaveProperty('importBatchRef');
    expect(ingestLeadBatch.mock.calls[0][0]).not.toHaveProperty('importFile');
  });

  it.each([
    ['a string', 'leads.csv'], ['null', null], ['an array', [1]], ['a bad batch ref and no name', { batchRef: 'DROP' }],
  ])('malformed (%s) -> still 200, nothing recorded, nothing refused', async (_l, importFile) => {
    const res = await post({ records: RECORDS, ingestionRunId: 'run-1', importFile });
    expect(res._status).toBe(200);
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
    expect(event().metadata).not.toHaveProperty('importFileName');
    expect(event().metadata).not.toHaveProperty('importBatchRef');
  });
});

describe('source provenance: the contribution names the file', () => {
  const base = {
    organizationId: ORG_A,
    adapterSource: 'csv',
    externalId: 'csv:abc',
    prospect: { prospectId: '00000000-0000-4000-8000-00000000c001', outcome: 'created' },
    sourceRecordId: '00000000-0000-4000-8000-00000000s001',
    observedAt: null,
    ingestedAt: '2026-12-07T10:00:00.000Z',
    ingestionRunId: 'run-1',
  };

  it('RED-FIRST: importFileName / importBatchRef land in source_metadata (existing jsonb), re-sanitized', async () => {
    const recorder = jest.fn(async () => ({ status: 'recorded' as const, role: 'originating' as const, id: 'x' }));
    await recordPiIngestionContribution(
      { ...base, importFile: { fileName: 'a/b/\u202Eleads.csv', batchRef: REF } } as Parameters<typeof recordPiIngestionContribution>[0],
      recorder as never,
    );
    const meta = (recorder.mock.calls[0] as unknown as [{ sourceMetadata: Record<string, unknown> }])[0].sourceMetadata;
    expect(meta.importFileName).toBe('leads.csv');
    expect(meta.importBatchRef).toBe(REF);
  });

  it('CONTROL: without it, source_metadata is exactly as before', async () => {
    const recorder = jest.fn(async () => ({ status: 'recorded' as const, role: 'originating' as const, id: 'x' }));
    await recordPiIngestionContribution(base, recorder as never);
    const meta = (recorder.mock.calls[0] as unknown as [{ sourceMetadata: Record<string, unknown> }])[0].sourceMetadata;
    expect(Object.keys(meta).sort()).toEqual(['adapterSource', 'observedAtBasis', 'prospectMatchedBy']);
  });
});
