/**
 * CSV GA B-1 at ROUTE level (Agent B, integration): csv / manual / crm hand their own prospect-import gate to
 * ingestLeadBatch (`tenantGate`), so a GA-eligible company with NO per-company `lead_ingestion` row ingests end to
 * end, while suspended / unentitled / killed companies are refused - and PILOT mode refuses that company as today.
 *
 * REAL: the three routes, prospectImportGate + prospectImportEntitlement + featureFlagService, and the REAL
 * orchestrator ingestLeadBatch (its batch gate and resolveRouteTenantGate). DOUBLED: the database (in-memory),
 * membership, the capability check, telemetry, the idempotency wrapper. "Ingests" = the batch got PAST the
 * orchestrator's tenant gate: no outcome is `ingestion_disabled` and the pipeline reached the identity spine tables.
 */
import { CsvGaFakeDb } from '../helpers/csvGaFakeDb';

const db = new CsvGaFakeDb();
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => db.table(t),
  ownedDbRpc: async () => ({ data: null, error: { message: 'rpc not available in this test' }, status: 500 }),
}));
jest.mock('../../db/supabaseClient', () => ({
  supabase: { from: (t: string) => db.table(t), rpc: async () => ({ data: null, error: { message: 'rpc n/a' }, status: 500 }) },
}));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: async () => ({ userId: 'u-admin' }) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: async () => ({ ok: true, principal: { userId: 'u-admin' } }) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: () => undefined }));
jest.mock('../../middleware/withIdempotency', () => ({ withIdempotency: (h: unknown) => h }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import csvRoute from '../../../pages/api/lead-ingestion/csv';
import manualRoute from '../../../pages/api/lead-ingestion/manual';
import crmRoute from '../../../pages/api/lead-ingestion/crm';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG = '00000000-0000-4000-8000-0000000000c1';
const PLAN = '00000000-0000-4000-8000-0000000000c9';
type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
type H = (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>;
const ROUTES: Record<string, H> = { csv: csvRoute as unknown as H, manual: manualRoute as unknown as H, crm: crmRoute as unknown as H };

const post = async (route: string) => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const req = { method: 'POST', query: { company_id: ORG }, headers: {}, body: { records: [{ email: 'dana@example.test', fullName: 'Dana Test', ...(route === 'crm' ? { externalId: 'crm-1' } : {}) }] }, url: '/x' } as unknown as NextApiRequest;
  await ROUTES[route](req, r as Res);
  return r as Res;
};
const rejections = (res: Res) => ((res._json.outcomes as Array<{ rejection?: string }>) ?? []).map((o) => o.rejection ?? 'none');
const gateTables = new Set(['feature_flags', 'organization_plan_overrides', 'organization_plan_assignments', 'pricing_plans', 'plan_limits']);
const pastGate = () => db.reads.some((r) => !gateTables.has(r.table)) || db.writes.some((w) => !gateTables.has(w.table));

const ENV = ['ENABLE_LEAD_INGESTION', 'PI_LDB_SCHEMA_READY', 'PROSPECT_IMPORT_AVAILABILITY', 'PROSPECT_IMPORT_DEFAULT_ENTITLEMENT'];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.ENABLE_LEAD_INGESTION = 'true';
  process.env.PI_LDB_SCHEMA_READY = 'true';
  process.env.PROSPECT_IMPORT_AVAILABILITY = 'general';
  delete process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT;
  // A GA-eligible company: plan includes prospect import, and NO feature_flags row of its own (no lead_ingestion row).
  db.tables = {
    feature_flags: [],
    pricing_plans: [{ id: PLAN, plan_key: 'growth' }],
    plan_limits: [{ plan_id: PLAN, resource_key: 'prospect_import', limit_value: 1 }],
    organization_plan_assignments: [{ organization_id: ORG, plan_id: PLAN }],
    organization_plan_overrides: [],
  };
  db.failTable = null; db.blankTable = null; db.reads = []; db.writes = [];
});
afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe.each([['csv'], ['manual'], ['crm']])('%s POST - the route gate reaches the orchestrator', (route) => {
  it('GA-eligible company with NO lead_ingestion row: the batch passes the orchestrator gate and reaches the pipeline', async () => {
    const res = await post(route);
    expect(res._status).toBe(200);
    expect(rejections(res)).not.toContain('ingestion_disabled');
    expect(pastGate()).toBe(true);
  });

  it('CONTROL - PILOT mode (today): the same company is refused exactly as today, nothing reaches the pipeline', async () => {
    delete process.env.PROSPECT_IMPORT_AVAILABILITY;
    const res = await post(route);
    expect(res._status).toBe(404);
    expect(res._json.code).toBe('LEAD_INGESTION_DISABLED');
    expect(pastGate()).toBe(false);
  });

  it.each([
    ['suspended (explicit disabled prospect_import row)', () => { db.rows('feature_flags').push({ id: 's', organization_id: ORG, flag_key: 'prospect_import', enabled: false, rollout_cohort: null, rollout_percent: null }); }, 'tenant_restricted:flag_disabled'],
    ['unentitled (plan value 0)', () => { db.tables.plan_limits[0].limit_value = 0; }, 'not_entitled:plan_excluded:growth'],
  ])('%s -> refused 404, nothing reaches the pipeline', async (_l, arrange, reason) => {
    (arrange as () => void)();
    const res = await post(route);
    expect(res._status).toBe(404);
    expect(res._json).toMatchObject({ code: 'PROSPECT_IMPORT_DISABLED', reason });
    expect(pastGate()).toBe(false);
  });

  it('killed (ENABLE_LEAD_INGESTION off) -> 404 LEAD_INGESTION_DISABLED before anything', async () => {
    delete process.env.ENABLE_LEAD_INGESTION;
    const res = await post(route);
    expect(res._status).toBe(404);
    expect(res._json.code).toBe('LEAD_INGESTION_DISABLED');
    expect(pastGate()).toBe(false);
  });

  it('a suspension landing BETWEEN the route check and the batch still stops it (the orchestrator re-evaluates the route gate)', async () => {
    // G1 finding (1), CSV GA G1 2026-12-07: this company holds an ENABLED lead_ingestion row. Without it the
    // orchestrator's PRE-wiring check (resolveLeadIngestionGate: no lead_ingestion row = refused) would also refuse,
    // and this test passed before the tenantGate wiring for the wrong reason (G1 probe g1ProbeBatchGate). With the
    // row, the old check PASSES, so only the route-gate re-evaluation can refuse the batch. Red evidence: with
    // f6e893dfc's `tenantGate:` lines removed, the batch ingests (no ingestion_disabled).
    db.rows('feature_flags').push({ id: 'li', organization_id: ORG, flag_key: 'lead_ingestion', enabled: true, rollout_cohort: null, rollout_percent: null });
    let flagReads = 0;
    let suspended = false;
    const original = db.table.bind(db);
    const spy = jest.spyOn(db, 'table').mockImplementation((name: string) => {
      if (name === 'feature_flags' && ++flagReads === 3) {
        // reads 1-2 = the route's gate (lead_ingestion, prospect_import); the suspension lands before the batch gate
        db.rows('feature_flags').push({ id: 's', organization_id: ORG, flag_key: 'prospect_import', enabled: false, rollout_cohort: null, rollout_percent: null });
        suspended = true;
      }
      return original(name);
    });
    try {
      const res = await post(route);
      // The scenario exists: the route admitted the batch (200, so its own gate saw no suspension) and the
      // suspension really landed between the route's check and the batch.
      expect(res._status).toBe(200);
      expect(suspended).toBe(true);
      expect(rejections(res).length).toBeGreaterThan(0);
      expect(rejections(res).every((r) => r === 'ingestion_disabled')).toBe(true);
      expect(pastGate()).toBe(false);
    } finally { spy.mockRestore(); }
  });
});
