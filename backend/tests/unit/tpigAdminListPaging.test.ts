/**
 * G L-2 (decision F review): listActiveCompanyAdminIds (tpig/adminRequestNotifier.ts) applied `.limit(500)` BEFORE its
 * role filter (done in JS), so an admin whose role row sorted past the first 500 active rows was silently missing - for
 * the decision-F withdrawal signals AND for the TPIG request notifier. It now reads every active role row in ordered
 * pages until a short page, and refuses (AdminListUnreadable) past the page cap - never a partial list.
 * Mocked: ownedDbTable is an in-memory user_company_roles that honours eq / order / range.
 */
type RoleRow = { user_id: unknown; role: unknown; company_id: string; status: string };
const mockDb: { rows: RoleRow[]; calls: Array<{ from: number; to: number }>; failOnCall: number | null } = { rows: [], calls: [], failOnCall: null };

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (name: string) => {
    if (name !== 'user_company_roles') throw new Error(`unexpected table ${name}`);
    const filters: Array<(r: RoleRow) => boolean> = [];
    let range: { from: number; to: number } | null = null;
    let limitN: number | null = null;
    const b: any = {
      select: () => b,
      eq: (c: keyof RoleRow, v: unknown) => { filters.push((r) => r[c] === v); return b; },
      order: () => b,
      limit: (n: number) => { limitN = n; return b; },
      range: (from: number, to: number) => { range = { from, to }; return b; },
      then: (res: (v: unknown) => void) => {
        const call = mockDb.calls.length;
        if (range) mockDb.calls.push(range);
        if (mockDb.failOnCall === call) return res({ data: null, error: { message: 'down' }, status: 500 });
        // ordered like the query (user_id, role): the fixture rows are already in that order
        const match = mockDb.rows.filter((r) => filters.every((f) => f(r)));
        const page = range ? match.slice(range.from, range.to + 1) : match.slice(0, limitN ?? match.length);
        return res({ data: page.map((r) => ({ user_id: r.user_id, role: r.role })), error: null, status: 200 });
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

beforeEach(() => { mockDb.rows = []; mockDb.calls = []; mockDb.failOnCall = null; });

describe('G L-2: listActiveCompanyAdminIds never truncates before its role filter', () => {
  it('an admin whose row sorts PAST the first 500 active rows is listed (was silently missing)', async () => {
    mockDb.rows = [admin(1), ...Array.from({ length: 549 }, (_, i) => member(i + 2)), admin(551), member(552)];
    // the scenario is real: the second admin is beyond the first page
    expect(mockDb.rows.findIndex((r) => r.user_id === uid(551))).toBeGreaterThanOrEqual(ADMIN_LIST_PAGE);
    expect((await listActiveCompanyAdminIds(ORG)).sort()).toEqual([uid(1), uid(551)]);
    expect(mockDb.calls).toEqual([{ from: 0, to: 499 }, { from: 500, to: 999 }]);
  });

  it('CONTROL: a small company is one page; inactive / other-company / non-admin rows are not admins', async () => {
    mockDb.rows = [admin(1), member(2), { ...admin(3), status: 'inactive' }, { ...admin(4), company_id: '22222222-2222-4222-8222-222222222222' }];
    expect(await listActiveCompanyAdminIds(ORG)).toEqual([uid(1)]);
    expect(mockDb.calls).toEqual([{ from: 0, to: 499 }]);
  });

  it('exactly one full page then an empty one: both read, nothing lost', async () => {
    mockDb.rows = [...Array.from({ length: 499 }, (_, i) => member(i + 1)), admin(500)];
    expect(await listActiveCompanyAdminIds(ORG)).toEqual([uid(500)]);
    expect(mockDb.calls).toHaveLength(2);
  });

  it('more rows than the page cap allows -> AdminListUnreadable, never a partial list', async () => {
    mockDb.rows = Array.from({ length: ADMIN_LIST_PAGE * ADMIN_LIST_MAX_PAGES + 1 }, (_, i) => (i === 0 ? admin(1) : member(i + 1)));
    await expect(listActiveCompanyAdminIds(ORG)).rejects.toBeInstanceOf(AdminListUnreadable);
    expect(mockDb.calls).toHaveLength(ADMIN_LIST_MAX_PAGES);
  });

  it('a LATER page that does not answer -> AdminListUnreadable (not the first page\'s admins)', async () => {
    mockDb.rows = [admin(1), ...Array.from({ length: 600 }, (_, i) => member(i + 2))];
    mockDb.failOnCall = 1;
    await expect(listActiveCompanyAdminIds(ORG)).rejects.toBeInstanceOf(AdminListUnreadable);
  });
});
