/**
 * G L-2 + G2-1..G2-3 (decision F review): listActiveCompanyAdminIds (tpig/adminRequestNotifier.ts) must never return a
 * partial admin list. It used to apply `.limit(500)` BEFORE its role filter (done in JS), silently dropping admins past
 * the first 500 active role rows. It now KEYSET-pages by user_id (unique within company + active; ordered and compared
 * by the database), ends ONLY on an EMPTY page (a PostgREST max-rows cap below the page size cannot cut it short), and
 * refuses (AdminListUnreadable) past the page cap, on any failing page, or on a row without a usable cursor.
 * Mocked: an in-memory user_company_roles that honours eq / order / gt / limit and a server max-rows cap, records every
 * .order and .gt call, and returns rows SHUFFLED unless they were ordered by user_id - so dropping the order fails.
 */
type RoleRow = { user_id: unknown; role: unknown; company_id: string; status: string };
const mockDb: {
  rows: RoleRow[]; maxRows: number; failOnCall: number | null;
  calls: Array<{ orders: string[]; gt: unknown; limit: number | null }>;
} = { rows: [], maxRows: Infinity, failOnCall: null, calls: [] };

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (name: string) => {
    if (name !== 'user_company_roles') throw new Error(`unexpected table ${name}`);
    const filters: Array<(r: RoleRow) => boolean> = [];
    const orders: string[] = [];
    let gt: unknown = null;
    let limitN: number | null = null;
    const b: any = {
      select: () => b,
      eq: (c: keyof RoleRow, v: unknown) => { filters.push((r) => r[c] === v); return b; },
      order: (c: string) => { orders.push(c); return b; },
      gt: (c: keyof RoleRow, v: unknown) => { gt = v; filters.push((r) => r[c] != null && String(r[c]) > String(v)); return b; },
      limit: (n: number) => { limitN = n; return b; },
      range: () => { throw new Error('offset paging is not used (G2-2: keyset)'); },
      then: (res: (v: unknown) => void) => {
        const call = mockDb.calls.length;
        mockDb.calls.push({ orders: [...orders], gt, limit: limitN });
        if (mockDb.failOnCall === call) return res({ data: null, error: { message: 'down' }, status: 500 });
        let match = mockDb.rows.filter((r) => filters.every((f) => f(r)));
        if (orders[0] === 'user_id') match = [...match].sort((a, c) => (String(a.user_id) < String(c.user_id) ? -1 : String(a.user_id) > String(c.user_id) ? 1 : 0));
        else match = [...match].reverse();   // unordered: the database returns ANY order (here: reversed)
        const n = Math.min(limitN ?? Infinity, mockDb.maxRows);
        return res({ data: match.slice(0, n).map((r) => ({ user_id: r.user_id, role: r.role })), error: null, status: 200 });
      },
    };
    return b;
  },
}));

import { listActiveCompanyAdminIds, AdminListUnreadable, ADMIN_LIST_PAGE, ADMIN_LIST_MAX_PAGES } from '../../services/tpig/adminRequestNotifier';

const ORG = '11111111-1111-4111-8111-111111111111';
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const member = (n: number): RoleRow => ({ user_id: uid(n), role: 'CONTENT_CREATOR', company_id: ORG, status: 'active' });
const admin = (n: number): RoleRow => ({ user_id: uid(n), role: 'COMPANY_ADMIN', company_id: ORG, status: 'active' });
/** the fixture in INSERTION order that is NOT user_id order (the database must order it) */
const shuffled = (rows: RoleRow[]) => [...rows].sort((a, b) => (String(a.user_id).slice(-3) < String(b.user_id).slice(-3) ? 1 : -1));

beforeEach(() => { mockDb.rows = []; mockDb.maxRows = Infinity; mockDb.failOnCall = null; mockDb.calls = []; });

describe('G L-2 / G2: listActiveCompanyAdminIds keyset-pages the WHOLE active role set', () => {
  it('an admin whose row sorts PAST the first 500 active rows is listed (was silently missing)', async () => {
    mockDb.rows = shuffled([admin(1), ...Array.from({ length: 549 }, (_, i) => member(i + 2)), admin(551), member(552)]);
    expect((await listActiveCompanyAdminIds(ORG)).sort()).toEqual([uid(1), uid(551)]);
    // pages of 500 / 52 / then the EMPTY page that ends the read
    expect(mockDb.calls.map((c) => c.limit)).toEqual([ADMIN_LIST_PAGE, ADMIN_LIST_PAGE, ADMIN_LIST_PAGE]);
  });

  it('G2-1: ordered by user_id (the unique key), and each page starts AFTER the LAST user_id of the page before', async () => {
    mockDb.rows = shuffled(Array.from({ length: 1001 }, (_, i) => (i === 700 ? admin(i + 1) : member(i + 1))));
    expect(await listActiveCompanyAdminIds(ORG)).toEqual([uid(701)]);
    for (const c of mockDb.calls) expect(c.orders).toEqual(['user_id']);
    expect(mockDb.calls.map((c) => c.gt)).toEqual([null, uid(500), uid(1000), uid(1001)]);
  });

  it('G2-3: a server max-rows cap SMALLER than the page (300) still reads everything (the read ends only on an EMPTY page)', async () => {
    mockDb.maxRows = 300;
    mockDb.rows = shuffled([...Array.from({ length: 349 }, (_, i) => member(i + 1)), admin(350)]);
    expect(await listActiveCompanyAdminIds(ORG)).toEqual([uid(350)]);
    expect(mockDb.calls.map((c) => c.gt)).toEqual([null, uid(300), uid(350)]);
  });

  it('CONTROL: a small company is one page plus the empty page; inactive / other-company / non-admin rows are not admins', async () => {
    mockDb.rows = [admin(1), member(2), { ...admin(3), status: 'inactive' }, { ...admin(4), company_id: '22222222-2222-4222-8222-222222222222' }];
    expect(await listActiveCompanyAdminIds(ORG)).toEqual([uid(1)]);
    expect(mockDb.calls).toHaveLength(2);
  });

  it('more rows than the page cap allows -> AdminListUnreadable after exactly the cap, never a partial list', async () => {
    mockDb.rows = Array.from({ length: ADMIN_LIST_PAGE * ADMIN_LIST_MAX_PAGES + 1 }, (_, i) => (i === 0 ? admin(1) : member(i + 1)));
    await expect(listActiveCompanyAdminIds(ORG)).rejects.toBeInstanceOf(AdminListUnreadable);
    expect(mockDb.calls).toHaveLength(ADMIN_LIST_MAX_PAGES);
  });

  it('a LATER page that does not answer -> AdminListUnreadable (not the first page\'s admins)', async () => {
    mockDb.rows = [admin(1), ...Array.from({ length: 600 }, (_, i) => member(i + 2))];
    mockDb.failOnCall = 1;
    await expect(listActiveCompanyAdminIds(ORG)).rejects.toBeInstanceOf(AdminListUnreadable);
  });

  it('a page whose LAST row has no usable user_id (no cursor) -> AdminListUnreadable, never a guessed cursor', async () => {
    // String(null) = 'null' sorts AFTER every uuid, so the first page ENDS on the row without a user_id
    mockDb.rows = [admin(9), { user_id: null, role: 'CONTENT_CREATOR', company_id: ORG, status: 'active' }];
    await expect(listActiveCompanyAdminIds(ORG)).rejects.toBeInstanceOf(AdminListUnreadable);
    expect(mockDb.calls).toHaveLength(1);
  });
});
