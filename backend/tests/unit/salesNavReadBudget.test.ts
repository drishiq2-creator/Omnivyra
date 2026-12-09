/**
 * F-1 / owner decision D-1 (2026-12-04): "the daily READ limit = THE ALLOWANCE ITSELF".
 *
 * The customer notice (restrictionAck.ts) promises "Omnivyra limits reading to your daily cap". Under charge-on-import
 * (harness gap 3, d130d2417) the allowance was charged only for the records handed to PI ingest, so a run whose every
 * record was screened or held (duplicates, held for review, already the company's) read page after page for free:
 * reading never stopped at the allowance and the notice was false.
 *
 * The design (C:/tmp/sn-readbudget-evidence/READ-BUDGET-DESIGN.md): /next RESERVES the page's read budget
 * (050 salesnav_allowance_reserve, key salesnav_run:<run>:page:<index>) BEFORE the engine reads; the engine may read
 * at most that budget (the envelope refuses a page with more leads than its reservation); /pages charges nothing more
 * (every imported record was read, so import <= read <= allowance). Reading - imported or not - is what is counted.
 *
 * The 050 functions are faked WITH their semantics (per-member and company counters, all-or-nothing, the key replays
 * the original grant, a refusal records nothing). The real-database proof is the synthetic acceptance harness.
 */
import { nextHandler, pagesHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { pageUrlFor } from '../../services/salesNav/contract';
import { driveRunUnderLease, type EngineReadPage } from '../../services/salesNav/loop';
import { selectRunEngine, workerLeaseOwner } from '../../services/salesNav/runLease';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-readbudget';
const USER = 'user-readbudget-1';
const USER2 = 'user-readbudget-2';
const M1 = 'ACoAAAreadBudget0001';
const M2 = 'ACoAAAreadBudget0002';
const urn = (m: string) => `urn:li:fsd_profile:${m}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/7534247697860702208';
const NOW = new Date('2026-12-04T12:00:00Z');
const RESERVE = 'salesnav_allowance_reserve';
const STATUS = 'salesnav_allowance_status';
const row = (o: Record<string, unknown>) => ({ data: [{ replayed: false, refusal: null, ...o }], error: null, status: 200 });

/** 050's reserve + status: a counter per member and one per company, the immutable ledger, all-or-nothing. */
function ledgerRpc(opts: { allowance?: number; companyAllowance?: number } = {}) {
  const ledger = new Map<string, number>();
  const memberUsed = new Map<string, number>();
  const state = { companyUsed: 0, allowance: opts.allowance ?? 150, companyAllowance: opts.companyAllowance ?? opts.allowance ?? 150, refusal: null as string | null, statusDown: false };
  const remainingFor = (m: string) => Math.max(0, Math.min(state.allowance - (memberUsed.get(m) ?? 0), state.companyAllowance - state.companyUsed));
  const fn = jest.fn(async (name: string, a: any) => {
    if (name === STATUS) {
      if (state.statusDown) return { data: null, error: { message: 'status down' }, status: 500 };
      const mu = memberUsed.get(a.p_member_id) ?? 0;
      return { data: [{ eligibility: 'verified', member_allowance: state.allowance, member_consumed: mu, member_remaining: state.allowance - mu,
        company_allowance: state.companyAllowance, company_consumed: state.companyUsed, company_remaining: state.companyAllowance - state.companyUsed,
        refusal: state.refusal }], error: null, status: 200 };
    }
    if (name !== RESERVE) return { data: null, error: { message: `unexpected rpc ${name}` }, status: 500 };
    if (state.refusal) return row({ granted: 0, remaining: 0, refusal: state.refusal });
    if (ledger.has(a.p_reservation_key)) return row({ granted: ledger.get(a.p_reservation_key), remaining: remainingFor(a.p_member_id), replayed: true });
    if (a.p_count > remainingFor(a.p_member_id)) return row({ granted: 0, remaining: remainingFor(a.p_member_id), refusal: 'exhausted' });
    memberUsed.set(a.p_member_id, (memberUsed.get(a.p_member_id) ?? 0) + a.p_count);
    state.companyUsed += a.p_count;
    ledger.set(a.p_reservation_key, a.p_count);
    return row({ granted: a.p_count, remaining: remainingFor(a.p_member_id) });
  });
  return {
    fn, state, ledger,
    used: (m = M1) => memberUsed.get(m) ?? 0,
    reserves: () => fn.mock.calls.filter((c) => c[0] === RESERVE).map((c) => (c as any[])[1]),
    /** charged = the sum of the ledger (what the database counted), never the number of calls */
    charged: () => [...ledger.values()].reduce((n, g) => n + g, 0),
  };
}

function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => {};
  return { req: { method: 'POST', query, body } as any, res };
}
const lead = (k: string) => ({ lead_key: k, full_name: `Lead ${k}` });
const pageLeads = (tag: string, p: number, n: number) =>
  Array.from({ length: n }, (_, i) => lead(`key${tag}${String(p).padStart(2, '0')}x${String(i).padStart(4, '0')}`));

type Opts = Parameters<typeof ledgerRpc>[0] & {
  /** the screen hands at most this many records of a page to ingest (the rest: already the company's / held) */
  importPerPage?: number; heldPerPage?: number; ingestThrowsOnce?: boolean; failMarkOnce?: boolean;
};
async function env(opts: Opts = {}) {
  const db = fakeDb();
  const rpc = ledgerRpc(opts);
  const st = { table: db.table, now: () => NOW };
  const runIds: Record<string, string> = {};
  for (const [u, m] of [[USER, M1], [USER2, M2]] as const) {
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: u }, 'extension', m, st);
    const r = await startSalesNavRun({ organizationId: ORG, initiatedBy: u }, { transport: 'extension', url: LIST }, st);
    if (!('runId' in r)) throw new Error(`no run for ${m}: ${JSON.stringify(r)}`);
    runIds[m] = r.runId;
  }
  const ingested: unknown[] = [];
  let throwOnce = !!opts.ingestThrowsOnce;
  let failMark = !!opts.failMarkOnce;
  const importPerPage = opts.importPerPage ?? Number.MAX_SAFE_INTEGER;
  const held = opts.heldPerPage ?? 0;
  const table = (n: string) => {
    const t = db.table(n);
    if (n !== 'salesnav_extraction_runs') return t;
    // the reservation MARK (pending_page_index) fails once, AFTER the grant
    if (!failMark) return t;
    const upd = t.update;
    t.update = (patch: any, o?: any) => {
      if (failMark && patch && 'pending_granted' in patch && patch.pending_granted !== null) {
        failMark = false;
        return { ...t, eq: () => ({ eq: () => ({ eq: () => ({ eq: () => ({ is: async () => ({ error: { message: 'mark failed' }, count: null }) }) }) }) }) };
      }
      return upd(patch, o);
    };
    return t;
  };
  const deps: SalesNavExtensionDeps = {
    auth: async (req: any) => ({ session: { userId: req.body?.__user ?? USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }),
    gate: async () => ({ allowed: true, reason: 'cleared' }),
    governance: TPIG_PASS_THROUGH as never,
    legalCleared: () => true,
    store: { table: table as never, rpc: rpc.fn as never, now: () => NOW, sleep: async () => {} },
    screen: (async ({ records }: any) => {
      const toIngest = records.slice(0, Math.min(importPerPage, Math.max(0, records.length - held)));
      const heldForReview = Math.min(held, records.length);
      return { toIngest, skippedDuplicates: records.length - toIngest.length - heldForReview, heldForReview, probeUnknown: 0 };
    }) as never,
    ingest: (async ({ records }: any) => {
      if (throwOnce) { throwOnce = false; throw new Error('ingest crashed'); }
      ingested.push(...records);
      return { organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0, outcomes: [] };
    }) as never,
    secretFor: () => 'test-only-session-secret',
    now: () => NOW,
  };
  const runOf = (m: string) => db.t.salesnav_extraction_runs.find((r: any) => r.id === runIds[m]);
  return { db, rpc, deps, runId: runIds[M1], runIds, ingested, run: () => runOf(M1), runOf };
}
type Env = Awaited<ReturnType<typeof env>>;
async function next(e: Env, m = M1) {
  const c = call({ attestedMemberId: urn(m), __user: m === M1 ? USER : USER2 }, { id: e.runIds[m] });
  await nextHandler(c.req, c.res, e.deps);
  return c.res;
}
async function submit(e: Env, p: number, leads: unknown[], hasNextPage: boolean, m = M1) {
  const c = call({ pageIndex: p, finalUrl: pageUrlFor(LIST, p)!.pageUrl, outcome: 'ok', hasNextPage, listTotal: null,
    reader_version: 'snr-1', attestedMemberId: urn(m), __user: m === M1 ? USER : USER2, leads }, { id: e.runIds[m] });
  await pagesHandler(c.req, c.res, e.deps);
  return c.res;
}
/** Drive the extension loop until it stops reading: returns the records READ and the last /next answer. */
async function driveExtension(e: Env, opts: { maxPages?: number; tag?: string; m?: string } = {}) {
  let read = 0; let pagesRead = 0; let last: any;
  for (let p = 0; p < (opts.maxPages ?? 20); p++) {
    const n = await next(e, opts.m ?? M1);
    last = n._json;
    if (last.command !== 'read') break;
    const leads = pageLeads(opts.tag ?? 'a', p, last.maxLeads);
    read += leads.length; pagesRead += 1;
    expect((await submit(e, p, leads, true, opts.m ?? M1))._status).toBe(200);
  }
  return { read, pagesRead, last };
}

describe('THE G PROBE: allowance 10, every record held or screened -> reading stops after 10 records read', () => {
  it.each([
    ['all already the company\'s (screened duplicates)', { importPerPage: 0 }],
    ['all held for review', { heldPerPage: 25 }],
  ])('%s -> paused_daily_cap after 10 read, no further page', async (_label, o) => {
    const e = await env({ allowance: 10, ...o });
    const d = await driveExtension(e);
    expect(e.ingested).toHaveLength(0);                     // scenario exists: nothing at all was imported ...
    expect(d.read).toBe(10);                               // ... and reading stopped at the allowance
    expect(d.pagesRead).toBe(1);                           // no further /next page
    expect(d.last).toMatchObject({ command: 'paused', status: 'paused_daily_cap', code: 'daily_cap' });
    expect(e.run()).toMatchObject({ status: 'paused_daily_cap' });
    expect(e.rpc.charged()).toBe(10);
    expect(e.rpc.used()).toBe(10);
  });
  it('CONTROL: the same allowance with every record IMPORTED also stops after 10 read (the cap is the read, imported or not)', async () => {
    const e = await env({ allowance: 10 });
    const d = await driveExtension(e);
    expect(e.ingested).toHaveLength(10);
    expect(d.read).toBe(10);
    expect(d.last).toMatchObject({ command: 'paused', status: 'paused_daily_cap' });
  });
});

describe('every record READ is counted, imported or not', () => {
  it('mixed pages: 2 x 25 read, 4 per page held -> 42 imported, 50 consumed (= read), charged at /next under the page keys', async () => {
    const e = await env({ heldPerPage: 4 });
    expect((await next(e))._json).toMatchObject({ command: 'read', maxLeads: 25 });
    expect((await submit(e, 0, pageLeads('m', 0, 25), true))._status).toBe(200);
    expect((await next(e))._json).toMatchObject({ command: 'read', maxLeads: 25 });
    expect((await submit(e, 1, pageLeads('m', 1, 25), false))._status).toBe(200);
    expect(e.ingested).toHaveLength(42);
    expect(e.rpc.charged()).toBe(50);
    expect(e.rpc.reserves().map((a) => [a.p_reservation_key, a.p_count])).toEqual([
      [`salesnav_run:${e.runId}:page:0`, 25], [`salesnav_run:${e.runId}:page:1`, 25]]);
    // 050's CHECKed unit is the only one the applied schema accepts (the label predates D-1; see the design)
    expect(e.rpc.reserves().every((a) => a.p_unit === 'imported_lead')).toBe(true);
  });
  it('/next reserves BEFORE the read: the read command exists only after the grant (no read without a charge)', async () => {
    const e = await env();
    const r = await next(e);
    expect(r._json).toMatchObject({ command: 'read', maxLeads: 25 });
    expect(e.rpc.charged()).toBe(25);
  });
  it('/pages charges nothing further (import <= read): one reservation per page, at /next', async () => {
    const e = await env({ heldPerPage: 3 });
    await next(e);
    await submit(e, 0, pageLeads('p', 0, 25), false);
    expect(e.rpc.reserves()).toHaveLength(1);
    expect(e.rpc.charged()).toBe(25);
  });
  it('a page with MORE leads than its reservation is never imported (the envelope: read <= reserved)', async () => {
    const e = await env({ allowance: 10 });
    expect((await next(e))._json).toMatchObject({ maxLeads: 10 });
    const r = await submit(e, 0, pageLeads('o', 0, 11), true);
    expect(r._json).toMatchObject({ error: 'PAGE_UNCONFIRMED' });
    expect(e.ingested).toHaveLength(0);
  });
});

describe('the cap is EXACT across pages', () => {
  it('allowance 60, nothing imported: pages of 25, 25, 10, then paused_daily_cap; 60 read, 60 charged', async () => {
    const e = await env({ allowance: 60, importPerPage: 0 });
    const sizes: number[] = [];
    for (let p = 0; p < 6; p++) {
      const n = await next(e);
      if (n._json.command !== 'read') { expect(n._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap' }); break; }
      sizes.push(n._json.maxLeads);
      await submit(e, p, pageLeads('x', p, n._json.maxLeads), true);
    }
    expect(sizes).toEqual([25, 25, 10]);
    expect(e.rpc.charged()).toBe(60);
  });
  it('the COMPANY aggregate is stricter (account 150, company 12) -> one page of 12, then paused', async () => {
    const e = await env({ allowance: 150, companyAllowance: 12, importPerPage: 0 });
    const d = await driveExtension(e);
    expect(d.read).toBe(12);
    expect(d.last).toMatchObject({ command: 'paused', status: 'paused_daily_cap' });
  });
  it('CONTROL: remaining 0 at the first /next -> paused_daily_cap, nothing read, nothing charged', async () => {
    const e = await env({ allowance: 0 });
    expect((await next(e))._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap', code: 'daily_cap' });
    expect(e.rpc.charged()).toBe(0);
  });
});

describe('replay and crash: charged ONCE', () => {
  it('the mark fails AFTER the grant (503 naming the spent read budget); the retried /next REPLAYS the key - charged once', async () => {
    const e = await env({ failMarkOnce: true });
    const first = await next(e);
    expect(first._status).toBe(503);
    expect(first._json).toEqual({ error: 'RESERVATION_NOT_RECORDED', capConsumed: 25 });
    const retry = await next(e);
    expect(retry._json).toMatchObject({ command: 'read', maxLeads: 25 });
    const keys = e.rpc.reserves().map((a) => a.p_reservation_key);
    expect(keys).toEqual([`salesnav_run:${e.runId}:page:0`, `salesnav_run:${e.runId}:page:0`]);   // scenario: two calls, one key
    expect(e.rpc.charged()).toBe(25);                                                             // ... charged once
  });
  it('a crash during ingest: the resubmission charges nothing more and imports the page once', async () => {
    const e = await env({ ingestThrowsOnce: true });
    await next(e);
    await expect(submit(e, 0, pageLeads('c', 0, 10), true)).rejects.toThrow('ingest crashed');
    expect(e.rpc.charged()).toBe(25);
    const again = await submit(e, 0, pageLeads('c', 0, 10), true);
    expect(again._status).toBe(200);
    expect(e.ingested).toHaveLength(10);
    expect(e.rpc.reserves()).toHaveLength(1);
    expect(e.rpc.charged()).toBe(25);
  });
});

describe('concurrent pages never exceed the allowance', () => {
  it('two accounts of one company (company 30) ask at once -> 25 + 5 granted, 30 charged, never more', async () => {
    const e = await env({ allowance: 150, companyAllowance: 30, importPerPage: 0 });
    const [a, b] = await Promise.all([next(e, M1), next(e, M2)]);
    const granted = [a._json, b._json].map((j) => (j.command === 'read' ? j.maxLeads : 0)).sort((x, y) => x - y);
    expect(granted).toEqual([5, 25]);
    expect(e.rpc.charged()).toBe(30);
    // and both then pause: nothing more is read today
    await submit(e, 0, pageLeads('k', 0, a._json.maxLeads), true, M1);
    await submit(e, 0, pageLeads('l', 0, b._json.maxLeads), true, M2);
    expect((await next(e, M1))._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap' });
    expect((await next(e, M2))._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap' });
    expect(e.rpc.charged()).toBe(30);
  });
});

describe('the Playwright engine path (driveRunUnderLease) behaves the same', () => {
  const ctx = { organizationId: ORG, initiatedBy: USER };
  const WORKER = workerLeaseOwner('worker-rb', 'bootrb0001')!;
  async function world(allowance: number, importAll: boolean) {
    const db = fakeDb();
    const clock = () => NOW;
    const ledger = ledgerRpc({ allowance });
    const rpc = leaseRpc(db, ledger.fn as never, clock);
    const store = { table: db.table, rpc: rpc as never, now: clock, sleep: async () => {} };
    const ingest = jest.fn(async ({ records }: any) => ({ outcomes: records.map(() => ({ ok: true, prospectOutcome: 'created' })) }));
    const screen = jest.fn(async ({ records }: any) => ({ toIngest: importAll ? records : [], skippedDuplicates: importAll ? 0 : records.length, heldForReview: 0, probeUnknown: 0 }));
    const OPEN = async () => ({ allowed: true, reason: 'cleared' });
    const loopDeps = { store, gate: OPEN, governance: OPEN, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock };
    await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
    const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST, queued: true }, { table: db.table, now: clock });
    if (!('runId' in r)) throw new Error('no run');
    const sel = await selectRunEngine(ctx, r.runId, { engine: 'rpa', reason: 'playwright_eligible', detail: 'playwright:tenant_session' }, store);
    if (sel.outcome !== 'selected') throw new Error(`not selected: ${sel.outcome}`);
    for (const x of db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; }
    let read = 0;
    const readPage: EngineReadPage = jest.fn(async (cmd) => {
      const leads = Array.from({ length: cmd.maxLeads }, (_, i) => ({ lead_key: `ACwAAAreadBudgetRpa${String(cmd.pageIndex).padStart(2, '0')}${String(i).padStart(6, '0')}`, full_name: `Lead ${i}` }));
      read += leads.length;
      return { finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: true, listTotal: null, leads, readerVersion: 'snr-1' };
    });
    const d = await driveRunUnderLease(ctx, r.runId, { engine: 'rpa', owner: WORKER, attestedMemberId: urn(M1), readPage, readerVersion: 'snr-1', maxPages: 10 }, loopDeps);
    return { d, ledger, ingest, readPage, read: () => read, run: () => db.t.salesnav_extraction_runs[0] };
  }
  it('G PROBE on Playwright: allowance 10, nothing imported -> ONE page of 10 read, then paused_daily_cap', async () => {
    const w = await world(10, false);
    expect(w.ingest).not.toHaveBeenCalled();
    expect(w.readPage).toHaveBeenCalledTimes(1);
    expect(w.read()).toBe(10);
    expect(w.run()).toMatchObject({ status: 'paused_daily_cap' });
    expect(w.ledger.charged()).toBe(10);
  });
  it('allowance 60, nothing imported -> 25 + 25 + 10 read, then paused; 60 charged', async () => {
    const w = await world(60, false);
    expect(w.read()).toBe(60);
    expect(w.readPage).toHaveBeenCalledTimes(3);
    expect(w.run()).toMatchObject({ status: 'paused_daily_cap' });
    expect(w.ledger.charged()).toBe(60);
  });
  it('CONTROL: everything imported -> the same 60 read (imported or not, the read is the limit)', async () => {
    const w = await world(60, true);
    expect(w.read()).toBe(60);
    expect(w.ledger.charged()).toBe(60);
  });
});

/**
 * G condition C-1 (review of d4d22612e): /pages RE-CHECKS the account and the company. The page was reserved (and
 * charged) at /next; a suspension, a revoked entitlement or an expired / revoked seat that lands between /next and
 * /pages must stop the import. ONE read of 050 salesnav_allowance_status after governance, before the screen:
 *   a refusal word -> the run closes refused/gate_closed (reason allowance_<word>), NOTHING is imported;
 *   unreadable     -> 503, nothing imported, the run stays running; the re-post charges nothing (no reserve at /pages;
 *                     the page's key was spent at /next);
 *   no remaining   -> NOT a refusal: 'exhausted' is only ever the reserve's word, and this page's read was already
 *                     reserved and charged - refusing to import it would lose a read that was paid for.
 */
describe('C-1: /pages re-checks suspension and entitlement before anything is imported', () => {
  it.each(['account_suspended', 'company_not_entitled', 'company_suspended', 'not_eligible', 'eligibility_expired', 'not_owner'])(
    '%s between /next and /pages -> nothing imported, the run closed refused/gate_closed', async (word) => {
      const e = await env();
      expect((await next(e))._json).toMatchObject({ command: 'read', maxLeads: 25 });   // reserved while allowed
      e.rpc.state.refusal = word;                                                       // then suspended / revoked
      const r = await submit(e, 0, pageLeads('r', 0, 10), true);
      expect(r._json).toMatchObject({ error: 'GATE_CLOSED', closed: true, code: 'gate_closed', reason: `allowance_${word}` });
      expect(e.ingested).toHaveLength(0);
      expect(e.run()).toMatchObject({ status: 'refused', status_code: 'gate_closed' });
      expect(e.rpc.charged()).toBe(25);                                                 // the read stays charged once
    });
  it('an UNREADABLE status -> 503, nothing imported, the run stays running; the re-post imports and is charged ONCE in total', async () => {
    const e = await env();
    await next(e);
    e.rpc.state.statusDown = true;
    const r = await submit(e, 0, pageLeads('u', 0, 10), true);
    expect(r._status).toBe(503);
    expect(r._json).toMatchObject({ error: 'ALLOWANCE_UNREADABLE' });
    expect(e.ingested).toHaveLength(0);
    expect(e.run()).toMatchObject({ status: 'running', pending_page_index: 0 });
    e.rpc.state.statusDown = false;
    const again = await submit(e, 0, pageLeads('u', 0, 10), true);
    expect(again._status).toBe(200);
    expect(e.ingested).toHaveLength(10);
    expect(e.rpc.reserves()).toHaveLength(1);                                           // no reserve at /pages, ever
    expect(e.rpc.charged()).toBe(25);
  });
  it('CONTROL: a normal page - the status is read once at /pages and the page is imported', async () => {
    const e = await env();
    await next(e);
    const statusCallsBefore = e.rpc.fn.mock.calls.filter((c) => c[0] === STATUS).length;
    expect((await submit(e, 0, pageLeads('n', 0, 10), true))._status).toBe(200);
    expect(e.rpc.fn.mock.calls.filter((c) => c[0] === STATUS).length - statusCallsBefore).toBe(1);
    expect(e.ingested).toHaveLength(10);
  });
  it('no remaining allowance at /pages is NOT a refusal: the page was reserved and read - it is imported', async () => {
    const e = await env({ allowance: 25 });
    await next(e);                                                                      // 25 of 25 reserved
    const r = await submit(e, 0, pageLeads('z', 0, 25), true);
    expect(r._status).toBe(200);
    expect(e.ingested).toHaveLength(25);
    expect(e.run()).toMatchObject({ status: 'running' });
  });
});
