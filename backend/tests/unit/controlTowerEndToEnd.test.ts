/**
 * Agent E task 8 - THE consolidated synthetic end-to-end suite of the Runtime Control Tower (Sales Navigator).
 *
 * Every scenario runs the REAL path: POST /api/salesnav/extractions (controlTowerRoutes.submitExtractionHandler) ->
 * engine selection (submitSalesNavExtraction, interactive policy, the REAL extension presence over the heartbeat the
 * REAL Sales Navigator routes write) -> run creation (store) -> the run lease (runLease + the 20270315000020 double) ->
 * the page loop (extension: leaseHandler / nextHandler / pagesHandler; Playwright: driveRunUnderLease + THE reader
 * evaluated in a JSDOM page) -> PI ingest (the ingest call is recorded).
 *
 * STUBBED OPEN ONLY INSIDE THIS FILE: the legal switch (legalCleared: () => true), the tenant gate, the TPIG step and
 * RPA login (rpaLoginDisabled: false), plus a Playwright session port and a worker port. The production behaviour with
 * the REAL legal switch (env unset) and the REAL TPIG step (mode unset = off) is proven in "governance" below.
 * Nothing contacts a network; nothing reads .env; SALESNAV_*_LEGAL_CLEARED / TPIG_ENFORCEMENT_MODE are only DELETED.
 * Every scenario is paired with a control.
 */
import { JSDOM } from 'jsdom';
import { submitExtractionHandler, extractionStatusHandler } from '../../apiHandlers/salesNav/controlTowerRoutes';
import { leaseHandler, nextHandler, openRunHandler, pagesHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { extensionSessionsPresence, type EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { tpigSalesNavGovernance } from '../../services/automationControlPlane/governanceTpig';
import { decideNextPage, driveRunUnderLease, type EngineReadPage } from '../../services/salesNav/loop';
import { claimRunLease, handoffRunLease, instanceLeaseOwner, workerLeaseOwner } from '../../services/salesNav/runLease';
import { pageUrlFor } from '../../services/salesNav/contract';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { createSalesNavPlaywrightReader, type ReaderPage } from '../../services/rpaWorker/salesNavPlaywrightReader';
import { secureTargetDouble } from '../helpers/secureBrowserDouble';
import { loadSalesNavReaderScript } from '../../services/rpaWorker/salesNavReaderScript';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { rowsTable } from '../helpers/controlTowerDoubles';

const ORG = 'org-e2e';
const ORG_B = 'org-e2e-b';
const USER = 'user-e2e';
const USER_OTHER = 'user-e2e-other';
const M1 = 'ACoAAAe2eMember00001';
const M2 = 'ACoAAAe2eMember00002';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/8080';
const ctx = { organizationId: ORG, initiatedBy: USER };
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n-e2e', product: 'salesnav' };
const WORKER = workerLeaseOwner('worker-e2e', 'boot0001')!;
const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
const OPEN_GOV = (async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g) as never;

// -- synthetic Sales Navigator pages (the reader's own fixture markup; bytes from this file, never from LinkedIn) -----
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
const leadRow = (id: string, name: string) =>
  `<tr data-x--people-list--row data-x--lead--urn="urn:li:fs_salesProfile:(${id},NAME_SEARCH,tok)"><td><span data-anonymize="person-name">${name}</span><span data-anonymize="title">Head of Data</span><span data-anonymize="company-name">Synthetic Co</span></td></tr>`;
const leadId = (p: number, i: number) => `ACwAAA${p}${i}e2eleadkey0000000000000`;
function fixturePage(pageIndex: number, pages: number, member = URN): string {
  const rows = [0, 1].map((i) => leadRow(leadId(pageIndex, i), `Lead ${pageIndex}-${i}`)).join('');
  const next = pageIndex + 1 < pages ? '<button data-x--pagination-next>Next</button>' : '';
  return `<!doctype html><html><body>${meCode(member)}<h1 data-x--list-name>Synthetic list</h1>`
    + `<table><tbody>${rows}</tbody></table><nav data-x--pagination><button aria-current="true">${pageIndex + 1}</button>${next}</nav></body></html>`;
}
function fixtures(pages: number, member = URN): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < pages; i += 1) m.set(new URL(pageUrlFor(LIST, i)!.pageUrl).href, fixturePage(i, pages, member));
  return m;
}
function jsdomPage(pages: Map<string, string>): ReaderPage & { visited: string[] } {
  let win: { eval: (s: string) => unknown } | null = null;
  let current = 'about:blank';
  const visited: string[] = [];
  return {
    visited,
    async goto(url: string) {
      const href = new URL(url).href;
      visited.push(href);
      const html = pages.get(href);
      if (!html) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
      win = new JSDOM(html, { url: href, runScripts: 'outside-only' }).window as unknown as { eval: (s: string) => unknown };
      current = href;
    },
    url: () => current,
    // Playwright returns evaluate() results SERIALISED BY VALUE into Node's realm (plain objects); a raw JSDOM value
    // carries the window's own Object.prototype, which the shared envelope rule (E-Q2) rightly refuses as not plain
    async evaluate(expr: string) { if (!win) throw new Error('no page'); const v = await win.eval(expr); return v === undefined ? v : JSON.parse(JSON.stringify(v)); },
  };
}

// -- the world ------------------------------------------------------------------------------------------------------
interface WorldOpts { playwrightSession?: boolean; worker?: boolean; bindOtherUser?: string }
async function world(opts: WorldOpts = {}) {
  const db = fakeDb();
  let offset = 0;
  const base = Date.parse('2026-11-28T12:00:00Z');      // one fixed clock for every world (route-neutral PI compare)
  const clock = () => new Date(base + offset);
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const ext = rowsTable([]);
  const table = (n: string) => (n === 'extension_sessions' ? ext.table(n) : db.table(n));
  const store = { table, rpc: rpc as never, now: clock };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  if (opts.bindOtherUser) await bindSalesNavMember({ organizationId: ORG, initiatedBy: opts.bindOtherUser }, 'extension', M2, { table: db.table });
  const ingest = jest.fn(async ({ records }: any) => ({
    organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
    outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })),
  }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const sessionsSeen: Array<{ organizationId: string; memberId: string; userId?: string | null }> = [];
  const engine = (over: Partial<EngineSelectionDeps> = {}): EngineSelectionDeps => ({
    gate: OPEN_GATE, governance: OPEN_GOV, store, rpaLoginDisabled: false,
    // phase 3: C's entitlement stubbed ALLOWED (unit only)
    entitlement: { decide: async () => ({ decision: 'allowed' as const }) },
    presence: extensionSessionsPresence(table, clock),
    worker: { available: async () => opts.worker !== false },
    sessions: { forMember: async (i) => { sessionsSeen.push(i); return i.organizationId === ORG && i.memberId === M1 && opts.playwrightSession ? { eligible: true, sessionRef: `rpa_sessions:linkedin:${M1}` } : { eligible: false, reason: 'no_session' }; } },
    ...over,
  });
  const extDeps = (over: Partial<SalesNavExtensionDeps> = {}): SalesNavExtensionDeps => ({
    auth: async () => ({ session: SESSION }), gate: OPEN_GATE, governance: OPEN_GOV, legalCleared: () => true, store, screen: screen as never,
    ingest: ingest as never, secretFor: () => 'test-only-secret', now: clock, ...over,
  });
  const loopDeps = (over: Record<string, unknown> = {}) => ({ store, gate: OPEN_GATE, governance: OPEN_GOV, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock, ...over });
  const events: unknown[] = [];
  return {
    db, ext, store, quota, ingest, engine, extDeps, loopDeps, events, sessionsSeen, clock,
    advance: (s: number) => { offset += s * 1000; },
    runs: () => db.t.salesnav_extraction_runs,
    run: (id: string) => db.t.salesnav_extraction_runs.find((r) => r.id === id)!,
  };
}
type W = Awaited<ReturnType<typeof world>>;

function call(body: unknown, query: Record<string, string> = {}, method = 'POST') {
  const res: any = { _status: 0, _json: undefined };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method, query, body, headers: {} } as any, res };
}
const flush = () => new Promise((r) => setImmediate(r));

/** The extension is ONLINE: any signed Sales Navigator call of the salesnav package records its heartbeat. */
async function extensionOnline(w: W, session = SESSION) {
  const c = call({});
  await openRunHandler(c.req, c.res, w.extDeps({ auth: async () => ({ session }) }));
  await flush();
}
/** The customer presses Extract (THE route; legal switch stubbed open in the test only). */
async function submit(w: W, over: { engine?: Partial<EngineSelectionDeps>; legal?: boolean; companyId?: string; userId?: string } = {}) {
  const c = call({ url: LIST }, { companyId: over.companyId ?? ORG });
  await submitExtractionHandler(c.req, c.res, {
    requireTenant: (async () => ({ userId: over.userId ?? USER })) as never,
    ...(over.legal === false ? {} : { legalCleared: () => true }),
    engine: w.engine(over.engine), emit: async (e) => { w.events.push(e); },
  });
  return { status: c.res._status as number, body: c.res._json as any };
}
/** The extension's tick loop, in the shape li15Worker.js drives it (claim; next; read with THE reader; pages). */
async function driveAsExtension(w: W, runId: string, pages: Map<string, string>, instance = 'inst-e2e-000001', member = URN) {
  const deps = w.extDeps();
  const l = call({ action: 'claim', leaseInstance: instance }, { id: runId });
  await leaseHandler(l.req, l.res, deps);
  if (l.res._status !== 200) return { claim: l.res._json, submitted: 0 };
  const gen = l.res._json.leaseGeneration;
  const script = loadSalesNavReaderScript()!;
  let submitted = 0;
  let last: any = null;
  for (let i = 0; i < 10; i += 1) {
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: member, leaseGeneration: gen, leaseInstance: instance }, { id: runId });
    await nextHandler(n.req, n.res, deps);
    last = n.res._json;
    if (last?.command !== 'read') break;
    const env = last.envelope;
    const href = new URL(env.page_url).href;
    const win = new JSDOM(pages.get(href)!, { url: href, runScripts: 'outside-only' }).window as unknown as { eval: (s: string) => unknown };
    win.eval(script);
    const r = JSON.parse(JSON.stringify(win.eval(`omnivyraSalesNavReader.readSalesNavPage(document, location.href, ${JSON.stringify({
      page_url: env.page_url, page_index: env.page_index, url_kind: 'lead_list', max_leads: env.max_leads, position: env.position, acting_member_urn: member,
    })})`)));
    const p = call({
      pageIndex: env.page_index, finalUrl: href, outcome: 'ok', hasNextPage: typeof r.has_next_page === 'boolean' ? r.has_next_page : null,
      listTotal: Number.isSafeInteger(r.list_total) ? r.list_total : null, leads: r.leads, reader_version: r.reader_version,
      attestedMemberId: member, leaseGeneration: gen, leaseInstance: instance,
    }, { id: runId });
    await pagesHandler(p.req, p.res, deps);
    last = p.res._json;
    if (p.res._status !== 200) break;
    submitted += 1;
  }
  return { claim: l.res._json, submitted, last };
}
async function driveAsPlaywright(w: W, runId: string, pages: Map<string, string>, extra: Record<string, unknown> = {}, loop: Record<string, unknown> = {}) {
  const page = jsdomPage(pages);
  const reader = createSalesNavPlaywrightReader({ target: secureTargetDouble(page), actingMemberUrn: URN, urlKind: 'lead_list' });
  if (reader.ok === false) throw new Error(reader.code);
  const d = await driveRunUnderLease(ctx, runId, { engine: 'rpa', owner: WORKER, attestedMemberId: URN, readPage: reader.readPage, readerVersion: 'snr-1', ...extra }, w.loopDeps(loop));
  return { d, page };
}
/** What PI was asked to ingest, route-neutral (the route is the one field that legitimately differs). */
const ingested = (w: W) => w.ingest.mock.calls.map(([a]: any) => ({
  organizationId: a.organizationId, source: a.source,
  records: a.records.map((r: Record<string, unknown>) => JSON.parse(JSON.stringify(r).replace(/"(rpa|extension)"/g, '"<route>"'))),
}));

const ENV = ['SALESNAV_EXTENSION_LEGAL_CLEARED', 'SALESNAV_RPA_LEGAL_CLEARED', 'TPIG_ENFORCEMENT_MODE'];
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of ENV) { savedEnv[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

// ===================================================================================================================
describe('1. automatic engine selection', () => {
  it('extension PREFERRED when eligible (even with Playwright also eligible): selected, driven, ingested', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const s = await submit(w);
    expect(s.status).toBe(201);
    expect(s.body.execution).toMatchObject({ state: 'running', engine: 'extension' });
    expect(w.run(s.body.runId)).toMatchObject({ status: 'running', active_route: 'extension', engine_selection_reason: 'extension_eligible' });
    const e = await driveAsExtension(w, s.body.runId, fixtures(2));
    expect(e.submitted).toBe(2);
    expect(w.run(s.body.runId).status).toBe('completed');
    expect(w.ingest).toHaveBeenCalledTimes(2);
    expect(w.sessionsSeen).toEqual([]);                          // Playwright was not even consulted
  });
  it('Playwright when the extension is unavailable BEFORE execution (no heartbeat): selected, driven, ingested', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w);
    expect(s.body.execution).toMatchObject({ state: 'running', engine: 'cloud_browser' });
    expect(w.run(s.body.runId)).toMatchObject({ active_route: 'rpa', engine_selection_reason: 'playwright_eligible' });
    const { d } = await driveAsPlaywright(w, s.body.runId, fixtures(2));
    expect(d).toMatchObject({ stoppedBy: 'stop:completed', pagesSubmitted: 2, released: true });
    expect(w.sessionsSeen).toEqual([{ organizationId: ORG, memberId: M1, userId: USER }]);   // P0-5: the run's user
  });
  it('a STALE heartbeat (older than the 600 s window) is not "available": Playwright instead', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    w.advance(601);
    expect((await submit(w)).body.execution.engine).toBe('cloud_browser');
  });
  it('NEITHER: customer intervention; the run stays queued and no engine can claim or read it', async () => {
    const w = await world({ playwrightSession: false });
    const s = await submit(w);
    expect(s.status).toBe(202);
    expect(s.body.execution).toMatchObject({ state: 'needs_action', engine: null });
    expect(s.body.execution.actions.map((a: any) => a.code)).toContain('pair_extension');
    const run = w.run(s.body.runId);
    expect(run).toMatchObject({ status: 'queued', engine_selection_reason: 'customer_intervention_required', lease_owner: null });
    const { d, page } = await driveAsPlaywright(w, s.body.runId, fixtures(1));
    expect(d.stoppedBy).toBe('lease:run_not_running');
    expect(page.visited).toEqual([]);
    expect((await driveAsExtension(w, s.body.runId, fixtures(1))).claim).toMatchObject({ outcome: 'run_not_running' });
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('control for NEITHER: the extension comes online and "Check again" (the same list) selects it on the SAME run', async () => {
    const w = await world({ playwrightSession: false });
    const first = await submit(w);
    await extensionOnline(w);
    const again = await submit(w);
    expect(again.body).toMatchObject({ runId: first.body.runId, idempotent: true, execution: { engine: 'extension' } });
    expect(w.runs()).toHaveLength(1);
  });
});

// ===================================================================================================================
describe('2. both engines: mutually exclusive, never switched while an outcome is uncertain', () => {
  it('an extension-held run: the Playwright drive is refused engine_not_selected and navigates NOTHING', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const s = await submit(w);
    const l = call({ action: 'claim', leaseInstance: 'inst-e2e-000001' }, { id: s.body.runId });
    await leaseHandler(l.req, l.res, w.extDeps());
    expect(l.res._json.outcome).toBe('claimed');
    const { d, page } = await driveAsPlaywright(w, s.body.runId, fixtures(1));
    expect(d.stoppedBy).toBe('lease:engine_not_selected');
    expect(page.visited).toEqual([]);
  });
  it('a Playwright-held run: the extension claim is refused engine_not_selected', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w);
    expect((await claimRunLease(ctx, s.body.runId, { engine: 'rpa', owner: instanceLeaseOwner(WORKER, 'drive0001')! }, w.store)).outcome).toBe('claimed');
    expect((await driveAsExtension(w, s.body.runId, fixtures(1))).claim).toMatchObject({ outcome: 'engine_not_selected' });
  });
  it('a page RESERVED by the extension: no handoff to Playwright; a lapse then closes the run unknown/response_lost - never re-read', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const s = await submit(w);
    const l = call({ action: 'claim', leaseInstance: 'inst-e2e-000001' }, { id: s.body.runId });
    await leaseHandler(l.req, l.res, w.extDeps());
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: l.res._json.leaseGeneration, leaseInstance: 'inst-e2e-000001' }, { id: s.body.runId });
    await nextHandler(n.req, n.res, w.extDeps());
    expect(n.res._json.command).toBe('read');                    // page 0 reserved; the extension "dies" here
    const run = w.run(s.body.runId);
    expect((await handoffRunLease(ctx, s.body.runId, { expectedGeneration: Number(run.lease_generation), fromOwner: run.lease_owner, toEngine: 'rpa', toOwner: null }, w.store)).outcome).not.toBe('handed_off');
    w.advance(200);                                               // the 110 s lease lapses with the page reserved
    const restarted = await driveAsExtension(w, s.body.runId, fixtures(1), 'inst-e2e-restart1');
    expect(restarted.claim).toMatchObject({ outcome: 'reconciliation_required' });
    expect(w.run(s.body.runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('control: a lapse with NO page reserved hands off cleanly to Playwright, which continues from the server position', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const s = await submit(w);
    const pages = fixtures(2);
    // the extension reads page 0, then stops (no reservation outstanding) and goes away
    const l = call({ action: 'claim', leaseInstance: 'inst-e2e-000001' }, { id: s.body.runId });
    await leaseHandler(l.req, l.res, w.extDeps());
    const gen = l.res._json.leaseGeneration;
    const deps = w.extDeps();
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: 'inst-e2e-000001' }, { id: s.body.runId });
    await nextHandler(n.req, n.res, deps);
    const env = n.res._json.envelope;
    const script = loadSalesNavReaderScript()!;
    const win = new JSDOM(pages.get(new URL(env.page_url).href)!, { url: env.page_url, runScripts: 'outside-only' }).window as unknown as { eval: (s: string) => unknown };
    win.eval(script);
    const r = JSON.parse(JSON.stringify(win.eval(`omnivyraSalesNavReader.readSalesNavPage(document, location.href, ${JSON.stringify({ page_url: env.page_url, page_index: 0, url_kind: 'lead_list', max_leads: env.max_leads, position: env.position, acting_member_urn: URN })})`)));
    const p = call({ pageIndex: 0, finalUrl: env.page_url, outcome: 'ok', hasNextPage: r.has_next_page, listTotal: null, leads: r.leads, reader_version: r.reader_version, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: 'inst-e2e-000001' }, { id: s.body.runId });
    await pagesHandler(p.req, p.res, deps);
    expect(p.res._status).toBe(200);
    w.advance(200);
    const run = w.run(s.body.runId);
    expect((await handoffRunLease(ctx, s.body.runId, { expectedGeneration: Number(run.lease_generation), fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store)).outcome).toBe('handed_off');
    const { d, page } = await driveAsPlaywright(w, s.body.runId, pages);
    expect(d).toMatchObject({ stoppedBy: 'stop:completed', pagesSubmitted: 1 });
    expect(page.visited).toEqual([new URL(pageUrlFor(LIST, 1)!.pageUrl).href]);   // page 0 is never read twice
  });
});

// ===================================================================================================================
describe('3. account identity: a mismatch refuses', () => {
  it('the only live extension belongs to ANOTHER user (bound to another member): not the extension (P0-5 session_user_mismatch)', async () => {
    const w = await world({ playwrightSession: false, bindOtherUser: USER_OTHER });
    await extensionOnline(w, { ...SESSION, userId: USER_OTHER });
    const s = await submit(w);
    expect(s.body.execution.state).toBe('needs_action');
    // P0-5: another user's session is never a candidate, so its member is not even consulted
    expect(w.run(s.body.runId).engine_selection_detail).toContain('extension:session_user_mismatch');
  });
  it('the extension attests ANOTHER member on /next: the run is refused member_mismatch and nothing is read', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const e = await driveAsExtension(w, s.body.runId, fixtures(1), 'inst-e2e-000001', `urn:li:fsd_profile:${M2}`);
    expect(e.last).toMatchObject({ command: 'stop', status: 'refused', code: 'member_mismatch' });
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('Playwright: the page is logged in as ANOTHER member -> close refused/member_mismatch, nothing ingested', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w);
    const { d } = await driveAsPlaywright(w, s.body.runId, fixtures(2, `urn:li:fsd_profile:${M2}`));
    expect(d.stoppedBy).toBe('close:refused');
    expect(w.run(s.body.runId)).toMatchObject({ status: 'refused', status_code: 'member_mismatch' });
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('control: the right member on both engines ingests (see 1.)', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w);
    expect((await driveAsPlaywright(w, s.body.runId, fixtures(1))).d.stoppedBy).toBe('stop:completed');
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });
});

// ===================================================================================================================
describe('4. safe fallback: chosen once, never re-routed under a running run', () => {
  it('the extension started the run and went away: a resubmit returns the SAME run on the SAME engine (no Playwright)', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const s = await submit(w);
    w.advance(700);                                               // heartbeat gone
    const again = await submit(w);
    expect(again.body).toMatchObject({ runId: s.body.runId, idempotent: true, execution: { engine: 'extension' } });
    expect(w.run(s.body.runId).active_route).toBe('extension');
    expect(w.sessionsSeen).toEqual([]);
  });
});

// ===================================================================================================================
describe('5. worker and extension interruption', () => {
  it('worker restart with a page reserved: the new drive is refused while the old lease lives, then the lapse closes unknown - never re-read', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w);
    const old = instanceLeaseOwner(WORKER, 'crashed01')!;
    const c = await claimRunLease(ctx, s.body.runId, { engine: 'rpa', owner: old }, w.store);
    const reserved = await decideNextPage(ctx, s.body.runId, { route: 'rpa', attestedMemberId: URN, lease: { owner: old, generation: c.generation } }, w.loopDeps());
    expect(reserved.kind).toBe('read');                           // ... and the worker process dies
    const live = await driveAsPlaywright(w, s.body.runId, fixtures(1));
    expect(live.d.stoppedBy).toBe('lease:held_by_other');
    expect(live.page.visited).toEqual([]);
    w.advance(200);
    const after = await driveAsPlaywright(w, s.body.runId, fixtures(1));
    expect(after.d.stoppedBy).toBe('lease:reconciliation_required');
    expect(after.page.visited).toEqual([]);
    expect(w.run(s.body.runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost' });
  });
  it('control: worker restart with NO page reserved: after the lapse the new drive claims and completes', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w);
    await claimRunLease(ctx, s.body.runId, { engine: 'rpa', owner: instanceLeaseOwner(WORKER, 'crashed02')! }, w.store);
    w.advance(200);
    expect((await driveAsPlaywright(w, s.body.runId, fixtures(1))).d.stoppedBy).toBe('stop:completed');
  });
  it('the worker\'s own engine stops before opening the page: paused (resumable), no uncertain page', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w);
    const { d, page } = await driveAsPlaywright(w, s.body.runId, fixtures(1), { engineAvailable: () => false });
    expect(d.stoppedBy).toBe('pause:paused_engine_unavailable');
    expect(page.visited).toEqual([]);
    expect(w.run(s.body.runId)).toMatchObject({ status: 'paused_engine_unavailable', uncertain_page_index: null });
    const g = call({}, { companyId: ORG, id: s.body.runId }, 'GET');
    await extractionStatusHandler(g.req, g.res, { requireTenant: (async () => ({ userId: USER })) as never, store: w.store, now: w.clock });
    expect(g.res._json.execution.actions.map((a: any) => a.code)).toEqual(['resume_run']);
  });
});

// ===================================================================================================================
describe('6. tenant isolation', () => {
  it('a user of ANOTHER company (no binding there) is refused; the list is not created there', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w, { companyId: ORG_B, userId: USER });
    expect(s.body.error).toBe('MEMBER_UNRESOLVED');
    expect(w.runs()).toHaveLength(0);
  });
  it('the SAME user\'s salesnav heartbeat in ANOTHER company does not make this company choose the extension', async () => {
    const w = await world({ playwrightSession: false });
    await extensionOnline(w, { ...SESSION, orgId: ORG_B });
    expect(w.ext.rows).toEqual([expect.objectContaining({ org_id: ORG_B, product: 'salesnav' })]);
    const s = await submit(w);
    expect(s.body.execution.state).toBe('needs_action');
  });
  it('a run is not visible to another company (404), control: visible to its own', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w);
    const other = call({}, { companyId: ORG_B, id: s.body.runId }, 'GET');
    await extractionStatusHandler(other.req, other.res, { requireTenant: (async () => ({ userId: USER })) as never, store: w.store });
    expect(other.res._status).toBe(404);
    const own = call({}, { companyId: ORG, id: s.body.runId }, 'GET');
    await extractionStatusHandler(own.req, own.res, { requireTenant: (async () => ({ userId: USER })) as never, store: w.store });
    expect(own.res._status).toBe(200);
  });
  it('a linkedin_engagement heartbeat of the bound user is never counted as the Sales Navigator package', async () => {
    const w = await world({ playwrightSession: false });
    await extensionOnline(w, { ...SESSION, product: 'linkedin_engagement' });
    const s = await submit(w);
    expect(w.run(s.body.runId).engine_selection_detail).toContain('extension:product_not_salesnav');
  });
});

// ===================================================================================================================
describe('7. common PI ingestion: both engines make IDENTICAL ingest calls for the same pages', () => {
  it('extension vs Playwright, same list, same pages -> the same PI records (route-neutral)', async () => {
    const pages = fixtures(3);
    const ew = await world({ playwrightSession: true });
    await extensionOnline(ew);
    const es = await submit(ew);
    expect((await driveAsExtension(ew, es.body.runId, pages)).submitted).toBe(3);
    const pw = await world({ playwrightSession: true });
    const ps = await submit(pw);
    expect((await driveAsPlaywright(pw, ps.body.runId, pages)).d.pagesSubmitted).toBe(3);
    expect(ingested(pw)).toEqual(ingested(ew));
    expect(ingested(pw)).toHaveLength(3);
    expect(ingested(pw)[0].records).toHaveLength(2);
  });
});

// ===================================================================================================================
describe('8. governance enforced on both paths (the PRODUCTION behaviour with the REAL switches)', () => {
  it('legal switch OFF (REAL env read, unset): 403 legal stop BEFORE any run, event or presence read', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const readsBefore = w.ext.calls.length;
    const s = await submit(w, { legal: false });
    expect(s.status).toBe(403);
    expect(s.body).toMatchObject({ reason: 'legal_not_cleared' });
    expect(w.runs()).toHaveLength(0);
    expect(w.events).toEqual([]);
    expect(w.ext.calls.length).toBe(readsBefore);
  });
  it('legal switch OFF at EXECUTION time (REAL read): neither engine ingests a page', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const s = await submit(w);                                    // selected while open (test stub) ...
    const e = await (async () => {                                // ... the switch is closed before the extension runs
      const deps = w.extDeps({ legalCleared: undefined });
      const l = call({ action: 'claim', leaseInstance: 'inst-e2e-000001' }, { id: s.body.runId });
      await leaseHandler(l.req, l.res, deps);
      return l.res;
    })();
    expect(e._status).toBe(403);
    const p2 = await world({ playwrightSession: true });
    const ps = await submit(p2);
    const { d } = await driveAsPlaywright(p2, ps.body.runId, fixtures(1), {}, { legalCleared: undefined });
    expect(d.stoppedBy).toBe('refusal:GATE_CLOSED');
    expect(p2.ingest).not.toHaveBeenCalled();
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('TPIG OFF (the REAL TPIG step, mode unset): refused for BOTH engines before any run', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const s = await submit(w, { engine: { governance: tpigSalesNavGovernance() } });
    expect(s.status).toBe(403);
    expect(s.body).toMatchObject({ error: 'GATE_CLOSED', reason: 'agreement_missing' });
    expect(w.runs()).toHaveLength(0);
  });
  it('TPIG UNREADABLE: refused 503 (never "allowed"), no run', async () => {
    const w = await world({ playwrightSession: true });
    const s = await submit(w, { engine: { governance: tpigSalesNavGovernance({ assert: async () => { throw new Error('ledger down'); } }) } });
    expect(s.status).toBe(503);
    expect(s.body).toMatchObject({ error: 'GATE_CLOSED', reason: 'unreadable' });
    expect(w.runs()).toHaveLength(0);
  });
  it('control: TPIG observe with an ACCEPTED decision opens the same submission', async () => {
    const w = await world({ playwrightSession: true });
    await extensionOnline(w);
    const gov = tpigSalesNavGovernance({ assert: (async (req: any) => ({ mode: 'observe', decision: { providerKey: req.providerKey, allowed: true, state: 'accepted' } })) as never });
    const s = await submit(w, { engine: { governance: gov } });
    expect(s.body.execution).toMatchObject({ state: 'running', engine: 'extension' });
  });
});
