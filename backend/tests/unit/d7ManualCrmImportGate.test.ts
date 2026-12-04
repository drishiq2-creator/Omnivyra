/**
 * D-7 (owner-approved 2026-12-03) - `/api/lead-ingestion/manual` and `/crm` accept the same 100 records per call as
 * `/csv`, so `prospect_import` is the control for bulk import of ANY kind: both routes are gated by the SAME helper
 * the CSV route uses (`resolveProspectImportGate`), not a second one.
 *
 * DECOUPLED (owner decision 2026-12-03): /manual and /crm require ONLY the tenant's prospect_import flag - NOT the
 * PI-LDB schema switch (PI_LDB_SCHEMA_READY is unset in production: migrations 20270211000000..07 were applied on
 * 2026-11-21, but the switch has not been turned on).
 * /csv keeps the schema requirement. Same helper, one flag-evaluation path; see d7PiLdbIndependence.test.ts for the
 * evidence that the manual/crm write path touches no PI-LDB-only object.
 *
 * REAL: the route handlers and `resolveProspectImportGate` (the subject), including its strict flag read and its
 * PI-LDB schema switch (process.env.PI_LDB_SCHEMA_READY). DOUBLED: membership, the capability check, the flag
 * service's database read, the tenant lead-ingestion gate, the orchestrator and telemetry.
 * Every refusal has an accepted CONTROL in the same describe block.
 */
const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const trackEvent = jest.fn();
const ingestLeadBatch = jest.fn();
const evaluateFeatureFlag = jest.fn();
let tenantIngestionAllowed = true;

jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: (...a: unknown[]) => enforceCompanyAccess(...a) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => requireCapability(...a) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: (...a: unknown[]) => trackEvent(...a) }));
jest.mock('../../services/featureFlagService', () => ({ evaluateFeatureFlag: (...a: unknown[]) => evaluateFeatureFlag(...a) }));
jest.mock('../../services/leadIngestion/orchestrator', () => ({
  ingestLeadBatch: (...a: unknown[]) => ingestLeadBatch(...a),
  isLeadIngestionEnabled: () => true,
  resolveLeadIngestionGate: async () => ({ allowed: tenantIngestionAllowed, reason: tenantIngestionAllowed ? 'tenant_flag:on' : 'tenant_flag:no_flag_row' }),
  MAX_BATCH_SIZE: 100,
}));
jest.mock('../../services/leadIngestion', () => ({ registerBuiltInLeadSources: () => undefined }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import manualHandler from '../../../pages/api/lead-ingestion/manual';
import crmHandler from '../../../pages/api/lead-ingestion/crm';
import csvHandler from '../../../pages/api/lead-ingestion/csv';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
type Handler = (q: NextApiRequest, s: NextApiResponse) => Promise<void>;

const ROUTES: Array<[string, Handler, Record<string, unknown>]> = [
  ['manual', manualHandler as unknown as Handler, { referenceId: 'OP-1', email: 'dana@example.com' }],
  ['crm', crmHandler as unknown as Handler, { externalId: 'CRM-1', email: 'dana@example.com' }],
];

describe.each(ROUTES)('/api/lead-ingestion/%s - the per-company prospect_import gate (D-7)', (route, handler, rec) => {
  const call = async (company = ORG_A) => {
    const r: Partial<Res> = { _status: 0, _json: {} };
    r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
    r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
    r.setHeader = (() => r) as unknown as Res['setHeader'];
    const req = { method: 'POST', query: { company_id: company }, body: { records: [rec] }, url: `/api/lead-ingestion/${route}` } as unknown as NextApiRequest;
    await handler(req, r as Res);
    return r as Res;
  };

  const OK = { source: route, total: 1, succeeded: 1, failed: 0, projected: 1, notProjected: 0, outcomes: [] };
  let savedSchema: string | undefined;
  beforeEach(() => {
    jest.clearAllMocks();
    savedSchema = process.env.PI_LDB_SCHEMA_READY;
    process.env.PI_LDB_SCHEMA_READY = 'true';
    tenantIngestionAllowed = true;
    enforceCompanyAccess.mockResolvedValue({ userId: 'u-1' });
    requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'u-1' } });
    ingestLeadBatch.mockResolvedValue(OK);
    evaluateFeatureFlag.mockResolvedValue({ enabled: true, reason: 'flag_enabled_full_rollout' });
  });
  afterEach(() => { if (savedSchema === undefined) delete process.env.PI_LDB_SCHEMA_READY; else process.env.PI_LDB_SCHEMA_READY = savedSchema; });

  const expectImportClosed = (res: Res) => {
    expect(res._status).toBe(404);
    expect(res._json.code).toBe('PROSPECT_IMPORT_DISABLED');
    expect(ingestLeadBatch).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  };

  it('CONTROL: prospect_import enabled -> 200, ingested for the VERIFIED company, the flag read for that company and key', async () => {
    const res = await call();
    expect(res._status).toBe(200);
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
    expect(ingestLeadBatch.mock.calls[0][0]).toMatchObject({ organizationId: ORG_A, source: route });
    expect(evaluateFeatureFlag).toHaveBeenCalledWith({ organizationId: ORG_A, flagKey: 'prospect_import', cohortKey: null });
  });

  it('lead_ingestion ON but prospect_import missing (no row - the 2 live companies today) -> 404, nothing ingested', async () => {
    // Scenario exists: the tenant ingestion gate is OPEN, so only prospect_import can be what refuses.
    expect(tenantIngestionAllowed).toBe(true);
    evaluateFeatureFlag.mockResolvedValue({ enabled: false, reason: 'no_flag_row' });
    const res = await call();
    expectImportClosed(res);
    expect(res._json).toEqual({ error: 'Prospect import is not enabled.', code: 'PROSPECT_IMPORT_DISABLED', reason: 'tenant_flag:no_flag_row' });
  });

  it('prospect_import disabled -> 404', async () => {
    evaluateFeatureFlag.mockResolvedValue({ enabled: false, reason: 'flag_disabled' });
    expectImportClosed(await call());
  });

  it.each([
    ['string "true"', { enabled: 'true', reason: 'x' }],
    ['enabled missing', { reason: 'x' }],
    ['null answer', null],
  ])('malformed flag answer (%s) -> 404, fails closed', async (_l, answer) => {
    evaluateFeatureFlag.mockResolvedValue(answer);
    expectImportClosed(await call());
  });

  it('flag read throws -> 404, fails closed', async () => {
    evaluateFeatureFlag.mockRejectedValue(new Error('db down'));
    const res = await call();
    expectImportClosed(res);
    expect(String(res._json.reason)).toMatch(/^flag_evaluation_failed/);
  });

  describe('DECOUPLED from PI_LDB_SCHEMA_READY (owner decision 2026-12-03)', () => {
    beforeEach(() => { delete process.env.PI_LDB_SCHEMA_READY; });

    it('schema-ready UNSET + prospect_import ON -> 200, admitted and ingested for the verified company', async () => {
      expect(process.env.PI_LDB_SCHEMA_READY).toBeUndefined();                       // scenario: the switch is unset
      const res = await call();
      expect(res._status).toBe(200);
      expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
      expect(evaluateFeatureFlag).toHaveBeenCalledWith({ organizationId: ORG_A, flagKey: 'prospect_import', cohortKey: null });
    });

    it.each([
      ['no row', { enabled: false, reason: 'no_flag_row' }, 'tenant_flag:no_flag_row'],
      ['disabled', { enabled: false, reason: 'flag_disabled' }, 'tenant_flag:flag_disabled'],
    ])('schema-ready UNSET + prospect_import OFF (%s) -> 404 PROSPECT_IMPORT_DISABLED "not enabled"', async (_l, answer, reason) => {
      evaluateFeatureFlag.mockResolvedValue(answer);
      const res = await call();
      expectImportClosed(res);
      expect(res._json).toEqual({ error: 'Prospect import is not enabled.', code: 'PROSPECT_IMPORT_DISABLED', reason });
    });

    it('schema-ready UNSET + the flag read THROWS -> 404, fails closed', async () => {
      evaluateFeatureFlag.mockRejectedValue(new Error('db down'));
      const res = await call();
      expectImportClosed(res);
      expect(String(res._json.reason)).toMatch(/^flag_evaluation_failed/);
    });

    it('schema-ready UNSET + a malformed flag answer -> 404, fails closed', async () => {
      evaluateFeatureFlag.mockResolvedValue({ enabled: 'true', reason: 'x' });
      expectImportClosed(await call());
    });

    it('schema-ready UNSET + the tenant lead-ingestion gate closed -> LEAD_INGESTION_DISABLED, flag never read', async () => {
      tenantIngestionAllowed = false;
      const res = await call();
      expect(res._json).toEqual({ error: 'Lead ingestion is not enabled.', code: 'LEAD_INGESTION_DISABLED', reason: 'tenant_flag:no_flag_row' });
      expect(evaluateFeatureFlag).not.toHaveBeenCalled();
    });
  });

  it('tenant lead-ingestion gate closed -> the EXISTING LEAD_INGESTION_DISABLED contract, flag never read', async () => {
    tenantIngestionAllowed = false;
    const res = await call();
    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'Lead ingestion is not enabled.', code: 'LEAD_INGESTION_DISABLED', reason: 'tenant_flag:no_flag_row' });
    expect(ingestLeadBatch).not.toHaveBeenCalled();
    expect(evaluateFeatureFlag).not.toHaveBeenCalled();
  });

  it('tenant isolation: company A enabled does not open company B (and A stays open)', async () => {
    evaluateFeatureFlag.mockImplementation(async ({ organizationId }: { organizationId: string }) =>
      (organizationId === ORG_A ? { enabled: true, reason: 'on' } : { enabled: false, reason: 'no_flag_row' }));
    expectImportClosed(await call(ORG_B));
    expect(evaluateFeatureFlag).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_B }));
    jest.clearAllMocks();
    ingestLeadBatch.mockResolvedValue(OK);
    expect((await call(ORG_A))._status).toBe(200);
  });

  it('not a member: refused by membership; the flag is never read', async () => {
    enforceCompanyAccess.mockImplementation(async ({ res }: { res: Res }) => { res.status(403).json({ error: 'forbidden' }); return null; });
    const res = await call();
    expect(res._status).toBe(403);
    expect(evaluateFeatureFlag).not.toHaveBeenCalled();
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('the route reuses the CSV route\'s helper - no second gate implementation', () => {
    const fs = require('fs'); const path = require('path');
    const src: string = fs.readFileSync(path.join(__dirname, `../../../pages/api/lead-ingestion/${route}.ts`), 'utf8');
    expect(src).toContain("from '../../../backend/services/leadIngestion/prospectImportGate'");
    // decoupled: the SAME helper, told not to require the PI-LDB schema switch - not a second flag evaluator
    expect(src).toContain('resolveProspectImportGate(companyId, { requireSchemaReady: false })');
    expect(src).not.toMatch(/prospect_import['"]/);   // the flag key is never spelled a second time
    expect(src).not.toMatch(/evaluateFeatureFlag|featureFlagService|isPiLdbSchemaReady/);
  });
});

describe('D3-1 source pin: ONLY /manual and /crm may skip the PI-LDB schema switch', () => {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const repo = path.join(__dirname, '../../..');
  const ROOTS = ['backend', 'pages', 'lib', 'shared', 'components', 'hooks'];
  const isTestPath = (rel: string) => /(^|\/)(tests?|__tests__|__mocks__)\//.test(rel) || /\.(test|spec)\.[tj]sx?$/.test(rel);
  const sources = (): string[] => ROOTS.flatMap((root) => {
    const dir = path.join(repo, root);
    if (!fs.existsSync(dir)) return [];
    return (fs.readdirSync(dir, { recursive: true }) as string[])
      .map((f) => `${root}/${String(f).replace(/\\/g, '/')}`)
      .filter((rel) => /\.(ts|tsx)$/.test(rel) && !rel.endsWith('.d.ts') && !isTestPath(rel) && !rel.includes('node_modules/'));
  });
  const GATE = 'backend/services/leadIngestion/prospectImportGate.ts';
  const ALLOWED = ['pages/api/lead-ingestion/manual.ts', 'pages/api/lead-ingestion/crm.ts'];
  const code = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /** The argument text of every `resolveProspectImportGate(` call in `src` (balanced parentheses). */
  const callArgs = (src: string): string[] => {
    const out: string[] = [];
    let i = src.indexOf('resolveProspectImportGate(');
    while (i !== -1) {
      let depth = 0; let j = i + 'resolveProspectImportGate'.length;
      for (; j < src.length; j++) {
        if (src[j] === '(') depth++;
        else if (src[j] === ')') { depth--; if (depth === 0) break; }
      }
      out.push(src.slice(i + 'resolveProspectImportGate('.length, j));
      i = src.indexOf('resolveProspectImportGate(', j);
    }
    return out;
  };
  const topLevelArgCount = (args: string) => {
    let depth = 0; let n = args.trim() ? 1 : 0;
    for (const ch of args) { if ('([{'.includes(ch)) depth++; else if (')]}'.includes(ch)) depth--; else if (ch === ',' && depth === 0) n++; }
    return n;
  };

  it('the scan sees the real callers (scenario exists): csv, manual, crm and the two wizard mapping routes', () => {
    const callers = sources().filter((rel) => rel !== GATE && code(rel).includes('resolveProspectImportGate('));
    expect(callers).toEqual(expect.arrayContaining([
      'pages/api/lead-ingestion/csv.ts', ...ALLOWED,
      'pages/api/lead-ingestion/mapping-approval.ts', 'pages/api/lead-ingestion/mapping-proposal.ts',
    ]));
  });

  it('`requireSchemaReady` appears in NO non-test source except the gate itself and the two allowed routes', () => {
    const users = sources().filter((rel) => code(rel).includes('requireSchemaReady'));
    expect(users.sort()).toEqual([GATE, ...ALLOWED].sort());
  });

  it('every OTHER caller passes exactly one argument (no options object, not even through a variable)', () => {
    const offenders: string[] = [];
    for (const rel of sources()) {
      if (rel === GATE || ALLOWED.includes(rel)) continue;
      for (const args of callArgs(code(rel))) if (topLevelArgCount(args) !== 1) offenders.push(`${rel}: resolveProspectImportGate(${args})`);
    }
    expect(offenders).toEqual([]);
  });

  it('CONTROL: the two allowed routes DO pass the option (so the scan can see one)', () => {
    for (const rel of ALLOWED) expect(callArgs(code(rel)).some((a) => topLevelArgCount(a) === 2 && a.includes('requireSchemaReady: false'))).toBe(true);
  });
});

describe('/csv CONTROL: the csv route still requires PI_LDB_SCHEMA_READY (unchanged by the decouple)', () => {
  const callCsv = async () => {
    const r: Partial<Res> = { _status: 0, _json: {} };
    r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
    r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
    r.setHeader = (() => r) as unknown as Res['setHeader'];
    const req = { method: 'POST', query: { company_id: ORG_A }, body: { records: [{ email: 'dana@example.com' }] }, url: '/api/lead-ingestion/csv' } as unknown as NextApiRequest;
    await (csvHandler as unknown as Handler)(req, r as Res);
    return r as Res;
  };
  let saved: string | undefined;
  beforeEach(() => {
    jest.clearAllMocks();
    saved = process.env.PI_LDB_SCHEMA_READY;
    tenantIngestionAllowed = true;
    enforceCompanyAccess.mockResolvedValue({ userId: 'u-1' });
    requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'u-1' } });
    ingestLeadBatch.mockResolvedValue({ source: 'csv', total: 1, succeeded: 1, failed: 0, projected: 1, notProjected: 0, outcomes: [] });
    evaluateFeatureFlag.mockResolvedValue({ enabled: true, reason: 'flag_enabled_full_rollout' });
  });
  afterEach(() => { if (saved === undefined) delete process.env.PI_LDB_SCHEMA_READY; else process.env.PI_LDB_SCHEMA_READY = saved; });

  it('schema-ready UNSET + prospect_import ON -> /csv still 404 schema_not_ready, nothing ingested, flag not read', async () => {
    delete process.env.PI_LDB_SCHEMA_READY;
    const res = await callCsv();
    expect(res._status).toBe(404);
    expect(res._json).toMatchObject({ code: 'PROSPECT_IMPORT_DISABLED', reason: 'schema_not_ready' });
    expect(ingestLeadBatch).not.toHaveBeenCalled();
    expect(evaluateFeatureFlag).not.toHaveBeenCalled();
  });

  it('CONTROL: schema-ready "true" + prospect_import ON -> /csv 200', async () => {
    process.env.PI_LDB_SCHEMA_READY = 'true';
    expect((await callCsv())._status).toBe(200);
  });

  it('the csv route keeps the DEFAULT (schema-requiring) gate call', () => {
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '../../../pages/api/lead-ingestion/csv.ts'), 'utf8');
    expect(src).toContain('resolveProspectImportGate(companyId);');
    expect(src).not.toContain('requireSchemaReady');
  });
});
