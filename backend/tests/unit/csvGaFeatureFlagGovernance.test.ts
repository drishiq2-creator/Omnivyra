/**
 * CSV GA G1 - finding 1 (BLOCKING, found by CT): entitlement / governance flags are SUPER_ADMIN-only on the generic
 * flag route (POST /api/active-leads/feature-flags). Before the fix a COMPANY_ADMIN (it holds
 * MANAGE_LISTENING_CAPABILITIES) could upsert, activate or revert ANY flagKey for its own company - self-grant
 * prospect_import / lead_ingestion, or lift a Super Admin's suspension under GA.
 *
 * REAL: the route, rbacService.getUserRole + isSuperAdmin (over user_company_roles), the capability table,
 * featureFlagService and the write policy. DOUBLED: the database (in-memory PostgREST-like store), the session
 * (enforceCompanyAccess -> the caller id), the realtime publisher, the route factory.
 *
 * Every refusal test first proves its scenario EXISTS: the caller really is an active COMPANY_ADMIN of THIS company
 * (getUserRole), really is NOT a Super Admin (isSuperAdmin), and the role really holds the capability the route
 * checks - so a 403 cannot come from a missing membership instead of the key rule.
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
let caller = 'u-company-admin';
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: async () => ({ userId: caller }) }));
const mockPublish = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('../../services/realtimePublisherService', () => ({ publishRealtime: (...a: unknown[]) => mockPublish(...a) }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import route from '../../../pages/api/active-leads/feature-flags';
import { getUserRole, isSuperAdmin } from '../../services/rbacService';
import { hasCommunityAiCapability } from '../../services/rbac/communityAiCapabilities';
import { GOVERNED_FLAG_KEYS_INVENTORY } from '../../services/featureFlagWritePolicy';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG = '00000000-0000-4000-8000-0000000000f1';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000f2';
const CA = 'u-company-admin';
const SA = 'u-super-admin';
type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };

const post = async (body: Record<string, unknown>, as: string) => {
  caller = as;
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const req = { method: 'POST', query: {}, headers: {}, body: { companyId: ORG, ...body }, url: '/api/active-leads/feature-flags' } as unknown as NextApiRequest;
  await (route as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>)(req, r as Res);
  return r as Res;
};

const flagRow = (id: string, flag_key: string, enabled: boolean) => ({
  id, organization_id: ORG, flag_key, enabled, rollout_cohort: null, rollout_percent: null, metadata: {},
  activated_by: null, activated_at: null, reverted_at: null, reverted_by: null,
});
const row = (id: string) => db.rows('feature_flags').find((r) => r.id === id);
const flagWrites = () => db.writes.filter((w) => w.table === 'feature_flags');

beforeEach(() => {
  db.tables = {
    user_company_roles: [
      { id: 'm1', user_id: CA, company_id: ORG, role: 'COMPANY_ADMIN', status: 'active' },
      { id: 'm2', user_id: SA, company_id: ORG, role: 'SUPER_ADMIN', status: 'active' },
    ],
    feature_flags: [],
  };
  db.failTable = null; db.blankTable = null; db.reads = []; db.writes = [];
});

/** The scenario precondition every refusal below depends on. */
async function assertCallerIsCompanyAdminNotSuperAdmin() {
  const { role, error } = await getUserRole(CA, ORG);
  expect(error).toBeNull();
  expect(role).toBe('COMPANY_ADMIN');
  expect(hasCommunityAiCapability(role, 'MANAGE_LISTENING_CAPABILITIES')).toBe(true);
  expect(await isSuperAdmin(CA)).toBe(false);
}

describe.each([['prospect_import'], ['lead_ingestion']])('G1 finding 1 - %s is Super-Admin only', (key) => {
  it(`Company Admin UPSERT of ${key} -> 403, nothing written`, async () => {
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const res = await post({ action: 'upsert', flagKey: key, enabled: true }, CA);
    expect(res._status).toBe(403);
    expect(res._json.code).toBe('SUPER_ADMIN_ONLY_FLAG');
    expect(flagWrites()).toHaveLength(0);
    expect(db.rows('feature_flags')).toHaveLength(0);
  });

  it(`Company Admin ACTIVATE of ${key} by id -> 403, row unchanged`, async () => {
    db.rows('feature_flags').push(flagRow('f-1', key, false));
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const before = { ...row('f-1') };
    const res = await post({ action: 'activate', flagId: 'f-1' }, CA);
    expect(res._status).toBe(403);
    expect(res._json.code).toBe('SUPER_ADMIN_ONLY_FLAG');
    expect(flagWrites()).toHaveLength(0);
    expect(row('f-1')).toEqual(before);
  });

  it(`Company Admin re-enabling a SUSPENDED (enabled=false, reverted by the Super Admin) ${key} row -> 403, row unchanged`, async () => {
    db.rows('feature_flags').push({ ...flagRow('f-s', key, false), reverted_by: SA, reverted_at: '2026-12-07T00:00:00.000Z' });
    await assertCallerIsCompanyAdminNotSuperAdmin();
    expect(row('f-s')?.enabled).toBe(false);   // the suspension exists
    const before = { ...row('f-s') };
    const res = await post({ action: 'activate', flagId: 'f-s' }, CA);
    expect(res._status).toBe(403);
    expect(row('f-s')).toEqual(before);
    // and by upsert of the same key, the other way to flip it
    const res2 = await post({ action: 'upsert', flagKey: key, enabled: true }, CA);
    expect(res2._status).toBe(403);
    expect(row('f-s')).toEqual(before);
    expect(flagWrites()).toHaveLength(0);
  });

  it(`Company Admin REVERT of ${key} (lifting a Super Admin grant) -> 403, row unchanged`, async () => {
    db.rows('feature_flags').push(flagRow('f-g', key, true));
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const before = { ...row('f-g') };
    const res = await post({ action: 'revert', flagId: 'f-g' }, CA);
    expect(res._status).toBe(403);
    expect(row('f-g')).toEqual(before);
  });

  it(`Super Admin may upsert, revert and activate ${key}`, async () => {
    expect(await isSuperAdmin(SA)).toBe(true);
    const up = await post({ action: 'upsert', flagKey: key, enabled: false }, SA);
    expect(up._status).toBe(200);
    const id = String(db.rows('feature_flags').find((r) => r.flag_key === key)?.id);
    expect(db.rows('feature_flags').find((r) => r.id === id)?.enabled).toBe(false);
    const act = await post({ action: 'activate', flagId: id }, SA);
    expect(act._status).toBe(200);
    expect(row(id)?.enabled).toBe(true);
    const rev = await post({ action: 'revert', flagId: id }, SA);
    expect(rev._status).toBe(200);
    expect(row(id)?.enabled).toBe(false);
  });
});

describe('G1 finding 1 - every inventoried governance key is refused to a Company Admin', () => {
  it.each(GOVERNED_FLAG_KEYS_INVENTORY.map((k) => [k]))('%s: upsert 403', async (key) => {
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const res = await post({ action: 'upsert', flagKey: key, enabled: true }, CA);
    expect(res._status).toBe(403);
    expect(flagWrites()).toHaveLength(0);
  });

  it('a key NO code reads yet is refused too (allow-list, not deny-list): pre-seeding a future gate is closed', async () => {
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const res = await post({ action: 'upsert', flagKey: 'some_future_gate', enabled: true }, CA);
    expect(res._status).toBe(403);
  });
});

describe('G1 finding 1 - activate/revert resolve the key first and fail closed', () => {
  it('flag key unreadable (DB error) -> 503, nothing written', async () => {
    db.rows('feature_flags').push(flagRow('f-1', 'prospect_import', false));
    await assertCallerIsCompanyAdminNotSuperAdmin();
    db.failTable = 'feature_flags';
    const res = await post({ action: 'activate', flagId: 'f-1' }, CA);
    db.failTable = null;
    expect(res._status).toBe(503);
    expect(flagWrites()).toHaveLength(0);
    expect(row('f-1')?.enabled).toBe(false);
  });

  it('flag key blank answer (postgrest blank 404 -> 204) -> 503, never "absent"', async () => {
    db.rows('feature_flags').push(flagRow('f-1', 'prospect_import', false));
    await assertCallerIsCompanyAdminNotSuperAdmin();
    db.blankTable = 'feature_flags';
    const res = await post({ action: 'activate', flagId: 'f-1' }, CA);
    db.blankTable = null;
    expect(res._status).toBe(503);
    expect(row('f-1')?.enabled).toBe(false);
  });

  it("another company's row id is not found for this company (404), and is unchanged", async () => {
    db.rows('feature_flags').push({ ...flagRow('f-x', 'apollo_field_groups', true), organization_id: OTHER_ORG });
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const res = await post({ action: 'revert', flagId: 'f-x' }, CA);
    expect(res._status).toBe(404);
    expect(row('f-x')?.enabled).toBe(true);
  });
});

describe('G1 finding 1 - CONTROL: a company-manageable (key, action) is still allowed for a Company Admin', () => {
  it('Company Admin REVERT of apollo_field_groups (back to the default selection) -> 200, row reverted', async () => {
    db.rows('feature_flags').push(flagRow('f-a', 'apollo_field_groups', true));
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const res = await post({ action: 'revert', flagId: 'f-a' }, CA);
    expect(res._status).toBe(200);
    expect(row('f-a')?.enabled).toBe(false);
    expect(row('f-a')?.reverted_by).toBe(CA);
  });

  it('Company Admin EVALUATE of prospect_import (read only) is unchanged -> 200', async () => {
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const res = await post({ action: 'evaluate', flagKey: 'prospect_import' }, CA);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ enabled: false, reason: 'no_flag_row' });
  });

  it('a role WITHOUT the capability is still refused before any key rule (FORBIDDEN_ROLE)', async () => {
    db.tables.user_company_roles.push({ id: 'm3', user_id: 'u-viewer', company_id: ORG, role: 'VIEW_ONLY', status: 'active' });
    const res = await post({ action: 'revert', flagId: 'f-a' }, 'u-viewer');
    expect(res._status).toBe(403);
    expect(res._json.error).toBe('FORBIDDEN_ROLE');
  });
});

describe('G1 item (5) - a DB error never reaches the feature-flag route body', () => {
  // No quote characters: JSON.stringify escapes them and a body check on the escaped text would pass vacuously.
  const SECRET = 'ZZQ7_RAW_PG duplicate key violates ff_secret_constraint on host db-internal-7';
  it('Super Admin upsert whose INSERT fails -> 500 with a stable message; the DB text only in the server log', async () => {
    const original = db.table.bind(db);
    const spy = jest.spyOn(db, 'table').mockImplementation((name: string) => {
      const b = original(name) as Record<string, any>;
      if (name !== 'feature_flags') return b;
      let inserting = false;
      const insert = b.insert, single = b.single;
      b.insert = (p: unknown) => { inserting = true; insert(p); return b; };
      b.single = async () => (inserting ? { data: null, error: { message: SECRET }, status: 500 } : single());
      return b;
    });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await isSuperAdmin(SA)).toBe(true);
      const res = await post({ action: 'upsert', flagKey: 'prospect_import', enabled: true }, SA);
      // The scenario exists: the write really failed with the injected DB text (logged), and nothing was stored.
      expect(logged.mock.calls.some((c) => c.map(String).join(' ').includes(SECRET))).toBe(true);
      expect(db.rows('feature_flags')).toHaveLength(0);
      expect(res._status).toBe(500);
      expect(JSON.stringify(res._json)).not.toContain(SECRET);
      expect(JSON.stringify(res._json)).not.toContain('ZZQ7');
      expect(res._json.error).toBe('Feature flag action failed');
    } finally { spy.mockRestore(); logged.mockRestore(); }
  });
});


/* ── G review (CSV GA 10f54865d) N-1 / N-2: G's probes PA / PB / PC, adopted verbatim ── */
describe('G N-1 - apollo_field_groups is REVERT-only for a Company Admin (the ACTION half of the allow-list)', () => {
  it('PA Company Admin UPSERT of apollo_field_groups (would skip the vendor_data acknowledgement) -> 403, nothing written', async () => {
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const res = await post({ action: 'upsert', flagKey: 'apollo_field_groups', enabled: true, metadata: { groups: ['contact_email'] } }, CA);
    expect(res._status).toBe(403);
    expect(res._json.code).toBe('SUPER_ADMIN_ONLY_FLAG');
    expect(flagWrites()).toHaveLength(0);
  });
  it('PB Company Admin ACTIVATE of apollo_field_groups -> 403, row unchanged', async () => {
    db.rows('feature_flags').push(flagRow('f-a', 'apollo_field_groups', false));
    await assertCallerIsCompanyAdminNotSuperAdmin();
    const res = await post({ action: 'activate', flagId: 'f-a' }, CA);
    expect(res._status).toBe(403);
    expect(row('f-a')?.enabled).toBe(false);
  });
});

describe('G N-2 - expectedFlagKey: a key authorised on the read is the only key the write can touch', () => {
  it('PC the row behind the id becomes prospect_import between the key read and the revert -> the governance row is NOT reverted', async () => {
    db.rows('feature_flags').push(flagRow('f-a', 'apollo_field_groups', true));
    await assertCallerIsCompanyAdminNotSuperAdmin();
    let flagCalls = 0;
    const original = db.table.bind(db);
    const spy = jest.spyOn(db, 'table').mockImplementation((name: string) => {
      if (name === 'feature_flags' && ++flagCalls === 2) {
        // call 1 = readFeatureFlagKeyById (saw apollo_field_groups); before call 2 (the update) the row is swapped.
        const r = db.rows('feature_flags').find((x) => x.id === 'f-a')!;
        r.flag_key = 'prospect_import';
      }
      return original(name);
    });
    let res: Res;
    try {
      res = await post({ action: 'revert', flagId: 'f-a' }, CA);
    } finally {
      spy.mockRestore();
    }
    expect(flagCalls).toBeGreaterThanOrEqual(2); // the scenario exists: the swap happened before the write
    expect(row('f-a')?.flag_key).toBe('prospect_import');
    expect(row('f-a')?.enabled).toBe(true); // a Super-Admin grant a Company Admin could not revert directly
    expect(res!._status).toBe(409);          // N-3: and the zero-row answer is not a 200
  });
});

/* ── G N-3: a zero-row activate / revert is never "ok" and never published ── */
describe('G N-3 - activate / revert that changed NO row -> 409 FLAG_NOT_CHANGED, no realtime event', () => {
  beforeEach(() => mockPublish.mockClear());
  it.each(['activate', 'revert'] as const)('%s (Super Admin) of an id that matches NO row of this company -> 409, nothing published', async (action) => {
    db.rows('feature_flags').push({ ...flagRow('f-other', 'some_feature', true), organization_id: OTHER_ORG });
    expect(await isSuperAdmin(SA)).toBe(true);                                   // the scenario: the write path, not a refusal
    const res = await post({ action, flagId: 'f-other' }, SA);
    expect(res._status).toBe(409);
    expect(res._json).toEqual({ error: 'FLAG_NOT_CHANGED', code: 'FLAG_NOT_CHANGED' });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(db.rows('feature_flags').find((r) => r.id === 'f-other')?.enabled).toBe(true);
  });
  it.each(['activate', 'revert'] as const)('CONTROL %s that changes the row -> 200 with the flag, one event naming the key', async (action) => {
    db.rows('feature_flags').push(flagRow('f-s', 'some_feature', action === 'revert'));
    const res = await post({ action, flagId: 'f-s' }, SA);
    expect(res._status).toBe(200);
    expect((res._json.flag as { flag_key?: string })?.flag_key).toBe('some_feature');
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect((mockPublish.mock.calls[0][0] as { payload: { flag_key: string } }).payload.flag_key).toBe('some_feature');
  });
});
