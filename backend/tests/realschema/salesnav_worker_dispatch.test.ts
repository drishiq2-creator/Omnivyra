/**
 * WORKER-DISPATCH on the REAL schema (073 + 074 + 20270315000020 + worker_health): the Sales Navigator Playwright
 * worker's claim / drive path with no fake between the dispatcher and the database.
 *   - the Control Tower assignment (salesnav_run_select_engine) IS the job: the scan finds it, the real
 *     salesnav_run_lease_claim takes it, the real release gives it back (generation moves 1 -> 2 -> 3);
 *   - A-Q3 on the real status/code CHECKs: auth_expired/logged_out at claim, the 5th entitlement-unavailable ->
 *     paused_engine_unavailable/engine_offline; nothing reserved (no 074 row);
 *   - a drive reads a page through the real 074 consume + the reservation fence and records it unknown/page_unconfirmed;
 *   - restart recovery: a lapsed lease WITH a reservation is closed unknown/response_lost by the claim SQL itself and
 *     the worker drops it; a LIVE lease is never a candidate;
 *   - worker_health: the published row round-trips through the reader; tri-state.
 * Every refusal has its accepted control. Loopback only.
 */
jest.mock('../../db/supabaseClient', () =>
  require('./pgRestTranslator').makeSupabaseModule(() => require('./setup').db, 'snWD'));
jest.mock('../../db/writeOwner', () => {
  const sb = () => require('../../db/supabaseClient').supabase;
  const statusFor = (op: string, selected: boolean, error: unknown) =>
    (error ? 400 : op === 'insert' || op === 'upsert' ? 201 : op === 'select' ? 200 : selected ? 200 : 204);
  return {
    __esModule: true,
    ownedDbTable: (table: string) => {
      const inner = sb().from(table);
      let op = 'select'; let selected = false; let wantCount = false;
      const wrap: any = new Proxy(inner, {
        get(target: any, prop: string | symbol) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => target.then((r: any) => {
              const out: any = { ...r, status: statusFor(op, selected, r.error) };
              if (wantCount) { out.count = r.error ? null : (Array.isArray(r.data) ? r.data.length : 0); if (!selected) out.data = null; }
              return out;
            }).then(res, rej);
          }
          const v = target[prop];
          if (typeof v !== 'function') return v;
          return (...args: any[]) => {
            if (prop === 'update' || prop === 'delete') {
              op = String(prop);
              const opts = prop === 'update' ? args[1] : args[0];
              const r = target[prop](...(prop === 'update' ? [args[0]] : []));
              if (opts && opts.count === 'exact') { wantCount = true; r.select('id'); }
              return wrap;
            }
            if (prop === 'insert' || prop === 'upsert') op = String(prop);
            if (prop === 'select' && op !== 'select') selected = true;
            target[prop](...args);
            return wrap;
          };
        },
      });
      return wrap;
    },
    ownedDbRpc: async (fn: string, args: Record<string, unknown>) => {
      if (/^salesnav_[a-z_]+$/.test(fn)) {
        const { db } = require('./setup');
        const keys = Object.keys(args);
        await db.query('SAVEPOINT snWD_rpc');
        try {
          const r = await db.query(`SELECT * FROM public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, keys.map((k) => args[k]));
          await db.query('RELEASE SAVEPOINT snWD_rpc');
          return { data: r.rows, error: null, status: 200 };
        } catch (e: any) {
          await db.query('ROLLBACK TO SAVEPOINT snWD_rpc');
          return { data: null, error: { code: e?.code, message: e?.message }, status: 400 };
        }
      }
      return { data: null, error: { message: `no real-schema rpc for ${fn}` }, status: 404 };
    },
  };
});

import { db, inRollback } from './setup';

import { configureSalesNavCompany, recordFixtureSeatEvidence } from './salesNavAllowanceFixture';
/* eslint-disable @typescript-eslint/no-var-requires */
const { ownedDbTable } = require('../../db/writeOwner');
const { bindSalesNavMember, startSalesNavRun } = require('../../services/salesNav/store');
const { selectRunEngine, workerLeaseOwner } = require('../../services/salesNav/runLease');
const { createSalesNavDispatcher, scanDispatchableRuns, UNAVAILABLE_PAUSE_AFTER } = require('../../services/workerDispatch/salesNavDispatchLoop');
const { workerIdentity } = require('../../services/workerDispatch/workerIdentity');
const { publishWorkerAvailability, workerHealthRuntimeAvailability } = require('../../services/workerDispatch/workerRuntimeAvailability');
/* eslint-enable @typescript-eslint/no-var-requires */

const DB_URL = process.env.W6_DB_URL ?? '';
if (!/@(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(DB_URL)) {
  throw new Error(`salesnav_worker_dispatch refuses a non-loopback W6_DB_URL: ${DB_URL.replace(/:[^:@]+@/, ':***@')}`);
}

const ORG_A = '5a1e5a1e-0000-4000-8000-0000000000a1';
const ORG_B = '5a1e5a1e-0000-4000-8000-0000000000b1';
const LIST = 'https://www.linkedin.com/sales/lists/people/818181';
let seq = 0;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const row = async (id: string) => (await q('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [id])).rows[0];

async function seed() {
  for (const [id, n] of [[ORG_A, 'WD A'], [ORG_B, 'WD B']]) await q('INSERT INTO public.companies (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [id, n]);
}
/** A run assigned to Playwright exactly as the Control Tower does it: bind, queued start, select_engine(rpa). */
/**
 * 20270316000050 (applied) fails closed: no company entitlement / no Super Admin seat evidence = refused at the first
 * /next reserve. A test whose run must READ configures it (salesNavAllowanceFixture: the real allowancePolicy writers);
 * the CONTROL below keeps the unconfigured refusal.
 */
async function assigned(org = ORG_A, opts: { configured?: boolean } = {}) {
  const n = ++seq;
  const member = `ACoAAAwdRealMember${String(n).padStart(4, '0')}`;
  const ctx = { organizationId: org, initiatedBy: `5a1e5a1e-0000-4000-8000-${String(1000 + n).padStart(12, '0')}` };
  if (opts.configured) await configureSalesNavCompany(org);
  await bindSalesNavMember(ctx, 'extension', member);
  if (opts.configured) await recordFixtureSeatEvidence(org, member);
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: true });
  if (!('runId' in r)) throw new Error(`no run: ${JSON.stringify(r)}`);
  const sel = await selectRunEngine(ctx, r.runId, { engine: 'rpa', reason: 'playwright_eligible', detail: 'playwright:tenant_session' });
  if (sel.outcome !== 'selected') throw new Error(`not selected: ${sel.outcome}`);
  return { runId: r.runId as string, member, ctx };
}

const readerFor = (page: (cmd: any) => Promise<any>) => ({
  ready: async () => true,
  open: async (i: { memberId: string }) => ({ ok: true, session: { readPage: page, observedMemberId: `urn:li:fsd_profile:${i.memberId}`, readerVersion: 'snr-1', close: async () => {} } }),
});
const unknownPage = async (cmd: any) => ({ finalUrl: cmd.pageUrl, outcome: 'unknown', unknownCode: 'page_unconfirmed', hasNextPage: null, listTotal: null, leads: [], readerVersion: 'snr-1' });

function dispatcher(over: Record<string, unknown> = {}) {
  const reports: any[] = [];
  const d = createSalesNavDispatcher({
    identity: workerIdentity({ workerId: 'wd-real', bootNonce: 'bootreal01' }),
    table: ownedDbTable,
    governance: async () => ({ decision: 'open' }),
    entitlement: async () => ({ decision: 'allowed' }),
    sessions: { forMember: async () => ({ eligible: true, sessionRef: 'rpa_sessions:linkedin:x' }) },
    readerSession: readerFor(unknownPage),
    // integration: B's execution governance runs at /next and /pages (route gate AND TPIG); open both, as the gate was
    loopDeps: { gate: async () => ({ allowed: true, reason: 'cleared' }), governance: async () => ({ allowed: true, reason: 'cleared' }), legalCleared: () => true },
    paceMs: 0, readDeadlineMs: 10_000, report: (r: unknown) => reports.push(r), log: () => {},
    ...over,
  });
  return { d, reports };
}

describe('the assignment is the job; the real lease claim takes it', () => {
  it('scan finds the selected run; entitlement unavailable -> claimed (gen 2) and RELEASED (gen 3), nothing reserved', () => inRollback(async () => {
    await seed();
    const a = await assigned();
    expect((await row(a.runId))).toMatchObject({ status: 'running', active_route: 'rpa', engine_selection_reason: 'playwright_eligible', lease_owner: null, lease_generation: '1' });
    const found = await scanDispatchableRuns(ownedDbTable, new Date());
    expect(found.map((c: any) => c.id)).toEqual([a.runId]);
    const { d, reports } = dispatcher({ entitlement: async () => ({ decision: 'unavailable' }) });
    await d.tick(); await d.idle();
    expect(reports[0]).toMatchObject({ stoppedBy: 'release:entitlement_unavailable', generation: 2, released: true });
    expect(await row(a.runId)).toMatchObject({ status: 'running', active_route: 'rpa', lease_owner: null, lease_generation: '3', pending_page_index: null, uncertain_page_index: null });
    expect((await q('SELECT count(*)::int AS n FROM public.salesnav_daily_quota')).rows[0].n).toBe(0);
  }));
  it(`the ${UNAVAILABLE_PAUSE_AFTER}th consecutive unavailable pauses paused_engine_unavailable/engine_offline (the real 020 pair, resumable)`, () => inRollback(async () => {
    await seed();
    const a = await assigned();
    let t = Date.now();
    const { d } = dispatcher({ entitlement: async () => ({ decision: 'unavailable' }), now: () => new Date(t) });
    for (let i = 0; i < UNAVAILABLE_PAUSE_AFTER; i += 1) { await d.tick(); await d.idle(); t += 16 * 60_000; }
    expect(await row(a.runId)).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'engine_offline', closed_at: null, uncertain_page_index: null, lease_owner: null });
  }));
  it('session invalid at claim -> auth_expired/logged_out on the real CHECK; CONTROL: an eligible session reads', () => inRollback(async () => {
    await seed();
    const a = await assigned();
    const { d } = dispatcher({ sessions: { forMember: async () => ({ eligible: false, reason: 'session_invalid' }) } });
    await d.tick(); await d.idle();
    expect(await row(a.runId)).toMatchObject({ status: 'auth_expired', status_code: 'logged_out', closed_at: null, lease_owner: null });
    const b = await assigned(ORG_B, { configured: true });
    const x = dispatcher();
    await x.d.tick(); await x.d.idle();
    expect((await row(b.runId)).status).toBe('unknown');                   // read (the unknown page below)
  }));
});

describe('a drive through the real 074 consume and the reservation fence', () => {
  it('the page is reserved (074 row), read, and recorded unknown/page_unconfirmed; the lease is not left behind', () => inRollback(async () => {
    await seed();
    const a = await assigned(ORG_A, { configured: true });
    const { d, reports } = dispatcher();
    await d.tick(); await d.idle();
    // an unknown page is the loop's own close (submitPage answers PAGE_UNKNOWN): recorded, never counted as read
    expect(reports[0]).toMatchObject({ runId: a.runId, organizationId: ORG_A, stoppedBy: 'refusal:PAGE_UNKNOWN', pagesSubmitted: 0 });
    expect(await row(a.runId)).toMatchObject({ status: 'unknown', status_code: 'page_unconfirmed', pending_page_index: null });
    expect((await q('SELECT count(*)::int AS n FROM public.salesnav_daily_quota WHERE member_id = $1', [a.member])).rows[0].n).toBe(1);
  }));
  it('CONTROL (050 fail-closed): the same drive on an UNCONFIGURED company is refused at /next - refused/gate_closed, nothing reserved, nothing read', () => inRollback(async () => {
    await seed();
    const a = await assigned();                                       // no entitlement, no seat evidence
    const { d, reports } = dispatcher();
    await d.tick(); await d.idle();
    expect(reports[0]).toMatchObject({ runId: a.runId, stoppedBy: 'stop:refused', pagesSubmitted: 0 });
    expect(await row(a.runId)).toMatchObject({ status: 'refused', status_code: 'gate_closed', pending_page_index: null });
    // nothing consumed (050's reserve inserts the member's day row with 0 before it refuses - a 0 row, never a charge)
    expect((await q('SELECT coalesce(sum(consumed),0)::int AS n FROM public.salesnav_daily_quota WHERE member_id = $1', [a.member])).rows[0].n).toBe(0);
  }));
});

describe('restart recovery and live holders', () => {
  it('a LIVE lease of another worker is never a candidate; CONTROL: once lapsed it is', () => inRollback(async () => {
    await seed();
    const a = await assigned();
    const other = `${workerLeaseOwner('wd-other', 'bootother1')}.aaaaaaaaaaaa`;
    expect((await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [a.runId, ORG_A, other])).rows[0].outcome).toBe('claimed');
    expect(await scanDispatchableRuns(ownedDbTable, new Date())).toEqual([]);
    await q(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [a.runId]);
    expect((await scanDispatchableRuns(ownedDbTable, new Date())).map((c: any) => c.id)).toEqual([a.runId]);
  }));
  it('a crashed holder WITH a reservation: the claim SQL closes the run unknown/response_lost, the worker reads nothing', () => inRollback(async () => {
    await seed();
    const a = await assigned();
    const other = `${workerLeaseOwner('wd-crashed', 'bootcrash1')}.bbbbbbbbbbbb`;
    const c = (await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [a.runId, ORG_A, other])).rows[0];
    await q(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25
              WHERE id = $1 AND lease_owner = $2 AND lease_generation = $3`, [a.runId, other, c.generation]);
    await q(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [a.runId]);
    const opened: unknown[] = [];
    const { d, reports } = dispatcher({ readerSession: { ready: async () => true, open: async (i: unknown) => { opened.push(i); return { ok: false, code: 'not_wired' }; } } });
    await d.tick(); await d.idle();
    expect(reports[0].stoppedBy).toBe('lease:reconciliation_required');
    expect(opened).toEqual([]);
    expect(await row(a.runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0, lease_owner: null });
  }));
});

describe('worker_health round trip', () => {
  it('published healthy -> available; CONTROL: draining -> not available; an empty table -> false', () => inRollback(async () => {
    const owner = workerIdentity({ workerId: 'wd-real', bootNonce: 'bootreal02' }).owner;
    const avail = workerHealthRuntimeAvailability();
    expect(await avail.available()).toBe(false);
    const snap = { dispatchEnabled: true, draining: false, chromiumReady: true, readerReady: true, capacityTotal: 1, capacityFree: 1, activeDrives: 0 };
    expect(await publishWorkerAvailability(owner, snap)).toEqual({ ok: true, error: null });
    expect(await avail.available()).toBe(true);
    expect(await publishWorkerAvailability(owner, { ...snap, draining: true })).toEqual({ ok: true, error: null });
    expect((await q('SELECT count(*)::int AS n FROM public.worker_health WHERE worker_id = $1', [owner])).rows[0].n).toBe(1);  // upsert, one row
    expect(await avail.available()).toBe(false);
  }));
});
