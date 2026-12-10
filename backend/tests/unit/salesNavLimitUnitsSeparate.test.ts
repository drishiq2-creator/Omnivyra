/**
 * Coordinator item (2), 2026-12-07: CONTACTS and PAGES are different units and are enforced SEPARATELY.
 *
 *   contacts per account per UTC day  - salesnav_allowance_reserve (20270316000050), unit 'imported_lead', reserved
 *                                        BEFORE each page is read (store.reserveSalesNavQuota, loop.decideNextPage);
 *                                        the reader may return at most the granted number (maxLeads = granted);
 *                                        hard ceiling 200 (store clamps the request; DB CHECKs 0..200)
 *   pages per drive                    - DISPATCH_MAX_PAGES_PER_DRIVE (10) -> driveRunUnderLease maxPages (then yield)
 *   pace                               - DISPATCH_PACE_MS (20 s) between pages
 * At-limit / over-limit cases of the contact allowance itself are in salesNavDailyAllowance.test.ts (exhausted ->
 * paused_daily_cap; > 200 refused by every writer); the page carrying more leads than granted is refused
 * (leads_over_reservation, with the at-limit control) in browserSecurityPageReadResult.test.ts. These pin the UNIT of each limit and that they do not mix.
 */
import { bindSalesNavMember, reserveSalesNavQuota, type SalesNavStoreDeps } from '../../services/salesNav/store';
import { MAX_SALESNAV_PAGE, SALESNAV_ACCOUNT_DAILY_CEILING, SALESNAV_ALLOWANCE_UNIT } from '../../services/salesNav/contract';
import {
  createSalesNavDispatcher, DISPATCH_MAX_PAGES_PER_DRIVE, DISPATCH_PACE_MS, type DispatchCandidate,
} from '../../services/workerDispatch/salesNavDispatchLoop';
import { fakeDb } from '../helpers/salesNavFakeDb';

const A = { organizationId: 'org-units', initiatedBy: 'user-units' };
const M1 = 'ACoAAAunitsMember0001';
const NOW = new Date('2026-12-07T12:00:00Z');
const KEY = 'salesnav_run:run-units:page:0';
const deps = (db: ReturnType<typeof fakeDb>, extra: Partial<SalesNavStoreDeps> = {}): SalesNavStoreDeps => ({ table: db.table, now: () => NOW, ...extra });
const granted = (n: number) => ({ data: [{ granted: n, remaining: 0, replayed: false, refusal: null }], error: null, status: 200 });

describe('contacts: the daily allowance counts imported leads, never pages', () => {
  it('the unit is imported_lead; the count asked is the LEADS of the page (25), not 1 page', async () => {
    const db = fakeDb();
    await bindSalesNavMember(A, 'extension', M1, deps(db));
    const rpc = jest.fn(async (_f: string, a: any) => granted(a.p_count));
    await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: MAX_SALESNAV_PAGE, reservationKey: KEY }, deps(db, { rpc: rpc as never }));
    expect(SALESNAV_ALLOWANCE_UNIT).toBe('imported_lead');
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_count: 25, p_unit: 'imported_lead' });
  });
  it('over the hard ceiling: a request of 500 is clamped to 200 before the database is asked; CONTROL: 25 stays 25', async () => {
    const db = fakeDb();
    await bindSalesNavMember(A, 'extension', M1, deps(db));
    const rpc = jest.fn(async (_f: string, a: any) => granted(a.p_count));
    await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 500, reservationKey: KEY }, deps(db, { rpc: rpc as never }));
    expect(rpc.mock.calls[0][1].p_count).toBe(SALESNAV_ACCOUNT_DAILY_CEILING);
    expect(SALESNAV_ACCOUNT_DAILY_CEILING).toBe(200);
  });
});

describe('pages and pace: separate limits of the worker drive (not the contact allowance)', () => {
  it('each drive is bounded by 10 PAGES and paced 20 s, whatever the contact allowance', async () => {
    const cand: DispatchCandidate = { id: 'run-units', organization_id: A.organizationId, member_id: M1, initiated_by: A.initiatedBy,
      url_kind: 'lead_list', engine_selected_at: NOW.toISOString(), lease_owner: null, lease_expires_at: null };
    const drive = jest.fn(async () => ({ stoppedBy: 'test', pagesSubmitted: 0, released: true }));
    const d = createSalesNavDispatcher({
      identity: { owner: 'w' } as never, governance: async () => ({ allowed: true }) as never, sessions: { forMember: async () => ({ eligible: false, reason: 'no_session' }) } as never,
      table: ((name: string) => { const q: any = { select: () => q, eq: () => q, order: () => q };
        q.limit = async () => ({ data: name === 'salesnav_extraction_runs' ? [{ ...cand, status: 'running', active_route: 'rpa', engine_selection_reason: 'playwright_eligible' }] : [], error: null }); return q; }) as never,
      drive: drive as never, report: () => undefined, now: () => NOW,
    });
    await d.tick(); await d.idle();
    expect(drive).toHaveBeenCalledWith(expect.anything(), 'run-units', expect.objectContaining({ maxPages: DISPATCH_MAX_PAGES_PER_DRIVE, paceMs: DISPATCH_PACE_MS }), expect.anything());
    expect(DISPATCH_MAX_PAGES_PER_DRIVE).toBe(10);
    expect(DISPATCH_PACE_MS).toBe(20_000);
  });
});
