/**
 * Workstream B task 5 - SYNTHETIC independent browser execution of the Sales Navigator read by the Playwright engine:
 * the in-process driver (salesNav/loop.ts driveRunUnderLease) under THE run lease, reading each commanded page with
 * the Playwright reader (rpaWorker/salesNavPlaywrightReader.ts = THE ONE reader lib/salesnav/salesNavPageReader.js
 * evaluated in the page), into the SAME ingest call the extension route produces for the same pages.
 *
 * NO real site is contacted. The pages are static HTML fixtures served BY THIS TEST:
 *   - real Chromium (only when it is already installed locally; nothing is installed): every request of the context
 *     goes through context.route('**' + '/*'): a fixture URL is FULFILLED from memory (status 200, never a 3xx - a
 *     fulfilled redirect would escape interception), anything else is ABORTED and recorded; nothing is ever
 *     continued to the network. Belt and braces: the browser is launched through browserLauncher with a dead proxy
 *     (127.0.0.1:9) and a host-resolver rule that resolves NO name, and service workers are blocked. The red control
 *     proves an unfixtured request is aborted.
 *     The reader only accepts https://www.linkedin.com/sales/... URLs (contract 4.1), so the FIXTURE URLS carry that
 *     shape; the bytes come from this file, not from LinkedIn.
 *   - a JSDOM page double (always runs, also in CI): the same reader bytes evaluated in a JSDOM window per fixture.
 * The store is the shared fake 073 store + the lease double (helpers/salesNavFakeDb, helpers/salesNavLeaseFake); the
 * legal switch and gate are injected open IN THE TEST ONLY (SALESNAV_EXTENSION_LEGAL_CLEARED is not read or set).
 */
import fs from 'fs';
import { JSDOM } from 'jsdom';
import { driveRunUnderLease, type EngineReadPage } from '../../services/salesNav/loop';
import { claimRunLease, handoffRunLease, workerLeaseOwner, extensionLeaseOwner } from '../../services/salesNav/runLease';
import { pageUrlFor } from '../../services/salesNav/contract';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { nextHandler, pagesHandler, leaseHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { createSalesNavPlaywrightReader, readerResultToPage, type ReaderPage } from '../../services/rpaWorker/salesNavPlaywrightReader';
import { secureTargetDouble } from '../helpers/secureBrowserDouble';
import { createSecureContext } from '../../services/browserSecurity/secureBrowserContext';
import { loadSalesNavReaderScript } from '../../services/rpaWorker/salesNavReaderScript';
import {
  __setBrowserRuntimeEnvForTests, launchBrowser, openBrowserCount, releaseBrowserResources,
} from '../../services/browserRuntime/browserLauncher';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-synthetic';
const USER = 'user-synthetic';
const M1 = 'ACoAAAsyntheticMem01';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/4242';
const ctx = { organizationId: ORG, initiatedBy: USER };
const T0 = new Date('2026-11-28T12:00:00Z');
const WORKER = workerLeaseOwner('worker-synthetic', 'boot0001')!;

// -- the synthetic pages (contract 4 markup the reader recognises; data-x-- selectors are the reader's own fixtures) --
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
const row = (id: string, name: string, title: string) =>
  `<tr data-x--people-list--row data-x--lead--urn="urn:li:fs_salesProfile:(${id},NAME_SEARCH,tok)"><td><span data-anonymize="person-name">${name}</span><span data-anonymize="title">${title}</span><span data-anonymize="company-name">Synthetic Co</span></td></tr>`;
const leadId = (p: number, i: number) => `ACwAAA${p}${i}syntheticleadkey000000000`;
function fixturePage(pageIndex: number, pages: number, member = URN): string {
  const rows = [0, 1].map((i) => row(leadId(pageIndex, i), `Lead ${pageIndex}-${i}`, 'Head of Data')).join('');
  const next = pageIndex + 1 < pages ? '<button data-x--pagination-next>Next</button>' : '';
  return `<!doctype html><html><body>${meCode(member)}<h1 data-x--list-name>Synthetic list</h1>`
    + `<table><tbody>${rows}</tbody></table><nav data-x--pagination><button aria-current="true">${pageIndex + 1}</button>${next}</nav></body></html>`;
}
function fixtures(pages: number, member = URN): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < pages; i += 1) m.set(new URL(pageUrlFor(LIST, i)!.pageUrl).href, fixturePage(i, pages, member));
  return m;
}

// -- the world: fake 073 store + lease double, ingest / screen mocks that RECORD the PI call -------------------------
async function world() {
  const db = fakeDb();
  const clock = () => T0;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  const ingest = jest.fn(async ({ records }: any) => ({
    organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
    outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })),
  }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const loopDeps = { store, gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: clock });
  if (!('runId' in r)) throw new Error('no run');
  return { db, store, ingest, quota, loopDeps, runId: r.runId, run: () => db.t.salesnav_extraction_runs[0] };
}
type W = Awaited<ReturnType<typeof world>>;
/** The Control Plane selected Playwright: the run is handed to the rpa engine (no holder yet). */
const toRpa = (w: W) => handoffRunLease(ctx, w.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'rpa', toOwner: null }, w.store);
/** What PI was asked to ingest, transport-neutral (the route is the one field that legitimately differs). */
const ingested = (w: W) => w.ingest.mock.calls.map(([a]: any) => ({
  organizationId: a.organizationId, source: a.source,
  records: a.records.map((r: Record<string, unknown>) => JSON.parse(JSON.stringify(r).replace(/"(rpa|extension)"/g, '"<route>"'))),
}));

// -- JSDOM page double: the reader bytes evaluated for real over the fixture of the URL navigated to ---------------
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

// -- the EXTENSION side for the same pages: the extension's mapping, sent through the real /pages handler ----------
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
const INSTANCE = 'inst-synth-0001';
function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query, body } as any, res };
}
async function driveAsExtension(w: W, pages: Map<string, string>): Promise<number> {
  const extDeps: SalesNavExtensionDeps = {
    auth: async () => ({ session: SESSION }), gate: w.loopDeps.gate, governance: TPIG_PASS_THROUGH as never, legalCleared: () => true, store: w.store,
    screen: w.loopDeps.screen, ingest: w.loopDeps.ingest, secretFor: () => 'test-only-secret', now: () => T0,
  };
  const l = call({ action: 'claim', leaseInstance: INSTANCE }, { id: w.runId });
  await leaseHandler(l.req, l.res, extDeps);
  const gen = l.res._json.leaseGeneration;
  const script = loadSalesNavReaderScript()!;
  let submitted = 0;
  for (let i = 0; i < 10; i += 1) {
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: INSTANCE }, { id: w.runId });
    await nextHandler(n.req, n.res, extDeps);
    if (n.res._json?.command !== 'read') break;
    const env = n.res._json.envelope;
    // the extension's content script: THE reader on the loaded document (JSDOM here)
    const href = new URL(env.page_url).href;
    const win = new JSDOM(pages.get(href)!, { url: href, runScripts: 'outside-only' }).window as unknown as { eval: (s: string) => unknown };
    win.eval(script);
    const r = JSON.parse(JSON.stringify(win.eval(`omnivyraSalesNavReader.readSalesNavPage(document, location.href, ${JSON.stringify({
      page_url: env.page_url, page_index: env.page_index, url_kind: 'lead_list', max_leads: env.max_leads, position: env.position, acting_member_urn: URN,
    })})`)));
    // li15Worker.js: snOutcomeCall 'read' -> /pages { outcome: 'ok', hasNextPage, listTotal, leads, reader_version }
    const p = call({
      pageIndex: env.page_index, finalUrl: href, outcome: 'ok',
      hasNextPage: typeof r.has_next_page === 'boolean' ? r.has_next_page : null,
      listTotal: Number.isSafeInteger(r.list_total) ? r.list_total : null,
      leads: r.leads, reader_version: r.reader_version, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: INSTANCE,
    }, { id: w.runId });
    await pagesHandler(p.req, p.res, extDeps);
    if (p.res._status !== 200) break;
    submitted += 1;
  }
  return submitted;
}

/** The reader's own stop object (lib/salesnav/salesNavPageReader.js `stop`). */
const stopOf = (outcome: string, code: string) => ({ ok: true, outcome, outcome_code: code, leads: [], has_next_page: null, list_total: null, reader_version: 'snr-1' });

describe('the Playwright reader mapping is the extension\'s (pure)', () => {
  it.each([
    [stopOf('unknown', 'PAGE_POSITION_MISMATCH'), 'page_position_mismatch'],
    [stopOf('unknown', 'PAGE_NOT_RECOGNISED'), 'structure_unrecognised'],
    [{ ok: true, outcome: 'something_new', reader_version: 'snr-1' }, 'page_unconfirmed'],
  ])('%j -> unknown %s, no leads', (r, code) => {
    const stops: unknown[] = [];
    const out = readerResultToPage(r as never, LIST, 0, (s) => stops.push(s));
    expect(out).toMatchObject({ outcome: 'unknown', unknownCode: code, leads: [] });
  });
  // Agent E: these used to be submitted as unknown/page_unconfirmed (the driver had no pause/close channel); they are
  // now the extension's own /pause and /close (li15Worker.js snOutcomeCall), reported by the driver under its lease
  it.each([
    // the reader's own stop shape (salesNavPageReader.js stop()): no leads, no data, its version
    [stopOf('auth_expired', 'LOGIN_OR_CHECKPOINT'), LIST, { engineStop: 'pause', status: 'auth_expired', code: 'logged_out' }],
    [stopOf('auth_expired', 'LOGIN_OR_CHECKPOINT'), 'https://www.linkedin.com/checkpoint/challenge/x', { engineStop: 'pause', status: 'auth_expired', code: 'checkpoint' }],
    [stopOf('rate_limited', 'LINKEDIN_RATE_NOTICE'), LIST, { engineStop: 'close', status: 'rate_limited', code: 'site_rate_limit' }],
    [stopOf('refused', 'MEMBER_MISMATCH'), LIST, { engineStop: 'close', status: 'refused', code: 'member_mismatch' }],
    [stopOf('refused', 'OFF_ALLOWLIST_REDIRECT'), LIST, { engineStop: 'close', status: 'refused', code: 'url_not_allowed' }],
    [{ ok: false, code: 'PARAMS_OUT_OF_BOUNDS', message: 'x', reader_version: 'snr-1' }, LIST, { engineStop: 'close', status: 'failed', code: 'internal_error' }],
  ])('%j at %s -> the extension stop %j (never a page with leads)', (r, finalUrl, stop) => {
    expect(readerResultToPage(r as never, finalUrl, 0)).toMatchObject(stop);
  });
  // Agent E (RESULT-REPORTING.md 4): an envelope that is not the reader's exact shape is NEVER trusted: unknown /
  // page_unconfirmed, no stop and no leads - including shapes that used to be accepted loosely
  it.each([
    ['null', null],
    ['a stop without its version', { ok: true, outcome: 'auth_expired', outcome_code: 'LOGIN_OR_CHECKPOINT', leads: [] }],
    ['an outcome/code pair the reader never emits', { ...stopOf('refused', 'OFF_LIST') }],
    ['a stop that carries leads', { ...stopOf('rate_limited', 'LINKEDIN_RATE_NOTICE'), leads: [{ lead_key: 'x' }] }],
    ['an unknown reader failure code', { ok: false, code: 'SOMETHING', reader_version: 'snr-1' }],
    ['an extra top-level key', { ...stopOf('rate_limited', 'LINKEDIN_RATE_NOTICE'), injected: true }],
  ])('%s -> unknown/page_unconfirmed', (_n, r) => {
    expect(readerResultToPage(r as never, LIST, 0)).toMatchObject({ outcome: 'unknown', unknownCode: 'page_unconfirmed', leads: [] });
  });
  it('a missing reader script refuses BEFORE any run is driven (no reservation consumed)', () => {
    expect(createSalesNavPlaywrightReader({ target: secureTargetDouble(jsdomPage(new Map())), actingMemberUrn: URN, urlKind: 'lead_list', readerScript: () => null }))
      .toEqual({ ok: false, code: 'RPA_SALESNAV_READER_MISSING' });
  });
});

describe('driver + Playwright reader over the JSDOM page double (always runs)', () => {
  it('drives 3 pages under the lease to completion; PI receives exactly what the extension route sends for the same pages', async () => {
    const pages = fixtures(3);
    const rpaWorld = await world();
    expect((await toRpa(rpaWorld)).outcome).toBe('handed_off');
    const page = jsdomPage(pages);
    const reader = createSalesNavPlaywrightReader({ target: secureTargetDouble(page), actingMemberUrn: URN, urlKind: 'lead_list' });
    if (reader.ok === false) throw new Error(reader.code);
    const d = await driveRunUnderLease(ctx, rpaWorld.runId, { engine: 'rpa', owner: WORKER, attestedMemberId: URN, readPage: reader.readPage, readerVersion: 'snr-1' }, rpaWorld.loopDeps);
    expect(d).toEqual({ stoppedBy: 'stop:completed', pagesSubmitted: 3, released: true });
    expect(page.visited).toEqual([...pages.keys()]);
    expect(rpaWorld.ingest).toHaveBeenCalledTimes(3);

    const extWorld = await world();
    expect(await driveAsExtension(extWorld, pages)).toBe(3);
    expect(ingested(rpaWorld)).toEqual(ingested(extWorld));
    expect(ingested(rpaWorld)[0].records).toHaveLength(2);
  });
  it('a page logged in as ANOTHER member ingests nothing (reader MEMBER_MISMATCH -> close refused/member_mismatch); control above ingests', async () => {
    const w = await world();
    await toRpa(w);
    const stops: unknown[] = [];
    const reader = createSalesNavPlaywrightReader({ target: secureTargetDouble(jsdomPage(fixtures(3, 'urn:li:fsd_profile:ACoAAAintruderMem01'))), actingMemberUrn: URN, urlKind: 'lead_list', onStop: (s) => stops.push(s) });
    if (reader.ok === false) throw new Error(reader.code);
    const d = await driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WORKER, attestedMemberId: URN, readPage: reader.readPage, readerVersion: 'snr-1' }, w.loopDeps);
    expect(d.stoppedBy).toBe('close:refused');
    expect(w.run()).toMatchObject({ status: 'refused', status_code: 'member_mismatch', uncertain_page_index: 0 });
    expect(w.ingest).not.toHaveBeenCalled();
    expect(stops).toEqual([{ outcome: 'refused', code: 'MEMBER_MISMATCH', pageIndex: 0 }]);
  });
  it('the driver never reads a run it does not hold: the extension holds it -> lease:engine_not_selected, nothing navigated', async () => {
    const w = await world();
    const page = jsdomPage(fixtures(3));
    const reader = createSalesNavPlaywrightReader({ target: secureTargetDouble(page), actingMemberUrn: URN, urlKind: 'lead_list' });
    if (reader.ok === false) throw new Error(reader.code);
    expect((await claimRunLease(ctx, w.runId, { engine: 'extension', owner: extensionLeaseOwner(SESSION, INSTANCE) as string }, w.store)).outcome).toBe('claimed');
    const d = await driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WORKER, attestedMemberId: URN, readPage: reader.readPage, readerVersion: 'snr-1' }, w.loopDeps);
    expect(d).toEqual({ stoppedBy: 'lease:engine_not_selected', pagesSubmitted: 0, released: false });
    expect(page.visited).toEqual([]);
  });
});

// -- real Chromium: only when the Playwright build's own Chromium is already on this machine (never installed) -----
function localChromium(): { pw: any; path: string } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pw = require('playwright');
    const p = pw.chromium.executablePath();
    return p && fs.existsSync(p) ? { pw, path: p } : null;
  } catch {
    return null;
  }
}
const chromium = localChromium();
const describeChromium = chromium ? describe : describe.skip;
if (!chromium) console.info('[salesNavPlaywrightSynthetic] no local Chromium: the real-browser block is SKIPPED (the JSDOM block still ran)');

describeChromium('REAL Chromium, synthetic pages served by the test (no network)', () => {
  jest.setTimeout(150_000);
  afterAll(() => __setBrowserRuntimeEnvForTests(null));

  it('launch through the gated launcher, drive the run under the lease, same ingest as the extension; red control: an unfixtured request is aborted; browser closed', async () => {
    __setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' });
    const pages = fixtures(2);
    const fulfilled: string[] = [];
    const aborted: string[] = [];
    const browser = await launchBrowser({
      purpose: 'salesnav-synthetic-test', playwright: chromium!.pw,
      proxy: { server: 'http://127.0.0.1:9' },
      extraArgs: ['--host-resolver-rules=MAP * ~NOTFOUND'],
    });
    let context: any = null;
    let page: any = null;
    let secureTarget: any = null;
    try {
      // Agent E: THE secure context (browserSecurity/createSecureContext: policy, route guard, CDP isolated world); the
      // fixtures are a route registered AFTER it, so it runs first and falls back to the guard for anything else
      const secure = await createSecureContext(browser, { purpose: 'salesnav_read' });
      context = secure.context;
      page = secure.page;
      await context.route('**/*', (route: any) => {
        const u = route.request().url();
        const html = pages.get(u);
        if (html) { fulfilled.push(u); return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }); }
        aborted.push(u);
        return route.abort('blockedbyclient');
      });
      secureTarget = secure.target;

      const w = await world();
      await toRpa(w);
      const reader = createSalesNavPlaywrightReader({ target: secureTarget, actingMemberUrn: URN, urlKind: 'lead_list' });
      if (reader.ok === false) throw new Error(reader.code);
      const d = await driveRunUnderLease(ctx, w.runId, { engine: 'rpa', owner: WORKER, attestedMemberId: URN, readPage: reader.readPage, readerVersion: 'snr-1' }, w.loopDeps);
      expect(d).toEqual({ stoppedBy: 'stop:completed', pagesSubmitted: 2, released: true });
      expect(fulfilled).toEqual([...pages.keys()]);

      const extWorld = await world();
      expect(await driveAsExtension(extWorld, pages)).toBe(2);
      expect(ingested(w)).toEqual(ingested(extWorld));

      // RED CONTROL: a request the test did not fixture never leaves the browser
      const probe = 'https://www.linkedin.com/voyager/api/me-synthetic-probe';
      const outcome = await page.evaluate(`fetch(${JSON.stringify(probe)}).then(() => 'reached', () => 'blocked')`);
      expect(outcome).toBe('blocked');
      expect(aborted).toContain(probe);
    } finally {
      // Windows (this laptop, Chromium 147): browser.close() takes ~21 s, past the launcher's 5 s default, and there
      // is no /proc to force-kill from - so this local run allows 60 s. The Linux bound is the soak's job
      // (docs/automation-control-plane/PLAYWRIGHT-SOAK-PLAN.md).
      const t = Date.now();
      const out = await releaseBrowserResources({ page, context, browser }, 60_000);
      console.info(`[salesNavPlaywrightSynthetic] release ${JSON.stringify(out)} in ${Date.now() - t} ms`);
      expect(out.browser).toBe('closed');
    }
    expect(openBrowserCount()).toBe(0);
  });
});
