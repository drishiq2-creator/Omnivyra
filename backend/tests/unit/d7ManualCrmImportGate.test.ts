/**
 * D-7 (owner-approved 2026-12-03) - `/api/lead-ingestion/manual` and `/crm` accept the same 100 records per call as
 * `/csv`, so `prospect_import` is the control for bulk import of ANY kind: both routes are gated by the SAME helper
 * the CSV route uses (`resolveProspectImportGate`), not a second one.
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

  it('PI-LDB schema switch off -> 404 schema_not_ready (the same helper as /csv, so the same precondition)', async () => {
    delete process.env.PI_LDB_SCHEMA_READY;
    const res = await call();
    expectImportClosed(res);
    expect(res._json.reason).toBe('schema_not_ready');
  });

  it('F-5: schema_not_ready does NOT tell a company that HOLDS prospect_import that import "is not enabled"', async () => {
    delete process.env.PI_LDB_SCHEMA_READY;
    // scenario: this company's flag is ON - only the platform switch is off
    evaluateFeatureFlag.mockResolvedValue({ enabled: true, reason: 'flag_enabled_full_rollout' });
    const res = await call();
    expect(res._status).toBe(404);
    expect(res._json).toEqual({
      error: "Prospect import is temporarily unavailable on this platform (the import data schema is not ready). Your company's access is unchanged.",
      code: 'PROSPECT_IMPORT_DISABLED',
      reason: 'schema_not_ready',
    });
    // CONTROL: a closed company flag still answers the plain "not enabled" message.
    process.env.PI_LDB_SCHEMA_READY = 'true';
    evaluateFeatureFlag.mockResolvedValue({ enabled: false, reason: 'no_flag_row' });
    expect((await call())._json.error).toBe('Prospect import is not enabled.');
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
    expect(src).toContain('resolveProspectImportGate(companyId)');
    expect(src).not.toMatch(/prospect_import['"]/);   // the flag key is never spelled a second time
  });
});
