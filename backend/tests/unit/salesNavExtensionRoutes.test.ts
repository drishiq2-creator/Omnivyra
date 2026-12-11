/**
 * Sales Navigator route contract v0.3, GROUP B (the extension's routes), over the shared fake 073 store, a fake 074
 * consume (rpc), and doubled screen / ingest. Proves the server-held loop: the signed /next 'read' answer, the
 * reservation (consume-on-reserve, idempotent per page, cb's double-spend case), /pages ingesting at most the grant
 * and never without a reservation, the closed outcome mapping (a9 v0.2) and the member / reader-version refusals.
 */
import { fixturePort } from '../helpers/tpigCurrencyFixturePort';
import {
  bindHandler, cancelRunExtensionHandler, closeHandler, nextHandler, openRunHandler, pagesHandler, pauseHandler,
  statusHandler, type SalesNavExtensionDeps,
} from '../../apiHandlers/salesNav/extensionRoutes';
import { verifyNextEnvelope } from '../../services/salesNav/nextEnvelope';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAextTest000001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/123';
const SECRET = 'test-only-session-secret';
const NOW = new Date('2026-11-21T12:00:00Z');

function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method: 'POST', query, body } as any, res };
}
const lead = (k: string, extra: Record<string, unknown> = {}) => ({ lead_key: k, full_name: `Lead ${k}`, ...extra });

function env(opts: { granted?: number; gate?: boolean } = {}) {
  const db = fakeDb();
  // Package G (20270316000050): one fake for salesnav_allowance_reserve (WITH its idempotency ledger: the same key
  // replays the original grant) and salesnav_allowance_status (allowance 150, today's count from the 074 rows)
  const ledger = new Map<string, number>();
  const rpc = jest.fn(async (fn: string, args: any) => {
    if (fn === 'salesnav_allowance_status') {
      const used = db.t.salesnav_daily_quota.filter((r) => r.member_id === args.p_member_id && r.usage_day === args.p_usage_day)
        .reduce((n, r) => n + r.consumed, 0);
      return { data: [{ eligibility_category: 'sales_navigator', member_allowance: 150, member_consumed: used, member_remaining: 150 - used,
        company_allowance: 150, company_consumed: used, company_remaining: 150 - used, refusal: null }], error: null, status: 200 };
    }
    if (ledger.has(args.p_reservation_key)) {
      const g0 = ledger.get(args.p_reservation_key)!;
      return { data: [{ granted: g0, replayed: true, consumed: g0, remaining: 150 - g0, refusal: null }], error: null, status: 200 };
    }
    const g = Math.min(args.p_count, opts.granted ?? 25);
    if (g > 0) ledger.set(args.p_reservation_key, g);
    return { data: [{ granted: g, replayed: false, consumed: g, remaining: 150 - g, refusal: g > 0 ? null : 'exhausted' }], error: null, status: 200 };
  });
  const ingest = jest.fn(async ({ records }: any) => ({
    organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
    // Round 30 / P0-2: the orchestrator now reports the PROSPECT verdict; "created" is counted from it (one new
    // prospect per record here). The old double carried only provenanceOutcome - the evidence verdict.
    outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })),
  }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const deps: SalesNavExtensionDeps = {
    // SN P2-B3 (named migration): an ACCEPTED SN agreement (refusals: snAgreementBindInvite.test.ts)
    agreement: async () => ({ allowed: true, reason: 'cleared' }),
    auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }),
    gate: async () => ({ allowed: opts.gate ?? true, reason: opts.gate === false ? 'tenant_flag_off:salesnav_extraction' : 'cleared' }),
    governance: TPIG_PASS_THROUGH as never,
    // Round 30: these tests exercise the CLEARED path; the legal stop itself is r30SalesNavLegalStop.test.ts.
    legalCleared: () => true,
    // SN B1: /bind is Company Admin (or invitation) only; these tests bind as the company's admin (the gate itself is
    // salesNavBindRoleGate.test.ts)
    companyRole: async () => 'COMPANY_ADMIN',
    store: { table: db.table, rpc, now: () => NOW },
    screen: screen as never,
    ingest: ingest as never,
    secretFor: () => SECRET,
    now: () => NOW,
  };
  return { db, rpc, ingest, screen, deps };
}
async function withRun(opts: { granted?: number; gate?: boolean } = {}) {
  const e = env(opts);
  const st = { table: e.db.table, now: () => NOW };
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, st);
  const r = await startSalesNavRun({ organizationId: ORG, initiatedBy: USER }, { transport: 'extension', url: LIST }, st);
  if (!('runId' in r)) throw new Error('no run');
  return { ...e, runId: r.runId };
}
const run0 = (db: ReturnType<typeof fakeDb>) => db.t.salesnav_extraction_runs[0];

describe('POST /bind', () => {
  it('binds the session user; another company is refused; a different member is a conflict', async () => {
    const e = env();
    const ok = call({ memberId: URN });
    await bindHandler(ok.req, ok.res, e.deps);
    expect(ok.res._json).toEqual({ bound: true });
    const conflict = call({ memberId: 'urn:li:fsd_profile:ACoAAAextTest000002' });
    await bindHandler(conflict.req, conflict.res, e.deps);
    expect(conflict.res._status).toBe(409);
    expect(conflict.res._json.error).toBe('ACCOUNT_BINDING_CONFLICT');
    const other = call({ memberId: URN });
    await bindHandler(other.req, other.res, { ...e.deps, auth: async () => ({ session: { userId: 'u-b', orgId: 'org-b', expiresAt: 9e12 } }) });
    expect(other.res._json.error).toBe('MEMBER_OWNED_BY_ANOTHER_COMPANY');
  });
  it('a non-canonical id -> 422; a GET -> 405', async () => {
    const e = env();
    const bad = call({ memberId: 'Ada Lovelace' });
    await bindHandler(bad.req, bad.res, e.deps);
    expect(bad.res._status).toBe(422);
    const g = call({}); g.req.method = 'GET';
    await bindHandler(g.req, g.res, e.deps);
    expect(g.res._status).toBe(405);
  });
});

describe('POST /runs/open and /status', () => {
  it('open: the run with its canonicalUrl (the list pin) - never the member id', async () => {
    const e = await withRun();
    const { req, res } = call({});
    await openRunHandler(req, res, e.deps);
    expect(res._json).toMatchObject({ runId: e.runId, transport: 'extension', urlKind: 'lead_list', canonicalUrl: LIST, status: 'running', nextPageIndex: 0 });
    expect(JSON.stringify(res._json)).not.toContain(M1);
  });
  it('open: no binding -> { run: null }', async () => {
    const { req, res } = call({});
    await openRunHandler(req, res, env().deps);
    expect(res._json).toEqual({ run: null });
  });
  it('status: remaining_today = cap - consumed today; an unreadable quota is null, never a full cap', async () => {
    const e = await withRun();
    e.db.t.salesnav_daily_quota.push({ member_id: M1, usage_day: '2026-11-21', consumed: 40 });
    const { req, res } = call({});
    await statusHandler(req, res, e.deps);
    expect(res._json).toMatchObject({ enabled: true, bound: true, remaining_today: 110, cap: 150, run: { status: 'running' } });
    const broken = env();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, { table: broken.db.table });
    // Package G: the allowance is read through salesnav_allowance_status; its failure -> null, never a full cap
    const failing = { ...broken.deps, store: { ...broken.deps.store, rpc: (async () => ({ data: null, error: { message: 'down' }, status: 500 })) as never } };
    const r2 = call({});
    await statusHandler(r2.req, r2.res, failing);
    expect(r2.res._json.remaining_today).toBeNull();
  });

  // G delta2: /status showed OPEN runs only, so a run the server CLOSED (e.g. refused/quota_unreadable) was never shown
  // and the popup's label for it was dead. With no open run, the member's most recent run CLOSED within 24 h is shown,
  // in the same view (status + code). Field names unchanged.
  describe('status: the most recent run closed within 24 h, when no run is open', () => {
    const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();
    const closeAt = (row: Record<string, unknown>, h: number, status = 'refused', code = 'quota_unreadable') =>
      Object.assign(row, { status, status_code: code, closed_at: hoursAgo(h), last_activity_at: hoursAgo(h), updated_at: hoursAgo(h) });
    async function status(deps: SalesNavExtensionDeps) { const { req, res } = call({}); await statusHandler(req, res, deps); return res._json; }

    it('a run closed refused/quota_unreadable 1 h ago is returned (status + code)', async () => {
      const e = await withRun();
      closeAt(run0(e.db), 1);
      const j = await status(e.deps);
      expect(j.run).toMatchObject({ runId: e.runId, status: 'refused', code: 'quota_unreadable' });
      expect(Object.keys(j).sort()).toEqual(['bound', 'cap', 'company_cap', 'company_remaining_today', 'enabled', 'gateReason',
        'member_remaining_today', 'remaining_today', 'run'].sort());                     // no new field names
    });

    it('a run closed 25 h ago is NOT returned', async () => {
      const e = await withRun();
      closeAt(run0(e.db), 25);
      expect((await status(e.deps)).run).toBeNull();
    });

    it('of two runs closed within 24 h, the MOST RECENT is returned', async () => {
      const e = await withRun();
      closeAt(run0(e.db), 2, 'completed', 'no_next_page');
      e.db.t.salesnav_extraction_runs.push({ ...run0(e.db), id: 'run-newer' });
      closeAt(e.db.t.salesnav_extraction_runs[1], 1);
      closeAt(run0(e.db), 3, 'completed', 'no_next_page');                              // the older one, inserted first
      expect((await status(e.deps)).run).toMatchObject({ runId: 'run-newer', status: 'refused', code: 'quota_unreadable' });
    });

    it('an OPEN run wins over a run closed 1 h ago', async () => {
      const e = await withRun();
      e.db.t.salesnav_extraction_runs.push({ ...run0(e.db), id: 'run-closed' });
      closeAt(e.db.t.salesnav_extraction_runs[1], 1);
      expect(run0(e.db).status).toBe('running');                                       // scenario: both exist
      expect((await status(e.deps)).run).toMatchObject({ runId: e.runId, status: 'running' });
    });

    it('another member\'s or another company\'s closed run is never shown', async () => {
      const e = await withRun();
      closeAt(run0(e.db), 1);
      run0(e.db).member_id = 'ACoAAAextTest000077';
      expect((await status(e.deps)).run).toBeNull();
      run0(e.db).member_id = M1; run0(e.db).organization_id = 'org-other';
      expect((await status(e.deps)).run).toBeNull();
    });

    // G delta3 R-1: a read failure is never shown as a run, never invents one, and is never mistaken for "no run":
    // run stays null and the ADDITIVE run_unreadable: true says the read failed. On success the key is OMITTED, so the
    // payload is byte-for-byte today's. Old extensions ignore the unknown key.
    const BASE_KEYS = ['bound', 'cap', 'company_cap', 'company_remaining_today', 'enabled', 'gateReason',
      'member_remaining_today', 'remaining_today', 'run'];
    /** The runs table, with ONE builder method answering as a failed read; counts the calls of that method. */
    function failingRunsRead(e: Awaited<ReturnType<typeof withRun>>, method: 'gte' | 'in') {
      const calls = { n: 0 };
      const table = (n: string) => {
        const b = e.db.table(n);
        if (n !== 'salesnav_extraction_runs') return b;
        const failing = fakeDb({ failTable: n }).table(n);
        // the builder chains return the RAW builder, so re-wrap every chained call (else the proxy is bypassed)
        const proxy: any = new Proxy(b, { get: (t, p) => (p === method ? () => { calls.n += 1; return failing; }
          : typeof (t as any)[p] === 'function' ? (...a: unknown[]) => { const r = (t as any)[p](...a); return r === t ? proxy : r; } : (t as any)[p]) });
        return proxy;
      };
      return { table, calls };
    }
    /** Counts the closed-run reads (the only runs read that filters on closed_at with gte). */
    function countingClosedReads(e: Awaited<ReturnType<typeof withRun>>, inner: (n: string) => any) {
      const calls = { n: 0 };
      const table = (n: string) => {
        const b = inner(n);
        if (n !== 'salesnav_extraction_runs') return b;
        const proxy: any = new Proxy(b, { get: (t, p) => (typeof (t as any)[p] === 'function'
          ? (...a: unknown[]) => { if (p === 'gte' && a[0] === 'closed_at') calls.n += 1; const r = (t as any)[p](...a); return r === t ? proxy : r; }
          : (t as any)[p]) });
        return proxy;
      };
      return { table, calls };
    }

    it('the CLOSED-run read failing (open read = none) -> run: null AND run_unreadable: true; everything else unchanged', async () => {
      const e = await withRun();
      closeAt(run0(e.db), 1);
      const f = failingRunsRead(e, 'gte');
      const j = await status({ ...e.deps, store: { ...e.deps.store, table: f.table } });
      expect(f.calls.n).toBe(1);                                                        // scenario: the closed read WAS attempted
      expect(j.run).toBeNull();
      expect(j.run_unreadable).toBe(true);
      expect(Object.keys(j).sort()).toEqual([...BASE_KEYS, 'run_unreadable'].sort()); // exactly ONE extra key
      expect(j).toMatchObject({ enabled: true, bound: true, remaining_today: 150, cap: 150 });
      const ok = await status(e.deps);                                                  // control: readable -> shown, no key
      expect(ok.run).toMatchObject({ status: 'refused' });
      expect('run_unreadable' in ok).toBe(false);
    });

    it('the OPEN-run read failing -> run: null AND run_unreadable: true; NO closed-run read is attempted', async () => {
      const e = await withRun();
      e.db.t.salesnav_extraction_runs.push({ ...run0(e.db), id: 'run-closed' });
      closeAt(e.db.t.salesnav_extraction_runs[1], 1);
      const f = failingRunsRead(e, 'in');
      const c = countingClosedReads(e, f.table);
      const j = await status({ ...e.deps, store: { ...e.deps.store, table: c.table } });
      expect(f.calls.n).toBe(1);                                                        // scenario: the open read failed
      expect(c.calls.n).toBe(0);                                                        // the closed run is NOT consulted
      expect(j.run).toBeNull();
      expect(j.run_unreadable).toBe(true);
      expect(Object.keys(j).sort()).toEqual([...BASE_KEYS, 'run_unreadable'].sort());
    });

    it('control: both reads succeed with nothing to show -> run: null and NO run_unreadable key (payload as today)', async () => {
      const none = env();
      await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, { table: none.db.table });
      const j = await status(none.deps);
      expect(j.bound).toBe(true);                                                       // scenario: a bound member, reads ran
      expect(j.run).toBeNull();
      expect(Object.keys(j).sort()).toEqual([...BASE_KEYS].sort());
    });

    it('control: an OPEN run -> shown, NO run_unreadable key', async () => {
      const e = await withRun();
      const j = await status(e.deps);
      expect(j.run).toMatchObject({ runId: e.runId, status: 'running' });
      expect(Object.keys(j).sort()).toEqual([...BASE_KEYS].sort());
    });

    it('control (old behaviour): no run at all -> run: null; a running run -> shown as before', async () => {
      const none = env();
      await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, { table: none.db.table });
      expect((await status(none.deps)).run).toBeNull();
      const e = await withRun();
      expect((await status(e.deps)).run).toMatchObject({ runId: e.runId, status: 'running' });
    });
  });
});

describe('POST /runs/:id/next - the server decides, the answer is signed', () => {
  it('reserves BEFORE the read and answers a SIGNED read command for the run\'s own list position', async () => {
    const e = await withRun();
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, e.deps);
    expect(res._json).toMatchObject({ command: 'read', pageIndex: 0, pageUrl: LIST, maxLeads: 25, position: { param: 'page', value: '1' } });
    expect(verifyNextEnvelope(res._json.envelope, res._json.envelope_signature, SECRET)).toBe(true);
    expect(res._json.envelope).toMatchObject({ run_id: e.runId, page_index: 0, member: URN, max_leads: 25 });
    expect(e.rpc).toHaveBeenCalledTimes(1);
    expect(run0(e.db)).toMatchObject({ pending_page_index: 0, pending_granted: 25 });
  });
  it('IDEMPOTENT per page: a second /next re-issues the same command and does NOT consume again', async () => {
    const e = await withRun();
    for (let i = 0; i < 2; i += 1) {
      const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
      await nextHandler(req, res, e.deps);
      expect(res._json).toMatchObject({ command: 'read', pageIndex: 0, maxLeads: 25 });
    }
    expect(e.rpc).toHaveBeenCalledTimes(1);
  });
  it('the quota granting 0 -> paused_daily_cap with resumesAt the next UTC midnight', async () => {
    const e = await withRun({ granted: 0 });
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, e.deps);
    expect(res._json).toEqual({ command: 'paused', status: 'paused_daily_cap', code: 'daily_cap', resumesAt: '2026-11-22T00:00:00.000Z' });
    expect(run0(e.db)).toMatchObject({ status: 'paused_daily_cap', pending_page_index: null });
  });
  // G review I-1 (20270316000040): the combined quota function MISSING (migration not applied) is not "today's limit".
  // 073/020's CHECK fixes paused_daily_cap to code daily_cap, so no new pause code can be added without editing an
  // applied CHECK; the honest EXISTING code is refused/quota_unreadable (allowed by 073 and 020, unused until now).
  it('the quota FUNCTION missing (PGRST202) -> stop refused/quota_unreadable, NOT paused_daily_cap; nothing reserved', async () => {
    const e = await withRun();
    const missing = jest.fn(async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 }));
    const deps = { ...e.deps, store: { ...e.deps.store, rpc: missing as never, sleep: async () => {} } as never };
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, deps);
    expect(missing).toHaveBeenCalledTimes(2);                 // scenario: attempted, and the miss CONFIRMED (N-3)
    expect(res._json).toEqual({ command: 'stop', status: 'refused', code: 'quota_unreadable' });
    expect(run0(e.db)).toMatchObject({ status: 'refused', status_code: 'quota_unreadable', pending_page_index: null });
  });
  // G delta1 N-3: a transient miss (stale PostgREST schema cache right after the apply) never closes the run
  it('ONE miss then success -> the page is read; the run is NOT closed', async () => {
    const e = await withRun();
    const rpc = jest.fn()
      .mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 })
      .mockResolvedValueOnce({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 });
    const deps = { ...e.deps, store: { ...e.deps.store, rpc: rpc as never, sleep: async () => {} } as never };
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, deps);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(res._json).toMatchObject({ command: 'read', pageIndex: 0, maxLeads: 25 });
    expect(run0(e.db)).toMatchObject({ status: 'running', pending_page_index: 0, pending_granted: 25 });
  });
  it('ONE miss then another error -> the old fail-closed pause (paused_daily_cap), NOT closed', async () => {
    const e = await withRun();
    const rpc = jest.fn()
      .mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 })
      .mockResolvedValueOnce({ data: null, error: { code: '57014', message: 'timeout' }, status: 500 });
    const deps = { ...e.deps, store: { ...e.deps.store, rpc: rpc as never, sleep: async () => {} } as never };
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, deps);
    expect(res._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap', code: 'daily_cap' });
  });
  it.each([
    ['42883 (undefined_function, direct pg)', { data: null, error: { code: '42883', message: 'function does not exist' }, status: 404 }],
  ])('the quota function missing as %s -> refused/quota_unreadable too', async (_l, answer) => {
    const e = await withRun();
    const deps = { ...e.deps, store: { ...e.deps.store, rpc: (async () => answer) as never, sleep: async () => {} } as never };
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, deps);
    expect(run0(e.db)).toMatchObject({ status: 'refused', status_code: 'quota_unreadable' });
  });
  it('control: any OTHER quota error keeps today\'s fail-closed pause (granted 0 -> paused_daily_cap)', async () => {
    const e = await withRun();
    // 57014 (statement_timeout) can arrive AFTER the consume committed: a retry would charge the cap twice (G delta2 T-1)
    const rpc = jest.fn(async () => ({ data: null, error: { code: '57014', message: 'timeout' }, status: 500 }));
    const sleep = jest.fn(async () => {});
    const deps = { ...e.deps, store: { ...e.deps.store, rpc: rpc as never, sleep } as never };
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, deps);
    expect(res._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap', code: 'daily_cap' });
    expect(rpc).toHaveBeenCalledTimes(1);                     // EXACTLY once: only a "function missing" is re-checked
    expect(sleep).not.toHaveBeenCalled();
  });
  it('a DIFFERENT logged-in member -> stop refused/member_mismatch, and the run is closed', async () => {
    const e = await withRun();
    const { req, res } = call({ attestedMemberId: 'urn:li:fsd_profile:ACoAAAextTest000099' }, { id: e.runId });
    await nextHandler(req, res, e.deps);
    expect(res._json).toEqual({ command: 'stop', status: 'refused', code: 'member_mismatch' });
    expect(run0(e.db)).toMatchObject({ status: 'refused', status_code: 'member_mismatch' });
    expect(e.rpc).not.toHaveBeenCalled();
  });
  it('a gate closed mid-run -> stop refused/gate_closed, nothing consumed', async () => {
    const e = await withRun({ gate: false });
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, e.deps);
    expect(res._json).toMatchObject({ command: 'stop', code: 'gate_closed' });
    expect(e.rpc).not.toHaveBeenCalled();
  });
  // Package G (idempotent reservation keys): this test used to DEFEND the double charge ("a retry consumes AGAIN").
  // The retry now carries the SAME key (salesnav_run:<run>:page:<n>), so the database replays the original grant.
  it('cb DOUBLE-SPEND case: the mark fails after a granted consume -> 503 naming the spent cap; the retry REPLAYS the same key (charged once), and at most one page is ingested', async () => {
    const e = await withRun();
    let failMark = true;
    const table = (n: string) => {
      const b = e.db.table(n);
      if (n === 'salesnav_extraction_runs' && failMark) {
        const upd = b.update;
        b.update = (patch: any, o?: any) => (patch && 'pending_granted' in patch && patch.pending_granted !== null
          ? { ...b, eq: () => ({ eq: () => ({ eq: () => ({ eq: () => ({ is: async () => ({ error: { message: 'down' }, count: null }) }) }) }) }) }
          : upd(patch, o));
      }
      return b;
    };
    const failing = { ...e.deps, store: { ...e.deps.store, table } };
    const first = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(first.req, first.res, failing);
    expect(first.res._status).toBe(503);
    expect(first.res._json).toEqual({ error: 'RESERVATION_NOT_RECORDED', capConsumed: 25 });
    failMark = false;
    const retry = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(retry.req, retry.res, failing);
    expect(retry.res._json.command).toBe('read');
    expect(e.rpc).toHaveBeenCalledTimes(2);                   // scenario: two reservation calls for one page ...
    const calls = e.rpc.mock.calls.map((c: any[]) => c[1]);
    expect(calls[0].p_reservation_key).toBe(`salesnav_run:${e.runId}:page:0`);
    expect(calls[1].p_reservation_key).toBe(calls[0].p_reservation_key);   // ... under ONE key
    const answers = await Promise.all(e.rpc.mock.results.map((r: any) => r.value));
    expect(answers.map((a: any) => a.data[0].replayed)).toEqual([false, true]);   // the second charged nothing
    const page = call({ pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 60, reader_version: 'snr-1',
      attestedMemberId: URN, leads: Array.from({ length: 25 }, (_, i) => lead(`key00000${String(i).padStart(2, '0')}`)) }, { id: e.runId });
    await pagesHandler(page.req, page.res, failing);
    expect(e.ingest).toHaveBeenCalledTimes(1);                       // at most ONE page ingested for two consumes
    expect(e.ingest.mock.calls[0][0].records).toHaveLength(25);      // never more than ONE page's grant
    // (E-Q2, 2026-11-29: a page with MORE leads than the grant is no longer sliced - it is unknown; see the /pages tests)
  });
  it('a paused run answers paused; a closed one answers stop', async () => {
    const e = await withRun();
    Object.assign(run0(e.db), { status: 'auth_expired', status_code: 'checkpoint' });
    const p = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(p.req, p.res, e.deps);
    expect(p.res._json).toEqual({ command: 'paused', status: 'auth_expired', code: 'checkpoint' });
    Object.assign(run0(e.db), { status: 'completed', status_code: 'no_next_page', closed_at: 'x' });
    const s = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(s.req, s.res, e.deps);
    expect(s.res._json).toEqual({ command: 'stop', status: 'completed', code: 'no_next_page' });
  });
});

describe('POST /runs/:id/pages', () => {
  async function reserved(opts: { granted?: number } = {}) {
    const e = await withRun(opts);
    const n = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(n.req, n.res, e.deps);
    return e;
  }
  const page = (runId: string, over: Record<string, unknown> = {}) => call({
    pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 60, reader_version: 'snr-1',
    attestedMemberId: URN, leads: [lead('keyA00001'), lead('keyA00002')], ...over,
  }, { id: runId });

  it('ingests the page, records counts, clears the reservation and advances the position', async () => {
    const e = await reserved();
    const { req, res } = page(e.runId);
    await pagesHandler(req, res, e.deps);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ accepted: 2, created: 2, quotaRefused: 0, rejected: 0 });
    expect(run0(e.db)).toMatchObject({ next_page_index: 1, pending_page_index: null, pending_granted: null, created_count: 2, leads_read: 2 });
    expect(e.ingest.mock.calls[0][0]).toMatchObject({ organizationId: ORG, source: 'linkedin_sales_navigator', ingestionRunId: e.runId });
  });
  it('WITHOUT a reservation -> 409 NO_RESERVATION and NOTHING is ingested', async () => {
    const e = await withRun();
    const { req, res } = page(e.runId);
    await pagesHandler(req, res, e.deps);
    expect(res._status).toBe(409);
    expect(res._json.error).toBe('NO_RESERVATION');
    expect(e.ingest).not.toHaveBeenCalled();
  });
  // BEHAVIOUR CHANGE (Agent E envelope rule, register E-Q2, applied by B 2026-11-29): a page with MORE leads than its
  // reservation is no longer sliced to the grant - it is never trusted: unknown/page_unconfirmed, nothing ingested.
  // (A genuine reader caps at max_leads = the reservation, so it never sends more.)
  it('a page with MORE leads than the reservation -> unknown/page_unconfirmed, NOTHING ingested (was: sliced)', async () => {
    const e = await reserved({ granted: 1 });
    const { req, res } = page(e.runId);
    await pagesHandler(req, res, e.deps);
    expect(res._json).toMatchObject({ error: 'PAGE_UNCONFIRMED', closed: true, code: 'page_unconfirmed' });
    expect(e.ingest).not.toHaveBeenCalled();
    expect(run0(e.db)).toMatchObject({ status: 'unknown', status_code: 'page_unconfirmed' });
  });
  it('control: the same page within its reservation is ingested', async () => {
    const e = await reserved({ granted: 25 });
    const { req, res } = page(e.runId);
    await pagesHandler(req, res, e.deps);
    expect(res._status).toBe(200);
    expect(e.ingest).toHaveBeenCalledTimes(1);
  });
  // BEHAVIOUR CHANGE (same rule): an outcome other than 'ok' / 'unknown' was ingested as a read; now it is never trusted
  it.each(['garbage', 'OK', null, undefined, 'refused'])('outcome %p -> unknown/page_unconfirmed, NOTHING ingested (was: ingested)', async (outcome) => {
    const e = await reserved();
    const { req, res } = page(e.runId, { outcome });
    await pagesHandler(req, res, e.deps);
    expect(res._json).toMatchObject({ error: 'PAGE_UNCONFIRMED', code: 'page_unconfirmed' });
    expect(e.ingest).not.toHaveBeenCalled();
    expect(run0(e.db)).toMatchObject({ status: 'unknown', status_code: 'page_unconfirmed' });
  });
  it.each([
    ['a prototype key in a lead', { leads: [JSON.parse('{"lead_key":"k1","__proto__":{"x":1}}')] }],
    ['leads not an array', { leads: { 0: 'x' } }],
    ['hasNextPage not boolean', { hasNextPage: 'yes' }],
    ['listTotal negative', { listTotal: -1 }],
  ])('envelope: %s -> unknown/page_unconfirmed, nothing ingested', async (_n, over) => {
    const e = await reserved();
    const { req, res } = page(e.runId, over);
    await pagesHandler(req, res, e.deps);
    expect(res._json).toMatchObject({ error: 'PAGE_UNCONFIRMED' });
    expect(e.ingest).not.toHaveBeenCalled();
  });
  it('an outdated reader CLOSES the run refused/reader_version_unsupported (a9: tell the user to update)', async () => {
    const e = await reserved();
    const { req, res } = page(e.runId, { reader_version: 'snr-0' });
    await pagesHandler(req, res, e.deps);
    expect(res._status).toBe(422);
    expect(res._json.error).toBe('READER_VERSION_UNSUPPORTED');
    expect(run0(e.db)).toMatchObject({ status: 'refused', status_code: 'reader_version_unsupported' });
    expect(e.ingest).not.toHaveBeenCalled();
  });
  it('a loaded page that is not the commanded one -> unknown/page_position_mismatch, nothing ingested', async () => {
    const e = await reserved();
    const { req, res } = page(e.runId, { finalUrl: 'https://www.linkedin.com/sales/lists/people/999' });
    await pagesHandler(req, res, e.deps);
    expect(run0(e.db)).toMatchObject({ status: 'unknown', status_code: 'page_position_mismatch' });
    expect(e.ingest).not.toHaveBeenCalled();
  });
  it('an unknown outcome closes the run with its allowed code', async () => {
    const e = await reserved();
    const { req, res } = page(e.runId, { outcome: 'unknown', unknownCode: 'structure_unrecognised', leads: [] });
    await pagesHandler(req, res, e.deps);
    expect(run0(e.db)).toMatchObject({ status: 'unknown', status_code: 'structure_unrecognised' });
  });
  it('a /sales/ URL is never stored (the landed fromWire); a lead already seen in the run is skipped, not re-ingested', async () => {
    const e = await reserved();
    run0(e.db).seen_lead_keys = ['keyA00002'];
    const { req, res } = page(e.runId, { leads: [
      lead('keyA00001', { public_profile_url: 'https://www.linkedin.com/sales/lead/X,NAME_SEARCH,secretAuthToken' }),
      lead('keyA00002'),
    ] });
    await pagesHandler(req, res, e.deps);
    const records = e.ingest.mock.calls[0][0].records;
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain('secretAuthToken');
    expect(res._json.skippedDuplicates).toBe(1);
  });
  it('the last page (hasNextPage false) completes the run', async () => {
    const e = await reserved();
    const { req, res } = page(e.runId, { hasNextPage: false });
    await pagesHandler(req, res, e.deps);
    expect(run0(e.db)).toMatchObject({ status: 'completed', status_code: 'no_next_page' });
  });
});

describe('POST /pause, /close, /cancel', () => {
  it('pause: only auth_expired pairs; the daily-cap pause is the server\'s, never a route\'s', async () => {
    const e = await withRun();
    const cap = call({ status: 'paused_daily_cap', code: 'daily_cap' }, { id: e.runId });
    await pauseHandler(cap.req, cap.res, e.deps);
    expect(cap.res._status).toBe(422);
    const ok = call({ status: 'auth_expired', code: 'checkpoint' }, { id: e.runId });
    await pauseHandler(ok.req, ok.res, e.deps);
    expect(ok.res._json).toEqual({ paused: true });
    expect(run0(e.db)).toMatchObject({ status: 'auth_expired', status_code: 'checkpoint' });
  });
  it('close: only the route-reportable pairs (a9 v0.2); anything else -> 422 and the run untouched', async () => {
    const e = await withRun();
    const bad = call({ status: 'completed', code: 'no_next_page' }, { id: e.runId });
    await closeHandler(bad.req, bad.res, e.deps);
    expect(bad.res._status).toBe(422);
    expect(run0(e.db).status).toBe('running');
    const ok = call({ status: 'rate_limited', code: 'site_rate_limit' }, { id: e.runId });
    await closeHandler(ok.req, ok.res, e.deps);
    expect(run0(e.db)).toMatchObject({ status: 'rate_limited', status_code: 'site_rate_limit' });
  });
  it('cancel under extension auth: cancelled/user_cancelled', async () => {
    const e = await withRun();
    const { req, res } = call({}, { id: e.runId });
    await cancelRunExtensionHandler(req, res, e.deps);
    expect(res._json).toEqual({ cancelled: true });
    expect(run0(e.db)).toMatchObject({ status: 'cancelled', status_code: 'user_cancelled' });
  });
  it('another company\'s run -> 404 on every route', async () => {
    const e = await withRun();
    const other = { ...e.deps, auth: async () => ({ session: { userId: 'u-b', orgId: 'org-b', expiresAt: 9e12, hmacNonce: 'n' } }) };
    for (const h of [nextHandler, pagesHandler, pauseHandler, closeHandler, cancelRunExtensionHandler]) {
      const { req, res } = call({ attestedMemberId: URN, status: 'auth_expired', code: 'checkpoint' }, { id: e.runId });
      await h(req, res, other);
      expect(res._status).toBe(404);
    }
    expect(run0(e.db).status).toBe('running');
  });
});

describe('the SHARED loop (loop.ts), in-process as the RPA route calls it (89 R4)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const loop = require('../../services/salesNav/loop') as typeof import('../../services/salesNav/loop');
  const ctx = { organizationId: ORG, initiatedBy: USER };
  it('a CANCEL stops the next page for a self-driving route: decideNextPage -> stop cancelled/user_cancelled', async () => {
    const e = await withRun();
    Object.assign(run0(e.db), { status: 'cancelled', status_code: 'user_cancelled', closed_at: 'x' });
    const d = await loop.decideNextPage(ctx, e.runId, { route: 'extension', attestedMemberId: URN }, { store: e.deps.store, gate: e.deps.gate, governance: TPIG_PASS_THROUGH as never, now: () => NOW });
    expect(d).toEqual({ kind: 'stop', status: 'cancelled', code: 'user_cancelled' });
    expect(e.rpc).not.toHaveBeenCalled();
  });
  it('a route cannot drive a run another route HOLDS (handoff holder), and nothing is consumed', async () => {
    const e = await withRun();
    const d = await loop.decideNextPage(ctx, e.runId, { route: 'rpa', attestedMemberId: URN }, { store: e.deps.store, gate: e.deps.gate, governance: TPIG_PASS_THROUGH as never, now: () => NOW });
    expect(d).toMatchObject({ kind: 'refusal', http: 409, error: 'RUN_NOT_HELD_BY_ROUTE', extra: { heldBy: 'extension' } });
    expect(e.rpc).not.toHaveBeenCalled();
    const s = await loop.submitPage(ctx, e.runId, { route: 'rpa', pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true,
      // round 30: submitPage checks the legal switch first; this test is about the route holder, on the CLEARED path
      listTotal: 1, leads: [lead('keyR00001')], readerVersion: 'snr-1', attestedMemberId: URN }, { store: e.deps.store, legalCleared: () => true });
    expect(s).toMatchObject({ kind: 'refusal', error: 'RUN_NOT_HELD_BY_ROUTE' });
  });
  it('reportClose accepts a transport failure before any read; an unlisted pair is refused; a second close is already_closed', async () => {
    const e = await withRun();
    expect(await loop.reportClose(ctx, e.runId, { route: 'extension', status: 'completed', code: 'no_next_page' }, { store: e.deps.store }))
      .toMatchObject({ kind: 'refusal', http: 422 });
    expect(await loop.reportClose(ctx, e.runId, { route: 'extension', status: 'failed', code: 'transport_error' }, { store: e.deps.store }))
      .toEqual({ kind: 'ok' });
    expect(await loop.reportClose(ctx, e.runId, { route: 'extension', status: 'failed', code: 'transport_error' }, { store: e.deps.store }))
      .toEqual({ kind: 'already_closed' });
  });
});

describe('submitPage marks a run-ending refusal EXPLICITLY (89 R4): extra.closed = did the close apply', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const loop = require('../../services/salesNav/loop') as typeof import('../../services/salesNav/loop');
  const ctx = { organizationId: ORG, initiatedBy: USER };
  const submit = (e: any, over: Record<string, unknown> = {}, store = e.deps.store) => loop.submitPage(ctx, e.runId, {
    route: 'extension', pageIndex: 0, finalUrl: LIST, outcome: 'unknown', unknownCode: 'structure_unrecognised',
    hasNextPage: null, listTotal: null, leads: [], readerVersion: 'snr-1', attestedMemberId: URN, ...over,
  }, { store, legalCleared: () => true });   // round 30: the CLEARED path (the legal stop: r30SalesNavLegalStop.test.ts)
  it('a close that APPLIED -> closed: true, with the code and the closed run view', async () => {
    const e = await withRun();
    expect(await submit(e)).toMatchObject({ kind: 'refusal', extra: { closed: true, code: 'structure_unrecognised', run: { status: 'unknown' } } });
  });
  it('a close whose write FAILED -> closed: false (the run is still running) - never inferred from the code', async () => {
    const e = await withRun();
    const broken = { ...e.deps.store, table: (n: string) => {
      const b = e.db.table(n);
      if (n === 'salesnav_extraction_runs') { const upd = b.update; b.update = (p: any, o?: any) => (p && p.status === 'unknown' ? { ...b, eq: () => ({ eq: () => ({ eq: () => ({ eq: async () => ({ error: { message: 'down' }, count: null }) }) }) }) } : upd(p, o)); }
      return b;
    } };
    const r: any = await submit(e, {}, broken);
    expect(r.extra.closed).toBe(false);
    expect(run0(e.db).status).toBe('running');
  });
  it('control: a refusal that does NOT end the run carries no closed marker (NO_RESERVATION)', async () => {
    const e = await withRun();
    const r: any = await submit(e, { outcome: 'ok', unknownCode: undefined, leads: [lead('keyZ00001')] });
    expect(r).toMatchObject({ kind: 'refusal', error: 'NO_RESERVATION' });
    expect(r.extra?.closed).toBeUndefined();
  });
});

// Mutation U6 (G delta2): at the handler a failed read and "none" both give run: null, so the store's own answer is
// pinned here - a failed read is 'unreadable', never a confirmed "no closed run".
describe('findRecentlyClosedRun: a failed read is "unreadable", never null', () => {
  it('read failure -> "unreadable"; control: readable with nothing closed -> null', async () => {
    const { findRecentlyClosedRun } = await import('../../services/salesNav/store');
    const failing = { table: (n: string) => fakeDb({ failTable: n }).table(n), now: () => NOW };
    expect(await findRecentlyClosedRun(ORG, M1, failing)).toBe('unreadable');
    expect(await findRecentlyClosedRun(ORG, M1, { table: fakeDb().table, now: () => NOW })).toBeNull();
  });
});

// Owner brief §7 (2026-12-08): a prerequisite is green only when actually satisfied - /status shows an allowance only
// after the SAME seat / agreement currency check the run gate applies (allowanceDisplay.allowanceForDisplay).
describe('owner §7: /status applies the seat / agreement currency check before showing an allowance', () => {
  const FF = 'forward_flow_A_stamped_then_B_accepted_A_live';
  async function statusWith(subscription: unknown) {
    const e = env();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, { table: e.db.table, now: () => NOW });
    const { req, res } = call({});
    await statusHandler(req, res, { ...e.deps, subscription } as never);
    return res._json;
  }
  it('forward flow (A stamped, B accepted): cap 0, remaining 0, allowance_refusal attestation_agreement_lapsed - never the database 150', async () => {
    expect(await statusWith(fixturePort(FF))).toMatchObject({ bound: true, cap: 0, remaining_today: 0, member_remaining_today: 0, allowance_refusal: 'attestation_agreement_lapsed' });
  });
  it('CONTROL: the stamped acceptance is the current one -> the real allowance (150), no refusal', async () => {
    const j = await statusWith(fixturePort(FF, { catalogue: 'A' }));
    expect(j).toMatchObject({ cap: 150, remaining_today: 150 });
    expect(j.allowance_refusal).toBeUndefined();
  });
  it('the currency check cannot answer -> every allowance figure null (never a figure the gate might refuse)', async () => {
    expect(await statusWith({ readMemberSubscriptionEligibility: async () => { throw new Error('down'); } }))
      .toMatchObject({ cap: null, remaining_today: null, company_cap: null });
  });
});

// Coordinator 2026-12-08 (060 kept as applied): the database's "newest row" rule can lapse an attestation the app
// still honours (the revert loop). The display names it, with the recovery: never 'agreement must be accepted again'.
describe('owner §7: /status names the SQL-side lapse the app does not see (revert loop)', () => {
  const RL = 'revert_loop_live_A_live_B_catalogue_A';
  const lapsedRpc = (e: ReturnType<typeof env>) => (async (fn: string, a: any) => (fn === 'salesnav_allowance_status'
    ? { data: [{ eligibility_category: 'sales_navigator', member_allowance: 0, member_consumed: 0, member_remaining: 0,
        company_allowance: 150, company_consumed: 0, company_remaining: 150, refusal: 'attestation_agreement_lapsed' }], error: null, status: 200 }
    : e.rpc(fn, a))) as never;
  async function statusWith(subscription: unknown) {
    const e = env();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, { table: e.db.table, now: () => NOW });
    const { req, res } = call({});
    await statusHandler(req, res, { ...e.deps, store: { ...e.deps.store, rpc: lapsedRpc(e) }, subscription } as never);
    return res._json;
  }
  it('Node current (stamped A), SQL lapsed (B is newer): cap 0 + allowance_refusal attestation_newer_acceptance_live', async () => {
    expect(await statusWith(fixturePort(RL))).toMatchObject({ cap: 0, remaining_today: 0, allowance_refusal: 'attestation_newer_acceptance_live' });
  });
  it('CONTROL: Node lapsed too (forward flow) -> the agreement word stays attestation_agreement_lapsed', async () => {
    expect(await statusWith(fixturePort('forward_flow_A_stamped_then_B_accepted_A_live'))).toMatchObject({ cap: 0, allowance_refusal: 'attestation_agreement_lapsed' });
  });
});
