/**
 * GAP-CSV-01 / A2 (owner 2026-12-09): /api/super-admin/prospect-import-access — the Super Admin grants, suspends
 * (reason required, stored in feature_flags.rationale) and clears (confirmed) CSV import for ONE company. Pins:
 *   - GET: only a platform Super Admin (requireSuperAdminUser); POST: requireCapability(BILLING_PLAN_MANAGE) with
 *     platform authority AND step-up (the guard itself is driven for real in prospectImportAccessGuard.test.ts);
 *   - an unreadable state is 503, never "not set"; no change is made while the state is unknown;
 *   - clear deletes ONLY that company's prospect_import row;
 *   - every change is audited (who, what, when, reason, previous state), and a failed audit is never a clean success.
 * A2 G (2026-12-10):
 *   - B1: a change that may have been applied is CHANGE_UNCONFIRMED ("may have been applied; reload"), audited with
 *     new_state 'unknown' BEFORE the answer; "Nothing was changed" only for a failure of the read BEFORE the change;
 *   - N1: a row with rollout_cohort / rollout_percent < 100 is 'restricted' (the gate refuses it), never 'enabled';
 *   - N2: the effective gate answer and the company name are returned beside the stored setting;
 *   - N4: the write is conditional on the row as read (id + updated_at) with exactly-one-row proof; a row changed by
 *     someone else is 409 STATE_CHANGED and nothing is written;
 *   - N5: clear's delete returns its rows; the count is in the audit;
 *   - N7: grant / suspend never overwrite created_by; "changed by" is the last actor field (activated_by / reverted_by).
 */
export {};

type Row = Record<string, unknown>;
const mockDb: Record<string, Row[]> = {};
const mockAudit: Row[] = [];
const mockGuardCalls: Row[] = [];
let mockFailRead: string | null = null; // table whose SELECT answers an error
let mockFailFlagReadAfter: number | null = null; // the feature_flags SELECT number (1-based) from which reads fail
let mockFailAudit = false;
/** How the next feature_flags write fails: 'error' answers an error without applying; 'lost' applies, then throws. */
let mockWriteFault: null | 'error' | 'lost' | 'unique' = null;
/** Runs just before a feature_flags write applies (simulates someone else changing the row in between). */
let mockBeforeWrite: (() => void) | null = null;
/** Runs just after a feature_flags write applied (simulates another admin changing the row before our read-back). */
let mockAfterWrite: (() => void) | null = null;
/** Forces the HTTP status of the next feature_flags write answer (the rows still apply and are returned). */
let mockWriteStatus: number | null = null;
let mockDbCalls = 0;
let mockFlagReads = 0;
let mockSeq = 0;
let mockClock = 0;
const mockStamp = () => `2026-12-10T00:00:${String(++mockClock).padStart(2, '0')}.000000+00:00`;

function mockBuilder(table: string) {
  mockDbCalls += 1;
  const filters: Array<[string, unknown]> = [];
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  let payload: Row | null = null;
  let selected = false;
  const b: Record<string, unknown> = {};
  b.select = () => { selected = true; return b; };
  b.eq = (c: string, v: unknown) => { filters.push([c, v]); return b; };
  b.limit = () => b;
  b.insert = (p: Row) => { op = 'insert'; payload = p; selected = false; return b; };
  b.update = (p: Row) => { op = 'update'; payload = p; selected = false; return b; };
  b.delete = () => { op = 'delete'; selected = false; return b; };
  b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
    const run = (): Row => {
      const rows = (mockDb[table] ??= []);
      const match = (r: Row) => filters.every(([c, v]) => r[c] === v);
      if (op === 'select') {
        if (table === 'feature_flags') {
          mockFlagReads += 1;
          if (mockFailFlagReadAfter !== null && mockFlagReads >= mockFailFlagReadAfter) {
            return { data: null, error: { message: 'synthetic read failure' }, status: 500 };
          }
        }
        if (mockFailRead === table) return { data: null, error: { message: 'synthetic read failure' }, status: 500 };
        return { data: rows.filter(match).map((r) => ({ ...r })), error: null, status: 200 };
      }
      // a write
      if (table === 'feature_flags' && mockBeforeWrite) { const f = mockBeforeWrite; mockBeforeWrite = null; f(); }
      const fault = table === 'feature_flags' ? mockWriteFault : null;
      if (fault) mockWriteFault = null;
      if (fault === 'error') return { data: null, error: { message: 'synthetic write failure', code: 'XX000' }, status: 500 };
      let out: Row[];
      if (op === 'insert') {
        const p = payload as Row;
        if (fault === 'unique' || rows.some((r) => r.organization_id === p.organization_id && r.flag_key === p.flag_key)) {
          return { data: null, error: { message: 'duplicate key value violates unique constraint "feature_flag_unique"', code: '23505' }, status: 409 };
        }
        const r = { id: `row-${++mockSeq}`, updated_at: mockStamp(), ...p };
        rows.push(r);
        out = [r];
      } else if (op === 'update') {
        out = rows.filter(match);
        out.forEach((r) => Object.assign(r, payload, { updated_at: mockStamp() }));
      } else {
        out = rows.filter(match);
        mockDb[table] = rows.filter((r) => !match(r));
      }
      if (fault === 'lost') throw new Error('socket hang up (the write applied; its answer was lost)');
      if (table === 'feature_flags' && mockAfterWrite) { const f = mockAfterWrite; mockAfterWrite = null; f(); }
      const forced = table === 'feature_flags' ? mockWriteStatus : null;
      if (forced !== null) mockWriteStatus = null;
      // PostgREST: an insert answers 201, an update/delete 200 (204 when nothing is selected).
      return { data: selected ? out.map((r) => ({ id: r.id })) : null, error: null, status: forced ?? (!selected ? 204 : op === 'insert' ? 201 : 200) };
    };
    return new Promise<Row>((ok) => ok(run())).then(res, rej);
  };
  return b;
}

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockBuilder(t) }));
jest.mock('../../services/adminAuditService', () => ({
  recordAdminAudit: async (a: Row) => {
    if (mockFailAudit) throw new Error('ADMIN_AUDIT_FAILED:synthetic');
    mockAudit.push(a);
  },
}));
jest.mock('../../services/requestAccessService', () => ({
  requireSuperAdminUser: async (req: { headers: Record<string, string> }, res: { status: (c: number) => { json: (b: unknown) => void } }) => {
    const role = req.headers['x-test-role'];
    if (!role) { res.status(401).json({ error: 'UNAUTHENTICATED' }); return null; }
    if (role !== 'SUPER_ADMIN') { res.status(403).json({ error: 'SUPER_ADMIN_REQUIRED' }); return null; }
    return { id: 'sa-1' };
  },
  requireAdminRateLimit: async () => true,
}));
jest.mock('../../security/requireCapability', () => ({
  requireCapability: async (req: { headers: Record<string, string> }, res: { status: (c: number) => { json: (b: unknown) => void } }, opts: Row) => {
    mockGuardCalls.push(opts);
    const role = req.headers['x-test-role'];
    if (!role) { res.status(401).json({ error: 'UNAUTHENTICATED' }); return { ok: false, sent: true }; }
    if (role !== 'SUPER_ADMIN') { res.status(403).json({ error: 'Forbidden', code: 'PLATFORM_SUPER_ADMIN_REQUIRED' }); return { ok: false, sent: true }; }
    return { ok: true, principal: { userId: 'sa-1' } };
  },
}));
let mockEffective: unknown = { allowed: true, reason: 'tenant_flag:flag_enabled_full_rollout' };
jest.mock('../../services/leadIngestion/prospectImportGate', () => ({
  // The REAL classifier: a mock that lacked it would make the route throw inside effectiveAccess and pass by accident.
  isProspectImportGateEvaluationFailure: jest.requireActual('../../services/leadIngestion/prospectImportGate').isProspectImportGateEvaluationFailure,
  resolveProspectImportAvailability: async () => {
    if (mockEffective instanceof Error) throw mockEffective;
    return mockEffective;
  },
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/super-admin/prospect-import-access';
import { BILLING_PLAN_MANAGE } from '../../../shared/contracts/security';

const CO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const READ_AT = '2026-12-01T00:00:00.000000+00:00';

function reset(): void {
  for (const k of Object.keys(mockDb)) delete mockDb[k];
  mockAudit.length = 0;
  mockGuardCalls.length = 0;
  mockFailRead = null;
  mockFailFlagReadAfter = null;
  mockFailAudit = false;
  mockWriteFault = null;
  mockBeforeWrite = null;
  mockAfterWrite = null;
  mockWriteStatus = null;
  mockDbCalls = 0;
  mockFlagReads = 0;
  mockEffective = { allowed: true, reason: 'tenant_flag:flag_enabled_full_rollout' };
  mockDb.companies = [{ id: CO, name: 'Acme Ltd' }, { id: OTHER, name: 'Other Co' }];
  mockDb.feature_flags = [];
}
beforeEach(reset);

async function call(method: string, opts: { role?: string; query?: Row; body?: Row } = {}) {
  const res: any = { statusCode: 0, body: null, setHeader() {}, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  const req: any = { method, headers: opts.role ? { 'x-test-role': opts.role } : {}, query: opts.query ?? {}, body: opts.body ?? {} };
  await (handler as any)(req, res);
  return res;
}
const SA = 'SUPER_ADMIN';
const flag = (org: string, enabled: boolean, extra: Row = {}): Row =>
  ({ id: `f-${org}-${String(enabled)}`, organization_id: org, flag_key: 'prospect_import', enabled, rationale: null,
    rollout_cohort: null, rollout_percent: null, created_by: 'creator-0', activated_by: null, reverted_by: null,
    activated_at: null, reverted_at: null, updated_at: READ_AT, ...extra });

describe('who may use it', () => {
  it.each([
    ['signed out', undefined, 401],
    ['a Company Admin', 'COMPANY_ADMIN', 403],
    ['a Member', 'CONTENT_CREATOR', 403],
  ])('%s is refused before any database access (GET and POST)', async (_l, role, status) => {
    const g = await call('GET', { role, query: { companyId: CO } });
    const p = await call('POST', { role, body: { companyId: CO, action: 'grant' } });
    expect(g.statusCode).toBe(status);
    expect(p.statusCode).toBe(status);
    expect(mockDbCalls).toBe(0);
    expect(mockDb.feature_flags).toHaveLength(0);
  });

  it('N3: POST is an entitlement write: BILLING_PLAN_MANAGE with platform authority and step-up', async () => {
    await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(mockGuardCalls).toEqual([expect.objectContaining({
      capability: BILLING_PLAN_MANAGE, requirePlatformAuthority: true, requireStepUp: true,
    })]);
  });

  it('GET stays the read-only Super Admin check (no capability guard)', async () => {
    await call('GET', { role: SA, query: { companyId: CO } });
    expect(mockGuardCalls).toHaveLength(0);
  });
});

describe('GET — the company state, never guessed', () => {
  it('no row: not_set, with the company name and the effective gate answer (N2)', async () => {
    mockEffective = { allowed: false, reason: 'tenant_flag:no_flag_row' };
    const r = await call('GET', { role: SA, query: { companyId: CO } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ companyId: CO, companyName: 'Acme Ltd', access: { state: 'not_set' },
      effective: { allowed: false, reason: 'tenant_flag:no_flag_row' } });
  });

  it('N2: an effective gate that throws is reported as null (unknown), never as allowed', async () => {
    mockEffective = new Error('boom');
    const r = await call('GET', { role: SA, query: { companyId: CO } });
    expect(r.statusCode).toBe(200);
    expect(r.body.effective).toBeNull();
  });

  it('an enabled row: enabled; a disabled row: suspended with its reason', async () => {
    mockDb.feature_flags.push(flag(CO, true), flag(OTHER, false, { rationale: 'Unpaid invoice', reverted_by: 'sa-0' }));
    expect((await call('GET', { role: SA, query: { companyId: CO } })).body.access).toMatchObject({ state: 'enabled' });
    expect((await call('GET', { role: SA, query: { companyId: OTHER } })).body.access)
      .toMatchObject({ state: 'suspended', reason: 'Unpaid invoice', changedBy: 'sa-0' });
  });

  it.each([
    ['a cohort', { rollout_cohort: 'beta' }],
    ['a percent below 100', { rollout_percent: 50 }],
    ['a percent of 0', { rollout_percent: 0 }],
  ])('N1: an enabled row with %s is restricted (the gate will refuse), never enabled', async (_l, extra) => {
    mockDb.feature_flags.push(flag(CO, true, extra));
    const access = (await call('GET', { role: SA, query: { companyId: CO } })).body.access;
    expect(access.state).toBe('restricted');
    expect(access).toMatchObject({ rolloutCohort: (extra as Row).rollout_cohort ?? null, rolloutPercent: (extra as Row).rollout_percent ?? null });
  });

  it('N1 CONTROL: an enabled row with percent 100 and no cohort is enabled', async () => {
    mockDb.feature_flags.push(flag(CO, true, { rollout_percent: 100 }));
    expect((await call('GET', { role: SA, query: { companyId: CO } })).body.access.state).toBe('enabled');
  });

  it('N7: "changed by" is the last actor field, never created_by', async () => {
    mockDb.feature_flags.push(flag(CO, true, { created_by: 'creator-0', activated_by: 'sa-7', activated_at: '2026-12-02T00:00:00Z' }));
    mockDb.feature_flags.push(flag(OTHER, true, { created_by: 'creator-0' }));
    expect((await call('GET', { role: SA, query: { companyId: CO } })).body.access)
      .toMatchObject({ changedBy: 'sa-7', changedAt: '2026-12-02T00:00:00Z' });
    expect((await call('GET', { role: SA, query: { companyId: OTHER } })).body.access).toMatchObject({ changedBy: null });
  });

  it('an unreadable flag read is 503, never not_set', async () => {
    mockFailRead = 'feature_flags';
    const r = await call('GET', { role: SA, query: { companyId: CO } });
    expect(r.statusCode).toBe(503);
    expect(JSON.stringify(r.body)).not.toContain('not_set');
  });

  it('two rows for the key is unreadable (503), never one of them', async () => {
    mockDb.feature_flags.push(flag(CO, true), flag(CO, false, { id: 'dup' }));
    expect((await call('GET', { role: SA, query: { companyId: CO } })).statusCode).toBe(503);
  });

  it('a malformed company id is 400; an unknown company is 404; an unreadable company read is 503', async () => {
    expect((await call('GET', { role: SA, query: { companyId: 'not-a-uuid' } })).statusCode).toBe(400);
    expect((await call('GET', { role: SA, query: { companyId: '33333333-3333-4333-8333-333333333333' } })).statusCode).toBe(404);
    mockFailRead = 'companies';
    expect((await call('GET', { role: SA, query: { companyId: CO } })).statusCode).toBe(503);
  });
});

describe('POST — grant / suspend / clear', () => {
  it('grant on no row inserts an enabled row (created_by + activated_by = actor), reports the state read back, audits it', async () => {
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ ok: true, access: { state: 'enabled', changedBy: 'sa-1' }, audit: 'recorded', effective: { allowed: true } });
    expect(mockDb.feature_flags).toEqual([expect.objectContaining({
      organization_id: CO, flag_key: 'prospect_import', enabled: true, created_by: 'sa-1', activated_by: 'sa-1',
    })]);
    expect(mockAudit).toEqual([expect.objectContaining({
      actorUserId: 'sa-1', action: 'PROSPECT_IMPORT_ACCESS_GRANT', targetType: 'company', targetId: CO,
      metadata: expect.objectContaining({ previous_state: 'not_set', new_state: 'enabled' }),
    })]);
  });

  it('N7 + N1: grant on a suspended, restricted row keeps created_by, clears the restriction and the reason', async () => {
    mockDb.feature_flags.push(flag(CO, false, { rationale: 'Unpaid', rollout_cohort: 'beta', rollout_percent: 10, reverted_by: 'sa-0' }));
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(200);
    expect(r.body.access).toMatchObject({ state: 'enabled', changedBy: 'sa-1' });
    expect(mockDb.feature_flags[0]).toMatchObject({
      enabled: true, created_by: 'creator-0', activated_by: 'sa-1', rollout_cohort: null, rollout_percent: null, rationale: null,
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['too long', 'x'.repeat(501)],
  ])('suspend with a %s reason is 400 and writes nothing', async (_l, reason) => {
    mockDb.feature_flags.push(flag(CO, true));
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'suspend', reason } });
    expect(r.statusCode).toBe(400);
    expect(r.body).toMatchObject({ error: 'REASON_REQUIRED' });
    expect(mockDb.feature_flags[0]).toMatchObject({ enabled: true, rationale: null });
    expect(mockAudit).toHaveLength(0);
  });

  it('suspend with a reason disables the row, stores the reason, keeps created_by, and audits both', async () => {
    mockDb.feature_flags.push(flag(CO, true));
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'suspend', reason: '  Unpaid invoice  ' } });
    expect(r.statusCode).toBe(200);
    expect(r.body.access).toMatchObject({ state: 'suspended', reason: 'Unpaid invoice', changedBy: 'sa-1' });
    expect(mockDb.feature_flags[0]).toMatchObject({ enabled: false, rationale: 'Unpaid invoice', created_by: 'creator-0', reverted_by: 'sa-1' });
    expect(mockAudit[0]).toMatchObject({ action: 'PROSPECT_IMPORT_ACCESS_SUSPEND', metadata: expect.objectContaining({ reason: 'Unpaid invoice', previous_state: 'enabled', new_state: 'suspended' }) });
  });

  it('clear without an explicit confirmation is 400 and writes nothing', async () => {
    mockDb.feature_flags.push(flag(CO, false));
    for (const confirm of [undefined, false, 'true', 1]) {
      const r = await call('POST', { role: SA, body: { companyId: CO, action: 'clear', confirm } });
      expect(r.statusCode).toBe(400);
      expect(r.body).toMatchObject({ error: 'CONFIRM_REQUIRED' });
    }
    expect(mockDb.feature_flags).toHaveLength(1);
  });

  it('clear with confirm:true deletes ONLY this company\'s prospect_import row; the audit carries the row count (N5)', async () => {
    mockDb.feature_flags.push(
      flag(CO, false),
      { id: 'other-key', organization_id: CO, flag_key: 'lead_ingestion', enabled: true, updated_at: READ_AT },
      flag(OTHER, true),
    );
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'clear', confirm: true } });
    expect(r.statusCode).toBe(200);
    expect(r.body.access).toEqual({ state: 'not_set' });
    expect(mockDb.feature_flags.map((f) => f.id).sort()).toEqual(['f-' + OTHER + '-true', 'other-key'].sort());
    expect(mockAudit[0]).toMatchObject({ action: 'PROSPECT_IMPORT_ACCESS_CLEAR',
      metadata: expect.objectContaining({ previous_state: 'suspended', new_state: 'not_set', deleted_rows: 1 }) });
  });

  it('no change is made while the current state is unreadable (503, "Nothing was changed")', async () => {
    mockFailRead = 'feature_flags';
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(503);
    expect(r.body.message).toMatch(/Nothing was changed/);
    expect(mockDb.feature_flags).toHaveLength(0);
    expect(mockAudit).toHaveLength(0);
  });

  it('a failed audit is never a clean success: the change stands and the answer says audit failed', async () => {
    mockFailAudit = true;
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ access: { state: 'enabled' }, audit: 'failed' });
  });

  it('an unknown action is 400; an unknown company is 404; both write nothing', async () => {
    expect((await call('POST', { role: SA, body: { companyId: CO, action: 'delete_all' } })).statusCode).toBe(400);
    expect((await call('POST', { role: SA, body: { companyId: '33333333-3333-4333-8333-333333333333', action: 'grant' } })).statusCode).toBe(404);
    expect(mockDb.feature_flags).toHaveLength(0);
  });

  it('any other method is 405', async () => {
    expect((await call('DELETE', { role: SA, body: { companyId: CO } })).statusCode).toBe(405);
  });
});

describe('B1 — a change that may have been applied is never reported as "not made"', () => {
  const UNCONFIRMED = /may have been applied/i;
  function expectUnconfirmed(r: any, action: string, writeProven: boolean) {
    expect(r.statusCode).toBe(500);
    expect(r.body).toMatchObject({ error: 'CHANGE_UNCONFIRMED' });
    expect(r.body.message).toMatch(UNCONFIRMED);
    expect(r.body.message).toMatch(/reload/i);
    expect(JSON.stringify(r.body)).not.toMatch(/Nothing was changed|could not be saved/i);
    // audited BEFORE the answer, with the outcome unknown
    expect(mockAudit).toEqual([expect.objectContaining({
      actorUserId: 'sa-1', action: `PROSPECT_IMPORT_ACCESS_${action}`, targetId: CO,
      metadata: expect.objectContaining({ new_state: 'unknown', write_proven: writeProven }),
    })]);
  }

  it('the read-back fails after a successful write: CHANGE_UNCONFIRMED, audited (write proven)', async () => {
    mockFailFlagReadAfter = 2; // read 1 = before, read 2 = the read-back
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expectUnconfirmed(r, 'GRANT', true);
    expect(mockDb.feature_flags).toEqual([expect.objectContaining({ enabled: true })]); // it WAS applied
  });

  it('the write applies but its answer is lost (throws): CHANGE_UNCONFIRMED, audited', async () => {
    mockDb.feature_flags.push(flag(CO, true));
    mockWriteFault = 'lost';
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'suspend', reason: 'Unpaid' } });
    expectUnconfirmed(r, 'SUSPEND', false);
    expect(mockDb.feature_flags[0]).toMatchObject({ enabled: false }); // it WAS applied
  });

  it('the write answers an error: CHANGE_UNCONFIRMED (its effect is not proven either way), audited', async () => {
    mockDb.feature_flags.push(flag(CO, false));
    mockWriteFault = 'error';
    expectUnconfirmed(await call('POST', { role: SA, body: { companyId: CO, action: 'clear', confirm: true } }), 'CLEAR', false);
  });

  it('a failed audit on that path is reported too', async () => {
    mockFailFlagReadAfter = 2;
    mockFailAudit = true;
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(500);
    expect(r.body).toMatchObject({ error: 'CHANGE_UNCONFIRMED', audit: 'failed' });
  });
});

describe('N4 — the write is conditional on the row as read', () => {
  const STATE_CHANGED = { error: 'STATE_CHANGED' };

  it.each([
    ['grant', { action: 'grant' }],
    ['suspend', { action: 'suspend', reason: 'Unpaid' }],
    ['clear', { action: 'clear', confirm: true }],
  ])('%s on a row changed by someone else since the read: 409, nothing written by us, nothing audited', async (_l, body) => {
    mockDb.feature_flags.push(flag(CO, true));
    mockBeforeWrite = () => { Object.assign(mockDb.feature_flags[0], { enabled: true, rationale: 'theirs', updated_at: '2026-12-10T09:59:59.000000+00:00' }); };
    const r = await call('POST', { role: SA, body: { companyId: CO, ...body } });
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject(STATE_CHANGED);
    expect(r.body.message).toMatch(/reload/i);
    expect(mockDb.feature_flags).toEqual([expect.objectContaining({ enabled: true, rationale: 'theirs' })]);
    expect(mockAudit).toHaveLength(0);
  });

  it('grant on no row when someone else creates it first (unique violation): 409, theirs stands', async () => {
    mockBeforeWrite = () => { mockDb.feature_flags.push(flag(CO, false, { rationale: 'theirs' })); };
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject(STATE_CHANGED);
    expect(mockDb.feature_flags).toEqual([expect.objectContaining({ enabled: false, rationale: 'theirs' })]);
    expect(mockAudit).toHaveLength(0);
  });

  it('CONTROL: an unchanged row is written (exactly one row)', async () => {
    mockDb.feature_flags.push(flag(CO, true));
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'suspend', reason: 'Unpaid' } });
    expect(r.statusCode).toBe(200);
    expect(mockDb.feature_flags[0]).toMatchObject({ enabled: false });
  });
});

describe('A2 G2 (CT 2026-12-10) — the six follow-ups', () => {
  it('1: a gate that could not EVALUATE (flag_evaluation_failed) is null ("could not be checked"), never a denial', async () => {
    mockEffective = { allowed: false, reason: 'flag_evaluation_failed:feature_flags_read_error' };
    const g = await call('GET', { role: SA, query: { companyId: CO } });
    expect(g.statusCode).toBe(200);
    expect(g.body.effective).toBeNull();
    mockEffective = { allowed: false, reason: 'ingestion:flag_evaluation_failed' };
    const p = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(p.statusCode).toBe(200);
    expect(p.body.effective).toBeNull();
  });

  it('1 CONTROL: a real denial is still reported as a denial', async () => {
    mockEffective = { allowed: false, reason: 'tenant_flag:no_flag_row' };
    const g = await call('GET', { role: SA, query: { companyId: CO } });
    expect(g.body.effective).toEqual({ allowed: false, reason: 'tenant_flag:no_flag_row' });
  });

  it('2: a proven write whose read-back shows a later change by someone else reports BOTH (intended vs read back)', async () => {
    mockDb.feature_flags.push(flag(CO, false));
    mockAfterWrite = () => { Object.assign(mockDb.feature_flags[0], { enabled: false, rationale: 'theirs', updated_at: '2026-12-10T09:59:59.000000+00:00' }); };
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ writeProven: true, intendedState: 'enabled', access: { state: 'suspended' } });
    expect(mockAudit[0]).toMatchObject({ metadata: expect.objectContaining({
      write_proven: true, intended_state: 'enabled', new_state: 'suspended', previous_state: 'suspended',
    }) });
  });

  it('2 CONTROL: a normal write reports intended = read back, write proven', async () => {
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    expect(r.body).toMatchObject({ writeProven: true, intendedState: 'enabled', access: { state: 'enabled' } });
    expect(mockAudit[0]).toMatchObject({ metadata: expect.objectContaining({ write_proven: true, intended_state: 'enabled', new_state: 'enabled' }) });
  });

  it('5: clear with no row is a no-op: 200 nothing-to-clear, no write, NO audit row', async () => {
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'clear', confirm: true } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ ok: true, changed: false, outcome: 'NOTHING_TO_CLEAR', access: { state: 'not_set' } });
    expect(mockAudit).toHaveLength(0);
    expect(mockDb.feature_flags).toHaveLength(0);
  });

  it('5 CONTROL: clear with a row still deletes it and audits it (changed: true)', async () => {
    mockDb.feature_flags.push(flag(CO, true));
    const r = await call('POST', { role: SA, body: { companyId: CO, action: 'clear', confirm: true } });
    expect(r.body).toMatchObject({ ok: true, changed: true, access: { state: 'not_set' } });
    expect(mockAudit).toHaveLength(1);
  });

  it.each([
    ['an insert answered 200 (not 201)', null, 200, { action: 'grant' }],
    ['an update answered 201 (not 200)', true, 201, { action: 'suspend', reason: 'Unpaid' }],
    ['a delete answered 201 (not 200)', true, 201, { action: 'clear', confirm: true }],
  ])('6: %s is not a proven write: CHANGE_UNCONFIRMED, audited', async (_l, existing, status, body) => {
    if (existing) mockDb.feature_flags.push(flag(CO, true));
    mockWriteStatus = status as number;
    const r = await call('POST', { role: SA, body: { companyId: CO, ...body } });
    expect(r.statusCode).toBe(500);
    expect(r.body).toMatchObject({ error: 'CHANGE_UNCONFIRMED' });
    expect(mockAudit[0]).toMatchObject({ metadata: expect.objectContaining({ new_state: 'unknown', write_proven: false }) });
  });
});

describe('A2 G2 item 3 — the step-up names THIS action, at the same strength', () => {
  it('POST passes a route-specific stepUpOverride: the BILLING_PLAN_MANAGE strength, its own reason', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getStepUpPolicy } = jest.requireActual('../../security/stepup/StepUpPolicyRegistry');
    const registered = getStepUpPolicy(BILLING_PLAN_MANAGE);
    expect(registered).not.toBeNull(); // the scenario exists: a registered policy to match
    await call('POST', { role: SA, body: { companyId: CO, action: 'grant' } });
    const override = mockGuardCalls[0]?.stepUpOverride as Row | undefined;
    expect(override).toBeDefined();
    const { reason: overrideReason, ...overrideStrength } = override as Row;
    const { reason: registeredReason, ...registeredStrength } = registered as Row;
    expect(overrideStrength).toEqual(registeredStrength);
    expect(overrideStrength).toMatchObject({ phishingResistantOnly: true, trustedDeviceRequired: true, maxAgeSeconds: 600 });
    expect(overrideReason).toMatch(/CSV import access/);
    expect(overrideReason).not.toMatch(/pricing/i);
    expect(registeredReason).toMatch(/pricing plans/); // the shared registry is untouched
  });
});
