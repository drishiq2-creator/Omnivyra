/**
 * Harness gap 3 (CT): the allowance is charged per contact IMPORTED (the owner's unit), not per page reservation.
 * Synthetic run 1 imported 42 of 50 read but consumed 50 of 150, because /next reserved the page's READ budget.
 *
 * 050's salesnav_allowance_reconcile is read-only (it reports drift; the ledger is immutable, no refund function), so
 * nothing can be "given back". The mechanism (CHARGING-DESIGN.md): /next only READS the remaining allowance
 * (salesnav_allowance_status) to size the page; /pages reserves - atomically, idempotently, under the SAME key
 * salesnav_run:<run>:page:<index> - exactly the records the screen hands to PI ingest, BEFORE ingest, and ingests at
 * most the grant. So: consumed == records handed to import, and no import can ever exceed the allowance.
 *
 * The 050 functions are faked WITH their semantics (ledgerRpc: all-or-nothing, the key replays the original grant,
 * the same counters for status and reserve). The real-database proof is the synthetic acceptance harness.
 */
import { nextHandler, pagesHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { pageUrlFor } from '../../services/salesNav/contract';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAchargeTest0001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/7534247697860702208';
const NOW = new Date('2026-12-04T12:00:00Z');
const RESERVE = 'salesnav_allowance_reserve';
const STATUS = 'salesnav_allowance_status';
const row = (o: Record<string, unknown>) => ({ data: [{ replayed: false, refusal: null, ...o }], error: null, status: 200 });

/** 050's reserve + status, with the ledger and ONE shared counter (the account; the company mirrors it). */
function ledgerRpc(opts: { allowance?: number; companyAllowance?: number; reserveRefusal?: string; reserveDown?: boolean } = {}) {
  const ledger = new Map<string, number>();
  const state = { used: 0, allowance: opts.allowance ?? 150, reserveRefusal: opts.reserveRefusal ?? null, reserveDown: !!opts.reserveDown };
  const fn = jest.fn(async (name: string, a: any) => {
    if (name === STATUS) {
      return { data: [{ eligibility: 'verified', member_allowance: state.allowance, member_consumed: state.used, member_remaining: state.allowance - state.used,
        company_allowance: opts.companyAllowance ?? state.allowance, company_consumed: state.used, company_remaining: (opts.companyAllowance ?? state.allowance) - state.used, refusal: null }], error: null, status: 200 };
    }
    if (name !== RESERVE) return { data: null, error: { message: `unexpected rpc ${name}` }, status: 500 };
    if (state.reserveDown) return { data: null, error: { message: 'down' }, status: 500 };
    if (state.reserveRefusal) return row({ granted: 0, remaining: 0, refusal: state.reserveRefusal });
    if (ledger.has(a.p_reservation_key)) return row({ granted: ledger.get(a.p_reservation_key), remaining: state.allowance - state.used, replayed: true });
    if (a.p_count > state.allowance - state.used) return row({ granted: 0, remaining: state.allowance - state.used, refusal: 'exhausted' });
    state.used += a.p_count; ledger.set(a.p_reservation_key, a.p_count);
    return row({ granted: a.p_count, remaining: state.allowance - state.used });
  });
  return { fn, state, reserves: () => fn.mock.calls.filter((c) => c[0] === RESERVE).map((c) => (c as any[])[1]) };
}

function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => {};
  return { req: { method: 'POST', query, body } as any, res };
}
const lead = (k: string) => ({ lead_key: k, full_name: `Lead ${k}` });
/** n leads for page p; every lead whose index is in `dupes` is "already held by the company" (the screen skips it). */
const pageLeads = (p: number, n: number) => Array.from({ length: n }, (_, i) => lead(`key${String(p).padStart(2, '0')}x${String(i).padStart(4, '0')}`));

async function env(opts: Parameters<typeof ledgerRpc>[0] & { dupesPerPage?: number; ingestThrowsOnce?: boolean } = {}) {
  const db = fakeDb();
  const rpc = ledgerRpc(opts);
  const st = { table: db.table, now: () => NOW };
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, st);
  const r = await startSalesNavRun({ organizationId: ORG, initiatedBy: USER }, { transport: 'extension', url: LIST }, st);
  if (!('runId' in r)) throw new Error('no run');
  const ingested: string[] = [];
  let throwOnce = !!opts.ingestThrowsOnce;
  const dupes = opts.dupesPerPage ?? 0;
  const deps: SalesNavExtensionDeps = {
    auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }),
    gate: async () => ({ allowed: true, reason: 'cleared' }),
    governance: TPIG_PASS_THROUGH as never,
    legalCleared: () => true,
    store: { table: db.table, rpc: rpc.fn as never, now: () => NOW, sleep: async () => {} },
    // the screen: the LAST `dupes` records of each page are already the company's (not handed to ingest)
    screen: (async ({ records }: any) => ({ toIngest: records.slice(0, Math.max(0, records.length - dupes)), skippedDuplicates: Math.min(dupes, records.length), heldForReview: 0, probeUnknown: 0 })) as never,
    ingest: (async ({ records }: any) => {
      if (throwOnce) { throwOnce = false; throw new Error('ingest crashed'); }
      for (const x of records) ingested.push(String(x.externalId ?? x.external_id ?? x.leadKey ?? JSON.stringify(x).slice(0, 40)));
      return { organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0, outcomes: [] };
    }) as never,
    secretFor: () => 'test-only-session-secret',
    now: () => NOW,
  };
  return { db, rpc, deps, runId: r.runId, ingested, run: () => db.t.salesnav_extraction_runs[0] };
}
async function next(e: Awaited<ReturnType<typeof env>>) {
  const c = call({ attestedMemberId: URN }, { id: e.runId });
  await nextHandler(c.req, c.res, e.deps);
  return c.res;
}
async function submit(e: Awaited<ReturnType<typeof env>>, p: number, leads: unknown[], hasNextPage: boolean) {
  const c = call({ pageIndex: p, finalUrl: pageUrlFor(LIST, p)!.pageUrl, outcome: 'ok', hasNextPage, listTotal: null,
    reader_version: 'snr-1', attestedMemberId: URN, leads }, { id: e.runId });
  await pagesHandler(c.req, c.res, e.deps);
  return c.res;
}

describe('/next sizes the page from the remaining allowance and charges NOTHING', () => {
  it('a read command with maxLeads = min(page max, remaining); no reservation call; nothing consumed', async () => {
    const e = await env();
    const r = await next(e);
    expect(r._json).toMatchObject({ command: 'read', maxLeads: 25 });
    expect(e.rpc.reserves()).toHaveLength(0);
    expect(e.rpc.state.used).toBe(0);
  });
  it('remaining 7 -> maxLeads 7 (the read never exceeds what could be imported)', async () => {
    const e = await env({ allowance: 7 });
    expect((await next(e))._json).toMatchObject({ command: 'read', maxLeads: 7 });
  });
  it('the COMPANY aggregate is stricter (account 150, company 12) -> maxLeads 12', async () => {
    const e = await env({ allowance: 150, companyAllowance: 12 });
    expect((await next(e))._json).toMatchObject({ command: 'read', maxLeads: 12 });
  });
  it('CONTROL: remaining 0 -> paused_daily_cap (today\'s limit, resumes tomorrow), nothing read', async () => {
    const e = await env({ allowance: 0 });
    expect((await next(e))._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap', code: 'daily_cap' });
  });
});

describe('/pages charges EXACTLY the records handed to import, before ingest, under the page key', () => {
  it('run 1 shape: 2 pages x 25 read, 4 per page already held -> 42 imported, 42 consumed (was 50)', async () => {
    const e = await env({ dupesPerPage: 4 });
    expect((await next(e))._json.command).toBe('read');
    expect((await submit(e, 0, pageLeads(0, 25), true))._status).toBe(200);
    expect((await next(e))._json.command).toBe('read');
    expect((await submit(e, 1, pageLeads(1, 25), false))._status).toBe(200);
    expect(e.ingested).toHaveLength(42);
    expect(e.rpc.state.used).toBe(42);
    expect(e.rpc.reserves().map((a) => [a.p_reservation_key, a.p_count])).toEqual([
      [`salesnav_run:${e.runId}:page:0`, 21], [`salesnav_run:${e.runId}:page:1`, 21]]);
    expect(e.rpc.reserves().every((a) => a.p_unit === 'imported_lead')).toBe(true);
  });
  it('a page whose every lead is already held charges NOTHING (no reservation call)', async () => {
    const e = await env({ dupesPerPage: 25 });
    await next(e);
    expect((await submit(e, 0, pageLeads(0, 25), false))._status).toBe(200);
    expect(e.rpc.reserves()).toHaveLength(0);
    expect(e.rpc.state.used).toBe(0);
  });
  it('the 150 cap pauses at EXACTLY 150 and imports no more (200-lead list, nothing held)', async () => {
    const e = await env({ allowance: 150 });
    for (let p = 0; p < 8; p++) {
      const n = await next(e);
      if (n._json.command !== 'read') { expect(n._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap' }); break; }
      expect((await submit(e, p, pageLeads(p, n._json.maxLeads), true))._status).toBe(200);
    }
    expect(e.ingested).toHaveLength(150);
    expect(e.rpc.state.used).toBe(150);
    expect(e.run()).toMatchObject({ status: 'paused_daily_cap' });
  });
});

describe('never over-import: concurrency, retries, replays, refusals', () => {
  it('another consumer spends the allowance between /next and /pages -> the reserve grants only the rest; the rest is quota_refused', async () => {
    const e = await env({ allowance: 30 });
    expect((await next(e))._json).toMatchObject({ maxLeads: 25 });
    e.rpc.state.used = 20;                                     // e.g. another run of this account imported 20 meanwhile
    const r = await submit(e, 0, pageLeads(0, 25), true);
    expect(r._status).toBe(200);
    expect(r._json).toMatchObject({ quotaRefused: 15 });
    expect(e.ingested).toHaveLength(10);
    expect(e.rpc.state.used).toBe(30);                         // the allowance, exactly - never more
  });
  it('a crash during ingest AFTER the reserve: the resubmission REPLAYS the grant (charged once) and imports at most it', async () => {
    const e = await env({ ingestThrowsOnce: true });
    await next(e);
    // the crash propagates (the route factory answers 500); the claim is released in submitPage's finally
    await expect(submit(e, 0, pageLeads(0, 10), true)).rejects.toThrow('ingest crashed');
    expect(e.rpc.state.used).toBe(10);
    expect(e.ingested).toHaveLength(0);
    const retry = await submit(e, 0, pageLeads(0, 10), true);
    expect(retry._status).toBe(200);
    expect(e.rpc.state.used).toBe(10);                         // replayed, not charged again
    expect(e.rpc.reserves().map((a) => a.p_reservation_key)).toEqual([`salesnav_run:${e.runId}:page:0`, `salesnav_run:${e.runId}:page:0`]);
    expect(e.ingested).toHaveLength(10);
  });
  it('a refusal word at import time (seat revoked meanwhile) imports NOTHING and closes the run refused/gate_closed', async () => {
    const e = await env();
    await next(e);
    e.rpc.state.reserveRefusal = 'not_eligible';
    const r = await submit(e, 0, pageLeads(0, 5), true);
    expect(e.ingested).toHaveLength(0);
    expect(r._json).toMatchObject({ error: 'GATE_CLOSED', closed: true, code: 'gate_closed' });
    expect(e.run()).toMatchObject({ status: 'refused', status_code: 'gate_closed' });
  });
  it('an UNREADABLE reserve imports NOTHING and refuses 503 (the page can be re-posted; the run stays running)', async () => {
    const e = await env();
    await next(e);
    e.rpc.state.reserveDown = true;
    const r = await submit(e, 0, pageLeads(0, 5), true);
    expect(r._status).toBe(503);
    expect(e.ingested).toHaveLength(0);
    expect(e.run()).toMatchObject({ status: 'running', pending_page_index: 0 });
    e.rpc.state.reserveDown = false;                           // CONTROL: the re-post imports
    expect((await submit(e, 0, pageLeads(0, 5), true))._status).toBe(200);
    expect(e.ingested).toHaveLength(5);
    expect(e.rpc.state.used).toBe(5);
  });
});
