/**
 * CSV import GA §14 (owner brief 2026-12-07, Agent B) - a retried confirmation/chunk NEVER creates a second batch, and
 * an import never executes for a caller that is not authenticated.
 *
 * REAL: the /api/lead-ingestion/csv route, the EXISTING withIdempotency middleware (api_idempotency_keys: caller
 * scoping, payload hash, in-flight lock, replay), the prospect-import gate and both flag readers.
 * DOUBLED: the database (in-memory PostgREST-like store), identity resolution (resolvePrincipal), membership,
 * the capability check, telemetry and the ingestion write (ingestLeadBatch).
 * "One batch" = ONE ingestLeadBatch execution and ONE `lead.ingestion_batch` event per (import, chunk).
 */
import { CsvGaFakeDb } from '../helpers/csvGaFakeDb';

const db = new CsvGaFakeDb();
let principalUserId: string | null = 'user-admin';

const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const trackEvent = jest.fn();
const ingestLeadBatch = jest.fn();

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => db.table(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => db.table(t) } }));
jest.mock('../../security/IdentityResolver', () => ({
  resolvePrincipal: async () => (principalUserId ? { ok: true, principal: { userId: principalUserId } } : { ok: false, reason: 'NO_SESSION' }),
}));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: (...a: unknown[]) => enforceCompanyAccess(...a) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => requireCapability(...a) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: (...a: unknown[]) => trackEvent(...a) }));
jest.mock('../../services/leadIngestion/orchestrator', () => ({
  ...jest.requireActual('../../services/leadIngestion/orchestrator'),
  ingestLeadBatch: (...a: unknown[]) => ingestLeadBatch(...a),
}));
jest.mock('../../services/leadIngestion', () => ({ registerBuiltInLeadSources: () => undefined }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/lead-ingestion/csv';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const CHUNK_1 = [{ email: 'dana@example.test' }, { email: 'eli@example.test' }];
const CHUNK_2 = [{ email: 'fay@example.test' }];
const OK = (n: number) => ({ source: 'csv', total: n, succeeded: n, failed: 0, projected: n, notProjected: 0, outcomes: [] });

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
const post = async (body: Record<string, unknown>, headers: Record<string, string> = {}) => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const req = { method: 'POST', query: { company_id: ORG }, headers: { ...headers }, body, url: '/api/lead-ingestion/csv' } as unknown as NextApiRequest;
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(req, r as Res);
  return r as Res;
};
const keys = () => db.rows('api_idempotency_keys');

const ENV = ['ENABLE_LEAD_INGESTION', 'PI_LDB_SCHEMA_READY', 'PROSPECT_IMPORT_AVAILABILITY'];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  jest.clearAllMocks();
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.ENABLE_LEAD_INGESTION = 'true';
  process.env.PI_LDB_SCHEMA_READY = 'true';
  delete process.env.PROSPECT_IMPORT_AVAILABILITY;
  db.tables = {
    feature_flags: [
      { id: 'f1', organization_id: ORG, flag_key: 'lead_ingestion', enabled: true, rollout_cohort: null, rollout_percent: null },
      { id: 'f2', organization_id: ORG, flag_key: 'prospect_import', enabled: true, rollout_cohort: null, rollout_percent: null },
    ],
  };
  db.failTable = null;
  db.blankTable = null;
  principalUserId = 'user-admin';
  enforceCompanyAccess.mockResolvedValue({ userId: 'user-admin' });
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'user-admin' } });
  ingestLeadBatch.mockImplementation(async (input: { records: unknown[] }) => OK(input.records.length));
});
afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('a re-sent chunk replays the first answer - one ingestion, one batch event', () => {
  it('same import (ingestionRunId) + same chunk sent twice -> ingested ONCE, telemetry ONCE, identical answer', async () => {
    const first = await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    const second = await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(first._status).toBe(200);
    expect(second._status).toBe(200);
    expect(second._json).toEqual(first._json);
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(keys()).toHaveLength(1);
    expect(keys()[0]).toMatchObject({ scope: 'lead-ingestion-csv', caller_id: 'user-admin', status: 'completed', response_status: 200 });
  });

  it('CONTROL: the NEXT chunk of the same import is a different unit of work -> it runs', async () => {
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    await post({ records: CHUNK_2, ingestionRunId: 'run-A' });
    expect(ingestLeadBatch).toHaveBeenCalledTimes(2);
    expect(trackEvent).toHaveBeenCalledTimes(2);
    // both under the SAME import id: one batch, two chunks
    expect(trackEvent.mock.calls.map((c) => c[0].entityId)).toEqual(['run-A', 'run-A']);
  });

  it('a client-supplied Idempotency-Key is honoured: the same key twice runs once', async () => {
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' }, { 'idempotency-key': 'run-A:attempt-1:chunk-0' });
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' }, { 'idempotency-key': 'run-A:attempt-1:chunk-0' });
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
    // CONTROL: an operator retry is a NEW attempt key -> it runs (still the same import id, so the same batch)
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' }, { 'idempotency-key': 'run-A:attempt-2:chunk-0' });
    expect(ingestLeadBatch).toHaveBeenCalledTimes(2);
  });

  it('the same key with a DIFFERENT payload is refused 409 IDEMPOTENCY_CONFLICT and ingests nothing', async () => {
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' }, { 'idempotency-key': 'k-1' });
    const res = await post({ records: CHUNK_2, ingestionRunId: 'run-A' }, { 'idempotency-key': 'k-1' });
    expect(res._status).toBe(409);
    expect(res._json.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
  });

  it('a duplicate arriving WHILE the first is still running gets 409 IDEMPOTENCY_IN_PROGRESS, never a second run', async () => {
    let release: () => void = () => undefined;
    ingestLeadBatch.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(OK(2)); }));
    const firstP = post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const dup = await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(dup._status).toBe(409);
    expect(dup._json.code).toBe('IDEMPOTENCY_IN_PROGRESS');
    release();
    expect((await firstP)._status).toBe(200);
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
  });

  it('keys are per caller: another user\'s identical chunk is not a replay of mine', async () => {
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    principalUserId = 'user-other';
    requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'user-other' } });
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(ingestLeadBatch).toHaveBeenCalledTimes(2);
  });

  it('UNCHANGED: a POST with no import id and no key has nothing to dedupe on and runs each time', async () => {
    await post({ records: CHUNK_1 });
    await post({ records: CHUNK_1 });
    expect(ingestLeadBatch).toHaveBeenCalledTimes(2);
    expect(keys()).toHaveLength(0);
  });
});

describe('invalid authentication never executes an import', () => {
  it('no authenticated principal -> 401 before anything runs: no ingestion, no telemetry, no reservation', async () => {
    principalUserId = null;
    const res = await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(res._status).toBe(401);
    expect(ingestLeadBatch).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
    expect(keys()).toHaveLength(0);
  });

  it('a capability refusal (403) is never cached: once the user is authorised the same chunk RUNS (not a stale 403)', async () => {
    requireCapability.mockImplementationOnce(async (_q: unknown, res: NextApiResponse) => {
      res.status(403).json({ error: 'Forbidden', code: 'CAPABILITY_NOT_HELD' });
      return { ok: false, sent: true };
    });
    const denied = await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(denied._status).toBe(403);
    expect(ingestLeadBatch).not.toHaveBeenCalled();
    const allowed = await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(allowed._status).toBe(200);
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
  });

  it('a CLOSED tenant gate reserves nothing, so the refusal is never replayed after the gate opens', async () => {
    db.tables.feature_flags[1].enabled = false;
    const closed = await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(closed._status).toBe(404);
    expect(closed._json.code).toBe('PROSPECT_IMPORT_DISABLED');
    expect(keys()).toHaveLength(0);
    db.tables.feature_flags[1].enabled = true;
    const open = await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(open._status).toBe(200);
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
  });

  it('GA mode: a SUSPENDED tenant is refused through the idempotent path as well (control: entitled tenant runs once)', async () => {
    process.env.PROSPECT_IMPORT_AVAILABILITY = 'general';
    db.tables.feature_flags[1].enabled = false;
    expect((await post({ records: CHUNK_1, ingestionRunId: 'run-A' }))._json).toMatchObject({ code: 'PROSPECT_IMPORT_DISABLED', reason: 'tenant_restricted:flag_disabled' });
    expect(ingestLeadBatch).not.toHaveBeenCalled();
    db.tables.feature_flags[1].enabled = true;
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    await post({ records: CHUNK_1, ingestionRunId: 'run-A' });
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
  });
});

describe('the GET availability status is never wrapped', () => {
  it('GET reserves no idempotency row and needs no key', async () => {
    const r: Partial<Res> = { _status: 0, _json: {} };
    r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
    r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
    r.setHeader = (() => r) as unknown as Res['setHeader'];
    const req = { method: 'GET', query: { company_id: ORG }, headers: {}, url: '/api/lead-ingestion/csv' } as unknown as NextApiRequest;
    await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(req, r as Res);
    expect((r as Res)._status).toBe(200);
    expect((r as Res)._json.allowed).toBe(true);
    expect(keys()).toHaveLength(0);
  });
});
