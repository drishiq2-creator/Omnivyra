/**
 * Review3 R3-3: salesnav_run_lease_reconcile had NO caller - a Sales Navigator run with an uncertain page (closed
 * unknown/response_lost, or paused with a page that may have been read) stayed stranded forever. The operator route
 * POST /api/super-admin/salesnav/reconcile-page follows the resolve-outcome authority pattern (capability with
 * step-up + platform write authority + rate limit + strict audit written FIRST, fail closed), tenant-scoped, CAS on
 * the run's generation.
 *
 * REAL route + REAL service + REAL store/runLease over the shared fake 073 store and the lease double (which follows
 * the SQL; the SQL CAS is proven in realschema salesnav_lease_review3). The authority primitives are the same seams the
 * resolve-outcome route tests use; each refusal is asserted to stop BEFORE anything is read or written.
 */
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

type Row = Record<string, any>;
const mockWorld: { db: ReturnType<typeof fakeDb> | null; rpc: any; audits: Row[]; auditOk: boolean; reads: number } = {
  db: null, rpc: null, audits: [], auditOk: true, reads: 0,
};
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (t: string) => { mockWorld.reads += 1; return mockWorld.db!.table(t); },
  ownedDbRpc: (fn: string, a: unknown) => mockWorld.rpc(fn, a),
}));
const mockCapability = jest.fn(async (..._a: unknown[]): Promise<any> => ({ ok: true, principal: { userId: '00000000-0000-4000-8000-0000000000aa', organizations: [] } }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => mockCapability(...a) }));
const mockPlatform = jest.fn(async (..._a: unknown[]) => true);
jest.mock('../../security/platformWriteAuthority', () => ({ enforcePlatformWriteAuthority: (...a: unknown[]) => mockPlatform(...a) }));
const mockRate = jest.fn(async (..._a: unknown[]) => true);
jest.mock('../../services/requestAccessService', () => ({ requireAdminRateLimit: (...a: unknown[]) => mockRate(...a) }));
jest.mock('../../services/auditActorService', () => ({
  SYSTEM_USER_ID: '00000000-0000-0000-0000-000000000000',
  insertAuditLogStrict: jest.fn(async (a: Row) => {
    if (!mockWorld.auditOk) return { ok: false, error: 'synthetic audit outage' };
    mockWorld.audits.push({ ...a, runAtAudit: { ...(mockWorld.db!.t.salesnav_extraction_runs[0] ?? {}) } });
    return { ok: true };
  }),
}));
jest.mock('../../services/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import route from '../../../pages/api/super-admin/salesnav/reconcile-page';
import { PUBLISH_RECOVERY_MANAGE } from '../../../shared/contracts/security/SecurityCapabilities';
import { resumeSalesNavRun } from '../../services/salesNav/store';

const ORG = 'org-r3';
const RUN = 'run-r3';
const T0 = new Date('2026-11-28T12:00:00Z');
const NOTE = 'Checked the run: no leads of page 0 were imported.';

function seed(over: Row = {}) {
  const db = fakeDb();
  mockWorld.db = db;
  mockWorld.rpc = leaseRpc(db, null, () => T0);
  db.t.salesnav_extraction_runs.push({
    id: RUN, organization_id: ORG, transport: 'extension', member_id: 'ACoAAAr3member0001', url_kind: 'lead_list',
    canonical_url: 'https://www.linkedin.com/sales/lists/people/1', status: 'auth_expired', status_code: 'checkpoint',
    next_page_index: 0, pages_read: 0, leads_read: 0, pending_page_index: null, pending_granted: null, active_route: 'extension',
    lease_owner: null, lease_generation: 1, lease_expires_at: null, uncertain_page_index: 0, closed_at: null, seen_lead_keys: [],
    last_activity_at: T0.toISOString(), created_at: T0.toISOString(), ...over,
  });
  db.t.salesnav_member_bindings.push({ organization_id: ORG, user_id: 'u-1', transport: 'extension', member_id: 'ACoAAAr3member0001' });
  return () => db.t.salesnav_extraction_runs[0];
}
async function post(body: Row | string, method = 'POST') {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = () => res;
  await (route as any)({ method, headers: {}, body }, res);
  return res;
}
const ok = (over: Row = {}) => ({ organization_id: ORG, run_id: RUN, page_index: 0, expected_generation: 1, resolution: 'confirmed_not_sent', note: NOTE, ...over });

beforeEach(() => {
  mockWorld.audits = []; mockWorld.auditOk = true; mockWorld.reads = 0;
  mockCapability.mockClear(); mockPlatform.mockClear(); mockRate.mockClear();
});

describe('R3-3: operator reconciliation of an uncertain Sales Navigator page', () => {
  it('the scenario exists: a paused run with an uncertain page cannot be resumed', async () => {
    seed();
    expect(await resumeSalesNavRun({ organizationId: ORG, initiatedBy: 'u-1' }, { runId: RUN }, { table: mockWorld.db!.table }))
      .toEqual({ resumed: false, reason: 'reconciliation_required' });
  });

  it('confirmed_not_sent on a paused run: audited FIRST (run still uncertain at audit time), then cleared; the run resumes', async () => {
    const run = seed();
    const res = await post(ok());
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ status: 'applied', outcome: 'cleared', generation: 2, audit_recorded: true });
    expect(mockCapability).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ capability: PUBLISH_RECOVERY_MANAGE }));
    expect(mockPlatform).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), PUBLISH_RECOVERY_MANAGE, 'salesnav.reconcile_page');
    expect(mockWorld.audits).toHaveLength(1);
    expect(mockWorld.audits[0]).toMatchObject({
      action: 'SUPER_ADMIN_SALESNAV_PAGE_RECONCILE', companyId: ORG,
      metadata: expect.objectContaining({ run_id: RUN, resolution: 'confirmed_not_sent', uncertain_page_index: 0, expected_generation: 1, note: NOTE }),
    });
    expect(mockWorld.audits[0].runAtAudit).toMatchObject({ uncertain_page_index: 0, lease_generation: 1 });
    expect(run()).toMatchObject({ status: 'auth_expired', uncertain_page_index: null, lease_generation: 2,
      reconciled_by: '00000000-0000-4000-8000-0000000000aa', reconcile_resolution: 'confirmed_not_sent', reconciled_page_index: 0 });
    expect(await resumeSalesNavRun({ organizationId: ORG, initiatedBy: 'u-1' }, { runId: RUN }, { table: mockWorld.db!.table }))
      .toEqual({ resumed: true, nextPageIndex: 0 });
  });

  it('outcome_unknown on an unknown/response_lost run is kept_unknown (recorded); confirmed_not_sent reopens it', async () => {
    const run = seed({ status: 'unknown', status_code: 'response_lost', closed_at: T0.toISOString(), lease_generation: 2 });
    expect((await post(ok({ expected_generation: 2, resolution: 'outcome_unknown' }))).body).toMatchObject({ outcome: 'kept_unknown' });
    expect(run()).toMatchObject({ status: 'unknown', reconcile_resolution: 'outcome_unknown' });
    expect((await post(ok({ expected_generation: 2 }))).body).toMatchObject({ outcome: 'reopened', generation: 3 });
    // QA I-1 (owner rule D3): reopened PAUSED, never running
    expect(run()).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', uncertain_page_index: null, closed_at: null });
  });

  it('CAS: a stale expected_generation -> 409 RUN_CHANGED, nothing written, NOT_APPLIED audited; CONTROL: the current one applies', async () => {
    const run = seed();
    const before = { ...run() };
    const res = await post(ok({ expected_generation: 0 }));
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'RUN_CHANGED', current_generation: 1 });
    expect(run()).toEqual(before);
    expect((await post(ok())).statusCode).toBe(200);
  });

  it('CAS in the SQL: the run moves between the read and the write -> generation_mismatch, nothing written', async () => {
    const run = seed();
    const inner = mockWorld.rpc;
    mockWorld.rpc = async (fn: string, a: any) => {
      if (fn === 'salesnav_run_lease_reconcile') run().lease_generation = 5;   // a concurrent decision landed first
      return inner(fn, a);
    };
    const res = await post(ok());
    expect(res.body).toEqual({ error: 'RUN_CHANGED', current_generation: 5 });
    expect(run()).toMatchObject({ uncertain_page_index: 0 });
    expect(run().reconciled_by ?? null).toBeNull();
    expect(mockWorld.audits.map((a) => a.action)).toEqual(['SUPER_ADMIN_SALESNAV_PAGE_RECONCILE', 'SUPER_ADMIN_SALESNAV_PAGE_RECONCILE_NOT_APPLIED']);
  });

  it('tenant-scoped: another organization_id finds no run (404) and changes nothing', async () => {
    const run = seed();
    const before = { ...run() };
    expect((await post(ok({ organization_id: 'org-other' }))).statusCode).toBe(404);
    expect(run()).toEqual(before);
  });

  it('wrong page -> 409 PAGE_MISMATCH; a run with no uncertain page -> 409 PAGE_NOT_RECONCILABLE; nothing written', async () => {
    const run = seed();
    expect((await post(ok({ page_index: 3 }))).body).toEqual({ error: 'PAGE_MISMATCH', uncertain_page_index: 0 });
    seed({ uncertain_page_index: null });
    expect((await post(ok())).body).toMatchObject({ error: 'PAGE_NOT_RECONCILABLE' });
    expect(run().reconciled_by ?? null).toBeNull();
  });

  it('FAIL-CLOSED audit: the audit cannot be written -> 503 AUDIT_UNAVAILABLE and the run is NOT reconciled', async () => {
    const run = seed();
    mockWorld.auditOk = false;
    const res = await post(ok());
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'AUDIT_UNAVAILABLE', reconciled: false });
    expect(run()).toMatchObject({ uncertain_page_index: 0, lease_generation: 1 });
  });

  it('authority: a refused capability / platform authority / rate limit stops before the run is read', async () => {
    seed();
    mockCapability.mockImplementationOnce(async (_q: any, r: any) => { r.status(403).json({ error: 'FORBIDDEN' }); return { ok: false }; });
    expect((await post(ok())).statusCode).toBe(403);
    mockPlatform.mockImplementationOnce(async (_q: any, r: any) => { r.status(403).json({ error: 'NO_PLATFORM_AUTHORITY' }); return false; });
    expect((await post(ok())).statusCode).toBe(403);
    mockRate.mockImplementationOnce(async (_q: any, r: any) => { r.status(429).json({ error: 'RATE' }); return false; });
    expect((await post(ok())).statusCode).toBe(429);
    expect(mockWorld.reads).toBe(0);
    expect(mockWorld.audits).toHaveLength(0);
  });

  it('input: malformed JSON 400, missing ids 400, bad resolution / note / generation 400 (nothing written); GET 405', async () => {
    const run = seed();
    expect((await post('{nope')).statusCode).toBe(400);
    expect((await post({ run_id: RUN })).body).toEqual({ error: 'MISSING_ORGANIZATION_OR_RUN_ID' });
    expect((await post(ok({ resolution: 'reopen' }))).statusCode).toBe(400);
    expect((await post(ok({ note: 'short' }))).statusCode).toBe(400);
    expect((await post(ok({ expected_generation: '1' }))).statusCode).toBe(400);
    expect((await post(ok(), 'GET')).statusCode).toBe(405);
    expect(run()).toMatchObject({ uncertain_page_index: 0, lease_generation: 1 });
  });
});
