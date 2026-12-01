/**
 * Review 4 F-8: a 'queued' run with NULL engine_selection_reason that the S4-9 stale close ended is not provably
 * never started: its row is identical, in every column isNeverStartedRun could use, to a legacy run that started
 * 'running', reserved page 0 and went stale (the page may have been read). So it stays neverStarted: false (fail
 * toward "it may have run"); the reason is documented at store.ts isNeverStartedRun. Real store + real /next handler
 * over the shared fake db (filters applied).
 */
import { nextHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { bindSalesNavMember, isNeverStartedRun, startSalesNavRun, toRunStatusView } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAreviewFour0001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/4812';
const LIST_B = 'https://www.linkedin.com/sales/lists/people/4813';
const T0 = new Date('2026-11-28T12:00:00Z');
const late = new Date(T0.getTime() + 10 * 60_000);
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };

function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query, body } as any, res };
}

async function staleClosed(kind: 'queued_never_selected' | 'legacy_running_reserved') {
  const db = fakeDb();
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => T0);
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: kind === 'queued_never_selected' }, { table: db.table, now: () => T0 });
  if (!('runId' in r)) throw new Error('no run');
  if (kind === 'legacy_running_reserved') {
    const deps: SalesNavExtensionDeps = {
      auth: async () => ({ session: SESSION }), gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never, legalCleared: () => true,
      store: { table: db.table, rpc: rpc as never, now: () => T0 }, screen: jest.fn() as never, ingest: jest.fn() as never,
      secretFor: () => 'test-only-secret', now: () => T0,
    };
    const n = call({ attestedMemberId: URN }, { id: r.runId });
    await nextHandler(n.req, n.res, deps);
    expect(n.res._json).toMatchObject({ command: 'read', pageIndex: 0 });   // the page was handed out: it may be read
  }
  expect(await startSalesNavRun(ctx, { transport: 'extension', url: LIST_B }, { table: db.table, now: () => late })).toMatchObject({ canonicalUrl: LIST_B });
  return db.t.salesnav_extraction_runs.find((x: any) => x.id === r.runId)!;
}

const PROVING_COLUMNS = ['status', 'status_code', 'lease_generation', 'pages_read', 'next_page_index', 'pending_page_index',
  'pending_granted', 'uncertain_page_index', 'engine_selection_reason', 'engine_selected_at', 'active_route', 'closed_at'];
const pick = (row: any) => Object.fromEntries(PROVING_COLUMNS.map((k) => [k, row[k] ?? null]));

describe('F-8: a stale-closed queued run with no engine selection is not provably never started', () => {
  it('the scenario exists: the queued run (reason NULL) is closed unknown/run_stale with nothing read', async () => {
    const row = await staleClosed('queued_never_selected');
    expect(row).toMatchObject({ status: 'unknown', status_code: 'run_stale', pages_read: 0 });
    expect(row.engine_selection_reason ?? null).toBeNull();
    expect(Number(row.lease_generation ?? 0)).toBe(0);
  });
  it('its row equals, column for column, a legacy running run that reserved page 0 and went stale', async () => {
    const queued = await staleClosed('queued_never_selected');
    const legacy = await staleClosed('legacy_running_reserved');
    expect(pick(queued)).toEqual(pick(legacy));
  });
  it('so neither is claimed as never started (fail toward "it may have run")', async () => {
    for (const kind of ['queued_never_selected', 'legacy_running_reserved'] as const) {
      const row = await staleClosed(kind);
      expect(isNeverStartedRun(row as never)).toBe(false);
      expect(toRunStatusView(row as never, late).neverStarted).toBe(false);
    }
  });
  it('CONTROL: the provable cases still say never started (an open queued run; an intervention-waiting run)', () => {
    const base = { pending_page_index: null, uncertain_page_index: null, pages_read: 0 };
    expect(isNeverStartedRun({ ...base, status: 'queued', engine_selection_reason: null } as never)).toBe(true);
    expect(isNeverStartedRun({ ...base, status: 'unknown', engine_selection_reason: 'customer_intervention_required' } as never)).toBe(true);
  });
});
