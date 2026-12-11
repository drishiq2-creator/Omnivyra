/**
 * FakeTpigDb (backend/tests/helpers/fakeTpigDb.ts) models PostgREST's .range(from, to): offset paging, rows from..to
 * INCLUSIVE, taken AFTER the order. Added for G L-2 (listActiveCompanyAdminIds now pages with .order().range()); a query
 * without .range keeps offset 0 (every existing caller unchanged). This pins the helper's own semantics.
 */
import { FakeTpigDb } from '../helpers/fakeTpigDb';

function seeded() {
  const db = new FakeTpigDb();
  db.tables.user_company_roles = ['u5', 'u1', 'u4', 'u2', 'u3'].map((u) => ({ user_id: u, company_id: 'c1', status: 'active', role: 'COMPANY_ADMIN' }));
  return db;
}
const ids = (r: unknown) => ((r as { data: Array<{ user_id: string }> }).data).map((x) => x.user_id);

describe('FakeTpigDb .range (offset paging, PostgREST semantics)', () => {
  it('.range after .order returns exactly the inclusive window of the ORDERED rows', async () => {
    const db = seeded();
    const t = (from: number, to: number) => (db.table('user_company_roles') as any).select('user_id').eq('company_id', 'c1')
      .order('user_id', { ascending: true }).range(from, to);
    expect(ids(await t(0, 1))).toEqual(['u1', 'u2']);
    expect(ids(await t(2, 3))).toEqual(['u3', 'u4']);
    expect(ids(await t(4, 5))).toEqual(['u5']);          // a short last page
    expect(ids(await t(6, 7))).toEqual([]);              // past the end: an empty page, not an error
  });

  it('CONTROL: no .range = offset 0 (an existing .limit call is unchanged)', async () => {
    const db = seeded();
    const r = await (db.table('user_company_roles') as any).select('user_id').order('user_id', { ascending: true }).limit(2);
    expect(ids(r)).toEqual(['u1', 'u2']);
    const all = await (db.table('user_company_roles') as any).select('user_id').order('user_id', { ascending: true });
    expect(ids(all)).toEqual(['u1', 'u2', 'u3', 'u4', 'u5']);
  });

  it('.range honours the filters (only matching rows are paged)', async () => {
    const db = seeded();
    db.tables.user_company_roles.push({ user_id: 'u0', company_id: 'c2', status: 'active', role: 'COMPANY_ADMIN' });
    const r = await (db.table('user_company_roles') as any).select('user_id').eq('company_id', 'c1')
      .order('user_id', { ascending: true }).range(0, 0);
    expect(ids(r)).toEqual(['u1']);
  });
});
