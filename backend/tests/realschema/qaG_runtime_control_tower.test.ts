/**
 * Agent G (independent QA, 2026-11-29) - the Runtime Control Tower on the REAL schema (baseline + every programme
 * migration: 073/074 + 20270315000020/040/060/080), loopback only.
 *
 * Part 1 (one session, rolled back): the production dispatcher + driver + synthetic reader over the real lease /
 *   074 / fence trigger / reconcile SQL - criteria 6, 10, 18.
 * Part 2 (SEVERAL sessions, autocommit, committed rows under fresh synthetic tenants, removed in afterAll) - the
 *   adversarial concurrency the single-session harness cannot show:
 *     7/8  replicas + the extension racing salesnav_run_lease_claim for ONE run; replicas racing the crash recovery;
 *     12   decideEntitlement from 10 sessions at once (with prior usage and grace) never exceeds the limit;
 *     13   one canonical key from many sessions reserves and meters ONCE; one workflow step submitted from 6
 *          sessions at once creates ONE run (080 unique index);
 *     14   a heartbeat storm from 8 sessions (cold instances) writes one row once.
 */
jest.mock('../../db/supabaseClient', () =>
  require('./pgRestTranslator').makeSupabaseModule(() => require('./setup').db, 'qaG'));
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
        await db.query('SAVEPOINT qaG_rpc');
        try {
          const r = await db.query(`SELECT * FROM public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, keys.map((k) => args[k]));
          await db.query('RELEASE SAVEPOINT qaG_rpc');
          return { data: r.rows, error: null, status: 200 };
        } catch (e: any) {
          await db.query('ROLLBACK TO SAVEPOINT qaG_rpc');
          return { data: null, error: { code: e?.code, message: e?.message }, status: 400 };
        }
      }
      return { data: null, error: { message: `no real-schema rpc for ${fn}` }, status: 404 };
    },
  };
});

import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { db, inRollback } from './setup';
import { makeSupabaseModule } from './pgRestTranslator';
import { configureSalesNavCompany, recordFixtureSeatEvidence } from './salesNavAllowanceFixture';

/* eslint-disable @typescript-eslint/no-var-requires */
const { ownedDbTable } = require('../../db/writeOwner');
const { bindSalesNavMember, startSalesNavRun } = require('../../services/salesNav/store');
const { selectRunEngine, workerLeaseOwner } = require('../../services/salesNav/runLease');
const { reconcileUncertainRunPage } = require('../../services/salesNav/pageReconciliation');
const { decideNextPage } = require('../../services/salesNav/loop');
const { createSalesNavDispatcher } = require('../../services/workerDispatch/salesNavDispatchLoop');
const { workerIdentity } = require('../../services/workerDispatch/workerIdentity');
const { decideEntitlement, settleEntitlement } = require('../../services/entitlement/entitlementDecision');
const { submitSalesNavExtraction, resumeExtraction } = require('../../services/automationControlPlane/salesNavEngineSelection');
const { recordExtensionHeartbeat } = require('../../services/extensionHeartbeat');
/* eslint-enable @typescript-eslint/no-var-requires */

const URL = process.env.W6_DB_URL ?? '';
if (!/@(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(URL)) {
  throw new Error(`qaG_runtime_control_tower refuses a non-loopback W6_DB_URL: ${URL.replace(/:[^:@]+@/, ':***@')}`);
}
const LIST = 'https://www.linkedin.com/sales/lists/people/545454';
const OPEN = async () => ({ allowed: true, reason: 'cleared' });
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const row = async (id: string) => (await q('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [id])).rows[0];
let seq = 0;
const member = () => `ACoAAAqaGreal${String(++seq).padStart(7, '0')}`;
const urn = (m: string) => `urn:li:fsd_profile:${m}`;

// =====================================================================================================================
// Part 1 - one session, rolled back
// =====================================================================================================================
const ORG_P1 = '9a9a1111-0000-4000-8000-0000000000a1';
async function seedP1() { await q('INSERT INTO public.companies (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [ORG_P1, 'QA G p1']); }
/**
 * 20270316000050 (applied) fails closed: a company with no entitlement / an account without Super Admin seat evidence
 * is refused at the first /next reserve. The tests that READ configure what a Super Admin configures in production
 * (salesNavAllowanceFixture: the real allowancePolicy writers); the CONTROL in Part 1 - 6 keeps the unconfigured refusal.
 */
async function configuredP1() { await seedP1(); await configureSalesNavCompany(ORG_P1); }
async function assigned(org = ORG_P1, opts: { seat?: boolean } = {}) {
  const m = member();
  const ctx = { organizationId: org, initiatedBy: randomUUID() };
  await bindSalesNavMember(ctx, 'extension', m);
  if (opts.seat) await recordFixtureSeatEvidence(org, m);
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: true });
  if (!('runId' in r)) throw new Error(`no run: ${JSON.stringify(r)}`);
  const sel = await selectRunEngine(ctx, r.runId, { engine: 'rpa', reason: 'playwright_eligible', detail: 'playwright:tenant_session' });
  if (sel.outcome !== 'selected') throw new Error(`not selected: ${sel.outcome}`);
  return { runId: r.runId as string, member: m, ctx };
}
const okRead = (reads: number[]) => async (cmd: any) => {
  reads.push(cmd.pageIndex);
  return { finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: cmd.pageIndex === 0, listTotal: 2, readerVersion: 'snr-1',
    leads: [{ lead_key: `ACwAAAqaGreal${String(cmd.pageIndex).padStart(14, '0')}`, full_name: `Lead ${cmd.pageIndex}` }] };
};
function dispatcher(read: (cmd: any) => Promise<any>, over: Record<string, unknown> = {}, boot = 'bootqagr01') {
  const reports: any[] = [];
  const ingest = jest.fn(async ({ records }: any) => ({ outcomes: records.map(() => ({ ok: true, prospectOutcome: 'created' })) }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const d = createSalesNavDispatcher({
    identity: workerIdentity({ workerId: 'qag-real', bootNonce: boot }), table: ownedDbTable,
    governance: async () => ({ decision: 'open' }), entitlement: async () => ({ decision: 'allowed' }),
    sessions: { forMember: async () => ({ eligible: true, sessionRef: 'rpa_sessions:linkedin:x' }) },
    readerSession: { ready: async () => true, open: async (i: any) => ({ ok: true, session: { readPage: read, observedMemberId: urn(i.memberId), readerVersion: 'snr-1', close: async () => {} } }) },
    loopDeps: { gate: OPEN, governance: OPEN, legalCleared: () => true, screen, ingest },
    paceMs: 0, readDeadlineMs: 10_000, report: (r: unknown) => reports.push(r), log: () => {}, ...over,
  });
  return { d, reports, ingest };
}
const tick = async (d: any) => { await d.tick(); await d.idle(); };

describe('Part 1 - 6. the durable worker claims and executes a synthetic job on the real schema', () => {
  it('two ok pages: real claim -> 074 consume per page -> recorded -> completed -> lease released; the row is no longer a job', () => inRollback(async () => {
    await configuredP1();
    const a = await assigned(ORG_P1, { seat: true });
    const reads: number[] = [];
    const x = dispatcher(okRead(reads));
    await tick(x.d);
    expect(reads).toEqual([0, 1]);
    expect(x.reports[0]).toMatchObject({ runId: a.runId, stoppedBy: 'stop:completed', pagesSubmitted: 2 });
    expect(await row(a.runId)).toMatchObject({ status: 'completed', status_code: 'no_next_page', pages_read: 2, accepted: 2, lease_owner: null, pending_page_index: null, uncertain_page_index: null });
    expect(x.ingest).toHaveBeenCalledTimes(2);
    const used = (await q('SELECT coalesce(sum(consumed),0)::int AS n FROM public.salesnav_daily_quota WHERE member_id = $1', [a.member])).rows[0].n;
    expect(used).toBeGreaterThanOrEqual(2);
    await tick(x.d);
    expect(reads).toEqual([0, 1]);   // nothing re-read
  }));
  it('CONTROL (050 fail-closed): the same drive on an UNCONFIGURED company / account is refused at the first /next - nothing read, nothing consumed', () => inRollback(async () => {
    await seedP1();
    const a = await assigned();                                     // no entitlement, no seat evidence
    const reads: number[] = [];
    const x = dispatcher(okRead(reads));
    await tick(x.d);
    expect(reads).toEqual([]);
    expect(await row(a.runId)).toMatchObject({ status: 'refused', status_code: 'gate_closed' });
    // nothing consumed (050's reserve inserts the member's day row with 0 before it refuses - a 0 row, never a charge)
    expect((await q('SELECT coalesce(sum(consumed),0)::int AS n FROM public.salesnav_daily_quota WHERE member_id = $1', [a.member])).rows[0].n).toBe(0);
    // the exact reasons, step by step: no entitlement -> company_not_entitled; entitled, no seat evidence -> not_eligible
    const b = await assigned();
    const owner = `${workerLeaseOwner('qag-ctl', 'bootctl001')}.abababababab`;
    const c = (await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [b.runId, ORG_P1, owner])).rows[0];
    const deps = { gate: OPEN, governance: OPEN, legalCleared: () => true };
    expect(await decideNextPage(b.ctx, b.runId, { route: 'rpa', attestedMemberId: urn(b.member), lease: { owner, generation: Number(c.generation) } }, deps))
      .toEqual({ kind: 'stop', status: 'refused', code: 'gate_closed', reason: 'allowance_company_not_entitled' });
    await configureSalesNavCompany(ORG_P1);
    const e = await assigned();
    const c2 = (await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [e.runId, ORG_P1, owner])).rows[0];
    expect(await decideNextPage(e.ctx, e.runId, { route: 'rpa', attestedMemberId: urn(e.member), lease: { owner, generation: Number(c2.generation) } }, deps))
      .toEqual({ kind: 'stop', status: 'refused', code: 'gate_closed', reason: 'allowance_not_eligible' });
  }));
});

describe('Part 1 - 10. a lost page outcome is never re-read', () => {
  it('a /next re-asked by the SAME holder for an outstanding reservation answers resubmit and consumes NOTHING more', () => inRollback(async () => {
    await configuredP1();
    const a = await assigned(ORG_P1, { seat: true });
    const owner = `${workerLeaseOwner('qag-resub', 'bootresub1')}.cccccccccccc`;
    const c = (await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [a.runId, ORG_P1, owner])).rows[0];
    const lease = { owner, generation: Number(c.generation) };
    const deps = { gate: OPEN, governance: OPEN, legalCleared: () => true };
    expect(await decideNextPage(a.ctx, a.runId, { route: 'rpa', attestedMemberId: urn(a.member), lease }, deps)).toMatchObject({ kind: 'read', pageIndex: 0 });
    const consumed = async () => (await q('SELECT coalesce(sum(consumed),0)::int AS n FROM public.salesnav_daily_quota WHERE member_id = $1', [a.member])).rows[0].n;
    const before = await consumed();
    for (let i = 0; i < 3; i++) expect(await decideNextPage(a.ctx, a.runId, { route: 'rpa', attestedMemberId: urn(a.member), lease }, deps)).toMatchObject({ kind: 'resubmit', pageIndex: 0 });
    expect(await consumed()).toBe(before);
  }));
});

describe('Part 1 - 18. operator recovery never triggers an automatic resend', () => {
  /** A run closed unknown/response_lost with page 0 uncertain - through the real claim SQL (a crashed holder). */
  async function lostRun(opts: { seat?: boolean } = {}) {
    const a = await assigned(ORG_P1, opts);
    const dead = `${workerLeaseOwner('qag-dead', 'bootdead99')}.dddddddddddd`;
    const c = (await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [a.runId, ORG_P1, dead])).rows[0];
    await q(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25 WHERE id = $1 AND lease_owner = $2 AND lease_generation = $3`, [a.runId, dead, c.generation]);
    await q(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [a.runId]);
    const x = dispatcher(okRead([]));
    await tick(x.d);
    expect(await row(a.runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
    return a;
  }
  const reconcile = async (a: any, resolution: string) => reconcileUncertainRunPage({
    organizationId: ORG_P1, runId: a.runId, pageIndex: 0, expectedGeneration: Number((await row(a.runId)).lease_generation),
    resolution, note: 'operator checked the LinkedIn list by hand', actorUserId: randomUUID(), beforeWrite: async () => true,
  });

  it('outcome_unknown: the run stays unknown; the worker never reads the page again', () => inRollback(async () => {
    await seedP1();
    const a = await lostRun();
    expect(await reconcile(a, 'outcome_unknown')).toMatchObject({ status: 'applied', outcome: 'kept_unknown' });
    const reads: number[] = [];
    await tick(dispatcher(okRead(reads), {}, 'bootqagr02').d);
    expect(reads).toEqual([]);
    expect(await row(a.runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost' });
  }));
  it('a stale reconcile (the run changed since the operator looked) is refused - nothing reopened', () => inRollback(async () => {
    await seedP1();
    const a = await lostRun();
    const r = await reconcileUncertainRunPage({ organizationId: ORG_P1, runId: a.runId, pageIndex: 0, expectedGeneration: 1,
      resolution: 'confirmed_not_sent', note: 'operator checked the LinkedIn list by hand', actorUserId: randomUUID(), beforeWrite: async () => true });
    expect(r).toMatchObject({ status: 'generation_mismatch' });
    expect((await row(a.runId)).status).toBe('unknown');
  }));
  it('a paused run with an uncertain page, cleared by the operator, STAYS paused (no automatic resume); the worker does not touch it', () => inRollback(async () => {
    await seedP1();
    const a = await assigned();
    const owner = `${workerLeaseOwner('qag-pause', 'bootpause1')}.eeeeeeeeeeee`;
    const c = (await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [a.runId, ORG_P1, owner])).rows[0];
    await q(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25 WHERE id = $1`, [a.runId]);
    // a pause that clears the reservation under the same generation: the fence trigger records the page as uncertain
    await q(`UPDATE public.salesnav_extraction_runs SET status = 'paused_engine_unavailable', status_code = 'engine_offline', pending_page_index = NULL, pending_granted = NULL WHERE id = $1 AND lease_generation = $2`, [a.runId, c.generation]);
    expect(await row(a.runId)).toMatchObject({ status: 'paused_engine_unavailable', uncertain_page_index: 0 });
    expect(await reconcile(a, 'confirmed_not_sent')).toMatchObject({ status: 'applied', outcome: 'cleared' });
    const reads: number[] = [];
    await tick(dispatcher(okRead(reads), {}, 'bootqagr03').d);
    expect(reads).toEqual([]);
    expect(await row(a.runId)).toMatchObject({ status: 'paused_engine_unavailable', uncertain_page_index: null });
  }));
  // QA I-1 FIXED (owner rule D3: "Operator resolution must not automatically trigger another send or extraction"):
  // the reconcile reopens the run PAUSED (paused_engine_unavailable / lease_unconfirmed); the worker never picks it up;
  // only the customer's resume (resumeExtraction: governance + entitlement re-checked) lets it run again.
  const resumeDeps = (over: Record<string, unknown> = {}) => ({
    gate: OPEN, governance: OPEN, entitlement: { decide: async () => ({ decision: 'allowed' }) },
    store: { boundInCompany: async () => true }, ...over,
  });
  it('I-1: confirmed_not_sent on an unknown/response_lost RPA run reopens it PAUSED - not re-executed until the customer resumes it through the Control Tower', () => inRollback(async () => {
    await configuredP1();
    const a = await lostRun({ seat: true });
    expect(await reconcile(a, 'confirmed_not_sent')).toMatchObject({ status: 'applied', outcome: 'reopened' });
    expect(await row(a.runId)).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', closed_at: null,
      uncertain_page_index: null, lease_owner: null, next_page_index: 0, reconcile_resolution: 'confirmed_not_sent' });
    const reads: number[] = [];
    const x = dispatcher(okRead(reads), {}, 'bootqagr04');
    await tick(x.d);
    await tick(x.d);
    expect(reads).toEqual([]);                     // the worker never picks it up
    expect(await row(a.runId)).toMatchObject({ status: 'paused_engine_unavailable', lease_owner: null });
    // a direct claim by any worker instance is refused too (claim requires 'running')
    const w = `${workerLeaseOwner('qag-any', 'bootany001')}.ffffffffffff`;
    expect((await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [a.runId, ORG_P1, w])).rows[0]).toMatchObject({ outcome: 'run_not_running' });
    // the customer's resume runs the Control Tower checks: governance closed -> nothing resumes
    expect(await resumeExtraction(a.ctx, a.runId, resumeDeps({ governance: async () => ({ allowed: false, reason: 'tpig_agreement:not_evaluated' }) })))
      .toMatchObject({ resumed: false, reason: 'gate_closed' });
    // entitlement unavailable -> nothing resumes
    expect(await resumeExtraction(a.ctx, a.runId, resumeDeps({ entitlement: { decide: async () => ({ decision: 'unavailable' }) } })))
      .toMatchObject({ resumed: false, reason: 'entitlement_unavailable' });
    await tick(x.d);
    expect(reads).toEqual([]);
    // governance open + entitlement allowed: resumed; only now the worker reads (from the confirmed-unread page)
    expect(await resumeExtraction(a.ctx, a.runId, resumeDeps())).toMatchObject({ resumed: true, nextPageIndex: 0 });
    await tick(x.d);
    expect(reads).toEqual([0, 1]);
  }));
  it('I-1: the same rule on an EXTENSION-route run - reopened paused; no extension instance can claim it until the customer resumes it', () => inRollback(async () => {
    await seedP1();
    const m = member();
    const ctx = { organizationId: ORG_P1, initiatedBy: randomUUID() };
    await bindSalesNavMember(ctx, 'extension', m);
    const started = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: true });
    const runId = started.runId as string;
    expect(await selectRunEngine(ctx, runId, { engine: 'extension', reason: 'extension_eligible', detail: 'extension:live_bound_member' })).toMatchObject({ outcome: 'selected' });
    const extA = `ext:${'a'.repeat(40)}`;
    const extB = `ext:${'b'.repeat(40)}`;
    const c = (await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'extension', $3, 60)`, [runId, ORG_P1, extA])).rows[0];
    expect(c.outcome).toBe('claimed');
    await q(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25 WHERE id = $1 AND lease_owner = $2 AND lease_generation = $3`, [runId, extA, c.generation]);
    await q(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [runId]);
    expect((await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'extension', $3, 60)`, [runId, ORG_P1, extB])).rows[0]).toMatchObject({ outcome: 'reconciliation_required' });
    expect(await row(runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
    expect(await reconcile({ runId }, 'confirmed_not_sent')).toMatchObject({ status: 'applied', outcome: 'reopened' });
    expect(await row(runId)).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', active_route: 'extension', lease_owner: null });
    for (const o of [extA, extB]) {
      expect((await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'extension', $3, 60)`, [runId, ORG_P1, o])).rows[0]).toMatchObject({ outcome: 'run_not_running' });
    }
    expect(await resumeExtraction(ctx, runId, resumeDeps())).toMatchObject({ resumed: true, nextPageIndex: 0 });
    expect((await q(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'extension', $3, 60)`, [runId, ORG_P1, extB])).rows[0]).toMatchObject({ outcome: 'claimed' });
  }));
});

// =====================================================================================================================
// Part 2 - several sessions, autocommit, committed synthetic tenants
// =====================================================================================================================
const P2_ORGS: string[] = [];
const P2_CLAIM_ORGS: string[] = [];
async function sessions(n: number): Promise<Client[]> {
  const cs = Array.from({ length: n }, () => new Client({ connectionString: URL }));
  await Promise.all(cs.map((c) => c.connect()));
  return cs;
}
const end = (cs: Client[]) => Promise.all(cs.map((c) => c.end().catch(() => undefined)));
/** A PostgREST-like autocommit table over ONE session: every statement is its own transaction (no savepoints). */
const autocommit = (c: Client) => ({ query: (sql: string, p?: unknown[]) => (/^\s*(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/i.test(sql) ? Promise.resolve({ rows: [] }) : c.query(sql, p as never)) });
/** The writeOwner.ownedDbTable answer shape (status / count) over a PostgREST builder - the same proxy the module mock uses. */
function statusTable(from: (t: string) => any) {
  const statusFor = (op: string, selected: boolean, error: unknown) =>
    (error ? 400 : op === 'insert' || op === 'upsert' ? 201 : op === 'select' ? 200 : selected ? 200 : 204);
  return (table: string) => {
    const inner = from(table);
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
  };
}
const tableOver = (c: Client) => { const sb = makeSupabaseModule(() => autocommit(c) as never, `qaG${randomUUID().slice(0, 6)}`).supabase; return statusTable((n: string) => sb.from(n)); };
const rpcOver = (c: Client) => async (fn: string, args: Record<string, unknown>) => {
  const names = Object.keys(args);
  try {
    const r = await c.query(`SELECT * FROM public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')})`, names.map((n) => args[n]));
    return { data: r.rows, error: null, status: 200 };
  } catch (e: any) {
    return { data: null, error: { code: e.code, message: e.message }, status: 400 };
  }
};
async function committedOrg(): Promise<string> {
  const org = randomUUID();
  P2_ORGS.push(org);
  const c = new Client({ connectionString: URL });
  await c.connect();
  try { await c.query('INSERT INTO public.companies (id, name) VALUES ($1, $2)', [org, 'QA G p2']); } finally { await c.end(); }
  return org;
}
/** A committed rpa-assigned run for a fresh member of `org`, built through the real store on its own session. */
async function committedAssigned(org: string) {
  const [c] = await sessions(1);
  try {
    const store = { table: tableOver(c), rpc: rpcOver(c) };
    const m = member();
    const ctx = { organizationId: org, initiatedBy: randomUUID() };
    await bindSalesNavMember(ctx, 'extension', m, store);
    const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: true }, store);
    if (!('runId' in r)) throw new Error(`no run: ${JSON.stringify(r)}`);
    const sel = await selectRunEngine(ctx, r.runId, { engine: 'rpa', reason: 'playwright_eligible', detail: 'x' }, store);
    if (sel.outcome !== 'selected') throw new Error(`not selected ${sel.outcome}`);
    return { runId: r.runId as string, member: m, ctx };
  } finally { await end([c]); }
}
const freshRow = async (id: string) => { const [c] = await sessions(1); try { return (await c.query('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [id])).rows[0]; } finally { await end([c]); } };

afterAll(async () => {
  const c = new Client({ connectionString: URL });
  await c.connect();
  try {
    const all = [...P2_ORGS, ...P2_CLAIM_ORGS];
    if (!all.length) return;
    await c.query('DELETE FROM public.usage_meter_claims WHERE organization_id = ANY($1::uuid[])', [all]).catch(() => undefined);
    await c.query('DELETE FROM public.usage_meter_monthly WHERE organization_id = ANY($1::uuid[])', [all]).catch(() => undefined);
    await c.query('DELETE FROM public.extension_sessions WHERE org_id = ANY($1::uuid[])', [P2_ORGS]).catch(() => undefined);
    await c.query(`DELETE FROM public.salesnav_daily_quota WHERE member_id IN (SELECT member_id FROM public.salesnav_member_owner WHERE organization_id = ANY($1::uuid[]))`, [P2_ORGS]).catch(() => undefined);
    await c.query('DELETE FROM public.salesnav_extraction_runs WHERE organization_id = ANY($1::uuid[])', [P2_ORGS]).catch(() => undefined);
    await c.query('DELETE FROM public.salesnav_member_bindings WHERE organization_id = ANY($1::uuid[])', [P2_ORGS]).catch(() => undefined);
    await c.query('DELETE FROM public.salesnav_member_owner WHERE organization_id = ANY($1::uuid[])', [P2_ORGS]).catch(() => undefined);
    await c.query('DELETE FROM public.companies WHERE id = ANY($1::uuid[])', [P2_ORGS]).catch(() => undefined);
  } finally { await c.end(); }
});

describe('Part 2 - 7/8. lease races on the real SQL, separate sessions', () => {
  jest.setTimeout(60_000);
  it('6 worker replicas + 2 extension instances claim ONE rpa run at the same instant: exactly one claim, generation +1 once', async () => {
    const org = await committedOrg();
    const a = await committedAssigned(org);
    const before = Number((await freshRow(a.runId)).lease_generation);
    const cs = await sessions(8);
    try {
      const owners = [...Array.from({ length: 6 }, (_, i) => ['rpa', `${workerLeaseOwner(`replica-${i}`, `bootrace0${i}`)}.ffffffffff0${i}`]),
        ['extension', 'ext:qagrace.inst-a'], ['extension', 'ext:qagrace.inst-b']];
      const out = await Promise.all(cs.map((c, i) => c.query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, $3, $4, 60)`, [a.runId, org, owners[i][0], owners[i][1]]).then((r) => r.rows[0].outcome)));
      expect(out.filter((o) => o === 'claimed')).toHaveLength(1);
      expect(out.slice(0, 6).filter((o) => o !== 'claimed').every((o) => o === 'held_by_other')).toBe(true);
      expect(out.slice(6)).toEqual(['engine_not_selected', 'engine_not_selected']);
      const r = await freshRow(a.runId);
      expect(Number(r.lease_generation)).toBe(before + 1);
      expect(owners.slice(0, 6).map((o) => o[1])).toContain(r.lease_owner);
    } finally { await end(cs); }
  });
  it('8. a crashed holder with a reservation, 5 restarted replicas recover at once: ONE closes it response_lost, nobody holds it', async () => {
    const org = await committedOrg();
    const a = await committedAssigned(org);
    const cs = await sessions(6);
    try {
      const dead = `${workerLeaseOwner('qag-crash', 'bootcrash9')}.aaaaaaaaaaab`;
      const c = (await cs[0].query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [a.runId, org, dead])).rows[0];
      await cs[0].query(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25 WHERE id = $1 AND lease_generation = $2`, [a.runId, c.generation]);
      await cs[0].query(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [a.runId]);
      const out = await Promise.all(cs.slice(1).map((s, i) => s.query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`,
        [a.runId, org, `${workerLeaseOwner(`restart-${i}`, `bootrest0${i}`)}.bbbbbbbbbb0${i}`]).then((r) => r.rows[0].outcome)));
      expect(out.filter((o) => o === 'reconciliation_required')).toHaveLength(1);
      expect(out.filter((o) => o !== 'reconciliation_required').every((o) => o === 'run_not_running')).toBe(true);
      expect(await freshRow(a.runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0, lease_owner: null, pending_page_index: null });
      expect(Number((await freshRow(a.runId)).lease_generation)).toBe(Number(c.generation) + 1);
    } finally { await end(cs); }
  });
  it('CONTROL: the same 5 replicas on a lapsed lease WITHOUT a reservation -> exactly one claims it (the run continues)', async () => {
    const org = await committedOrg();
    const a = await committedAssigned(org);
    const cs = await sessions(6);
    try {
      await cs[0].query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`, [a.runId, org, `${workerLeaseOwner('qag-old', 'bootold999')}.aaaaaaaaaaac`]);
      await cs[0].query(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [a.runId]);
      const out = await Promise.all(cs.slice(1).map((s, i) => s.query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'rpa', $3, 60)`,
        [a.runId, org, `${workerLeaseOwner(`next-${i}`, `bootnext0${i}`)}.cccccccccc0${i}`]).then((r) => r.rows[0].outcome)));
      expect(out.filter((o) => o === 'claimed')).toHaveLength(1);
      expect((await freshRow(a.runId)).status).toBe('running');
    } finally { await end(cs); }
  });
});

describe('Part 2 - 12/13. entitlement under concurrency, separate sessions', () => {
  jest.setTimeout(60_000);
  const planOf = (limit: number, grace = 0) => async () => ({
    ok: true, plan_key: 'qa', limits: { llm_tokens: null, external_api_calls: null, automation_executions: limit },
    enforcement: { enforcement_enabled: true, allow_overage: false, grace_percent: grace },
  });
  const claimOrg = () => { const o = randomUUID(); P2_CLAIM_ORGS.push(o); return o; };
  const key = () => `community_ai_action:${randomUUID()}`;
  const meter = async (org: string) => (await db.query('SELECT coalesce(sum(automation_executions),0)::int AS n FROM public.usage_meter_monthly WHERE organization_id = $1', [org])).rows[0].n;

  it('12. 10 sessions, limit 4 + 50% grace (allowed_until 6), 2 units already consumed: exactly 4 more are allowed', async () => {
    const org = claimOrg();
    const cs = await sessions(10);
    try {
      // 2 prior units, consumed through the real lifecycle
      for (let i = 0; i < 2; i++) {
        const k = key();
        expect((await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k, units: 1 }, { rpc: rpcOver(cs[0]), plan: planOf(4, 50) })).decision).toBe('allowed');
        expect(await settleEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k, outcome: 'consume' }, { rpc: rpcOver(cs[0]) })).toMatchObject({ transitioned: true });
      }
      const out = await Promise.all(cs.map((c) => decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: key(), units: 1 }, { rpc: rpcOver(c), plan: planOf(4, 50) })));
      expect(out.filter((d: any) => d.decision === 'allowed')).toHaveLength(4);
      expect(out.filter((d: any) => d.decision === 'quota_exceeded')).toHaveLength(6);
      // check-only (units 0, a Sales Navigator run): QA m-2 - AT the allowance (6 used + outstanding = 6) the quota is
      // EXHAUSTED and new work is refused (it used to be allowed); one unit of headroom (allowance 7) allows it;
      // OVER it (the plan lowered to 3 while 6 are used + outstanding) it refuses
      const at = await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: `salesnav_run:${randomUUID()}`, units: 0 }, { rpc: rpcOver(cs[0]), plan: planOf(4, 50) });
      expect(at.decision).toBe('quota_exceeded');
      const below = await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: `salesnav_run:${randomUUID()}`, units: 0 }, { rpc: rpcOver(cs[0]), plan: planOf(7) });
      expect(below.decision).toBe('allowed');
      const over = await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: `salesnav_run:${randomUUID()}`, units: 0 }, { rpc: rpcOver(cs[0]), plan: planOf(3) });
      expect(over.decision).toBe('quota_exceeded');
    } finally { await end(cs); }
  });
  it('12. CONTROL: the same race with allowed_until 12 admits all 10 (the refusals above are the limit, not errors)', async () => {
    const org = claimOrg();
    const cs = await sessions(10);
    try {
      const out = await Promise.all(cs.map((c) => decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: key(), units: 1 }, { rpc: rpcOver(c), plan: planOf(12) })));
      expect(out.every((d: any) => d.decision === 'allowed')).toBe(true);
    } finally { await end(cs); }
  });
  it('12. reserves racing consumes and releases of OTHER claims never let used + outstanding exceed the limit', async () => {
    const org = claimOrg();
    const cs = await sessions(10);
    try {
      const early = [key(), key(), key()];
      for (const k of early) await decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k, units: 1 }, { rpc: rpcOver(cs[0]), plan: planOf(5) });
      const jobs = [
        settleEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: early[0], outcome: 'consume' }, { rpc: rpcOver(cs[0]) }),
        settleEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: early[1], outcome: 'release' }, { rpc: rpcOver(cs[1]) }),
        settleEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: early[2], outcome: 'hold_unknown' }, { rpc: rpcOver(cs[2]) }),
        ...cs.slice(3).map((c) => decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: key(), units: 1 }, { rpc: rpcOver(c), plan: planOf(5) })),
      ];
      await Promise.all(jobs);
      const live = (await db.query(`SELECT count(*)::int AS n FROM public.usage_meter_claims WHERE organization_id = $1 AND state IN ('reserved','held','consumed')`, [org])).rows[0].n;
      expect(live).toBeLessThanOrEqual(5);
      expect(await meter(org)).toBe(1);
    } finally { await end(cs); }
  });
  it('13. one canonical key from 8 sessions: reserved ONCE; 8 concurrent consumes meter ONCE; a late release cannot un-charge', async () => {
    const org = claimOrg();
    const k = key();
    const cs = await sessions(8);
    try {
      const r = await Promise.all(cs.map((c) => decideEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k, units: 1 }, { rpc: rpcOver(c), plan: planOf(3) })));
      expect(r.every((d: any) => d.decision === 'allowed')).toBe(true);
      expect(r.filter((d: any) => d.newlyReserved)).toHaveLength(1);
      const s = await Promise.all(cs.map((c) => settleEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k, outcome: 'consume' }, { rpc: rpcOver(c) })));
      expect(s.filter((x: any) => x.transitioned)).toHaveLength(1);
      expect(await meter(org)).toBe(1);
      await settleEntitlement({ organizationId: org, resource: 'automation_executions', requestKey: k, outcome: 'release' }, { rpc: rpcOver(cs[0]) });
      expect(await meter(org)).toBe(1);
      expect((await db.query('SELECT state FROM public.usage_meter_claims WHERE organization_id = $1', [org])).rows).toEqual([{ state: 'consumed' }]);
    } finally { await end(cs); }
  });
  it('13. one workflow step submitted from 6 sessions at once (real 080 unique index): ONE run, every answer names it', async () => {
    const org = await committedOrg();
    const user = randomUUID();
    const m = member();
    const [b] = await sessions(1);
    try { await bindSalesNavMember({ organizationId: org, initiatedBy: user }, 'extension', m, { table: tableOver(b) }); } finally { await end([b]); }
    const cs = await sessions(6);
    try {
      const req = { v: 1, source: 'workflow', organizationId: org, actingUserId: user, provider: 'linkedin_sales_navigator', url: LIST,
        workflow: { workflowType: 'browser_extraction', workflowId: 'wf-qag', workflowExecutionId: 'exec-qag-real', stepExecutionId: 'exec-qag-real:bx_submit' },
        idempotencyKey: 'exec-qag-real:bx_submit', requestedPolicy: 'unattended' };
      const out = await Promise.all(cs.map((c) => submitSalesNavExtraction(req, {
        gate: OPEN, governance: async (_c: unknown, _t: unknown, g: any) => g, membership: async () => true,
        entitlement: { decide: async () => ({ decision: 'allowed' }) }, emit: async () => undefined,
        availability: { extension: { eligibilityFor: async () => ({ eligible: true }) }, rpa: { eligibilityFor: async () => ({ eligible: false, reason: 'x' }) } },
        store: { table: tableOver(c), rpc: rpcOver(c) },
      })));
      const runs = (await db.query('SELECT id, status, active_route FROM public.salesnav_extraction_runs WHERE organization_id = $1', [org])).rows;
      expect(runs).toHaveLength(1);
      const ids = out.filter((o: any) => 'runId' in o).map((o: any) => o.runId);
      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids)).toEqual(new Set([runs[0].id]));
      // anything that did not get the run was a RETRYABLE refusal (the step is retried, never fails permanently)
      for (const o of out.filter((x: any) => x.outcome === 'refused')) expect(o).toMatchObject({ retryable: true });
    } finally { await end(cs); }
  });
});

describe('Part 2 - 14. heartbeat storm from 8 sessions (cold instances, no shared memory)', () => {
  jest.setTimeout(60_000);
  it('200 concurrent heartbeats of one session -> one row; it was inserted once and NOT rewritten inside the window', async () => {
    const org = await committedOrg();
    const user = randomUUID();
    const cs = await sessions(8);
    try {
      const now = new Date();
      const s = { userId: user, orgId: org, product: 'salesnav', expiresAt: now.getTime() + 12 * 3600_000 };
      const outs = await Promise.all(Array.from({ length: 200 }, (_, i) => recordExtensionHeartbeat(s, {
        table: tableOver(cs[i % 8]), now: () => new Date(now.getTime() + (i % 20) * 100), memo: { writes: new Map(), orgInserts: new Map() },
      })));
      const rows = (await db.query('SELECT last_seen FROM public.extension_sessions WHERE user_id = $1 AND org_id = $2', [user, org])).rows;
      expect(rows).toHaveLength(1);
      expect(outs.filter((o: string) => o === 'inserted')).toHaveLength(1);
      expect(outs.filter((o: string) => o === 'updated')).toHaveLength(0);
      expect(outs.filter((o: string) => o === 'failed')).toHaveLength(0);
      // CONTROL: 31 s later one cold instance does write
      expect(await recordExtensionHeartbeat(s, { table: tableOver(cs[0]), now: () => new Date(now.getTime() + 31_000), memo: { writes: new Map(), orgInserts: new Map() } })).toBe('updated');
    } finally { await end(cs); }
  });
});
