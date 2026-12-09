/**
 * CSV GA G1 item (5): a refusal must not carry raw PostgREST / database error text in its body. The gates' internal
 * reasons keep the thrown message (`flag_evaluation_failed:feature_flag_read_failed:<db text>`) for the logs; the
 * RESPONSE carries only the stable code (`flag_evaluation_failed`, `ingestion:flag_evaluation_failed`, ...), and the
 * detail goes to the server log (logger.warn 'lead_ingestion_gate_detail_withheld').
 *
 * REAL: every import route (csv, manual, crm, mapping-proposal, mapping-approval, import-history), the reusable guard,
 * prospectImportGate + entitlement + featureFlagService, and the REAL orchestrator ingestLeadBatch (its batch gate).
 * DOUBLED: the database (in-memory; one table answers with a DB error carrying a DISTINCTIVE string), membership,
 * the capability check, telemetry, the AI proposer, the mapping-profile store, rate limiter, idempotency wrapper.
 *
 * Each case first proves the scenario EXISTS: the injected error really reached the gate (the gate's own internal
 * reason contains the distinctive string) - so "absent from the body" cannot pass because nothing failed.
 */
import { CsvGaFakeDb } from '../helpers/csvGaFakeDb';

const db = new CsvGaFakeDb();
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => db.table(t),
  ownedDbRpc: async () => ({ data: null, error: { message: 'rpc n/a' }, status: 500 }),
}));
jest.mock('../../db/supabaseClient', () => ({
  supabase: { from: (t: string) => db.table(t), rpc: async () => ({ data: null, error: { message: 'rpc n/a' }, status: 500 }) },
}));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: async () => ({ userId: 'u-admin' }) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: async () => ({ ok: true, principal: { userId: 'u-admin' } }) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: () => undefined }));
jest.mock('../../middleware/withIdempotency', () => ({ withIdempotency: (h: unknown) => h }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../../lib/auth/rateLimit', () => ({ checkRateLimit: async () => ({ allowed: true, resetAt: 0 }) }));
jest.mock('../../services/leadMapping/gatewayProposer', () => ({ createGatewayMappingProposer: () => async () => ({ proposals: [] }) }));
jest.mock('../../services/leadMapping/mappingProfileStore', () => ({
  loadProfileContext: async () => ({}),
  saveProfileVersion: async () => ({ profileId: 'p', version: 1 }),
  MappingProfileStoreError: class extends Error {},
}));

import csvRoute from '../../../pages/api/lead-ingestion/csv';
import manualRoute from '../../../pages/api/lead-ingestion/manual';
import crmRoute from '../../../pages/api/lead-ingestion/crm';
import proposalRoute from '../../../pages/api/lead-ingestion/mapping-proposal';
import approvalRoute from '../../../pages/api/lead-ingestion/mapping-approval';
import historyRoute from '../../../pages/api/lead-ingestion/import-history';
import { resolveProspectImportGate } from '../../services/leadIngestion/prospectImportGate';
import { logger } from '../../services/logger';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG = '00000000-0000-4000-8000-0000000000d1';
const PLAN = '00000000-0000-4000-8000-0000000000d9';
// No quote characters: JSON.stringify would escape them, and a body check on the escaped text would pass vacuously.
const SECRET = 'ZZQ7_RAW_PG relation ff_secret_idx on host db-internal-7';
type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
type H = (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>;

const ROUTES: Record<string, { handler: H; method: string; body?: Record<string, unknown>; skipsSchema?: boolean }> = {
  'csv POST': { handler: csvRoute as unknown as H, method: 'POST', body: { records: [{ email: 'dana@example.test', fullName: 'Dana Test' }] } },
  'manual POST': { handler: manualRoute as unknown as H, method: 'POST', body: { records: [{ email: 'dana@example.test', fullName: 'Dana Test' }] } },
  'crm POST': { handler: crmRoute as unknown as H, method: 'POST', body: { records: [{ email: 'dana@example.test', fullName: 'Dana Test', externalId: 'crm-1' }] } },
  'mapping-proposal POST': { handler: proposalRoute as unknown as H, method: 'POST', body: {} },
  'mapping-approval POST': { handler: approvalRoute as unknown as H, method: 'POST', body: {} },
  'import-history GET': { handler: historyRoute as unknown as H, method: 'GET' },
};

const call = async (route: string) => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const spec = ROUTES[route];
  const req = { method: spec.method, query: { company_id: ORG }, headers: {}, body: spec.body, url: '/api/lead-ingestion/x' } as unknown as NextApiRequest;
  await spec.handler(req, r as Res);
  return r as Res;
};

/** feature_flags reads for `failKey` (and, when set, only from the Nth feature_flags call on) answer a DB error. */
let failKey: string | null = null;
let failFromCall = 1;
let ffCalls = 0;
let spy: jest.SpyInstance | null = null;
function injectDbError(key: string, fromCall = 1) {
  failKey = key; failFromCall = fromCall; ffCalls = 0;
  const original = CsvGaFakeDb.prototype.table.bind(db);
  spy = jest.spyOn(db, 'table').mockImplementation((name: string) => {
    const b = original(name) as Record<string, any>;
    if (name !== 'feature_flags') return b;
    const n = ++ffCalls;
    let key: unknown;
    const eq = b.eq, then = b.then, maybeSingle = b.maybeSingle;
    const fails = () => n >= failFromCall && key === failKey;
    const answer = { data: null, error: { message: SECRET, code: 'XX000' }, status: 500 };
    b.eq = (c: string, v: unknown) => { if (c === 'flag_key') key = v; eq(c, v); return b; };
    b.maybeSingle = async () => (fails() ? answer : maybeSingle());
    b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      (fails() ? Promise.resolve(answer).then(res, rej) : then(res, rej));
    return b;
  });
}

const ENV = ['ENABLE_LEAD_INGESTION', 'PI_LDB_SCHEMA_READY', 'PROSPECT_IMPORT_AVAILABILITY', 'PROSPECT_IMPORT_DEFAULT_ENTITLEMENT'];
let saved: Record<string, string | undefined> = {};
let warn: jest.SpyInstance;
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.ENABLE_LEAD_INGESTION = 'true';
  process.env.PI_LDB_SCHEMA_READY = 'true';
  process.env.PROSPECT_IMPORT_AVAILABILITY = 'general';
  delete process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT;
  db.tables = {
    feature_flags: [],
    pricing_plans: [{ id: PLAN, plan_key: 'growth' }],
    plan_limits: [{ plan_id: PLAN, resource_key: 'prospect_import', limit_value: 1 }],
    organization_plan_assignments: [{ organization_id: ORG, plan_id: PLAN }],
    organization_plan_overrides: [],
  };
  db.failTable = null; db.blankTable = null; db.reads = []; db.writes = [];
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  spy?.mockRestore(); spy = null; failKey = null;
  warn.mockRestore();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const loggedSecret = () => warn.mock.calls.some((c) => JSON.stringify(c).includes(SECRET));

describe.each(Object.keys(ROUTES).map((r) => [r]))('%s - a DB error never reaches the refusal body', (route) => {
  it.each([
    ['prospect_import read fails', 'prospect_import', 'flag_evaluation_failed'],
    ['lead_ingestion read fails', 'lead_ingestion', 'ingestion:flag_evaluation_failed'],
  ])('%s -> refused, stable code in the body, detail only in the log', async (_l, key, code) => {
    injectDbError(key);
    // The scenario exists: the injected DB error really reaches the gate, whose INTERNAL reason carries it.
    const internal = await resolveProspectImportGate(ORG);
    expect(internal.allowed).toBe(false);
    expect(internal.reason).toContain(SECRET);
    expect(internal.reason.startsWith(`${code}:`)).toBe(true);
    warn.mockClear();

    const res = await call(route);
    expect([404, 503]).toContain(res._status);
    expect(JSON.stringify(res._json)).not.toContain(SECRET);
    expect(JSON.stringify(res._json)).not.toContain('ZZQ7');
    // the code itself is still there (split routes strip `ingestion:` into LEAD_INGESTION_DISABLED's reason)
    if (res._json.reason !== undefined) {
      expect([code, code.replace(/^ingestion:/, '')]).toContain(res._json.reason);
    }
    expect(loggedSecret()).toBe(true);
  });
});

describe.each([['csv POST'], ['manual POST'], ['crm POST']])('%s - batch-time gate failure', (route) => {
  it('a DB error at the ORCHESTRATOR batch gate stays out of the per-record outcomes, and is logged', async () => {
    // reads 1-2 = the route's own gate (lead_ingestion, prospect_import) succeed; read 3 (batch gate) fails.
    injectDbError('lead_ingestion', 3);
    const res = await call(route);
    // The scenario exists: the route admitted the batch, and the batch gate refused every record.
    expect(res._status).toBe(200);
    expect(ffCalls).toBeGreaterThanOrEqual(3);
    const outcomes = (res._json.outcomes as Array<{ rejection?: string; error?: string }>) ?? [];
    expect(outcomes.length).toBeGreaterThan(0);
    expect(outcomes.every((o) => o.rejection === 'ingestion_disabled')).toBe(true);
    expect(JSON.stringify(res._json)).not.toContain(SECRET);
    expect(outcomes[0].error).toContain('route_gate:ingestion:flag_evaluation_failed');
    expect(loggedSecret()).toBe(true);
  });
});

describe('toPublicGateReason - the mapping itself', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { toPublicGateReason } = require('../../services/leadIngestion/publicGateReason');
  it.each([
    [`flag_evaluation_failed:feature_flag_read_failed:${SECRET}`, 'flag_evaluation_failed'],
    [`ingestion:flag_evaluation_failed:feature_flag_read_failed:${SECRET}`, 'ingestion:flag_evaluation_failed'],
    [`route_gate:ingestion:flag_evaluation_failed:${SECRET}`, 'route_gate:ingestion:flag_evaluation_failed'],
    [`route_gate:evaluation_failed:${SECRET}`, 'route_gate:evaluation_failed'],
    ['flag_evaluation_failed:malformed_answer', 'flag_evaluation_failed'],
  ])('%s -> %s, detail logged', (reason, expected) => {
    expect(toPublicGateReason(reason)).toBe(expected);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['tenant_restricted:flag_disabled'], ['not_entitled:plan_excluded:growth'], ['entitlement_unavailable:overrides_unreadable'],
    ['ingestion:tenant_flag:no_flag_row'], ['schema_not_ready'], ['flag_evaluation_failed'], ['platform:off'],
  ])('%s is unchanged and nothing is logged', (reason) => {
    expect(toPublicGateReason(reason)).toBe(reason);
    expect(warn).not.toHaveBeenCalled();
  });
});
