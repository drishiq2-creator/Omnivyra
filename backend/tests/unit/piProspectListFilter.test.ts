/**
 * Gap (c), CT 2026-12-04: the Sales Navigator run monitor links to its Prospect Intelligence records. /prospects had
 * no source or run filter, so the smallest READ-ONLY filter is added to the EXISTING list query (listProspects) and
 * route (GET /api/prospects), never a new page:
 *   source  canonical_leads.source = <source>                                  (the prospect's recorded source)
 *   run     the persons whose source_records.ingestion_run_id = <run> in THIS company -> their canonical_leads
 *           (the run id lives on the evidence rows, not on canonical_leads)
 * Both stay inside the tenant boundary (company_id / organization_id). No filter -> exactly the old list.
 */
type Row = Record<string, unknown>;
const db = { tables: {} as Record<string, Row[]>, reads: [] as string[] };

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const eqs: Array<[string, unknown]> = [];
    const ins: Array<[string, unknown[]]> = [];
    const run = async () => {
      db.reads.push(table);
      const matched = (db.tables[table] ?? []).filter((r) => eqs.every(([c, v]) => r[c] === v) && ins.every(([c, vs]) => vs.includes(r[c] as never)));
      return { data: matched, error: null };
    };
    const api: Record<string, unknown> = {
      select: () => api, eq: (c: string, v: unknown) => { eqs.push([c, v]); return api; },
      in: (c: string, v: unknown[]) => { ins.push([c, v]); return api; },
      order: () => api, range: () => api, limit: () => api,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
    };
    return api;
  },
}));
const mockTenant = { allow: true };
jest.mock('../../security/TenantGuard', () => ({
  requireTenantAccess: async (_q: unknown, res: any) => { if (!mockTenant.allow) { res.status(403).json({ error: 'NO' }); return null; } return { userId: 'u' }; },
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

// eslint-disable-next-line import/first
import { listProspects } from '../../apiHandlers/prospects/prospectIntelligenceRead';
// eslint-disable-next-line import/first, @typescript-eslint/no-var-requires
const route = require('../../../pages/api/prospects/index').default;

const ORG = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';
const RUN = '0b6f2c3e-1d2a-4c5b-8e9f-0a1b2c3d4e5f';
const SN = 'linkedin_sales_navigator';
const lead = (id: string, org: string, person: string, source: string) =>
  ({ id, company_id: org, unified_person_id: person, source, external_lead_key: `k-${id}`, created_at: '2026-12-04T00:00:00Z', qualification_score: null });
const evidence = (org: string, person: string, run: string | null, provider = SN) =>
  ({ organization_id: org, person_id: person, ingestion_run_id: run, provider });

beforeEach(() => {
  db.reads = [];
  db.tables = {
    canonical_leads: [lead('l1', ORG, 'p1', SN), lead('l2', ORG, 'p2', SN), lead('l3', ORG, 'p3', 'csv_import'), lead('l9', ORG_B, 'p1', SN)],
    source_records: [evidence(ORG, 'p1', RUN), evidence(ORG, 'p3', RUN, 'csv_import'), evidence(ORG, 'p2', 'another-run'), evidence(ORG_B, 'p2', RUN)]   // ORG_B's evidence of the run names p2, who HAS a lead in ORG,
  };
  mockTenant.allow = true;
});
const ids = (r: { rows: ReadonlyArray<{ prospectId: string }> }) => r.rows.map((x) => x.prospectId).sort();

describe('listProspects: the read-only source / run filter', () => {
  it('CONTROL: no filter -> the company\'s whole list (unchanged), never another company\'s', async () => {
    expect(ids(await listProspects({ organizationId: ORG }))).toEqual(['l1', 'l2', 'l3']);
    expect(db.reads).toEqual(['canonical_leads']);
  });
  it('source -> only that source\'s prospects in THIS company', async () => {
    expect(ids(await listProspects({ organizationId: ORG, source: SN }))).toEqual(['l1', 'l2']);
  });
  it('run -> the prospects whose evidence came from THAT run in THIS company (another company\'s evidence of the run is ignored)', async () => {
    expect(ids(await listProspects({ organizationId: ORG, runId: RUN }))).toEqual(['l1', 'l3']);
  });
  it('run + source together', async () => {
    expect(ids(await listProspects({ organizationId: ORG, runId: RUN, source: SN }))).toEqual(['l1']);
  });
  it('a run with no evidence in this company -> an empty list (and canonical_leads is not read)', async () => {
    const r = await listProspects({ organizationId: ORG, runId: '11111111-1d2a-4c5b-8e9f-0a1b2c3d4e5f' });
    expect(r.rows).toEqual([]);
    expect(db.reads).toEqual(['source_records']);
  });
  it('the result carries the filter it applied (so the page can say so)', async () => {
    expect((await listProspects({ organizationId: ORG, runId: RUN, source: SN })).filter).toEqual({ source: SN, runId: RUN });
    expect((await listProspects({ organizationId: ORG })).filter).toEqual({ source: null, runId: null });
  });
});

describe('G review Q4: the run filter never truncates silently', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { RUN_FILTER_MAX_PERSONS } = require('../../apiHandlers/prospects/prospectIntelligenceRead');
  const many = (n: number) => {
    db.tables.source_records = Array.from({ length: n }, (_, i) => evidence(ORG, `px${i}`, RUN));
    db.tables.canonical_leads = Array.from({ length: n }, (_, i) => lead(`lx${i}`, ORG, `px${i}`, SN));
  };
  it('MORE than the cap (1001 persons) -> truncated: true, and only the first 1000 persons are used', async () => {
    many(RUN_FILTER_MAX_PERSONS + 1);
    const r = await listProspects({ organizationId: ORG, runId: RUN, limit: 5000 });
    expect(r.truncated).toBe(true);
    expect(r.rows.length).toBe(RUN_FILTER_MAX_PERSONS);
  });
  it('CONTROL: exactly the cap (1000) -> truncated: false; no run filter -> false', async () => {
    many(RUN_FILTER_MAX_PERSONS);
    expect((await listProspects({ organizationId: ORG, runId: RUN })).truncated).toBe(false);
    expect((await listProspects({ organizationId: ORG })).truncated).toBe(false);
  });
});

describe('GET /api/prospects passes the filter through, validated', () => {
  const call = (query: Record<string, string>) => {
    const res: any = { _status: 0, _json: undefined, setHeader: () => res };
    res.status = (c: number) => { res._status = c; return res; };
    res.json = (b: unknown) => { res._json = b; return res; };
    return { req: { method: 'GET', query, headers: {} } as any, res };
  };
  it('source + run -> the filtered rows', async () => {
    const c = call({ companyId: ORG, source: SN, run: RUN });
    await route(c.req, c.res);
    expect(c.res._status).toBe(200);
    expect(c.res._json.rows.map((r: any) => r.prospectId)).toEqual(['l1']);
  });
  it.each([['source', 'Linkedin Sales Navigator'], ['source', 'x'.repeat(65)], ['run', 'not-a-uuid']])('an invalid %s (%p) -> 400, nothing read', async (k, v) => {
    const c = call({ companyId: ORG, [k]: v });
    await route(c.req, c.res);
    expect(c.res._status).toBe(400);
    expect(db.reads).toEqual([]);
  });
  it('the tenant guard still runs first (403, nothing read)', async () => {
    mockTenant.allow = false;
    const c = call({ companyId: ORG, run: RUN });
    await route(c.req, c.res);
    expect(c.res._status).toBe(403);
    expect(db.reads).toEqual([]);
  });
});
