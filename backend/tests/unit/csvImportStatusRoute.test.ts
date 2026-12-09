/**
 * GET /api/lead-ingestion/csv?company_id=<uuid> - the prospect-import AVAILABILITY STATUS the wizard reads before it
 * offers an import, and the CSV route's per-chunk telemetry dedup key.
 *
 * Contract (the client agent consumes exactly this):
 *   200 { allowed, reason, message }   message = prospectImportClosedMessage(reason) when closed, null when open
 *   503 { code: 'IMPORT_STATUS_UNAVAILABLE' }  a flag could not be READ (PL-165)
 *   404 LEAD_INGESTION_DISABLED                 ENABLE_LEAD_INGESTION off, exactly as POST
 * Same membership + PROSPECT_INGEST checks as POST; writes nothing.
 *
 * REAL: the route, resolveProspectImportGate / resolveProspectImportAvailability, resolveLeadIngestionGate, both flag
 * readers. DOUBLED: membership, capability, telemetry, the ingestion write (ingestLeadBatch) and the database read.
 */
type DbAnswer = { data: unknown; error: { message: string } | null };
let dbAnswer: DbAnswer = { data: null, error: null };
const dbOps: string[] = [];

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const chain: Record<string, unknown> = {
      select: () => { dbOps.push(`select:${table}`); return chain; },
      eq: () => chain,
      maybeSingle: async () => dbAnswer,
    };
    return chain;
  },
}));

const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const trackEvent = jest.fn();
const ingestLeadBatch = jest.fn();
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: (...a: unknown[]) => enforceCompanyAccess(...a) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => requireCapability(...a) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: (...a: unknown[]) => trackEvent(...a) }));
jest.mock('../../services/leadIngestion/orchestrator', () => ({
  ...jest.requireActual('../../services/leadIngestion/orchestrator'),
  ingestLeadBatch: (...a: unknown[]) => ingestLeadBatch(...a),
}));
jest.mock('../../services/leadIngestion', () => ({ registerBuiltInLeadSources: () => undefined }));
// CSV GA §14: the POST is wrapped in withIdempotency (replay is proven in csvImportIdempotency.test.ts); this suite
// tests the handler, so the wrapper is a pass-through here - the repository's convention for wrapped routes.
jest.mock('../../middleware/withIdempotency', () => ({ withIdempotency: (h: unknown) => h }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/lead-ingestion/csv';
import { PROSPECT_INGEST } from '../../../shared/contracts/security';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const ENABLED_ROW: DbAnswer = {
  data: { id: 'f', organization_id: ORG_A, flag_key: 'k', enabled: true, rollout_cohort: null, rollout_percent: null },
  error: null,
};
const READ_ERROR: DbAnswer = { data: null, error: { message: 'connection terminated' } };

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown>; _headers: Record<string, string> };
const call = async (over: Partial<NextApiRequest> = {}) => {
  const r: Partial<Res> = { _status: 0, _json: {}, _headers: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = ((k: string, v: string) => { (r as Res)._headers[k] = v; return r as Res; }) as unknown as Res['setHeader'];
  const req = { method: 'GET', query: { company_id: ORG_A }, url: '/api/lead-ingestion/csv', ...over } as unknown as NextApiRequest;
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(req, r as Res);
  return r as Res;
};

const saved = { ingestion: process.env.ENABLE_LEAD_INGESTION, schema: process.env.PI_LDB_SCHEMA_READY };
beforeEach(() => {
  jest.clearAllMocks();
  dbOps.length = 0;
  dbAnswer = ENABLED_ROW;
  process.env.ENABLE_LEAD_INGESTION = 'true';
  process.env.PI_LDB_SCHEMA_READY = 'true';
  enforceCompanyAccess.mockResolvedValue({ userId: 'u-1' });
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'u-1' } });
  ingestLeadBatch.mockResolvedValue({ source: 'csv', total: 1, succeeded: 1, failed: 0, projected: 1, notProjected: 0, outcomes: [] });
});
afterAll(() => {
  if (saved.ingestion === undefined) delete process.env.ENABLE_LEAD_INGESTION; else process.env.ENABLE_LEAD_INGESTION = saved.ingestion;
  if (saved.schema === undefined) delete process.env.PI_LDB_SCHEMA_READY; else process.env.PI_LDB_SCHEMA_READY = saved.schema;
});

const expectNothingWritten = () => {
  expect(ingestLeadBatch).not.toHaveBeenCalled();
  expect(trackEvent).not.toHaveBeenCalled();
  expect(dbOps.every((op) => op === 'select:feature_flags')).toBe(true);
};

describe('GET availability status', () => {
  it('open: 200 { allowed: true, reason, message: null }, checked for the verified company with PROSPECT_INGEST', async () => {
    const res = await call();
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ allowed: true, reason: 'tenant_flag:flag_enabled_full_rollout', message: null });
    expect(enforceCompanyAccess.mock.calls[0][0]).toMatchObject({ companyId: ORG_A });
    expect(requireCapability.mock.calls[0][2]).toMatchObject({ capability: PROSPECT_INGEST, organizationId: ORG_A });
    expect(dbOps).toEqual(['select:feature_flags', 'select:feature_flags']); // lead_ingestion + prospect_import
    expectNothingWritten();
  });

  it('no flag rows: 200 { allowed: false, message: "not enabled" }', async () => {
    dbAnswer = { data: null, error: null };
    const res = await call();
    expect(res._status).toBe(200);
    expect(res._json).toEqual({ allowed: false, reason: 'ingestion:tenant_flag:no_flag_row', message: 'Prospect import is not enabled.' });
    expectNothingWritten();
  });

  it('schema not ready: 200 allowed:false with the "temporarily unavailable on this platform" message', async () => {
    process.env.PI_LDB_SCHEMA_READY = 'false';
    const res = await call();
    expect(res._status).toBe(200);
    expect(res._json.allowed).toBe(false);
    expect(res._json.reason).toBe('schema_not_ready');
    expect(String(res._json.message)).toMatch(/temporarily unavailable on this platform/);
  });

  it('a flag READ fails: 503 IMPORT_STATUS_UNAVAILABLE - unknown, never allowed:false "not enabled"', async () => {
    dbAnswer = READ_ERROR;
    const res = await call();
    expect(res._status).toBe(503);
    expect(res._json.code).toBe('IMPORT_STATUS_UNAVAILABLE');
    expect(res._json).not.toHaveProperty('allowed');
    expect(String(res._json.error)).not.toMatch(/not enabled/);
    expectNothingWritten();
  });

  it('CONTROL: the POST on the same read failure is UNCHANGED (fails closed, existing LEAD_INGESTION_DISABLED contract)', async () => {
    dbAnswer = READ_ERROR;
    const res = await call({ method: 'POST', body: { records: [{ email: 'dana@example.com' }] } });
    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'Lead ingestion is not enabled.', code: 'LEAD_INGESTION_DISABLED', reason: 'tenant_flag:no_flag_row' });
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('ENABLE_LEAD_INGESTION off: 404 LEAD_INGESTION_DISABLED, the same body as POST, before any membership lookup', async () => {
    process.env.ENABLE_LEAD_INGESTION = 'false';
    const res = await call();
    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'Lead ingestion is not enabled.', code: 'LEAD_INGESTION_DISABLED' });
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
    expect(dbOps).toEqual([]);
  });

  it('a malformed company_id: 400, no membership lookup', async () => {
    const res = await call({ query: { company_id: 'nope' } as never });
    expect(res._status).toBe(400);
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
  });

  it('not a member: refused by membership, the flags are never read', async () => {
    enforceCompanyAccess.mockResolvedValue(null);
    await call();
    expect(enforceCompanyAccess).toHaveBeenCalledTimes(1); // scenario: GET reached the membership check
    expect(requireCapability).not.toHaveBeenCalled();
    expect(dbOps).toEqual([]);
  });

  it('missing capability: refused by requireCapability, the flags are never read', async () => {
    requireCapability.mockResolvedValue({ ok: false, sent: true });
    await call();
    expect(requireCapability).toHaveBeenCalledTimes(1); // scenario: GET reached the capability check
    expect(dbOps).toEqual([]);
  });

  it('any other method: 405, Allow "GET, POST"', async () => {
    const res = await call({ method: 'PUT' });
    expect(res._status).toBe(405);
    expect(res._headers.Allow).toBe('GET, POST');
  });
});

describe('telemetry: one event PER CHUNK of a run, a re-sent chunk counted once', () => {
  const post = (records: Array<Record<string, unknown>>, ingestionRunId: string | null = 'run-1') =>
    call({ method: 'POST', body: { records, ...(ingestionRunId ? { ingestionRunId } : {}) } });
  const keyOf = (i: number) => String(trackEvent.mock.calls[i][0].dedupKey);

  it('two chunks of ONE run get DIFFERENT dedup keys (the old run-id-only key collapsed them into one)', async () => {
    await post([{ email: 'a@example.com' }]);
    await post([{ email: 'b@example.com' }]);
    expect(trackEvent).toHaveBeenCalledTimes(2);
    expect(keyOf(0)).toMatch(/^lead\.ingestion_batch:run-1:[0-9a-f]{32}$/);
    expect(keyOf(1)).toMatch(/^lead\.ingestion_batch:run-1:[0-9a-f]{32}$/);
    expect(keyOf(0)).not.toBe(keyOf(1));
  });

  it('the SAME chunk re-sent (keys in a different order) gets the SAME key, so the store counts it once', async () => {
    await post([{ email: 'a@example.com', fullName: 'A' }]);
    await post([{ fullName: 'A', email: 'a@example.com' }]);
    expect(keyOf(0)).toBe(keyOf(1));
  });

  it('CONTROL: the same records under a different run id are a different key', async () => {
    await post([{ email: 'a@example.com' }], 'run-1');
    await post([{ email: 'a@example.com' }], 'run-2');
    expect(keyOf(0)).not.toBe(keyOf(1));
  });

  it('no record value reaches the key; no run id -> no dedup key (unchanged)', async () => {
    await post([{ email: 'secret@example.com' }]);
    expect(keyOf(0)).not.toMatch(/secret/);
    await post([{ email: 'a@example.com' }], null);
    expect(trackEvent.mock.calls[1][0].dedupKey).toBeNull();
  });
});
