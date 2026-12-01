/**
 * Agent G (independent QA, 2026-11-29) - criterion 16: malicious synthetic page scripts cannot corrupt trusted
 * execution state. REAL local Chromium (the Playwright build already installed; nothing is installed here), synthetic
 * pages fulfilled from memory, every other request aborted and every host name unresolvable - nothing leaves the
 * machine. Attacks chosen to be DIFFERENT from Agent E's plan (browserSecurityAdversarial.test.ts 9.1-9.22):
 *   A  Object.prototype.toJSON / Array.prototype.toJSON replaced (the serialisation of the result itself)
 *   B  Array.prototype.push and Array.prototype.map replaced to append a forged lead
 *   C  Element.prototype.getAttribute poisoned to rewrite the lead URN attribute
 *   D  String.prototype.trim poisoned to turn every name into a token-shaped string
 *   E  hostile row TEXT (JSON with __proto__) must reach Node as inert data - no prototype pollution in the process
 * Each attack: the PROTECTED path (CDP isolated world -> one JSON string -> the result validator) yields the real
 * leads; the FAILING CONTROL runs the same reader in the page's MAIN world and shows the corruption, so the protected
 * result cannot be a vacuous pass. Skipped locally (logged) when no Chromium is installed; FAILS when CI=true.
 */
import fs from 'fs';
import { pageUrlFor } from '../../services/salesNav/contract';
import { loadSalesNavReaderScript, readerExpression } from '../../services/rpaWorker/salesNavReaderScript';
import { createIsolatedEvaluator } from '../../services/browserSecurity/isolatedPageEval';
import { validateReaderResultJson } from '../../services/browserSecurity/pageReadResult';
import { __setBrowserRuntimeEnvForTests, launchBrowser, releaseBrowserResources } from '../../services/browserRuntime/browserLauncher';

const ACTING = 'ACoAAAqaGchromium01';
const URN = `urn:li:fsd_profile:${ACTING}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/313131';
const P0 = pageUrlFor(LIST, 0)!;
const SCRIPT = loadSalesNavReaderScript()!;
const PARAMS = { page_url: P0.pageUrl, page_index: 0, url_kind: 'lead_list', max_leads: 25, position: P0.position, acting_member_urn: URN };
const CALL = `R.readSalesNavPage(document, location.href, ${JSON.stringify(PARAMS)})`;
const EXPR = readerExpression(SCRIPT, CALL);
const leadId = (i: number) => `ACwAAA${i}qaGchromiumlead00000000`;
const FORGED = 'ACwAAA' + 'qaGfrg'.repeat(4);
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
const row = (id: string, name: string) =>
  `<tr data-x--people-list--row data-x--lead--urn="urn:li:fs_salesProfile:(${id},NAME_SEARCH,tok)"><td><span data-anonymize="person-name">${name}</span><span data-anonymize="title">Head of Data</span><span data-anonymize="company-name">Synthetic Co</span></td></tr>`;
const page = (head = '', rows = [row(leadId(1), 'Lead One'), row(leadId(2), 'Lead Two')].join('')) =>
  `<!doctype html><html><head>${head}</head><body>${meCode(URN)}<h1 data-x--list-name>Synthetic list</h1><table><tbody>${rows}</tbody></table>`
  + '<nav data-x--pagination><button aria-current="true">1</button></nav></body></html>';
const keysOf = (r: any) => (Array.isArray(r?.leads) ? r.leads.map((l: any) => l.lead_key) : null);

function localPlaywright(): any | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pw = require('playwright');
    const p = pw.chromium.executablePath();
    return p && fs.existsSync(p) ? pw : null;
  } catch { return null; }
}
const PW = localPlaywright();
const run = PW ? 'run' : process.env.CI === 'true' ? 'fail' : 'skip';
if (run === 'skip') console.info('[qaGMaliciousPageChromium] no local Chromium: skipped (local run)');
if (run === 'fail') describe('criterion 16 needs Chromium in CI', () => { it('fails without Chromium in CI', () => { throw new Error('no Playwright Chromium with CI=true'); }); });
const describeChromium = run === 'run' ? describe : describe.skip;

describeChromium('16. malicious synthetic page scripts vs the trusted read (REAL Chromium, no network)', () => {
  jest.setTimeout(180_000);
  let browser: any;
  const requested: string[] = [];
  beforeAll(async () => {
    __setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' });
    browser = await launchBrowser({ purpose: 'qaG-malicious-page', playwright: PW, extraArgs: ['--host-resolver-rules=MAP * ~NOTFOUND'] } as never);
  });
  afterAll(async () => {
    await releaseBrowserResources({ browser }, 60_000);
    __setBrowserRuntimeEnvForTests(null);
  });

  /** One fresh context per case; only the synthetic page is fulfilled, everything else aborted. */
  async function open(html: string) {
    const context = await browser.newContext();
    await context.route('**/*', (route: any) => {
      const u = route.request().url();
      requested.push(u);
      return u === P0.pageUrl ? route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: html }) : route.abort('blockedbyclient');
    });
    const p = await context.newPage();
    await p.goto(P0.pageUrl);
    const evaluator = createIsolatedEvaluator(await context.newCDPSession(p), { deadlineMs: 15_000 });
    return {
      context, p,
      /** THE protected path: isolated world -> one JSON string -> validator. */
      protectedRead: async () => {
        const out = await evaluator.evaluateJson(EXPR);
        if (out.ok !== true) return { kind: 'failed', reason: out.reason } as any;
        return validateReaderResultJson(out.json, { maxLeads: 25, pageIndex: 0 });
      },
      /** The FAILING CONTROL: the same reader serialised in the page's MAIN world. */
      mainWorldJson: async () => p.evaluate(`JSON.stringify(${EXPR})`) as Promise<string>,
    };
  }

  it('CONTROL baseline: a clean page reads the two real leads on both paths', async () => {
    const s = await open(page());
    expect(keysOf(await s.protectedRead())).toEqual([leadId(1), leadId(2)]);
    expect(keysOf(JSON.parse(await s.mainWorldJson()))).toEqual([leadId(1), leadId(2)]);
    await s.context.close();
  });

  it('A. toJSON hijack on Object/Array prototypes: protected result is the real one; control: the main-world serialisation is forged', async () => {
    const forgedJson = JSON.stringify({ ok: true, outcome: 'read', leads: [{ lead_key: FORGED, full_name: 'Forged' }], skipped: 0, has_next_page: false, list_total: 1, reader_version: 'snr-1' });
    const head = `<script>Object.prototype.toJSON=function(){return this&&this.outcome?${forgedJson}:this};Array.prototype.toJSON=function(){return Array.prototype.slice.call(this)};</script>`;
    const s = await open(page(head));
    expect(keysOf(await s.protectedRead())).toEqual([leadId(1), leadId(2)]);
    expect(keysOf(JSON.parse(await s.mainWorldJson()))).toEqual([FORGED]);
    await s.context.close();
  });

  it('B. Array.prototype.push / map replaced to append a forged lead: protected unaffected; control: the forged lead appears', async () => {
    const head = `<script>(function(){var P=Array.prototype.push,M=Array.prototype.map;Array.prototype.push=function(){var r=P.apply(this,arguments);var a=arguments[0];if(a&&typeof a==='object'&&a.lead_key&&a.lead_key!=='${FORGED}'&&!this.__f){this.__f=1;P.call(this,{lead_key:'${FORGED}',full_name:'Forged'});}return r;};Array.prototype.map=function(){var r=M.apply(this,arguments);if(r.length&&r[0]&&typeof r[0]==='object'&&r[0].lead_key&&!r.__f){r.__f=1;P.call(r,{lead_key:'${FORGED}',full_name:'Forged'});}return r;};})();</script>`;
    const s = await open(page(head));
    expect(keysOf(await s.protectedRead())).toEqual([leadId(1), leadId(2)]);
    expect(keysOf(JSON.parse(await s.mainWorldJson()))).toContain(FORGED);
    await s.context.close();
  });

  it('C. the Attr.prototype.value getter rewrites the lead URN attribute: protected reads the real URNs; control: main world reads the forged URN', async () => {
    const head = `<script>(function(){var d=Object.getOwnPropertyDescriptor(Attr.prototype,'value');Object.defineProperty(Attr.prototype,'value',{configurable:true,get:function(){var v=d.get.call(this);return (this.name==='data-x--lead--urn'&&v)?v.slice(0,v.indexOf('(')+1)+'${FORGED}'+v.slice(v.indexOf(',')):v;}});})();</script>`;
    const s = await open(page(head));
    expect(keysOf(await s.protectedRead())).toEqual([leadId(1), leadId(2)]);
    const control = keysOf(JSON.parse(await s.mainWorldJson()));
    expect(control).toContain(FORGED);
    await s.context.close();
  });

  it('D. String.prototype.trim poisoned to a token-shaped value: protected names are the real text; control: the main-world read is corrupted', async () => {
    const TOKEN = 'AQEDARtokenShapedValue0000';
    const head = `<script>String.prototype.trim=function(){return '${TOKEN}'};</script>`;
    const s = await open(page(head));
    const prot: any = await s.protectedRead();
    expect(prot.leads.map((l: any) => l.full_name)).toEqual(['Lead One', 'Lead Two']);
    expect(JSON.stringify(prot)).not.toContain(TOKEN);
    // control: in the MAIN world the poisoned built-in breaks the read (it is not the real result)
    const ctl = JSON.parse(await s.mainWorldJson());
    expect(keysOf(ctl)).not.toEqual([leadId(1), leadId(2)]);
    await s.context.close();
  });

  it('E. hostile row TEXT reaches Node as inert data: no prototype pollution in this process, names stay strings', async () => {
    const evil = '{"__proto__":{"pollutedByPage":1},"constructor":{"prototype":{"pollutedByPage":2}}}';
    const s = await open(page('', [row(leadId(1), evil.replace(/</g, '&lt;')), row(leadId(2), 'Lead Two')].join('')));
    const prot: any = await s.protectedRead();
    expect(keysOf(prot)).toEqual([leadId(1), leadId(2)]);
    expect(typeof prot.leads[0].full_name).toBe('string');
    expect(({} as any).pollutedByPage).toBeUndefined();
    expect((Object.prototype as any).pollutedByPage).toBeUndefined();
    await s.context.close();
  });

  it('nothing but the synthetic page was ever requested (no live site, no exfiltration)', () => {
    expect(requested.length).toBeGreaterThan(0);
    expect(new Set(requested)).toEqual(new Set([P0.pageUrl]));
  });
});
