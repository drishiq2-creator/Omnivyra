/**
 * CSV import GA §15 (owner brief 2026-12-07, Agent B) - the MULTI-TENANT ACCEPTANCE MATRIX, route level.
 *
 * Synthetic fixtures (no real company id or name is used as an AUTHORITY anywhere; the labels are only labels):
 *   OMNIVYRA   - today's pilot tenant: explicit `lead_ingestion` + `prospect_import` rows enabled, no plan
 *   DRISHIQ    - no flag rows, no plan (the shape CT read in production on 2026-12-07)
 *   NEWCO      - a newly onboarded tenant: no flag rows, plan `growth` includes prospect_import (=1)
 *   UNENTITLED - plan `basic` excludes prospect_import (=0)
 *   SUSPENDED  - plan `growth` (entitled) + an explicit `prospect_import` row DISABLED by the Super Admin
 * Users in each: `<t>-admin` COMPANY_ADMIN; `<t>-auth` CONTENT_CREATOR + an org-scoped capability_assignments grant of
 * prospect.ingest; `<t>-unauth` CONTENT_CREATOR only. Plus `omnivyra-auth` is ALSO a CONTENT_CREATOR member of NEWCO,
 * holding its grant only for OMNIVYRA.
 *
 * REAL: every import route (csv POST + GET, manual, crm, mapping-proposal, mapping-approval) and the reusable guard,
 * prospectImportGate + prospectImportEntitlement + featureFlagService, the orchestrator's kill switch and tenant gate,
 * and the RBAC model: CapabilityService.resolveCapabilitiesForOrg over user_company_roles + capability_assignments with
 * the canonical ROLE_CAPABILITIES. DOUBLED: the database (in-memory, PostgREST-like), the session (an `x-test-user`
 * header stands for an authenticated principal; none = unauthenticated), the ingestion write, telemetry, the AI
 * proposer, the rate limiter, the mapping-profile store and the idempotency wrapper (proven in csvImportIdempotency).
 * The membership and capability doubles apply the SAME rules as the real ones, on the real tables' shapes.
 */
import { CsvGaFakeDb } from '../helpers/csvGaFakeDb';

const db = new CsvGaFakeDb();
const ingestLeadBatch = jest.fn();
const trackEvent = jest.fn();
const loadProfileContext = jest.fn();
const listCsvImportHistory = jest.fn();
const getCsvBatchRecords = jest.fn();

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => db.table(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => db.table(t) } }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: (...a: unknown[]) => trackEvent(...a) }));
jest.mock('../../services/leadIngestion/orchestrator', () => ({
  ...jest.requireActual('../../services/leadIngestion/orchestrator'),
  ingestLeadBatch: (...a: unknown[]) => ingestLeadBatch(...a),
}));
jest.mock('../../services/leadIngestion', () => ({ registerBuiltInLeadSources: () => undefined }));
jest.mock('../../middleware/withIdempotency', () => ({ withIdempotency: (h: unknown) => h }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../../lib/auth/rateLimit', () => ({ checkRateLimit: async () => ({ allowed: true, resetAt: 0 }) }));
jest.mock('../../services/leadIngestion/csvImportHistory', () => ({
  ...jest.requireActual('../../services/leadIngestion/csvImportHistory'),
  listCsvImportHistory: (...a: unknown[]) => listCsvImportHistory(...a),
  getCsvBatchRecords: (...a: unknown[]) => getCsvBatchRecords(...a),
}));
jest.mock('../../services/leadMapping/gatewayProposer', () => ({ createGatewayMappingProposer: () => async () => ({ proposals: [] }) }));
jest.mock('../../services/leadMapping/mappingProfileStore', () => ({
  loadProfileContext: (...a: unknown[]) => loadProfileContext(...a),
  saveProfileVersion: async () => ({ profileId: 'p', version: 1 }),
  MappingProfileStoreError: class extends Error {},
}));

// Membership: an ACTIVE user_company_roles row for (user, company) - the rule enforceCompanyAccess applies.
jest.mock('../../services/userContextService', () => ({
  enforceCompanyAccess: async ({ req, res, companyId }: { req: { headers: Record<string, string> }; res: { status: (n: number) => { json: (b: unknown) => void } }; companyId: string }) => {
    const userId = req.headers?.['x-test-user'];
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return null; }
    const member = db.rows('user_company_roles').some((r) => r.user_id === userId && r.company_id === companyId && r.status === 'active');
    if (!member) { res.status(403).json({ error: 'Access denied to company', code: 'NOT_A_MEMBER' }); return null; }
    return { userId };
  },
}));
// Capability: the REAL resolution (roles + org-scoped grants + hierarchy) for the bound organisation.
jest.mock('../../security/requireCapability', () => ({
  requireCapability: async (req: { headers: Record<string, string> }, res: { status: (n: number) => { json: (b: unknown) => void } }, o: { capability: string; organizationId?: string }) => {
    const userId = req.headers?.['x-test-user'];
    if (!userId) { res.status(401).json({ error: 'Unauthorized', code: 'NOT_AUTHENTICATED' }); return { ok: false, sent: true }; }
    const { resolveCapabilitiesForOrg } = jest.requireActual('../../security/CapabilityService');
    const caps: string[] = await resolveCapabilitiesForOrg(userId, o.organizationId);
    if (!caps.includes(o.capability)) { res.status(403).json({ error: 'Forbidden', code: 'CAPABILITY_NOT_HELD' }); return { ok: false, sent: true }; }
    return { ok: true, principal: { userId } };
  },
}));

import csvRoute from '../../../pages/api/lead-ingestion/csv';
import manualRoute from '../../../pages/api/lead-ingestion/manual';
import crmRoute from '../../../pages/api/lead-ingestion/crm';
import proposalRoute from '../../../pages/api/lead-ingestion/mapping-proposal';
import approvalRoute from '../../../pages/api/lead-ingestion/mapping-approval';
import historyRoute from '../../../pages/api/lead-ingestion/import-history';
import { requireProspectImportAccess } from '../../services/leadIngestion/prospectImportAccess';
import type { NextApiRequest, NextApiResponse } from 'next';

const T = {
  omnivyra: '00000000-0000-4000-8000-0000000000a1',
  drishiq: '00000000-0000-4000-8000-0000000000a2',
  newco: '00000000-0000-4000-8000-0000000000a3',
  unentitled: '00000000-0000-4000-8000-0000000000a4',
  suspended: '00000000-0000-4000-8000-0000000000a5',
} as const;
type Tenant = keyof typeof T;
const PLAN_GROWTH = '00000000-0000-4000-8000-0000000000b1';
const PLAN_BASIC = '00000000-0000-4000-8000-0000000000b2';

function seed() {
  const flag = (org: string, key: string, enabled: boolean) =>
    ({ id: `${org}-${key}`, organization_id: org, flag_key: key, enabled, rollout_cohort: null, rollout_percent: null });
  const roles: Array<Record<string, unknown>> = [];
  const grants: Array<Record<string, unknown>> = [];
  for (const [name, org] of Object.entries(T)) {
    roles.push({ user_id: `${name}-admin`, company_id: org, role: 'COMPANY_ADMIN', status: 'active' });
    roles.push({ user_id: `${name}-auth`, company_id: org, role: 'CONTENT_CREATOR', status: 'active' });
    roles.push({ user_id: `${name}-unauth`, company_id: org, role: 'CONTENT_CREATOR', status: 'active' });
    grants.push({ user_id: `${name}-auth`, capability: 'prospect.ingest', organization_id: org, expires_at: null, revoked_at: null });
  }
  roles.push({ user_id: 'omnivyra-auth', company_id: T.newco, role: 'CONTENT_CREATOR', status: 'active' });
  db.tables = {
    user_company_roles: roles,
    capability_assignments: grants,
    feature_flags: [flag(T.omnivyra, 'lead_ingestion', true), flag(T.omnivyra, 'prospect_import', true), flag(T.suspended, 'prospect_import', false)],
    pricing_plans: [{ id: PLAN_GROWTH, plan_key: 'growth' }, { id: PLAN_BASIC, plan_key: 'basic' }],
    plan_limits: [
      { plan_id: PLAN_GROWTH, resource_key: 'prospect_import', limit_value: 1 },
      { plan_id: PLAN_BASIC, resource_key: 'prospect_import', limit_value: 0 },
    ],
    organization_plan_assignments: [
      { organization_id: T.newco, plan_id: PLAN_GROWTH },
      { organization_id: T.unentitled, plan_id: PLAN_BASIC },
      { organization_id: T.suspended, plan_id: PLAN_GROWTH },
    ],
    organization_plan_overrides: [],
  };
}

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
type H = (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>;
const guardRoute: H = async (req, res) => {
  const ok = await requireProspectImportAccess(req, res, { reason: 'matrix: a new import route (history)', contract: 'folded' });
  if (ok) res.status(200).json({ ok: true, companyId: ok.companyId });
};
const ROUTES: Record<string, { handler: H; method: string; body: Record<string, unknown> | undefined }> = {
  'csv POST': { handler: csvRoute as unknown as H, method: 'POST', body: { records: [{ email: 'a@example.test' }] } },
  'manual POST': { handler: manualRoute as unknown as H, method: 'POST', body: { records: [{ email: 'a@example.test' }] } },
  'crm POST': { handler: crmRoute as unknown as H, method: 'POST', body: { records: [{ email: 'a@example.test' }] } },
  'mapping-proposal POST': { handler: proposalRoute as unknown as H, method: 'POST', body: {} },
  'mapping-approval POST': { handler: approvalRoute as unknown as H, method: 'POST', body: {} },
  'guard (history route)': { handler: guardRoute, method: 'GET', body: undefined },
  'import-history GET': { handler: historyRoute as unknown as H, method: 'GET', body: undefined },
};
const call = async (route: string, tenant: string, user: string | null, body?: Record<string, unknown>) => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const spec = ROUTES[route];
  const req = {
    method: spec.method, query: { company_id: tenant }, headers: user ? { 'x-test-user': user } : {},
    body: body ?? spec.body, url: `/api/lead-ingestion/x`,
  } as unknown as NextApiRequest;
  await spec.handler(req, r as Res);
  return r as Res;
};
const status = async (tenant: string, user: string | null) => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const req = { method: 'GET', query: { company_id: tenant }, headers: user ? { 'x-test-user': user } : {}, url: '/x' } as unknown as NextApiRequest;
  await (csvRoute as unknown as H)(req, r as Res);
  return r as Res;
};
/** Passed every access layer: the route went on to its own body handling (200, or a 400 for the probe body). */
const passed = (res: Res) => res._status === 200 || (res._status === 400 && res._json.code !== 'PROSPECT_IMPORT_DISABLED');

const ENV = ['ENABLE_LEAD_INGESTION', 'PI_LDB_SCHEMA_READY', 'PROSPECT_IMPORT_AVAILABILITY', 'PROSPECT_IMPORT_DEFAULT_ENTITLEMENT'];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  jest.clearAllMocks();
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.ENABLE_LEAD_INGESTION = 'true';
  process.env.PI_LDB_SCHEMA_READY = 'true';
  process.env.PROSPECT_IMPORT_AVAILABILITY = 'general';
  delete process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT;
  seed();
  db.failTable = null;
  db.blankTable = null;
  db.reads = [];
  db.writes = [];
  ingestLeadBatch.mockImplementation(async (i: { records: unknown[] }) => ({ source: 'x', total: i.records.length, succeeded: i.records.length, failed: 0, projected: 0, notProjected: 0, outcomes: [] }));
  loadProfileContext.mockResolvedValue({ profile: null, history: [] });
  listCsvImportHistory.mockResolvedValue({ entries: [], truncated: false, actorNamesUnavailable: false });
  getCsvBatchRecords.mockResolvedValue({ batchRef: 'x', sourceRecords: [], prospects: [], truncated: false });
});
afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const ROUTE_NAMES = Object.keys(ROUTES);

// ── The matrix: GENERAL availability, platform default entitlement = excluded (fail closed) ──────────────────────
const ALLOWED_TENANTS: Tenant[] = ['omnivyra', 'newco'];
const REFUSED_TENANTS: Array<[Tenant, string]> = [
  ['drishiq', 'not_entitled:no_plan_default_excluded'],
  ['unentitled', 'not_entitled:plan_excluded:basic'],
  ['suspended', 'tenant_restricted:flag_disabled'],
];

describe.each(ROUTE_NAMES)('%s - GA matrix', (route) => {
  it.each(ALLOWED_TENANTS.flatMap((t) => [[t, `${t}-admin`], [t, `${t}-auth`]]))(
    'ELIGIBLE %s: %s (Company Admin / authorised user) is ALLOWED', async (tenant, user) => {
      const res = await call(route, T[tenant as Tenant], user);
      expect(passed(res)).toBe(true);
    });

  it.each(ALLOWED_TENANTS.map((t) => [t, `${t}-unauth`]))(
    'ELIGIBLE %s: %s (ordinary user, no grant) is REFUSED 403 and the tenant gate is never reached', async (tenant, user) => {
      const res = await call(route, T[tenant as Tenant], user);
      expect(res._status).toBe(403);
      expect(res._json.code).toBe('CAPABILITY_NOT_HELD');
      expect(ingestLeadBatch).not.toHaveBeenCalled();
      expect(db.reads.some((r) => r.table === 'plan_limits')).toBe(false);
    });

  it.each(REFUSED_TENANTS)('%s: even its Company Admin is REFUSED 404 PROSPECT_IMPORT_DISABLED (%s)', async (tenant, reason) => {
    const res = await call(route, T[tenant], `${tenant}-admin`);
    expect(res._status).toBe(404);
    expect(res._json).toMatchObject({ code: 'PROSPECT_IMPORT_DISABLED', reason });
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('unauthenticated (no session) -> 401 for every tenant, nothing runs', async () => {
    for (const t of Object.values(T)) {
      const res = await call(route, t, null);
      expect(res._status).toBe(401);
    }
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('cross-tenant: an eligible tenant\'s admin calling ANOTHER eligible tenant -> 403 NOT_A_MEMBER', async () => {
    const res = await call(route, T.newco, 'omnivyra-admin');
    expect(res._status).toBe(403);
    expect(res._json.code).toBe('NOT_A_MEMBER');
  });

  it('cross-tenant: a grant scoped to OMNIVYRA does not authorise the same user in NEWCO (member there, no grant) -> 403', async () => {
    expect(passed(await call(route, T.omnivyra, 'omnivyra-auth'))).toBe(true);   // CONTROL: in its own tenant
    const res = await call(route, T.newco, 'omnivyra-auth');
    expect(res._status).toBe(403);
    expect(res._json.code).toBe('CAPABILITY_NOT_HELD');
  });

  it('a revoked grant no longer authorises (control: the live grant does)', async () => {
    expect(passed(await call(route, T.newco, 'newco-auth'))).toBe(true);
    db.rows('capability_assignments').find((g) => g.user_id === 'newco-auth')!.revoked_at = '2026-12-07T00:00:00Z';
    expect((await call(route, T.newco, 'newco-auth'))._status).toBe(403);
  });
});

describe('records go only to the VERIFIED tenant (direct API calls cannot redirect them)', () => {
  it.each([['csv POST'], ['manual POST'], ['crm POST']])('%s ingests into the company_id the caller is verified for', async (route) => {
    await call(route, T.newco, 'newco-admin');
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
    expect(ingestLeadBatch.mock.calls[0][0].organizationId).toBe(T.newco);
  });

  it.each([['csv POST'], ['manual POST'], ['crm POST']])('%s refuses a body naming another tenant (400) and ingests nothing', async (route) => {
    const res = await call(route, T.newco, 'newco-admin', { records: [{ email: 'a@example.test' }], company_id: T.omnivyra });
    expect(res._status).toBe(400);
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('mapping-proposal reads mapping templates only for the verified tenant', async () => {
    await call('mapping-proposal POST', T.newco, 'newco-admin', { source: 'csv', headers: ['Email'], samples: { Email: ['a@example.test'] } });
    expect(loadProfileContext).toHaveBeenCalled();   // the scenario exists (not a vacuous loop)
    for (const c of loadProfileContext.mock.calls) expect(c[0].organizationId).toBe(T.newco);
  });
});

describe('import history is read only for the VERIFIED tenant', () => {
  it('the history list and a batch lookup query ONLY the verified company (scenario asserted to exist)', async () => {
    expect((await call('import-history GET', T.newco, 'newco-auth'))._status).toBe(200);
    const r: Partial<Res> = { _status: 0, _json: {} };
    r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
    r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
    r.setHeader = (() => r) as unknown as Res['setHeader'];
    const req = { method: 'GET', query: { company_id: T.newco, batch_ref: 'imp_000000000000000000000001' }, headers: { 'x-test-user': 'newco-admin' }, url: '/x' } as unknown as NextApiRequest;
    await (historyRoute as unknown as H)(req, r as Res);
    expect((r as Res)._status).toBe(200);
    expect(listCsvImportHistory).toHaveBeenCalledTimes(1);
    expect(getCsvBatchRecords).toHaveBeenCalledTimes(1);
    expect(listCsvImportHistory.mock.calls[0][0].organizationId).toBe(T.newco);
    expect(getCsvBatchRecords.mock.calls[0][0].organizationId).toBe(T.newco);
  });

  it('a refused caller (cross-tenant, unauthorised, suspended, unentitled) never reaches a history read', async () => {
    expect((await call('import-history GET', T.newco, 'omnivyra-admin'))._status).toBe(403);
    expect((await call('import-history GET', T.newco, 'newco-unauth'))._status).toBe(403);
    expect((await call('import-history GET', T.suspended, 'suspended-admin'))._status).toBe(404);
    expect((await call('import-history GET', T.unentitled, 'unentitled-admin'))._status).toBe(404);
    expect(listCsvImportHistory).not.toHaveBeenCalled();
    expect(getCsvBatchRecords).not.toHaveBeenCalled();
  });
});

describe('new eligible tenants need NO bespoke activation; restrictions are never overridden', () => {
  it('NEWCO is allowed with ZERO feature_flags rows of its own, and nothing is written to activate it', async () => {
    expect(db.rows('feature_flags').some((r) => r.organization_id === T.newco)).toBe(false);
    db.writes = [];
    expect(passed(await call('csv POST', T.newco, 'newco-admin'))).toBe(true);
    expect(db.writes.filter((w) => w.table === 'feature_flags')).toEqual([]);
  });

  it('a second new tenant on the same plan is eligible the moment it is assigned the plan (no flag, no code change)', async () => {
    const NEW2 = '00000000-0000-4000-8000-0000000000a6';
    db.rows('user_company_roles').push({ user_id: 'new2-admin', company_id: NEW2, role: 'COMPANY_ADMIN', status: 'active' });
    expect((await call('csv POST', NEW2, 'new2-admin'))._json.reason).toBe('not_entitled:no_plan_default_excluded');
    db.rows('organization_plan_assignments').push({ organization_id: NEW2, plan_id: PLAN_GROWTH });
    expect(passed(await call('csv POST', NEW2, 'new2-admin'))).toBe(true);
  });

  it('DRISHIQ becomes eligible ONLY through the entitlement model: platform default included (or a plan) - never a name', async () => {
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';
    expect(passed(await call('csv POST', T.drishiq, 'drishiq-admin'))).toBe(true);
    expect(passed(await call('csv POST', T.drishiq, 'drishiq-auth'))).toBe(true);
    expect((await call('csv POST', T.drishiq, 'drishiq-unauth'))._status).toBe(403);
  });

  it('the included default does NOT open the unentitled (plan 0) or the suspended (explicit row) tenant', async () => {
    process.env.PROSPECT_IMPORT_DEFAULT_ENTITLEMENT = 'included';
    expect((await call('csv POST', T.unentitled, 'unentitled-admin'))._json.reason).toBe('not_entitled:plan_excluded:basic');
    expect((await call('csv POST', T.suspended, 'suspended-admin'))._json.reason).toBe('tenant_restricted:flag_disabled');
  });

  it('platform OFF refuses even OMNIVYRA\'s explicit grant; the suspended tenant stays refused when availability is ON', async () => {
    process.env.PROSPECT_IMPORT_AVAILABILITY = 'off';
    expect((await call('csv POST', T.omnivyra, 'omnivyra-admin'))._json.reason).toBe('platform:off');
    process.env.PROSPECT_IMPORT_AVAILABILITY = 'general';
    expect((await call('csv POST', T.suspended, 'suspended-admin'))._json.reason).toBe('tenant_restricted:flag_disabled');
  });

  it('PILOT (today, the default): only OMNIVYRA is open; NEWCO and DRISHIQ stay closed until the owner switches to general', async () => {
    delete process.env.PROSPECT_IMPORT_AVAILABILITY;
    expect(passed(await call('csv POST', T.omnivyra, 'omnivyra-admin'))).toBe(true);
    expect((await call('csv POST', T.newco, 'newco-admin'))._status).toBe(404);
    expect((await call('csv POST', T.drishiq, 'drishiq-admin'))._status).toBe(404);
  });
});

describe('the availability status (GET) answers the same matrix and leaks nothing to a non-holder', () => {
  it.each([
    ['omnivyra', 'omnivyra-admin', true], ['newco', 'newco-auth', true],
    ['drishiq', 'drishiq-admin', false], ['unentitled', 'unentitled-admin', false], ['suspended', 'suspended-admin', false],
  ])('%s as %s -> allowed %p', async (tenant, user, allowed) => {
    const res = await status(T[tenant as Tenant], user as string);
    expect(res._status).toBe(200);
    expect(res._json.allowed).toBe(allowed);
  });

  it('an unauthorised user learns nothing (403 before the tenant state is read)', async () => {
    const res = await status(T.suspended, 'suspended-unauth');
    expect(res._status).toBe(403);
    expect(res._json.allowed).toBeUndefined();
  });

  it('an unreadable entitlement is 503 IMPORT_STATUS_UNAVAILABLE, never "not enabled"', async () => {
    db.failTable = 'plan_limits';
    const res = await status(T.newco, 'newco-admin');
    expect(res._status).toBe(503);
    expect(res._json.code).toBe('IMPORT_STATUS_UNAVAILABLE');
  });
});
