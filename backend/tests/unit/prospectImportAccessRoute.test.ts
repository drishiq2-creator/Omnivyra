/**
 * GAP-CSV-01 / A2 (owner 2026-12-09): /api/super-admin/prospect-import-access — the Super Admin grants, suspends
 * (reason required, stored in feature_flags.rationale) and clears (confirmed) CSV import for ONE company. Pins:
 *   - only a platform Super Admin reaches it (Company Admin / Member / signed-out refused BEFORE any DB access);
 *   - an unreadable state is 503, never "not set"; no change is made while the state is unknown;
 *   - clear deletes ONLY that company's prospect_import row;
 *   - every change is audited (who, what, when, reason, previous state), and a failed audit is never a clean success.
 */
export {};

type Row = Record<string, unknown>;
const mockDb: Record<string, Row[]> = {};
const mockAudit: Row[] = [];
let mockFailRead: string | null = null; // table whose SELECT answers an error
let mockFailAudit = false;
let mockDbCalls = 0;
let mockSeq = 0;

function mockBuilder(table: string) {
  mockDbCalls += 1;
  const filters: Array<[string, unknown]> = [];
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  let payload: Row | null = null;
  let single = false;
  let maybe = false;
  const b: Record<string, unknown> = {};
  b.select = () => b;
  b.eq = (c: string, v: unknown) => { filters.push([c, v]); return b; };
  b.limit = () => b;
  b.maybeSingle = () => { maybe = true; return b; };
  b.single = () => { single = true; return b; };
  b.insert = (p: Row) => { op = 'insert'; payload = p; return b; };
  b.update = (p: Row) => { op = 'update'; payload = p; return b; };
  b.delete = () => { op = 'delete'; return b; };
  b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
    const rows = (mockDb[table] ??= []);
    const match = (r: Row) => filters.every(([c, v]) => r[c] === v);
    let out: Row;
    if (op === 'select' && mockFailRead === table) {
      out = { data: null, error: { message: 'synthetic read failure' }, status: 500 };
    } else if (op === 'insert') {
      const r = { id: `row-${++mockSeq}`, updated_at: '2026-12-09T10:00:00.000Z', ...(payload as Row) };
      rows.push(r);
      out = { data: single ? r : [r], error: null, status: 201 };
    } else if (op === 'update') {
      const hit = rows.filter(match);
      hit.forEach((r) => Object.assign(r, payload, { updated_at: '2026-12-09T11:00:00.000Z' }));
      out = { data: single ? (hit[0] ?? null) : hit, error: null, status: 200 };
    } else if (op === 'delete') {
      const keep = rows.filter((r) => !match(r));
      const removed = rows.length - keep.length;
      mockDb[table] = keep;
      out = { data: null, error: null, status: 204, count: removed };
    } else {
      const hit = rows.filter(match).map((r) => ({ ...r }));
      out = { data: maybe || single ? (hit[0] ?? null) : hit, error: null, status: 200 };
    }
    return Promise.resolve(out).then(res, rej);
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
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/super-admin/prospect-import-access';

const CO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function reset(): void {
  for (const k of Object.keys(mockDb)) delete mockDb[k];
  mockAudit.length = 0;
  mockFailRead = null;
  mockFailAudit = false;
  mockDbCalls = 0;
  mockDb.companies = [{ id: CO }, { id: OTHER }];
  mockDb.feature_flags = [];
}
beforeEach(reset);

async function call(method: string, opts: { role?: string; query?: Row; body?: Row } = {}) {
  const res: any = { statusCode: 0, body: null, setHeader() {}, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  const req: any = { method, headers: opts.role ? { 'x-test-role': opts.role } : {}, query: opts.query ?? {}, body: opts.body ?? {} };
  await (handler as any)(req, res);
  return res;
}
const flag = (org: string, enabled: boolean, extra: Row = {}): Row =>
  ({ id: `f-${org}-${String(enabled)}`, organization_id: org, flag_key: 'prospect_import', enabled, rationale: null, updated_at: '2026-12-01T00:00:00.000Z', ...extra });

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
});

describe('GET — the company state, never guessed', () => {
  it('no row: not_set', async () => {
    const r = await call('GET', { role: 'SUPER_ADMIN', query: { companyId: CO } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ companyId: CO, access: { state: 'not_set' } });
  });

  it('an enabled row: enabled; a disabled row: suspended with its reason', async () => {
    mockDb.feature_flags.push(flag(CO, true), flag(OTHER, false, { rationale: 'Unpaid invoice', activated_by: 'sa-0' }));
    expect((await call('GET', { role: 'SUPER_ADMIN', query: { companyId: CO } })).body.access).toMatchObject({ state: 'enabled' });
    expect((await call('GET', { role: 'SUPER_ADMIN', query: { companyId: OTHER } })).body.access)
      .toMatchObject({ state: 'suspended', reason: 'Unpaid invoice', changedBy: 'sa-0' });
  });

  it('an unreadable flag read is 503, never not_set', async () => {
    mockFailRead = 'feature_flags';
    const r = await call('GET', { role: 'SUPER_ADMIN', query: { companyId: CO } });
    expect(r.statusCode).toBe(503);
    expect(JSON.stringify(r.body)).not.toContain('not_set');
  });

  it('two rows for the key is unreadable (503), never one of them', async () => {
    mockDb.feature_flags.push(flag(CO, true), flag(CO, false, { id: 'dup' }));
    expect((await call('GET', { role: 'SUPER_ADMIN', query: { companyId: CO } })).statusCode).toBe(503);
  });

  it('a malformed company id is 400; an unknown company is 404; an unreadable company read is 503', async () => {
    expect((await call('GET', { role: 'SUPER_ADMIN', query: { companyId: 'not-a-uuid' } })).statusCode).toBe(400);
    expect((await call('GET', { role: 'SUPER_ADMIN', query: { companyId: '33333333-3333-4333-8333-333333333333' } })).statusCode).toBe(404);
    mockFailRead = 'companies';
    expect((await call('GET', { role: 'SUPER_ADMIN', query: { companyId: CO } })).statusCode).toBe(503);
  });
});

describe('POST — grant / suspend / clear', () => {
  it('grant creates an enabled row, reports the state read back, and audits it', async () => {
    const r = await call('POST', { role: 'SUPER_ADMIN', body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ ok: true, access: { state: 'enabled' }, audit: 'recorded' });
    expect(mockDb.feature_flags).toEqual([expect.objectContaining({ organization_id: CO, flag_key: 'prospect_import', enabled: true })]);
    expect(mockAudit).toEqual([expect.objectContaining({
      actorUserId: 'sa-1', action: 'PROSPECT_IMPORT_ACCESS_GRANT', targetType: 'company', targetId: CO,
      metadata: expect.objectContaining({ previous_state: 'not_set', new_state: 'enabled' }),
    })]);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['too long', 'x'.repeat(501)],
  ])('suspend with a %s reason is 400 and writes nothing', async (_l, reason) => {
    mockDb.feature_flags.push(flag(CO, true));
    const r = await call('POST', { role: 'SUPER_ADMIN', body: { companyId: CO, action: 'suspend', reason } });
    expect(r.statusCode).toBe(400);
    expect(r.body).toMatchObject({ error: 'REASON_REQUIRED' });
    expect(mockDb.feature_flags[0]).toMatchObject({ enabled: true, rationale: null });
    expect(mockAudit).toHaveLength(0);
  });

  it('suspend with a reason disables the row, stores the reason, and audits both', async () => {
    mockDb.feature_flags.push(flag(CO, true));
    const r = await call('POST', { role: 'SUPER_ADMIN', body: { companyId: CO, action: 'suspend', reason: '  Unpaid invoice  ' } });
    expect(r.statusCode).toBe(200);
    expect(r.body.access).toMatchObject({ state: 'suspended', reason: 'Unpaid invoice' });
    expect(mockDb.feature_flags[0]).toMatchObject({ enabled: false, rationale: 'Unpaid invoice' });
    expect(mockAudit[0]).toMatchObject({ action: 'PROSPECT_IMPORT_ACCESS_SUSPEND', metadata: expect.objectContaining({ reason: 'Unpaid invoice', previous_state: 'enabled', new_state: 'suspended' }) });
  });

  it('clear without an explicit confirmation is 400 and writes nothing', async () => {
    mockDb.feature_flags.push(flag(CO, false));
    for (const confirm of [undefined, false, 'true', 1]) {
      const r = await call('POST', { role: 'SUPER_ADMIN', body: { companyId: CO, action: 'clear', confirm } });
      expect(r.statusCode).toBe(400);
      expect(r.body).toMatchObject({ error: 'CONFIRM_REQUIRED' });
    }
    expect(mockDb.feature_flags).toHaveLength(1);
  });

  it('clear with confirm:true deletes ONLY this company\'s prospect_import row', async () => {
    mockDb.feature_flags.push(
      flag(CO, false),
      { id: 'other-key', organization_id: CO, flag_key: 'lead_ingestion', enabled: true },
      flag(OTHER, true),
    );
    const r = await call('POST', { role: 'SUPER_ADMIN', body: { companyId: CO, action: 'clear', confirm: true } });
    expect(r.statusCode).toBe(200);
    expect(r.body.access).toEqual({ state: 'not_set' });
    expect(mockDb.feature_flags.map((f) => f.id).sort()).toEqual(['f-' + OTHER + '-true', 'other-key'].sort());
    expect(mockAudit[0]).toMatchObject({ action: 'PROSPECT_IMPORT_ACCESS_CLEAR', metadata: expect.objectContaining({ previous_state: 'suspended', new_state: 'not_set' }) });
  });

  it('no change is made while the current state is unreadable (503)', async () => {
    mockFailRead = 'feature_flags';
    const r = await call('POST', { role: 'SUPER_ADMIN', body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(503);
    expect(mockDb.feature_flags).toHaveLength(0);
    expect(mockAudit).toHaveLength(0);
  });

  it('a failed audit is never a clean success: the change stands and the answer says audit failed', async () => {
    mockFailAudit = true;
    const r = await call('POST', { role: 'SUPER_ADMIN', body: { companyId: CO, action: 'grant' } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ access: { state: 'enabled' }, audit: 'failed' });
  });

  it('an unknown action is 400; an unknown company is 404; both write nothing', async () => {
    expect((await call('POST', { role: 'SUPER_ADMIN', body: { companyId: CO, action: 'delete_all' } })).statusCode).toBe(400);
    expect((await call('POST', { role: 'SUPER_ADMIN', body: { companyId: '33333333-3333-4333-8333-333333333333', action: 'grant' } })).statusCode).toBe(404);
    expect(mockDb.feature_flags).toHaveLength(0);
  });

  it('any other method is 405', async () => {
    expect((await call('DELETE', { role: 'SUPER_ADMIN', body: { companyId: CO } })).statusCode).toBe(405);
  });
});
