/**
 * Agent E - navigation / sub-resource allow-lists, error redaction (browserSecurity/navigationPolicy.ts) and the
 * `check:ssrf` extension that flags `.goto(<variable>)` (scripts/check-outbound-ssrf.js). PURE.
 * Every refusal has an accepted CONTROL.
 */
import path from 'path';
import {
  isAllowedNavigation, isAllowedRpaTarget, isAllowedSubresourceHost, isIpLiteralHost, redactUrlsInText, REDACT_INPUT_MAX_CHARS,
  RPA_IDENTITY_PAGE, SALESNAV_IDENTITY_PAGE,
} from '../../services/browserSecurity/navigationPolicy';
import { guardVerdict, isVoyagerMeResponseUrl, navigationVerdict, requestAllowed } from '../../services/browserSecurity/secureBrowserContext';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { scanSource } = require(path.join(__dirname, '..', '..', '..', 'scripts', 'check-outbound-ssrf.js'));

const LIST = 'https://www.linkedin.com/sales/lists/people/4242';

describe('main-frame navigation allow-list', () => {
  it('CONTROLS: the commanded list / search, the identity pages and a sign-in redirect target are allowed', () => {
    expect(isAllowedNavigation('salesnav_read', LIST)).toBe(true);
    expect(isAllowedNavigation('salesnav_read', `${LIST}?page=2`)).toBe(true);
    expect(isAllowedNavigation('salesnav_read', 'https://www.linkedin.com/sales/search/people?savedSearchId=1')).toBe(true);
    expect(isAllowedNavigation('salesnav_read', SALESNAV_IDENTITY_PAGE)).toBe(true);
    expect(isAllowedNavigation('salesnav_read', 'https://www.linkedin.com/checkpoint/challenge/x')).toBe(true);
    expect(isAllowedNavigation('rpa_linkedin_action', RPA_IDENTITY_PAGE.linkedin)).toBe(true);
    expect(isAllowedNavigation('rpa_linkedin_action', 'https://www.linkedin.com/feed/update/urn:li:activity:1/')).toBe(true);
  });
  it.each([
    'http://www.linkedin.com/sales/lists/people/4242',
    'https://127.0.0.1/sales/lists/people/4242',
    'https://[::1]/sales/lists/people/4242',
    'https://169.254.169.254/latest/meta-data/',
    'https://www.linkedin.com.evil.example/sales/lists/people/4242',
    'https://user:pw@www.linkedin.com/sales/lists/people/4242',
    'https://www.linkedin.com:8443/sales/lists/people/4242',
    'https://www.linkedin.com/sales/company/123',
    'https://www.linkedin.com/in/someone/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'about:blank',
  ])('%s is NOT an allowed Sales Navigator navigation', (url) => {
    expect(isAllowedNavigation('salesnav_read', url)).toBe(false);
  });
  it('the RPA target list has no profile, no Sales Navigator and no other platform (control: a post)', () => {
    expect(isAllowedRpaTarget('linkedin', 'https://www.linkedin.com/posts/someone_activity-1/')).toBe(true);
    expect(isAllowedRpaTarget('linkedin', 'https://www.linkedin.com/in/someone/')).toBe(false);
    expect(isAllowedRpaTarget('linkedin', LIST)).toBe(false);
    expect(isAllowedRpaTarget('twitter', 'https://www.linkedin.com/feed/update/urn:li:activity:1/')).toBe(false);
  });
});

describe('sub-resource hosts (route guard + proxy)', () => {
  it('LinkedIn and *.licdn.com only; never an IP literal, never a look-alike (control: static.licdn.com)', () => {
    expect(isAllowedSubresourceHost('salesnav_read', 'static.licdn.com')).toBe(true);
    expect(isAllowedSubresourceHost('salesnav_read', 'www.linkedin.com')).toBe(true);
    for (const h of ['licdn.com', 'evil-licdn.com', 'licdn.com.evil.example', '10.0.0.1', '[fd12::1]', 'metadata.google.internal', '']) {
      expect(isAllowedSubresourceHost('salesnav_read', h)).toBe(false);
    }
    expect(isIpLiteralHost('[fd12::1]')).toBe(true);
    expect(isIpLiteralHost('www.linkedin.com')).toBe(false);
  });
  it('requestAllowed: data/blob sub-resources pass, ws(s) to an allowed host passes, everything else is aborted', () => {
    expect(requestAllowed('salesnav_read', 'https://static.licdn.com/a.js', false)).toBe(true);
    expect(requestAllowed('salesnav_read', 'data:image/png;base64,AAAA', false)).toBe(true);
    expect(requestAllowed('salesnav_read', 'wss://www.linkedin.com/realtime', false)).toBe(true);
    expect(requestAllowed('salesnav_read', 'ws://www.linkedin.com/realtime', false)).toBe(false);
    expect(requestAllowed('salesnav_read', 'https://127.0.0.1:9/x', false)).toBe(false);
    expect(requestAllowed('salesnav_read', 'https://static.licdn.com:444/a.js', false)).toBe(false);
    // a main-frame navigation uses the stricter NAVIGATION list (a licdn host is never a page)
    expect(requestAllowed('salesnav_read', 'https://static.licdn.com/a.html', true)).toBe(false);
    expect(requestAllowed('salesnav_read', LIST, true)).toBe(true);
  });
});

describe('guardVerdict: every frame, one page (review MEDIUM 3)', () => {
  const page = { id: 'p' };
  const other = { id: 'popup' };
  const req = (url: string, o: { nav?: boolean; owner?: unknown; noFrame?: boolean } = {}) => ({
    url: () => url,
    isNavigationRequest: () => o.nav === true,
    frame: () => { if (o.noFrame) throw new Error('service worker request'); return { page: () => (o.owner === undefined ? page : o.owner) }; },
  });
  it('CONTROLS: the page\'s own allowed navigation and sub-resource pass', () => {
    expect(guardVerdict('salesnav_read', req(LIST, { nav: true }), page)).toBe(true);
    expect(guardVerdict('salesnav_read', req('https://static.licdn.com/a.js'), page)).toBe(true);
  });
  it('an iframe navigation to an allowed HOST but not an allowed page is aborted (any frame, not only the main one)', () => {
    expect(guardVerdict('salesnav_read', req('https://www.linkedin.com/in/someone/', { nav: true }), page)).toBe(false);
    // the same URL as a non-navigation sub-resource is a host decision (allowed host)
    expect(guardVerdict('salesnav_read', req('https://www.linkedin.com/in/someone/'), page)).toBe(true);
  });
  it('review LOW-MEDIUM 4: a service-worker script fetch or a worker-issued request is aborted; control: the same URL as a normal sub-resource passes', () => {
    const sw = { ...req('https://www.linkedin.com/sw.js'), headers: () => ({ 'service-worker': 'script' }) };
    expect(guardVerdict('salesnav_read', sw, page)).toBe(false);
    const fromWorker = { ...req('https://www.linkedin.com/x.js'), serviceWorker: () => ({ url: () => 'https://www.linkedin.com/sw.js' }) };
    expect(guardVerdict('salesnav_read', fromWorker, page)).toBe(false);
    expect(guardVerdict('salesnav_read', { ...req('https://www.linkedin.com/sw.js'), headers: () => ({}), serviceWorker: () => null }, page)).toBe(true);
  });
  it('another page\'s request (a popup\'s first navigation), a frameless request, and no page yet are aborted', () => {
    expect(guardVerdict('salesnav_read', req(LIST, { nav: true, owner: other }), page)).toBe(false);
    expect(guardVerdict('salesnav_read', req(LIST, { nav: true, noFrame: true }), page)).toBe(false);
    expect(guardVerdict('salesnav_read', req(LIST, { nav: true }), null)).toBe(false);
  });
});

describe('isVoyagerMeResponseUrl (re-review LOW 3)', () => {
  it('CONTROL: LinkedIn\'s own voyager "me" API is a server-identity source', () => {
    expect(isVoyagerMeResponseUrl('https://www.linkedin.com/voyager/api/me')).toBe(true);
    expect(isVoyagerMeResponseUrl('https://www.linkedin.com/voyager/api/me?x=1')).toBe(true);
  });
  it.each([
    'https://static.licdn.com/voyager/api/me',
    'https://media.licdn.com/voyager/api/me',
    'https://linkedin.com/voyager/api/me',
    'https://www.linkedin.com:8443/voyager/api/me',
    'http://www.linkedin.com/voyager/api/me',
    'https://www.linkedin.com/voyager/api/meX',
    'https://www.linkedin.com/sales/voyager/api/me',
    'https://evil.example/voyager/api/me',
  ])('%s is NOT a server-identity source', (url) => {
    expect(isVoyagerMeResponseUrl(url)).toBe(false);
  });
});

describe('navigationVerdict: every hop', () => {
  const nav = (over: Record<string, unknown> = {}) => ({ kind: 'loaded' as const, hops: [LIST], networkUrl: LIST, pageUrl: LIST, status: 200, ...over });
  it('CONTROL: a clean navigation is ok with the NETWORK url as finalUrl', () => {
    expect(navigationVerdict('salesnav_read', nav())).toEqual({ verdict: 'ok', finalUrl: LIST });
  });
  it('a redirect hop to an internal address / another host is off the allow-list (even when the final URL is fine)', () => {
    expect(navigationVerdict('salesnav_read', nav({ hops: [LIST, 'https://10.0.0.1/x', LIST] }))).toEqual({ verdict: 'off_allowlist' });
    expect(navigationVerdict('salesnav_read', nav({ kind: 'failed', hops: [LIST, 'https://127.0.0.1:9/'], networkUrl: null, status: null }))).toEqual({ verdict: 'off_allowlist' });
  });
  it('no response / HTTP error -> failed; pushState divergence -> url_diverged', () => {
    expect(navigationVerdict('salesnav_read', nav({ kind: 'failed', networkUrl: null, status: null }))).toEqual({ verdict: 'failed' });
    expect(navigationVerdict('salesnav_read', nav({ status: 500 }))).toEqual({ verdict: 'failed' });
    expect(navigationVerdict('salesnav_read', nav({ pageUrl: `${LIST}?page=3` }))).toEqual({ verdict: 'url_diverged' });
  });
});

describe('redactUrlsInText', () => {
  it('cuts every URL to origin + path; first line; bounded (control: text without URLs is unchanged)', () => {
    expect(redactUrlsInText('page.goto: net::ERR_FAILED at https://www.linkedin.com/sales/x?authToken=SECRET#frag\nCall log: ...'))
      .toBe('page.goto: net::ERR_FAILED at https://www.linkedin.com/sales/x');
    expect(redactUrlsInText('SELECTOR_NOT_FOUND')).toBe('SELECTOR_NOT_FOUND');
    expect(redactUrlsInText('x'.repeat(500)).length).toBe(300);
    expect(redactUrlsInText('a https://h.example/p?t=1 and wss://w.example/s#k end')).toBe('a https://h.example/p and wss://w.example/s end');
  });
  it('review LOW 8: token-like PATH segments and scheme-less URLs are redacted too; controls: route words and plain text stay', () => {
    expect(redactUrlsInText('at https://www.linkedin.com/checkpoint/challenge/AQGx7kP2mN9qR4tY8vB3wZ/next'))
      .toBe('at https://www.linkedin.com/checkpoint/challenge/:redacted/next');
    expect(redactUrlsInText('goto www.linkedin.com/sales/lead/ACwAAA123,NAME_SEARCH,tok?x=1 failed'))
      .toBe('goto www.linkedin.com/sales/lead/:redacted failed');
    expect(redactUrlsInText('fetch //cdn.example.com/a/b?sig=SECRET')).toBe('fetch //cdn.example.com/a/b');
    // controls
    expect(redactUrlsInText('https://www.linkedin.com/sales/lists/people/4242?page=2')).toBe('https://www.linkedin.com/sales/lists/people/4242');
    expect(redactUrlsInText('https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678/')).toBe('https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678/');
    expect(redactUrlsInText('elementHandle.click: Target page, context or browser has been closed')).toBe('elementHandle.click: Target page, context or browser has been closed');
    expect(redactUrlsInText('net::ERR_TUNNEL_CONNECTION_FAILED')).toBe('net::ERR_TUNNEL_CONNECTION_FAILED');
  });
  it('re-review LOW 2: adversarial long inputs are bounded in TIME (the scan only ever sees <= 2,000 chars); control: the cap is real', () => {
    const hostRun = 'a.'.repeat(20_000);                                 // 40k chars of host-like text
    const pathRun = `https://${'a.'.repeat(5_000)}com/${'b'.repeat(30_000)}?q=1`;
    const lineRun = 'x'.repeat(1_000_000);
    for (const input of [hostRun, pathRun, lineRun, `${hostRun}\nsecond line`]) {
      const t = Date.now();
      const out = redactUrlsInText(input);
      expect(Date.now() - t).toBeLessThan(250);
      expect(out.length).toBeLessThanOrEqual(300);
    }
    // control: a URL entirely BEYOND the input cap is not scanned (and not emitted: the output is cut to 300 anyway)
    expect(redactUrlsInText(`${'x '.repeat(1_100)}https://h.example/p?secret=1`)).not.toContain('secret');
    expect(REDACT_INPUT_MAX_CHARS).toBe(2_000);
  });
});

describe('check:ssrf flags browser navigations to a dynamic URL (Agent E)', () => {
  it('flags page.goto(<variable>) and a member-expression receiver', () => {
    expect(scanSource('async function f(page, url) {\n  await page.goto(url, { timeout: 1 });\n}')).toEqual([{ line: 2, call: 'browser-goto', arg: 'url' }]);
    expect(scanSource('async function f(input, cmd) {\n  await input.page.goto(cmd.pageUrl);\n}')).toEqual([{ line: 2, call: 'browser-goto', arg: 'cmd.pageUrl' }]);
    expect(scanSource('async function f(page, host) {\n  return page.goto(`https://${host}/x`);\n}')).toEqual([expect.objectContaining({ call: 'browser-goto' })]);
  });
  it('enforcement scope: the browser-security files are ENFORCED; other owners\' files are report-only (owner decision)', () => {
    const { browserNavEnforced } = require(path.join(__dirname, '..', '..', '..', 'scripts', 'check-outbound-ssrf.js'));
    expect(browserNavEnforced('backend/services/browserSecurity/secureBrowserContext.ts')).toBe(true);
    expect(browserNavEnforced('backend/services/rpaWorker/rpaPlaywrightRunner.ts')).toBe(true);
    expect(browserNavEnforced('backend/services/rpaWorker/salesNavPlaywrightReader.ts')).toBe(true);
    expect(browserNavEnforced('backend/services/rpaWorker/redditRpaHandler.ts')).toBe(false);
    expect(browserNavEnforced('backend/services/browserSecurityX/evil.ts')).toBe(false);
  });
  it('END-TO-END failing control: a planted page.goto(<variable>) in an ENFORCED file fails the whole-repo guard; removed, it passes', () => {
    const fs = require('fs');
    const { spawnSync } = require('child_process');
    const repo = path.join(__dirname, '..', '..', '..');
    // planted OUT of the tree and scanned as if it were an enforced file (never written into the repo: no race)
    const planted = path.join(require('os').tmpdir(), `agentE-planted-goto-${process.pid}.ts`);
    fs.writeFileSync(planted, 'export async function planted(page: any, url: string) {\n  await page.goto(url);\n}\n');
    try {
      const red = spawnSync('node', [path.join(repo, 'scripts', 'check-outbound-ssrf.js')], {
        cwd: repo, encoding: 'utf8', env: { ...process.env, SSRF_GUARD_EXTRA_FILE: `${planted}::backend/services/browserSecurity/__plantedGotoControl.ts` },
      });
      expect(red.status).toBe(1);
      expect(red.stdout).toContain('__plantedGotoControl.ts:2  [browser-goto(url)]');
    } finally {
      fs.unlinkSync(planted);
    }
    const green = spawnSync('node', [path.join(repo, 'scripts', 'check-outbound-ssrf.js'), '--browser-nav-report'], { cwd: repo, encoding: 'utf8' });
    expect(green.status).toBe(0);
    expect(green.stdout).toContain('RESULT: PASS');
    expect(green.stdout).not.toMatch(/KNOWN OPEN/);
    // the two pre-existing reddit navigations outside the enforced scope are REPORTED (findings), not passed silently
    expect(green.stdout).toMatch(/BROWSER-NAV REPORT-ONLY: backend\/services\/rpaWorker\/redditRpaHandler\.ts:\d+/);
    expect(green.stdout).toMatch(/BROWSER-NAV REPORT-ONLY: backend\/services\/networkExpansion\/rpaDiscoveryHandlers\/redditDiscoveryRpa\.ts:\d+/);
  }, 300_000);
  it('review LOW 6: launchBrowser( without proxy (outside the no-network purposes) and .newContext( are flagged; controls: a proxied launch, the probe, comments', () => {
    const { scanBrowserRuntime } = require(path.join(__dirname, '..', '..', '..', 'scripts', 'check-outbound-ssrf.js'));
    expect(scanBrowserRuntime("const b = await launchBrowser({ purpose: 'reddit-rpa', playwright: pw });")).toEqual([{ line: 1, call: 'browser-launch-no-proxy', arg: 'reddit-rpa' }]);
    expect(scanBrowserRuntime("b = await (deps.launch ?? launchBrowser)({\n  purpose: 'x',\n});")).toEqual([{ line: 1, call: 'browser-launch-no-proxy', arg: 'x' }]);
    expect(scanBrowserRuntime('const c = await browser.newContext();')).toEqual([{ line: 1, call: 'browser-context-outside', arg: 'newContext' }]);
    expect(scanBrowserRuntime("b = await launchBrowser({\n  purpose: 'salesnav-reader', proxy: secure.proxy,\n});")).toEqual([]);
    expect(scanBrowserRuntime("b = await launchBrowser({ purpose: 'rpa-env-probe', playwright: pw });")).toEqual([]);
    expect(scanBrowserRuntime("// launchBrowser({ purpose: 'x' }) and browser.newContext() in a comment\nexport async function launchBrowser(opts) {}\nconst f: typeof launchBrowser = g;")).toEqual([]);
  });
  it('review LOW 6 END-TO-END failing control: an unproxied launch / a bare newContext planted in an ENFORCED file fails the guard', () => {
    const fs = require('fs');
    const { spawnSync } = require('child_process');
    const repo = path.join(__dirname, '..', '..', '..');
    const planted = path.join(require('os').tmpdir(), `agentE-planted-launch-${process.pid}.ts`);
    fs.writeFileSync(planted, "export async function planted(launchBrowser: any, browser: any) {\n  await launchBrowser({ purpose: 'planted' });\n  await browser.newContext();\n}\n");
    try {
      const red = spawnSync('node', [path.join(repo, 'scripts', 'check-outbound-ssrf.js')], {
        cwd: repo, encoding: 'utf8', env: { ...process.env, SSRF_GUARD_EXTRA_FILE: `${planted}::backend/services/browserSecurity/__plantedLaunchControl.ts` },
      });
      expect(red.status).toBe(1);
      expect(red.stdout).toContain('__plantedLaunchControl.ts:2  [browser-launch-no-proxy(planted)]');
      expect(red.stdout).toContain('__plantedLaunchControl.ts:3  [browser-context-outside(newContext)]');
    } finally {
      fs.unlinkSync(planted);
    }
    const green = spawnSync('node', [path.join(repo, 'scripts', 'check-outbound-ssrf.js'), '--browser-nav-report'], { cwd: repo, encoding: 'utf8' });
    expect(green.status).toBe(0);
    expect(green.stdout).not.toMatch(/KNOWN OPEN/);
    // the unproxied reddit / ads launches outside the enforced scope are REPORTED as findings
    expect(green.stdout).toMatch(/BROWSER-RUNTIME REPORT-ONLY: backend\/services\/rpaWorker\/redditRpaHandler\.ts:\d+ \[browser-launch-no-proxy\(reddit-rpa\)\]/);
  }, 300_000);
  it('CONTROLS: a literal, a fixed-host template, an UPPER_SNAKE base and an ssrf-ok line are not flagged', () => {
    expect(scanSource("async function f(page) {\n  await page.goto('about:blank');\n}")).toEqual([]);
    expect(scanSource('async function f(page, id) {\n  await page.goto(`${BASE}/advertiser/${id}`);\n}')).toEqual([]);
    expect(scanSource('const u = `https://fixed.example/x`;\nasync function f(page) {\n  await page.goto(u);\n}')).toEqual([]);
    expect(scanSource('async function f(page, url) {\n  // ssrf-ok: test\n  await page.goto(url);\n}')).toEqual([]);
  });
});
