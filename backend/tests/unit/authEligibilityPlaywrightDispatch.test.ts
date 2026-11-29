/**
 * Round 4 (Agent A) - the Playwright engine may not start a provider operation without POSITIVE evidence of provider
 * authentication AND of the run's bound account (owner rule; providerAuthEvidence.evaluatePlaywrightProviderEvidence).
 *
 * The evidence is the member E's identity probe OBSERVED on the neutral page for this drive's restored session
 * (ReaderSession.observedMemberId; E answers ok only on a server-bytes match - pinned in
 * authEligibilityPlaywrightIdentityPin.test.ts). The dispatcher checks it AFTER the claim and BEFORE the first
 * reservation: absent / unparseable / another account -> pause auth_expired/logged_out, pageDisposition not_attempted
 * (A-Q3), the page reader is never called, nothing is reserved, the session is closed, the run is resumable.
 *
 * Failing control on 69eefa570 (this file copied there): the base dispatcher hands any observed member to the loop
 * unchecked - an absent / other member reaches decideNextPage, which CLOSES the run refused/member_mismatch (terminal;
 * the 'auth_expired' expectations fail), and the drive's preparation is not 'reader_provider_*'.
 * Synthetic fixtures only: no browser, no LinkedIn, no Production.
 */
import { createSalesNavDispatcher, type DriveReport } from '../../services/workerDispatch/salesNavDispatchLoop';
import type { EntitlementPort, ReaderSessionPort } from '../../services/workerDispatch/salesNavDispatchPorts';
import { workerIdentity } from '../../services/workerDispatch/workerIdentity';
import type { EngineReadPage } from '../../services/salesNav/loop';
import { selectRunEngine } from '../../services/salesNav/runLease';
import { bindSalesNavMember, resumeSalesNavRun, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

const ORG = 'org-auth-pw';
const LIST = 'https://www.linkedin.com/sales/lists/people/9092';
const M1 = 'ACoAAAauthPwMember01';
const M2 = 'ACoAAAauthPwMember02';
const urn = (m: string) => `urn:li:fsd_profile:${m}`;

async function world() {
  const db = fakeDb();
  let now = new Date('2026-11-29T12:00:00Z');
  const clock = () => now;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  const ingest = jest.fn(async ({ records }: any) => ({ outcomes: records.map(() => ({ ok: true, prospectOutcome: 'created' })) }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
  const loopDeps = { store, gate: OPEN_GATE, governance: OPEN_GATE, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock };
  const c = { organizationId: ORG, initiatedBy: 'user-auth-pw' };
  await bindSalesNavMember(c, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(c, { transport: 'extension', url: LIST, queued: true }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  const sel = await selectRunEngine(c, r.runId, { engine: 'rpa', reason: 'playwright_eligible', detail: null }, store);
  if (sel.outcome !== 'selected') throw new Error(sel.outcome);
  for (const x of db.t.salesnav_extraction_runs) { x.pending_page_index ??= null; x.pending_granted ??= null; x.uncertain_page_index ??= null; }
  now = new Date(now.getTime() + 1000);
  const row = () => db.t.salesnav_extraction_runs.find((x) => x.id === r.runId)!;
  return { db, store, quota, ingest, loopDeps, ctx: c, runId: r.runId, row, clock };
}
type W = Awaited<ReturnType<typeof world>>;

const allow: EntitlementPort = async () => ({ decision: 'allowed' });
const eligible = { forMember: async () => ({ eligible: true as const, sessionRef: 'rpa_sessions:linkedin:x' }) };

/** A reader session double: the opened session reports `observed` as the member E's identity probe saw. */
function reader(observed: (memberId: string) => unknown) {
  const readPage = jest.fn<ReturnType<EngineReadPage>, Parameters<EngineReadPage>>(async (cmd) => ({
    finalUrl: cmd.pageUrl, outcome: 'ok', hasNextPage: false, listTotal: 1,
    leads: [{ lead_key: 'ACwAAAauthPwLead000000000001', full_name: 'Lead' }], readerVersion: 'snr-1',
  }));
  const port: ReaderSessionPort & { closed: number } = {
    closed: 0,
    ready: async () => true,
    open: async (i) => ({ ok: true as const, session: { readPage, observedMemberId: observed(i.memberId) as string, readerVersion: 'snr-1', close: async () => { port.closed += 1; } } }),
  };
  return { port, readPage };
}

async function drive(w: W, port: ReaderSessionPort) {
  const reports: DriveReport[] = [];
  const d = createSalesNavDispatcher({
    identity: workerIdentity({ workerId: 'worker-auth', bootNonce: 'bootauthpw1' })!,
    table: w.db.table, loopDeps: w.loopDeps, now: w.clock,
    governance: async () => ({ decision: 'open' }), entitlement: allow, sessions: eligible, readerSession: port,
    paceMs: 0, readDeadlineMs: 5_000, report: (r) => reports.push(r), log: () => {},
  } as never);
  expect(await d.tick()).toMatchObject({ candidates: 1, started: 1 });
  await d.idle();
  return reports[0];
}

describe('CONTROL: E\'s identity matches the bound member -> the drive reads', () => {
  it('observed = the run\'s member (as a URN) -> the page is reserved, read and completed', async () => {
    const w = await world();
    const { port, readPage } = reader((m) => urn(m));
    const rep = await drive(w, port);
    expect(readPage).toHaveBeenCalledTimes(1);
    expect(w.row()).toMatchObject({ status: 'completed', pages_read: 1 });
    expect(rep.preparation).toBeNull();
    expect(port.closed).toBe(1);
  });
});

describe('an unauthenticated Playwright engine cannot start a provider operation', () => {
  it.each([
    ['no observed member', () => undefined, 'reader_provider_identity_absent'],
    ['an empty observed member', () => '', 'reader_provider_identity_absent'],
    ['an unparseable observed member', () => 'urn:li:fsd_profile:not a member', 'reader_provider_identity_absent'],
  ])('%s -> auth_expired/logged_out, not attempted; the reader is never called; nothing reserved', async (_n, observed, prep) => {
    const w = await world();
    const { port, readPage } = reader(observed);
    const rep = await drive(w, port);
    expect(readPage).not.toHaveBeenCalled();
    expect(w.quota).not.toHaveBeenCalled();
    expect(rep.preparation).toBe(prep);
    expect(rep.engineStop).toMatchObject({ kind: 'pause', status: 'auth_expired', code: 'logged_out', applied: true });
    expect(w.row()).toMatchObject({ status: 'auth_expired', status_code: 'logged_out', pending_page_index: null, uncertain_page_index: null, pages_read: 0 });
    expect(port.closed).toBe(1);
    // resumable after the customer signs in again
    expect(await resumeSalesNavRun(w.ctx, { runId: w.runId }, w.store)).toEqual({ resumed: true, nextPageIndex: 0 });
  });
});

describe('account mismatch prevents execution (a session is never used for a different provider account)', () => {
  it('E observed ANOTHER member -> auth_expired/logged_out before any reservation; never driven on', async () => {
    const w = await world();
    const { port, readPage } = reader(() => urn(M2));
    const rep = await drive(w, port);
    expect(readPage).not.toHaveBeenCalled();
    expect(w.quota).not.toHaveBeenCalled();
    expect(rep.preparation).toBe('reader_provider_account_mismatch');
    expect(w.row()).toMatchObject({ status: 'auth_expired', status_code: 'logged_out', pending_page_index: null });
    expect(port.closed).toBe(1);
  });
});
