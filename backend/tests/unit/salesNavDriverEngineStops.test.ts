/**
 * Agent E task 7 - the in-process driver (salesNav/loop.ts driveRunUnderLease, the Playwright worker's side) gets the
 * SAME stop paths the extension uses on /pause and /close, fenced by the drive's lease:
 *   - auth_expired -> PAUSE (resumable; the page was opened, so it is recorded uncertain - W3 default);
 *   - the engine itself stopping BEFORE it opened the page (engineAvailable false, EngineNotAttemptedError, the
 *     Playwright page already closed) -> paused_engine_unavailable with pageDisposition 'not_attempted': no uncertain
 *     page, lease and reservation released, the user can Resume and the run continues at the same page;
 *   - rate_limited / refused -> the extension's closes; nothing is ingested;
 *   - a stop from a drive that lost its lease is refused LEASE_FENCED and changes nothing.
 * Before this change every one of these was submitted as unknown/page_unconfirmed (the run ENDED 'unknown').
 * Store: the shared fake 073 store + the 20270315000020 lease double. Legal switch + gate are injected OPEN in the test.
 */
import { JSDOM } from 'jsdom';
import { driveRunUnderLease, EngineNotAttemptedError, type EngineReadPage } from '../../services/salesNav/loop';
import { handoffRunLease, workerLeaseOwner } from '../../services/salesNav/runLease';
import { pageUrlFor } from '../../services/salesNav/contract';
import { bindSalesNavMember, resumeSalesNavRun, startSalesNavRun } from '../../services/salesNav/store';
import { createSalesNavPlaywrightReader, type ReaderPage } from '../../services/rpaWorker/salesNavPlaywrightReader';
import { secureTargetDouble } from '../helpers/secureBrowserDouble';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-driver';
const USER = 'user-driver';
const M1 = 'ACoAAAdriverMember01';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/5151';
const ctx = { organizationId: ORG, initiatedBy: USER };
const WORKER = workerLeaseOwner('worker-driver', 'boot0001')!;

async function world() {
  const db = fakeDb();
  let now = new Date('2026-11-28T12:00:00Z');
  const clock = () => now;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  const ingest = jest.fn(async ({ records }: any) => ({ outcomes: records.map(() => ({ ok: true, prospectOutcome: 'created' })) }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const loopDeps = { store, gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  // the Control Plane selected Playwright: the run is handed to the rpa engine (no holder yet)
  await handoffRunLease(ctx, r.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, store);
  return { db, store, ingest, quota, loopDeps, runId: r.runId, run: () => db.t.salesnav_extraction_runs[0], advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}
type W = Awaited<ReturnType<typeof world>>;
const drive = (w: W, readPage: EngineReadPage, extra: Record<string, unknown> = {}) =>
  driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WORKER, attestedMemberId: URN, readPage, readerVersion: 'snr-1', ...extra }, w.loopDeps);
const okPage: EngineReadPage = async (cmd) => ({
  finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: false, listTotal: 1,
  leads: [{ lead_key: 'ACwAAAdriverlead00000000000001', full_name: 'Lead One' }], readerVersion: 'snr-1',
});

describe('auth_expired: the extension\'s PAUSE, not an unknown page', () => {
  it('pauses auth_expired (resumable status), nothing ingested, the opened page recorded uncertain; lease given back', async () => {
    const w = await world();
    const d = await drive(w, async () => ({ engineStop: 'pause', status: 'auth_expired', code: 'checkpoint' }));
    expect(d).toMatchObject({ stoppedBy: 'pause:auth_expired', pagesSubmitted: 0, released: true,
      engineStop: { kind: 'pause', status: 'auth_expired', code: 'checkpoint', applied: true, pageDisposition: null } });
    expect(w.run()).toMatchObject({ status: 'auth_expired', status_code: 'checkpoint', closed_at: null, uncertain_page_index: 0, lease_owner: null });
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('control: an ok page is ingested and the run completes', async () => {
    const w = await world();
    expect(await drive(w, okPage)).toMatchObject({ stoppedBy: 'stop:completed', pagesSubmitted: 1, released: true });
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });
});

describe('the ENGINE stops before opening the page: paused_engine_unavailable, not attempted, resumable', () => {
  it.each([
    ['engineAvailable() false', { engineAvailable: () => false }, async () => { throw new Error('never called'); }],
    ['engineAvailable() throws', { engineAvailable: () => { throw new Error('probe down'); } }, async () => { throw new Error('never called'); }],
    ['the read throws EngineNotAttemptedError', {}, async () => { throw new EngineNotAttemptedError('engine_offline'); }],
  ])('%s -> paused_engine_unavailable/engine_offline, no uncertain page, reservation + lease released', async (_n, extra, readPage) => {
    const w = await world();
    const before = Number(w.run().lease_generation);
    const d = await drive(w, readPage as EngineReadPage, extra);
    expect(d).toMatchObject({ stoppedBy: 'pause:paused_engine_unavailable', released: true,
      engineStop: { status: 'paused_engine_unavailable', code: 'engine_offline', applied: true, pageDisposition: 'not_attempted' } });
    expect(w.run()).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'engine_offline', uncertain_page_index: null,
      pending_page_index: null, lease_owner: null, next_page_index: 0 });
    expect(Number(w.run().lease_generation)).toBeGreaterThan(before);
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('the user resumes it and a new drive reads the SAME page (it was never opened) to completion', async () => {
    const w = await world();
    await drive(w, async () => { throw new EngineNotAttemptedError('engine_offline'); });
    expect(await resumeSalesNavRun(ctx, { runId: w.runId }, w.store)).toMatchObject({ resumed: true });
    const seen: number[] = [];
    const d = await drive(w, async (cmd) => { seen.push(cmd.pageIndex); return okPage(cmd); });
    expect(d.stoppedBy).toBe('stop:completed');
    expect(seen).toEqual([0]);
  });
  it('control: a read that fails AFTER navigation (any other throw) is unknown/page_unconfirmed - never not-attempted', async () => {
    const w = await world();
    const d = await drive(w, async () => { throw new Error('net::ERR_ABORTED'); });
    expect(d.stoppedBy).toBe('read_failed');
    expect(w.run()).toMatchObject({ status: 'unknown', status_code: 'page_unconfirmed' });
  });
  it('the Playwright reader: a page already closed before navigating is an engine stop; nothing is navigated', async () => {
    const w = await world();
    const visited: string[] = [];
    const page: ReaderPage = { isClosed: () => true, goto: async (u: string) => { visited.push(u); }, url: () => 'about:blank', evaluate: async () => null };
    const reader = createSalesNavPlaywrightReader({ target: secureTargetDouble(page), actingMemberUrn: URN, urlKind: 'lead_list' });
    if (reader.ok === false) throw new Error(reader.code);
    const d = await drive(w, reader.readPage);
    expect(d.stoppedBy).toBe('pause:paused_engine_unavailable');
    expect(visited).toEqual([]);
  });
});

describe('the extension\'s closes, in-process', () => {
  it.each([
    [{ engineStop: 'close', status: 'rate_limited', code: 'site_rate_limit' }, 'rate_limited'],
    [{ engineStop: 'close', status: 'refused', code: 'url_not_allowed' }, 'refused'],
    [{ engineStop: 'close', status: 'failed', code: 'internal_error' }, 'failed'],
  ])('%j -> the run is closed %s; nothing ingested', async (stop, status) => {
    const w = await world();
    const d = await drive(w, async () => stop as never);
    expect(d.stoppedBy).toBe(`close:${status}`);
    expect(w.run()).toMatchObject({ status });
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('a stop outside the allowlist is refused CODE_NOT_ALLOWED and the run is unchanged', async () => {
    const w = await world();
    const d = await drive(w, async () => ({ engineStop: 'close', status: 'completed', code: 'whole_list' }));
    expect(d.stoppedBy).toBe('refusal:CODE_NOT_ALLOWED');
    expect(w.run().status).toBe('running');
  });
});

describe('fenced: a drive that LOST its lease cannot stop (or not-attempt) the run', () => {
  it('lease lapsed during the read -> the pause is refused LEASE_FENCED; the run and its reservation are untouched', async () => {
    const w = await world();
    const d = await drive(w, async () => { w.advance(10 * 60 * 1000); return { engineStop: 'pause', status: 'paused_engine_unavailable', code: 'engine_offline', pageDisposition: 'not_attempted' }; });
    expect(d).toMatchObject({ stoppedBy: 'refusal:LEASE_FENCED', released: false, engineStop: { applied: false, pageDisposition: null } });
    expect(w.run()).toMatchObject({ status: 'running', pending_page_index: 0 });
  });
});

describe('the Playwright reader over a JSDOM page: auth_expired from the reader pauses the run', () => {
  it('a checkpoint page (the reader answers auth_expired) -> pause auth_expired/checkpoint', async () => {
    const w = await world();
    const url = new URL(pageUrlFor(LIST, 0)!.pageUrl).href;
    let win: { eval: (s: string) => unknown } | null = null;
    const page: ReaderPage = {
      goto: async () => { win = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://www.linkedin.com/checkpoint/challenge/abc', runScripts: 'outside-only' }).window as never; },
      url: () => 'https://www.linkedin.com/checkpoint/challenge/abc',
      evaluate: async (expr: string) => win!.eval(expr),
    };
    const reader = createSalesNavPlaywrightReader({ target: secureTargetDouble(page), actingMemberUrn: URN, urlKind: 'lead_list' });
    if (reader.ok === false) throw new Error(reader.code);
    const d = await drive(w, reader.readPage);
    expect(url).toContain('/sales/');
    // THE reader (lib/salesnav, LOGIN_PATHS) answers auth_expired on a /checkpoint page -> the extension's pause
    expect(d).toMatchObject({ stoppedBy: 'pause:auth_expired', engineStop: { code: 'checkpoint', applied: true } });
    expect(w.run()).toMatchObject({ status: 'auth_expired', status_code: 'checkpoint' });
    expect(w.ingest).not.toHaveBeenCalled();
  });
});
