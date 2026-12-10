/**
 * The Sales Navigator contract store (073/074) against an in-memory fake that enforces the SAME keys as the
 * migration: owner PK member_id (23505), binding PK (company, user, transport) (23505) + composite FK to the owner
 * (23503), one open run per member (23505).
 * The real-schema suites prove the constraints themselves; this proves the store's decisions on top of them, and
 * that every unreadable answer fails closed.
 */
import {
  bindSalesNavMember, boundMember, closeSalesNavRun, loadRun, pauseSalesNavRun, recordSalesNavPage,
  reserveSalesNavQuota, resumeSalesNavRun, startSalesNavRun, toRunStatusView, type SalesNavStoreDeps,
} from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';

const A = { organizationId: 'org-a', initiatedBy: 'user-a' };
const B = { organizationId: 'org-b', initiatedBy: 'user-b' };
const M1 = 'ACoAAAstoreTest00001';
const M2 = 'ACoAAAstoreTest00002';
const LIST = 'https://www.linkedin.com/sales/lists/people/123';

const NOW = new Date('2026-11-21T12:00:00Z');
const deps = (db: ReturnType<typeof fakeDb>, extra: Partial<SalesNavStoreDeps> = {}): SalesNavStoreDeps =>
  ({ table: db.table, rpc: db.rpc, now: () => NOW, ...extra });

describe('bindSalesNavMember: one company per member, one member per (company, user, transport)', () => {
  const A2 = { organizationId: 'org-a', initiatedBy: 'user-a2' };

  it('binds, and a SECOND company is refused with a clear reason', async () => {
    const db = fakeDb();
    expect(await bindSalesNavMember(A, 'unipile', M1, deps(db))).toEqual({ bound: true });
    expect(await bindSalesNavMember(B, 'unipile', M1, deps(db))).toEqual({ bound: false, reason: 'member_owned_by_another_company' });
    expect(db.t.salesnav_member_bindings.filter((r) => r.organization_id === 'org-b')).toHaveLength(0);
  });

  it('control: the SAME user binds the same member on another transport; re-binding the same member is a no-op', async () => {
    const db = fakeDb();
    await bindSalesNavMember(A, 'unipile', M1, deps(db));
    expect(await bindSalesNavMember(A, 'extension', `urn:li:fsd_profile:${M1}`, deps(db))).toEqual({ bound: true });
    expect(await bindSalesNavMember(A, 'extension', M1, deps(db))).toEqual({ bound: true });
    expect(db.t.salesnav_member_bindings).toHaveLength(2);
  });

  it('a DIFFERENT member for the same (company, user, transport) is account_binding_conflict - never replaced', async () => {
    const db = fakeDb();
    await bindSalesNavMember(A, 'extension', M1, deps(db));
    expect(await bindSalesNavMember(A, 'extension', M2, deps(db))).toEqual({ bound: false, reason: 'account_binding_conflict' });
    expect(db.t.salesnav_member_bindings.map((r) => r.member_id)).toEqual([M1]);
    expect(db.t.salesnav_member_owner.map((r) => r.member_id)).toEqual([M1]);   // M2 never claimed
  });

  it('control: two USERS of one company each bind their own seat on the same transport', async () => {
    const db = fakeDb();
    expect(await bindSalesNavMember(A, 'extension', M1, deps(db))).toEqual({ bound: true });
    expect(await bindSalesNavMember(A2, 'extension', M2, deps(db))).toEqual({ bound: true });
  });

  it('a concurrent bind that loses the binding insert reports the conflict and gives back the ownership it claimed', async () => {
    const db = fakeDb();
    const racing = { ...deps(db), table: (n: string) => {
      const b = db.table(n);
      if (n === 'salesnav_member_bindings') {
        const realInsert = b.insert;
        b.insert = (row: Record<string, unknown>) => {      // another request bound (company, user, transport) first
          db.t.salesnav_member_owner.push({ member_id: M1, organization_id: 'org-a' });
          db.t.salesnav_member_bindings.push({ organization_id: 'org-a', user_id: 'user-a', transport: 'extension', member_id: M1 });
          return realInsert(row);
        };
      }
      return b;
    } };
    expect(await bindSalesNavMember(A, 'extension', M2, racing)).toEqual({ bound: false, reason: 'account_binding_conflict' });
    expect(db.t.salesnav_member_owner.map((r) => r.member_id)).toEqual([M1]);   // M2's claim released
  });

  // CT 12-08 (b): the compensation must never delete the owner row while ANY binding of the member exists in the company -
  // bindings FK to it ON DELETE CASCADE. It is the 090 RPC (lock, check, delete in one statement), never a raw DELETE.
  const losingBind = (db: ReturnType<typeof fakeDb>, meanwhile: () => void, extra: Partial<SalesNavStoreDeps> = {}) => ({ ...deps(db, extra), table: (n: string) => {
    const b = db.table(n);
    if (n === 'salesnav_member_owner') {
      const realDelete = b.delete;
      b.delete = (...a: unknown[]) => { ownerDeletes.push(n); return realDelete(...a); };
    }
    if (n === 'salesnav_member_bindings') {
      const realInsert = b.insert;
      b.insert = (row: Record<string, unknown>) => { meanwhile(); return realInsert(row); };
    }
    return b;
  } });
  let ownerDeletes: string[] = [];
  beforeEach(() => { ownerDeletes = []; });
  const userAHoldsM1 = (db: ReturnType<typeof fakeDb>) => () => {
    if (!db.t.salesnav_member_owner.some((r) => r.member_id === M1)) db.t.salesnav_member_owner.push({ member_id: M1, organization_id: 'org-a' });
    if (!db.t.salesnav_member_bindings.some((r) => r.user_id === 'user-a')) db.t.salesnav_member_bindings.push({ organization_id: 'org-a', user_id: 'user-a', transport: 'extension', member_id: M1 });
  };

  it('CT (b): the compensation never issues a DELETE on salesnav_member_owner; it calls the release RPC for (member, company)', async () => {
    const db = fakeDb();
    expect(await bindSalesNavMember(A, 'extension', M2, losingBind(db, userAHoldsM1(db)))).toEqual({ bound: false, reason: 'account_binding_conflict' });
    expect(ownerDeletes).toEqual([]);
    expect(db.rpcCalls).toEqual([{ fn: 'salesnav_release_member_owner', args: { p_member: M2, p_org: 'org-a' } }]);
    expect(db.t.salesnav_member_owner.map((r) => r.member_id)).toEqual([M1]);   // CONTROL: no binding of M2 -> released
  });

  it('G N-1: releaseMemberOwner - refused (coded + HTTP status) -> unavailable; thrown / no response / uncoded / odd answer -> UNKNOWN (never "kept")', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { releaseMemberOwner } = require('../../services/salesNav/store');
    const cases: Array<[string, () => Promise<unknown>, string]> = [
      ['missing function', async () => ({ data: null, error: { code: 'PGRST202' }, status: 404 }), 'unavailable'],
      ['not permitted', async () => ({ data: null, error: { code: '42501' }, status: 403 }), 'unavailable'],
      ['thrown (M3: a throw must never read as released)', async () => { throw new Error('socket hang up'); }, 'unknown'],
      ['no response', async () => undefined, 'unknown'],
      ['uncoded / status 0 (fetch failed)', async () => ({ data: null, error: { message: 'TypeError: fetch failed', code: '' }, status: 0 }), 'unknown'],
      ['an answer outside the closed set', async () => ({ data: 'something_else', error: null, status: 200 }), 'unknown'],
      ['CONTROL released', async () => ({ data: 'released', error: null, status: 200 }), 'released'],
      ['CONTROL in_use', async () => ({ data: 'in_use', error: null, status: 200 }), 'in_use'],
    ];
    for (const [name, rpc, want] of cases) {
      expect([name, await releaseMemberOwner('org-a', M2, { rpc: rpc as never })]).toEqual([name, want]);
    }
  });

  it('G NB-3: releaseMemberOwner re-checks a "function not found" ONCE after QUOTA_FUNCTION_RECHECK_MS: a stale cache that answers on the retry -> that answer; missing twice -> unavailable (never released)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { releaseMemberOwner, QUOTA_FUNCTION_RECHECK_MS } = require('../../services/salesNav/store');
    const missing = { data: null, error: { code: 'PGRST202' }, status: 404 };
    const seq = (answers: Array<() => Promise<unknown>>) => { const calls: number[] = []; let i = 0;
      return { calls, rpc: async () => { calls.push(i); const a = answers[Math.min(i, answers.length - 1)]; i += 1; return a(); } }; };
    const cases: Array<[string, Array<() => Promise<unknown>>, string, number, number[]]> = [
      ['stale cache, then released', [async () => missing, async () => ({ data: 'released', error: null, status: 200 })], 'released', 2, [QUOTA_FUNCTION_RECHECK_MS]],
      ['stale cache, then in_use', [async () => missing, async () => ({ data: 'in_use', error: null, status: 200 })], 'in_use', 2, [QUOTA_FUNCTION_RECHECK_MS]],
      ['42883 then missing again', [async () => ({ data: null, error: { code: '42883' }, status: 404 }), async () => missing], 'unavailable', 2, [QUOTA_FUNCTION_RECHECK_MS]],
      ['missing, then the retry lost', [async () => missing, async () => { throw new Error('lost'); }], 'unknown', 2, [QUOTA_FUNCTION_RECHECK_MS]],
      ['CONTROL refused otherwise: no retry', [async () => ({ data: null, error: { code: '42501' }, status: 403 })], 'unavailable', 1, []],
      ['CONTROL released at once: no retry', [async () => ({ data: 'released', error: null, status: 200 })], 'released', 1, []],
    ];
    for (const [name, answers, want, nCalls, wantSleeps] of cases) {
      const s = seq(answers); const sleeps: number[] = [];
      const got = await releaseMemberOwner('org-a', M2, { rpc: s.rpc as never, sleep: async (ms: number) => { sleeps.push(ms); } });
      expect([name, got, s.calls.length, sleeps]).toEqual([name, want, nCalls, wantSleeps]);
    }
  });

  it('G NB-3: the bind GIVE-BACK re-checks a missing release function once: a stale cache -> the claim IS given back; missing twice -> the claim is KEPT', async () => {
    const db = fakeDb();
    let n = 0; const sleeps: number[] = [];
    const stale = async (fn: string, args: Record<string, unknown>) => { n += 1; return n === 1 ? { data: null, error: { code: 'PGRST202' }, status: 404 } : db.rpc(fn, args); };
    expect(await bindSalesNavMember(A, 'extension', M2, losingBind(db, userAHoldsM1(db), { rpc: stale as never, sleep: async (ms: number) => { sleeps.push(ms); } })))
      .toEqual({ bound: false, reason: 'account_binding_conflict' });
    expect([n, sleeps]).toEqual([2, [750]]);
    expect(db.t.salesnav_member_owner.map((r) => r.member_id)).toEqual([M1]);   // M2's claim given back on the retry
    const db2 = fakeDb();
    const gone = async () => ({ data: null, error: { code: 'PGRST202' }, status: 404 });
    expect(await bindSalesNavMember(A, 'extension', M2, losingBind(db2, userAHoldsM1(db2), { rpc: gone as never, sleep: async () => undefined })))
      .toEqual({ bound: false, reason: 'account_binding_conflict' });
    expect(db2.t.salesnav_member_owner.map((r) => r.member_id).sort()).toEqual([M1, M2].sort());   // CONTROL: kept (fail closed)
  });

  it('G NB-5 RED-FIRST: an UNKNOWN give-back is AUDITED (owner_release_unknown, ids only, source bind_give_back); CONTROLS: released / unavailable write no such audit', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const db = fakeDb();
      db.t.companies.push({ id: 'org-a' });
      expect(await bindSalesNavMember(A, 'extension', M2, losingBind(db, userAHoldsM1(db), { rpc: (async () => { throw new Error('lost'); }) as never })))
        .toEqual({ bound: false, reason: 'account_binding_conflict' });
      const ev = db.t.audit_events.filter((a) => a.action === 'salesnav_member.owner_release_unknown');
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ company_id: 'org-a', action: 'salesnav_member.owner_release_unknown', resource_type: 'salesnav_member', resource_id: M2 });
      expect(ev[0].metadata).toEqual({ organization_id: 'org-a', member_id: M2, source: 'bind_give_back' });
      for (const rpc of [undefined, async () => ({ data: null, error: { code: '42501' }, status: 403 })]) {
        const db2 = fakeDb();
        db2.t.companies.push({ id: 'org-a' });
        await bindSalesNavMember(A, 'extension', M2, losingBind(db2, userAHoldsM1(db2), rpc ? { rpc: rpc as never } : {}));
        expect(db2.t.audit_events.filter((a) => a.action === 'salesnav_member.owner_release_unknown')).toEqual([]);
      }
    } finally { warn.mockRestore(); }
  });

  it('G NB-5: the give-back audit FAILING (refused or thrown) never changes the bind\'s answer', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const failure of ['refused', 'thrown'] as const) {
        const db = fakeDb();
        db.t.companies.push({ id: 'org-a' });
        const attempts: string[] = [];
        const base = losingBind(db, userAHoldsM1(db), { rpc: (async () => { throw new Error('lost'); }) as never });
        const table = (n: string) => {
          if (n !== 'audit_events') return base.table(n);
          return { insert: (row: Record<string, unknown>) => { attempts.push(String(row.action));
            if (failure === 'thrown') throw new Error('audit down');
            return Promise.resolve({ data: null, error: { code: '42501', message: 'denied' }, status: 403 }); } };
        };
        expect([failure, await bindSalesNavMember(A, 'extension', M2, { ...base, table })]).toEqual([failure, { bound: false, reason: 'account_binding_conflict' }]);
        expect([failure, attempts]).toEqual([failure, ['salesnav_member.owner_release_unknown']]);   // the scenario: the audit was attempted
      }
    } finally { warn.mockRestore(); }
  });

  // G NB-1 (MAK1/MAK2 pins): 'refused' needs BOTH a code AND an HTTP status. A code without a status (a client abort:
  // ECONNRESET, status 0) and a status without a code (a proxy's 502 page) are LOST answers - the write may have happened.
  it('G NB-1: answerKind - a coded error with status 0 is LOST; an uncoded error with a 5xx status is LOST; CONTROLS: coded + status -> refused, no error -> answered', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { answerKind } = require('../../services/salesNav/store');
    const cases: Array<[string, unknown, string]> = [
      ['coded, status 0 (client abort)', { data: null, error: { code: 'ECONNRESET', message: 'aborted' }, status: 0 }, 'lost'],
      ['coded, no status at all', { data: null, error: { code: '42501' } }, 'lost'],
      ['uncoded, 502 (proxy page)', { data: null, error: { message: '<html>bad gateway</html>' }, status: 502 }, 'lost'],
      ['empty code, 503', { data: null, error: { code: '', message: 'unavailable' }, status: 503 }, 'lost'],
      ['nothing', undefined, 'lost'],
      ['CONTROL coded + 403', { data: null, error: { code: '42501' }, status: 403 }, 'refused'],
      ['CONTROL coded + 404 (missing function)', { data: null, error: { code: 'PGRST202' }, status: 404 }, 'refused'],
      ['CONTROL coded + 500', { data: null, error: { code: '57014' }, status: 500 }, 'refused'],
      ['CONTROL no error', { data: 1, error: null, status: 200 }, 'answered'],
    ];
    for (const [name, r, want] of cases) expect([name, answerKind(r)]).toEqual([name, want]);
  });

  it('G N-1: an unconfirmed give-back is LOGGED (never silent); CONTROL: a released give-back logs nothing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const db = fakeDb();
      await bindSalesNavMember(A, 'extension', M2, losingBind(db, userAHoldsM1(db), { rpc: (async () => { throw new Error('lost'); }) as never }));
      expect(warn).toHaveBeenCalledWith('[salesnav] bind give-back release not confirmed', expect.objectContaining({ outcome: 'unknown', member_id: M2 }));
      warn.mockClear();
      const db2 = fakeDb();
      await bindSalesNavMember(A, 'extension', M2, losingBind(db2, userAHoldsM1(db2)));
      expect(warn).not.toHaveBeenCalledWith('[salesnav] bind give-back release not confirmed', expect.anything());
    } finally { warn.mockRestore(); }
  });

  // G N-5: renamed - the fake DB runs the calls one after another and has no cascade, so this pins the SEQUENTIAL answer
  // (the RPC says in_use and nothing is deleted). The RACE itself is proven on PostgreSQL: the 090 replay's concurrency
  // case C4 (C:/tmp/release-prep/relOWN/replay) and G's probe g-snc-3702dbc4e-*.
  it('CT (b) sequential pin: a same-member binding of another user exists at give-back time -> in_use, the owner row and that binding kept (race: 090 replay C4)', async () => {
    const db = fakeDb();
    const meanwhile = () => {
      userAHoldsM1(db)();
      db.t.salesnav_member_bindings.push({ organization_id: 'org-a', user_id: 'user-a2', transport: 'extension', member_id: M2 });
    };
    expect(await bindSalesNavMember(A, 'extension', M2, losingBind(db, meanwhile))).toEqual({ bound: false, reason: 'account_binding_conflict' });
    expect(db.t.salesnav_member_owner.map((r) => r.member_id).sort()).toEqual([M1, M2].sort());
    expect(db.t.salesnav_member_bindings).toContainEqual(expect.objectContaining({ user_id: 'user-a2', member_id: M2 }));
  });

  it('CT (b): the release RPC missing or failing -> the owner row is KEPT (fail closed), the answer is unchanged', async () => {
    for (const rpc of [
      async () => ({ data: null, error: { code: 'PGRST202' }, status: 404 }),
      async () => { throw new Error('network'); },
      async () => ({ data: 'something_else', error: null, status: 200 }),
    ]) {
      const db = fakeDb();
      ownerDeletes = [];
      expect(await bindSalesNavMember(A, 'extension', M2, losingBind(db, userAHoldsM1(db), { rpc: rpc as never }))).toEqual({ bound: false, reason: 'account_binding_conflict' });
      expect(ownerDeletes).toEqual([]);
      expect(db.t.salesnav_member_owner.map((r) => r.member_id).sort()).toEqual([M1, M2].sort());
    }
  });

  it('no user (a system continuation) cannot bind', async () => {
    expect(await bindSalesNavMember({ organizationId: 'org-a', initiatedBy: null }, 'extension', M1, deps(fakeDb())))
      .toEqual({ bound: false, reason: 'no_user' });
  });

  it('a non-canonical id is member_unresolved and writes nothing', async () => {
    const db = fakeDb();
    expect(await bindSalesNavMember(A, 'unipile', 'Ada Lovelace', deps(db))).toEqual({ bound: false, reason: 'member_unresolved' });
    expect(db.t.salesnav_member_owner).toHaveLength(0);
  });

  it('a bindings-table failure is store_unreadable, never bound', async () => {
    const db = fakeDb({ failTable: 'salesnav_member_bindings' });
    expect(await bindSalesNavMember(A, 'unipile', M1, deps(db))).toEqual({ bound: false, reason: 'store_unreadable' });
    expect(db.t.salesnav_member_owner).toHaveLength(0);
  });

  it('an owner-table failure is store_unreadable, never bound', async () => {
    const db = fakeDb({ failTable: 'salesnav_member_owner' });
    expect(await bindSalesNavMember(A, 'unipile', M1, deps(db))).toEqual({ bound: false, reason: 'store_unreadable' });
  });
});

describe('runs', () => {
  async function started(db = fakeDb()) {
    await bindSalesNavMember(A, 'unipile', M1, deps(db));
    const r = await startSalesNavRun(A, { transport: 'unipile', url: LIST }, deps(db));
    if (!('runId' in r)) throw new Error(`not started: ${JSON.stringify(r)}`);
    return { db, runId: r.runId };
  }
  const page = (pageIndex: number, keys: string[], hasNextPage: boolean | null = true) =>
    ({ pageIndex, outcome: 'ok' as const, hasNextPage, listTotal: 60, leadKeys: keys });

  it('start uses the STARTING USER\'s member: another user of the company with no binding is member_unresolved', async () => {
    const db = fakeDb();
    await bindSalesNavMember(A, 'unipile', M1, deps(db));
    expect(await startSalesNavRun({ organizationId: 'org-a', initiatedBy: 'user-a2' }, { transport: 'unipile', url: LIST }, deps(db)))
      .toEqual({ refused: 'member_unresolved' });
    expect(await startSalesNavRun(A, { transport: 'unipile', url: LIST }, deps(db))).toMatchObject({ memberId: M1 });
  });

  it('start refuses a non-Sales-Navigator URL, an unbound member, and a second open run', async () => {
    const db = fakeDb();
    expect(await startSalesNavRun(A, { transport: 'unipile', url: 'https://example.com' }, deps(db))).toEqual({ refused: 'not_linkedin' });
    expect(await startSalesNavRun(A, { transport: 'unipile', url: LIST }, deps(db))).toEqual({ refused: 'member_unresolved' });
    await bindSalesNavMember(A, 'unipile', M1, deps(db));
    expect(await startSalesNavRun(A, { transport: 'unipile', url: LIST }, deps(db))).toMatchObject({ kind: 'lead_list' });
    expect(await startSalesNavRun(A, { transport: 'unipile', url: LIST }, deps(db))).toEqual({ refused: 'run_already_open' });
  });

  it('the run records its handoff holder: browser routes hold their own run, API routes none', async () => {
    const db = fakeDb();
    await bindSalesNavMember(A, 'unipile', M1, deps(db));
    await bindSalesNavMember(A, 'extension', M2, deps(db));
    await startSalesNavRun(A, { transport: 'unipile', url: LIST }, deps(db));
    await startSalesNavRun(A, { transport: 'extension', url: LIST }, deps(db));
    expect(db.t.salesnav_extraction_runs.map((r) => [r.transport, r.active_route]))
      .toEqual([['unipile', null], ['extension', 'extension']]);
  });

  it('a STALE running run is closed unknown/run_stale and frees the slot; a fresh one does not', async () => {
    const { db, runId } = await started();
    db.t.salesnav_extraction_runs[0].last_activity_at = new Date(NOW.getTime() - 121_000).toISOString();
    const second = await startSalesNavRun(A, { transport: 'unipile', url: LIST }, deps(db));
    expect(second).toMatchObject({ kind: 'lead_list' });
    expect(db.t.salesnav_extraction_runs.find((r) => r.id === runId)).toMatchObject({ status: 'unknown', status_code: 'run_stale' });
  });

  it('records pages in order, joins the seen keys, and completes on no next page', async () => {
    const { db, runId } = await started();
    expect(await recordSalesNavPage(A, { runId, ...page(0, ['k1', 'k2', 'k3']) }, deps(db))).toEqual({ recorded: true, closed: null });
    expect(await recordSalesNavPage(A, { runId, ...page(1, ['k4', 'k5'], false) }, deps(db)))
      .toEqual({ recorded: true, closed: { status: 'completed', code: 'no_next_page' } });
    expect(db.t.salesnav_extraction_runs[0]).toMatchObject({ next_page_index: 2, pages_read: 2, list_total: 60,
      seen_lead_keys: ['k1', 'k2', 'k3', 'k4', 'k5'] });
  });

  it('a page at the WRONG position ends the run unknown/page_position_mismatch', async () => {
    const { db, runId } = await started();
    expect(await recordSalesNavPage(A, { runId, ...page(1, ['k1']) }, deps(db)))
      .toEqual({ recorded: true, closed: { status: 'unknown', code: 'page_position_mismatch' } });
  });

  it('a REPEATED page (>=3 and >=80% already seen) ends the run unknown/page_repeated', async () => {
    const { db, runId } = await started();
    await recordSalesNavPage(A, { runId, ...page(0, ['k1', 'k2', 'k3', 'k4']) }, deps(db));
    // 4 of 5 = 80%: exactly on the threshold (3 of 4 = 75% would NOT be a repeat)
    expect(await recordSalesNavPage(A, { runId, ...page(1, ['k1', 'k2', 'k3', 'k4', 'k9']) }, deps(db)))
      .toEqual({ recorded: true, closed: { status: 'unknown', code: 'page_repeated' } });
  });

  it('control: a page with a small overlap continues', async () => {
    const { db, runId } = await started();
    await recordSalesNavPage(A, { runId, ...page(0, ['k1', 'k2', 'k3', 'k4']) }, deps(db));
    expect(await recordSalesNavPage(A, { runId, ...page(1, ['k1', 'k7', 'k8', 'k9']) }, deps(db))).toEqual({ recorded: true, closed: null });
  });

  it('an empty first page with no next page is completed/empty_first_page', async () => {
    const { db, runId } = await started();
    expect(await recordSalesNavPage(A, { runId, ...page(0, [], false) }, deps(db)))
      .toEqual({ recorded: true, closed: { status: 'completed', code: 'empty_first_page' } });
  });

  it('an unknown page ends the run unknown with its allowed code; an invented code becomes page_unconfirmed', async () => {
    const one = await started();
    expect(await recordSalesNavPage(A, { runId: one.runId, pageIndex: 0, outcome: 'unknown', hasNextPage: null,
      listTotal: null, leadKeys: [], unknownCode: 'response_lost' }, deps(one.db)))
      .toEqual({ recorded: true, closed: { status: 'unknown', code: 'response_lost' } });
    const two = await started();
    expect(await recordSalesNavPage(A, { runId: two.runId, pageIndex: 0, outcome: 'unknown', hasNextPage: null,
      listTotal: null, leadKeys: [], unknownCode: 'made_up' }, deps(two.db)))
      .toEqual({ recorded: true, closed: { status: 'unknown', code: 'page_unconfirmed' } });
  });

  it('ANOTHER company cannot load, record, pause, resume or close the run', async () => {
    const { db, runId } = await started();
    expect(await loadRun('org-b', runId, deps(db))).toBeNull();
    expect(await recordSalesNavPage(B, { runId, ...page(0, ['k1']) }, deps(db))).toEqual({ recorded: false, reason: 'run_not_found' });
    expect(await pauseSalesNavRun(B, { runId, status: 'paused_daily_cap', code: 'daily_cap' }, deps(db))).toBe('not_in_expected_state');
    expect(await closeSalesNavRun(B, { runId, status: 'cancelled', code: 'user_cancelled' }, deps(db))).toBe('not_in_expected_state');
    expect(db.t.salesnav_extraction_runs[0].status).toBe('running');
  });

  it('pause -> resume keeps the position; resume after the member is unbound is refused', async () => {
    const { db, runId } = await started();
    await recordSalesNavPage(A, { runId, ...page(0, ['k1']) }, deps(db));
    expect(await pauseSalesNavRun(A, { runId, status: 'paused_daily_cap', code: 'daily_cap' }, deps(db))).toBe('ok');
    expect(await resumeSalesNavRun(A, { runId }, deps(db))).toEqual({ resumed: true, nextPageIndex: 1 });
    expect(await pauseSalesNavRun(A, { runId, status: 'auth_expired', code: 'checkpoint' }, deps(db))).toBe('ok');
    db.t.salesnav_member_bindings.length = 0;
    expect(await resumeSalesNavRun(A, { runId }, deps(db))).toEqual({ resumed: false, reason: 'member_not_bound' });
  });

  it('pause and close accept only contract pairs', async () => {
    const { db, runId } = await started();
    expect(await pauseSalesNavRun(A, { runId, status: 'paused_daily_cap', code: 'logged_out' }, deps(db))).toBe('code_not_allowed');
    expect(await closeSalesNavRun(A, { runId, status: 'completed', code: 'daily_cap' }, deps(db))).toBe('code_not_allowed');
    expect(await closeSalesNavRun(A, { runId, status: 'cancelled', code: 'user_cancelled' }, deps(db))).toBe('ok');
    expect(db.t.salesnav_extraction_runs[0]).toMatchObject({ status: 'cancelled', closed_at: NOW.toISOString() });
  });

  it('the vendor cursor is stored for API transports and NEVER appears in the status view', async () => {
    const { db, runId } = await started();
    await recordSalesNavPage(A, { runId, ...page(0, ['k1']), vendorCursor: 'SECRET-CURSOR' }, deps(db));
    expect(db.t.salesnav_extraction_runs[0].vendor_cursor).toBe('SECRET-CURSOR');
    const run = await loadRun('org-a', runId, deps(db));
    const view = toRunStatusView({ ...(run as any), vendor_cursor: 'SECRET-CURSOR' }, NOW);
    expect(JSON.stringify(view)).not.toContain('SECRET-CURSOR');
    expect(JSON.stringify(view)).not.toContain(M1);           // nor the member id
    expect(JSON.stringify(view)).not.toContain('k1');         // nor the seen keys
  });

  it('the status view shows a stale running run as unknown/run_stale', async () => {
    const { db, runId } = await started();
    const run = await loadRun('org-a', runId, deps(db)) as any;
    expect(toRunStatusView({ ...run, last_activity_at: '2026-11-21T11:00:00Z' }, NOW)).toMatchObject({ status: 'unknown', code: 'run_stale' });
  });

  it('the status view flags a run waiting for reconciliation, without exposing the page index', async () => {
    const { db, runId } = await started();
    const run = await loadRun('org-a', runId, deps(db)) as any;
    const paused = toRunStatusView({ ...run, status: 'auth_expired', status_code: 'checkpoint', uncertain_page_index: 7 }, NOW);
    expect(paused.reconciliationRequired).toBe(true);
    expect(Object.values(paused)).not.toContain(7);
    const lost = toRunStatusView({ ...run, status: 'unknown', status_code: 'response_lost', closed_at: '2026-11-21T10:30:00Z', uncertain_page_index: 3 }, NOW);
    expect(lost.reconciliationRequired).toBe(true);
    // CONTROLS: no uncertain page; and a FINAL close (cancelled) whose uncertain page is informational only.
    expect(toRunStatusView({ ...run, uncertain_page_index: null }, NOW).reconciliationRequired).toBe(false);
    expect(toRunStatusView({ ...run, status: 'cancelled', status_code: 'user_cancelled', closed_at: '2026-11-21T10:30:00Z', uncertain_page_index: 3 }, NOW).reconciliationRequired).toBe(false);
  });

  it('a runs-table read failure is store_unreadable, never "not found"', async () => {
    const { db, runId } = await started();
    const broken = { ...deps(db), table: (n: string) => (n === 'salesnav_extraction_runs' ? fakeDb({ failTable: n }).table(n) : db.table(n)) };
    expect(await recordSalesNavPage(A, { runId, ...page(0, ['k1']) }, broken)).toEqual({ recorded: false, reason: 'store_unreadable' });
    expect(await boundMember('org-a', 'user-a', 'unipile', { table: fakeDb({ failTable: 'salesnav_member_bindings' }).table })).toBe('unreadable');
  });
});

describe('reserveSalesNavQuota: fails closed', () => {
  const KEY = 'salesnav_run:0b6f2c3e-1d2a-4c5b-8e9f-0a1b2c3d4e5f:page:0';
  const rpcAnswering = (rows: unknown[]) => jest.fn(async () => ({ data: rows, error: null, status: 200 }));
  async function bound() { const db = fakeDb(); await bindSalesNavMember(A, 'unipile', M1, deps(db)); return db; }

  it('grants what the database grants, with the company, member, UTC day, key and unit', async () => {
    const db = await bound();
    const rpc = rpcAnswering([{ granted: 25, consumed: 25, remaining: 125 }]);
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'unipile', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
      .toEqual({ granted: 25, remaining: 125 });
    // Package G (20270316000050): the revised allowance - the key and unit, never a Node cap
    expect(rpc).toHaveBeenCalledWith('salesnav_allowance_reserve',
      { p_organization_id: 'org-a', p_member_id: M1, p_usage_day: '2026-11-21', p_count: 25, p_reservation_key: KEY, p_unit: 'imported_lead' });
  });

  it('a refusal with some remaining retries ONCE with exactly the remaining', async () => {
    const db = await bound();
    const rpc = jest.fn()
      .mockResolvedValueOnce({ data: [{ granted: 0, consumed: 140, remaining: 10, refusal: 'exhausted' }], error: null, status: 200 })
      .mockResolvedValueOnce({ data: [{ granted: 10, consumed: 150, remaining: 0 }], error: null, status: 200 });
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'unipile', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
      .toEqual({ granted: 10, remaining: 0 });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect((rpc.mock.calls[1] as any[])[1].p_count).toBe(10);
  });

  it('control: at the cap (remaining 0) it does NOT retry', async () => {
    const db = await bound();
    const rpc = rpcAnswering([{ granted: 0, consumed: 150, remaining: 0, refusal: 'exhausted' }]);
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'unipile', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
      .toEqual({ granted: 0, remaining: 0, refusal: 'exhausted' });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an rpc error', { data: null, error: { message: 'x' }, status: 500 }],
    ['a blank 204 (not an answer)', { data: null, error: null, status: 204 }],
    ['a malformed row', { data: [{ granted: 'lots' }], error: null, status: 200 }],
  ])('%s grants 0', async (_l, result) => {
    const db = await bound();
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'unipile', requested: 5, reservationKey: KEY },
      deps(db, { rpc: async () => result }))).toEqual({ granted: 0, remaining: 0 });
  });

  it('a member that is NOT the company\'s bound member for the transport grants 0 without calling the database', async () => {
    const db = await bound();
    const rpc = rpcAnswering([{ granted: 5, consumed: 5, remaining: 145 }]);
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M2, transport: 'unipile', requested: 5, reservationKey: KEY }, deps(db, { rpc }))).toEqual({ granted: 0, remaining: 0 });
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'rpa', requested: 5, reservationKey: KEY }, deps(db, { rpc }))).toEqual({ granted: 0, remaining: 0 });
    expect(await reserveSalesNavQuota(B, { linkedinMemberId: M1, transport: 'unipile', requested: 5, reservationKey: KEY }, deps(db, { rpc }))).toEqual({ granted: 0, remaining: 0 });
    expect(rpc).not.toHaveBeenCalled();
  });
});
