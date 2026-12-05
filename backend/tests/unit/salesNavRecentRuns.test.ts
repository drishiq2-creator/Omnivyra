/**
 * Gap (b), CT 2026-12-04: the run monitor survives a reload. GET /api/salesnav/runs?companyId= lists THIS user's
 * Sales Navigator runs in THIS company - the runs of the member(s) the user has bound (THE binding port), newest first,
 * at most 20 - from the canonical run registry (salesnav_extraction_runs), each in the existing run status view
 * (store.toRunStatusView: the same mapping the monitor polls). Read only. The registry has no admin listing, so this is
 * member-only: another member's runs (even in the same company) are never listed.
 *
 * G review Q3 (0a4fd8331): two users of one company CAN bind the SAME member (073: bindings are keyed
 * (organization_id, user_id, transport), member_id is not unique), so "the bound member's runs" would show a colleague's
 * runs. The registry records the starter (073 initiated_by, written by startSalesNavRun), so the list is the runs THIS
 * USER STARTED in this company - whichever member they used. A run without a starter (legacy) is never listed.
 */
import { recentRunsHandler, type SalesNavUiDeps } from '../../apiHandlers/salesNav/uiRoutes';
import { bindSalesNavMember, listUserRuns } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b1';
const USER = 'user-runs-1';
const OTHER = 'user-runs-2';
const M1 = 'ACoAAArecentRuns0001';
const M2 = 'ACoAAArecentRuns0002';
const NOW = new Date('2026-12-04T12:00:00Z');

function call(query: Record<string, string>, method = 'GET') {
  const res: any = { _status: 0, _json: undefined, _headers: {} };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method, query, body: {} } as any, res };
}
let seq = 0;
/** a run of `member`, STARTED BY the user that bound it in the fixture (M1 -> USER, M2 -> OTHER) unless extra says otherwise */
const runRow = (org: string, member: string, minutesAgo: number, status = 'completed', extra: Record<string, unknown> = {}) => ({
  initiated_by: member === M2 ? OTHER : USER,
  id: `00000000-0000-4000-9000-${String(++seq).padStart(12, '0')}`, organization_id: org, member_id: member, transport: 'extension',
  url_kind: 'lead_list', canonical_url: 'https://www.linkedin.com/sales/lists/people/1', status, status_code: status === 'completed' ? 'no_next_page' : null,
  pages_read: 1, leads_read: 25, list_total: 25, created_count: 20, updated_count: 1, held_for_review: 0, skipped_duplicates: 4, dropped: 0,
  quota_refused: 0, retry_after_at: null, created_at: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
  closed_at: status === 'completed' ? new Date(NOW.getTime() - minutesAgo * 60_000 + 1000).toISOString() : null,
  last_activity_at: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(), uncertain_page_index: null, ...extra,
});
async function env(opts: { tenants?: Record<string, string[]> } = {}) {
  const db = fakeDb();
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, { table: db.table });
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: OTHER }, 'extension', M2, { table: db.table });
  const tenants = opts.tenants ?? { [USER]: [ORG], [OTHER]: [ORG] };
  const deps = (userId: string): SalesNavUiDeps => ({
    requireTenant: (async (_q: unknown, res: any, companyId?: string) => {
      if (!(tenants[userId] ?? []).includes(String(companyId))) { res.status(403).json({ error: 'NOT_A_MEMBER' }); return null; }
      return { userId } as never;
    }) as never,
    store: { table: db.table, now: () => NOW }, now: () => NOW,
  });
  return { db, deps };
}
const list = async (deps: SalesNavUiDeps, companyId = ORG) => { const c = call({ companyId }); await recentRunsHandler(c.req, c.res, deps); return c.res; };

describe('GET /api/salesnav/runs - this member\'s recent runs', () => {
  it('CONTROL: the user\'s runs, newest first, in the monitor\'s status view (no member id in it)', async () => {
    const e = await env();
    const old = runRow(ORG, M1, 120); const open = runRow(ORG, M1, 5, 'running', { last_activity_at: NOW.toISOString() }); const mid = runRow(ORG, M1, 60, 'paused_daily_cap');   // the open run's activity is fresh (not stale)
    e.db.t.salesnav_extraction_runs.push(old, open, mid);
    const r = await list(e.deps(USER));
    expect(r._status).toBe(200);
    expect(r._json.runs.map((x: any) => x.runId)).toEqual([open.id, mid.id, old.id]);
    expect(r._json.runs[0]).toMatchObject({ runId: open.id, status: 'running', added: 20, updated: 1, skippedAlreadyHave: 4, leadsRead: 25 });
    expect(JSON.stringify(r._json)).not.toContain(M1);
  });
  it('ANOTHER MEMBER\'s runs in the same company are hidden (member-only; the registry has no admin listing)', async () => {
    const e = await env();
    const mine = runRow(ORG, M1, 10); const theirs = runRow(ORG, M2, 1, 'running');
    e.db.t.salesnav_extraction_runs.push(mine, theirs);
    expect((await list(e.deps(USER)))._json.runs.map((x: any) => x.runId)).toEqual([mine.id]);
    expect((await list(e.deps(OTHER)))._json.runs.map((x: any) => x.runId)).toEqual([theirs.id]);   // control
  });
  it('TENANT ISOLATION: another company\'s runs of the SAME member are never listed; a non-member gets 403', async () => {
    const e = await env({ tenants: { [USER]: [ORG] } });
    const here = runRow(ORG, M1, 10); const there = runRow(ORG_B, M1, 1, 'running');
    e.db.t.salesnav_extraction_runs.push(here, there);
    expect((await list(e.deps(USER)))._json.runs.map((x: any) => x.runId)).toEqual([here.id]);
    expect((await list(e.deps(USER), ORG_B))._status).toBe(403);
  });
  it('EMPTY: no runs -> { runs: [] }; no account linked -> { runs: [] } (never an error)', async () => {
    const e = await env();
    expect((await list(e.deps(USER)))._json).toEqual({ runs: [] });
    const unbound = await env({ tenants: { stranger: [ORG] } });
    expect((await list(unbound.deps('stranger')))._json).toEqual({ runs: [] });
  });
  it('at most 20, newest first, whatever order the store returns', async () => {
    const e = await env();
    const rows = Array.from({ length: 25 }, (_, i) => runRow(ORG, M1, 100 - i));   // pushed oldest first
    e.db.t.salesnav_extraction_runs.push(...rows);
    const got = (await list(e.deps(USER)))._json.runs.map((x: any) => x.runId);
    expect(got).toHaveLength(20);
    expect(got[0]).toBe(rows[24].id);
    expect(got[19]).toBe(rows[5].id);
  });
  it('an unreadable registry is 503, never "no runs"; only GET (POST stays the start route)', async () => {
    const e = await env();
    const broken = { ...e.deps(USER), store: { table: (n: string) => (n === 'salesnav_extraction_runs' ? (() => { throw new Error('down'); })() : e.db.table(n)), now: () => NOW } } as never;
    expect((await list(broken))._status).toBe(503);
    const c = call({ companyId: ORG }, 'DELETE'); await recentRunsHandler(c.req, c.res, e.deps(USER));
    expect(c.res._status).toBe(405);
  });
  it('listUserRuns never returns another company\'s rows or another user\'s runs (store level)', async () => {
    const e = await env();
    e.db.t.salesnav_extraction_runs.push(runRow(ORG, M1, 3), runRow(ORG, M2, 2), runRow(ORG_B, M1, 1));
    const rows = await listUserRuns(ORG, USER, { table: e.db.table, now: () => NOW });
    expect(rows !== 'unreadable' && rows.every((r) => r.organization_id === ORG && r.initiated_by === USER)).toBe(true);
    expect(rows !== 'unreadable' && rows.length).toBe(1);
    expect(await listUserRuns(ORG, '', { table: e.db.table })).toEqual([]);
  });
  it('the starter is re-checked in code: a store that ignores the initiated_by filter still never lists a run started by someone else or by no one', async () => {
    const e = await env();
    const mine = runRow(ORG, M1, 10, 'completed', { initiated_by: USER });
    e.db.t.salesnav_extraction_runs.push(mine, runRow(ORG, M1, 5, 'completed', { initiated_by: OTHER }), runRow(ORG, M1, 1, 'completed', { initiated_by: null }));
    const leaky = (n: string) => { const b: any = e.db.table(n); const eq = b.eq; b.eq = (c: string, v: unknown) => (c === 'initiated_by' ? b : eq(c, v)); return b; };
    const rows = await listUserRuns(ORG, USER, { table: leaky, now: () => NOW });
    expect(rows !== 'unreadable' && rows.map((r) => r.id)).toEqual([mine.id]);
  });
  it('G Q3: two users bound to the SAME member each see only the runs THEY started (and a starter-less legacy run is never listed)', async () => {
    const e = await env();
    // OTHER binds the same member M1 too (073 allows it: bindings are per user)
    e.db.t.salesnav_member_bindings.push({ organization_id: ORG, user_id: OTHER, transport: 'rpa', member_id: M1 });
    const mine = runRow(ORG, M1, 10, 'completed', { initiated_by: USER });
    const theirs = runRow(ORG, M1, 5, 'completed', { initiated_by: OTHER });
    const legacy = runRow(ORG, M1, 1, 'completed', { initiated_by: null });
    e.db.t.salesnav_extraction_runs.push(mine, theirs, legacy);
    expect((await list(e.deps(USER)))._json.runs.map((x: any) => x.runId)).toEqual([mine.id]);
    expect((await list(e.deps(OTHER)))._json.runs.map((x: any) => x.runId)).toEqual([theirs.id]);   // control
  });
});
