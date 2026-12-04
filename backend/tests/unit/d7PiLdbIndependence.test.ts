/**
 * D-7 decouple (owner decision 2026-12-03): /manual and /crm stop requiring PI_LDB_SCHEMA_READY. The routes must then
 * be correct whatever the switch says and whatever schema an environment has, so their whole write path - including
 * G-2's suppression step, identity, accounts, the prospect, provenance, duplicate parking and the lead_intelligence
 * projection - must never reach an object that ONLY the PI-LDB migrations 20270211000000..07 create unless that
 * write is gated by the switch. (Production: those migrations were applied on 2026-11-21; the switch is not on. Any
 * environment without them - a fresh or rebuilt database - must still work.)
 *
 * A TRIPWIRE DATABASE: `backend/db/writeOwner` (the single DB seam this path uses: ownedDbTable / ownedDbRpc) is
 * replaced by a permissive fake that answers every query successfully and RECORDS every table, selected column,
 * filter column, written key and rpc name. Any PI-LDB-only name is a violation. The raw Supabase client throws if
 * anything bypasses the seam.
 *
 * Every assertion that nothing PI-LDB-only was touched is preceded by an assertion that the path really went deep
 * (it reached contact_governance_records, source_records, source_assertions, canonical_leads and lead_intelligence),
 * and there is a FAILING CONTROL: with PI_LDB_SCHEMA_READY=true the repository does write the PI-LDB columns, and the
 * tripwire must see them.
 */
export {};

const PI_LDB_ONLY = [
  // 20270211000000
  'source_mapping_profiles', 'source_mapping_profile_entries',
  // 20270211000001 (source_assertions columns)
  'source_field', 'mapping_profile_id', 'mapping_method', 'validation_state', 'approved_by', 'approved_at',
  'platform_mapping_profile_id', 'platform_mapping_profile_scope',
  // 20270211000003 / 0005 (lead_intelligence columns) + the 0005 trigger function
  'display', 'origin_category', 'origin_observed_at', 'lead_intelligence_origin_evidence',
] as const;

interface Touch { kind: 'table' | 'select' | 'filter' | 'write' | 'rpc' | 'order'; table: string; name: string }

const tripwire = { touches: [] as Touch[], nextId: 1 };

/** Canned rows: the two tenant flags ON, nothing else pre-existing. */
const cannedRows = (table: string, filters: Record<string, unknown>): Array<Record<string, unknown>> => {
  if (table === 'feature_flags') {
    return [{
      id: `ff-${String(filters.flag_key)}`, organization_id: filters.organization_id, flag_key: filters.flag_key,
      enabled: true, rollout_cohort: null, rollout_percent: null, metadata: {},
    }];
  }
  return [];
};

const columnsOf = (cols: unknown): string[] =>
  (typeof cols === 'string' ? cols.split(',').map((c) => c.trim().split(/[\s:(]/)[0]).filter(Boolean) : []);

jest.mock('../../db/writeOwner', () => {
  const builder = (table: string) => {
    tripwire.touches.push({ kind: 'table', table, name: table });
    const st = { op: 'select' as string, payload: null as unknown, filters: {} as Record<string, unknown> };
    const writeKeys = (p: unknown) => {
      for (const row of (Array.isArray(p) ? p : [p])) {
        for (const k of Object.keys((row ?? {}) as object)) tripwire.touches.push({ kind: 'write', table, name: k });
      }
    };
    const result = (single: boolean) => {
      if (st.op === 'insert' || st.op === 'upsert' || st.op === 'update') {
        const rows = (Array.isArray(st.payload) ? st.payload : [st.payload]).map((r) => ({ id: `${table}-${tripwire.nextId++}`, ...(r as object) }));
        return { data: single ? rows[0] : rows, error: null, status: 201 };
      }
      if (st.op === 'delete') return { data: single ? null : [], error: null, status: 200 };
      const rows = cannedRows(table, st.filters);
      return { data: single ? (rows[0] ?? null) : rows, error: null, status: 200, count: rows.length };
    };
    const api: Record<string, unknown> = {};
    const chain = (fn: (...a: unknown[]) => void) => (...a: unknown[]) => { fn(...a); return proxy; };
    Object.assign(api, {
      select: chain((cols: unknown) => { for (const c of columnsOf(cols)) tripwire.touches.push({ kind: 'select', table, name: c }); }),
      insert: chain((p: unknown) => { st.op = 'insert'; st.payload = p; writeKeys(p); }),
      upsert: chain((p: unknown) => { st.op = 'upsert'; st.payload = p; writeKeys(p); }),
      update: chain((p: unknown) => { st.op = 'update'; st.payload = p; writeKeys(p); }),
      delete: chain(() => { st.op = 'delete'; }),
      order: chain((c: unknown) => { tripwire.touches.push({ kind: 'order', table, name: String(c) }); }),
      single: () => Promise.resolve(result(true)),
      maybeSingle: () => Promise.resolve(result(true)),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result(false)).then(res, rej),
    });
    // Every filter-like method records its column and keeps chaining; unknown methods chain too.
    const proxy: Record<string, unknown> = new Proxy(api, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return (...a: unknown[]) => {
          if (typeof a[0] === 'string') {
            tripwire.touches.push({ kind: 'filter', table, name: a[0] });
            if (prop === 'eq' || prop === 'is') st.filters[a[0]] = a[1];
          }
          return proxy;
        };
      },
    });
    return proxy;
  };
  return {
    ownedDbTable: (table: string) => builder(table),
    ownedDbRpc: (fn: string, args: Record<string, unknown>) => {
      tripwire.touches.push({ kind: 'rpc', table: '(rpc)', name: fn });
      for (const k of Object.keys(args ?? {})) tripwire.touches.push({ kind: 'write', table: `(rpc ${fn})`, name: k });
      return Promise.resolve({ data: null, error: null, status: 200 });
    },
  };
});

// Nothing on this path may bypass the seam: the raw client throws on first use.
jest.mock('../../db/supabaseClient', () => {
  const boom = () => { throw new Error('d7PiLdbIndependence: the raw Supabase client was used, bypassing backend/db/writeOwner'); };
  return { supabase: new Proxy({}, { get: () => boom }) };
});
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: () => undefined }));

const ORG = '00000000-0000-4000-8000-0000000000aa';
const savedEnv = { ingestion: process.env.ENABLE_LEAD_INGESTION, schema: process.env.PI_LDB_SCHEMA_READY };

const ROW = {
  fullName: 'Dana Example', firstName: 'Dana', lastName: 'Example', email: 'dana@example.com', phone: '+15550100000',
  jobTitle: 'Head of Ops', department: 'Operations', countryCode: 'GB', city: 'Leeds',
  companyName: 'Example Ltd', companyDomain: 'example.com', industry: 'Software', employeeCount: '120',
  description: 'Makes examples.', technologies: ['postgres'], optOut: 'yes',
};

const piLdbTouches = () => tripwire.touches.filter((t) => (PI_LDB_ONLY as readonly string[]).includes(t.name));
const tablesTouched = () => new Set(tripwire.touches.filter((t) => t.kind === 'table').map((t) => t.table));

function loadOrchestrator() {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  (require('../../services/leadIngestion') as typeof import('../../services/leadIngestion')).registerBuiltInLeadSources();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../services/leadIngestion/orchestrator') as typeof import('../../services/leadIngestion/orchestrator');
}

beforeEach(() => {
  tripwire.touches = [];
  tripwire.nextId = 1;
  process.env.ENABLE_LEAD_INGESTION = 'true';
  delete process.env.PI_LDB_SCHEMA_READY;
});
afterAll(() => {
  if (savedEnv.ingestion === undefined) delete process.env.ENABLE_LEAD_INGESTION; else process.env.ENABLE_LEAD_INGESTION = savedEnv.ingestion;
  if (savedEnv.schema === undefined) delete process.env.PI_LDB_SCHEMA_READY; else process.env.PI_LDB_SCHEMA_READY = savedEnv.schema;
});

const DEEP_TABLES = ['contact_governance_records', 'source_records', 'source_assertions', 'canonical_leads', 'lead_intelligence'];

describe.each([
  ['manual', { referenceId: 'OP-1', ...ROW }],
  ['crm', { externalId: 'CRM-1', ...ROW }],
])('the %s ingestion path touches no PI-LDB-only object (PI_LDB_SCHEMA_READY unset)', (source, rec) => {
  it('goes the whole way (suppression, identity, provenance, prospect, lead_intelligence) and names no PI-LDB-only table, column or function', async () => {
    const orch = loadOrchestrator();
    const r = await orch.ingestLeadBatch({ organizationId: ORG, source, records: [rec] });
    // scenario exists: the path really went deep
    for (const t of DEEP_TABLES) expect([...tablesTouched()]).toContain(t);
    expect(tripwire.touches.some((t) => t.kind === 'write' && t.table === 'lead_intelligence')).toBe(true);
    expect(r.outcomes[0].suppressionsRecorded).toBeGreaterThan(0);
    // the claim
    expect(piLdbTouches()).toEqual([]);
    // Evidence export (opt-in): every distinct table / column / rpc this path touched.
    if (process.env.D7_TRIPWIRE_DUMP) {
      const distinct = [...new Set(tripwire.touches.map((t) => `${t.table}\t${t.kind}\t${t.name}`))].sort();
      require('fs').writeFileSync(`${process.env.D7_TRIPWIRE_DUMP}.${source}.tsv`, distinct.join('\n') + '\n');
    }
  });

  it('FAILING CONTROL: with PI_LDB_SCHEMA_READY=true the repository DOES write the PI-LDB columns, and the tripwire sees them', async () => {
    process.env.PI_LDB_SCHEMA_READY = 'true';
    const orch = loadOrchestrator();
    await orch.ingestLeadBatch({ organizationId: ORG, source, records: [rec] });
    expect(piLdbTouches().map((t) => `${t.table}.${t.name}`)).toContain('lead_intelligence.display');
  });
});

describe('the /manual and /crm ROUTES admit with PI_LDB_SCHEMA_READY unset and still touch nothing PI-LDB-only', () => {
  type Res = { _status: number; _json: Record<string, unknown>; status: (c: number) => Res; json: (b: Record<string, unknown>) => Res; setHeader: () => Res };
  const call = async (route: 'manual' | 'crm', rec: Record<string, unknown>) => {
    jest.resetModules();
    jest.doMock('../../services/userContextService', () => ({ enforceCompanyAccess: async () => ({ userId: 'u-1' }) }));
    jest.doMock('../../security/requireCapability', () => ({ requireCapability: async () => ({ ok: true, principal: { userId: 'u-1' } }) }));
    jest.doMock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const handler = require(`../../../pages/api/lead-ingestion/${route}`).default as (q: unknown, s: unknown) => Promise<void>;
    const res: Res = { _status: 0, _json: {}, status(c) { this._status = c; return this; }, json(b) { this._json = b; return this; }, setHeader() { return this; } };
    await handler({ method: 'POST', query: { company_id: ORG }, body: { records: [rec] }, url: `/api/lead-ingestion/${route}` }, res);
    return res;
  };

  it.each([
    ['manual' as const, { referenceId: 'OP-1', ...ROW }],
    ['crm' as const, { externalId: 'CRM-1', ...ROW }],
  ])('%s: 200, ingested through to lead_intelligence, no PI-LDB-only name touched', async (route, rec) => {
    expect(process.env.PI_LDB_SCHEMA_READY).toBeUndefined();                         // scenario: the switch is unset
    const res = await call(route, rec);
    expect(res._status).toBe(200);
    expect([...tablesTouched()]).toEqual(expect.arrayContaining(['feature_flags', ...DEEP_TABLES]));
    expect(piLdbTouches()).toEqual([]);
  });
});
