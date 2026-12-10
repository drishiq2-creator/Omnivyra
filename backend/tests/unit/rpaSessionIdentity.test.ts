/**
 * Workstream B - server-side account identity of a RESTORED session (rpaWorker/rpaSessionIdentity.ts) and its use by
 * the REAL runner (rpaPlaywrightRunner.runRpaScript). The page's identity signal is read by THE ONE reader
 * (lib/salesnav/salesNavPageReader.js readMemberUrn), evaluated for real in a JSDOM window holding a SYNTHETIC page:
 * the fake Playwright page's evaluate(expression) runs the expression in that window. No browser, no network, no real
 * site, no real session (the store is stubbed; the wipe call is asserted).
 *
 * Every refusal is paired with a CONTROL that differs in one input (the logged-in member) and runs the steps.
 *
 * Agent E (2026-11-29): the identity is read through the isolated-world evaluator (browserSecurity/isolatedPageEval;
 * the JSDOM window stands in for the world here - the isolation itself is proven against real Chromium in
 * browserSecurityAdversarial.test.ts), on the NEUTRAL identity page BEFORE the target, and every identity refusal is
 * terminal with target_visited: false (5th review finding 3).
 */
import { JSDOM } from 'jsdom';

jest.mock('../../services/rpaWorker/rpaSessionStore', () => ({
  restoreRpaSession: jest.fn(async () => ({ ok: true, state: { cookies: [], origins: [] }, keyId: '0123abcd', version: { updatedAt: '2026-11-28T10:00:00.000Z' } })),
  markRpaSessionReauthRequired: jest.fn(async () => ({ credentials_deleted: true, session_state: 'reauth_required' })),
}));
jest.mock('../../services/rpaWorker/selectorResolver', () => ({
  resolveSelector: jest.fn(async () => ({ click: jest.fn(async () => undefined) })),
  waitForAny: jest.fn(async () => true),
}));
jest.mock('../../services/rpaWorker/rpaCancellationChecker', () => {
  class RpaCancelledError extends Error {}
  return { makeCancellationChecker: () => async () => false, RpaCancelledError };
});
jest.mock('../../services/rpaWorker/rpaArtifactStore', () => ({ saveRpaArtifact: jest.fn(async () => null) }));
jest.mock('../../services/rpaWorker/rpaEnv', () => ({
  rpaEnvReady: async () => ({ ok: true }),
  isProbeFailure: () => false,
  loadPlaywrightModule: async () => ({ chromium: { launch: (...a: unknown[]) => mockLaunch(...a) } }),
}));
jest.mock('../../services/browserRuntime/browserLauncher', () => ({
  launchBrowser: async (o: { playwright: { chromium: { launch: () => unknown } } }) => o.playwright.chromium.launch(),
  releaseBrowserResources: async () => ({}),
}));
const mockLaunch = jest.fn();

import {
  checkRpaSessionAccountIdentity, observeRpaPageIdentity, verifyRpaSessionIdentity,
} from '../../services/rpaWorker/rpaSessionIdentity';
import { runRpaScript, type RpaScript } from '../../services/rpaWorker/rpaPlaywrightRunner';
import { markRpaSessionReauthRequired } from '../../services/rpaWorker/rpaSessionStore';
import { resolveSelector } from '../../services/rpaWorker/selectorResolver';
import { createIsolatedEvaluator } from '../../services/browserSecurity/isolatedPageEval';
import { RPA_IDENTITY_PAGE } from '../../services/browserSecurity/navigationPolicy';
import { secureBrowserDouble, type SecureBrowserDouble } from '../helpers/secureBrowserDouble';

const BOUND = 'ACoAAAboundMember0001';
const OTHER = 'ACoAAAotherMember0002';
const urn = (id: string) => `urn:li:fsd_profile:${id}`;
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
const FEED = 'https://www.linkedin.com/feed/update/urn:li:activity:1/';

/** A fake Playwright page whose evaluate() really runs the expression in a JSDOM window of `body`. */
function syntheticPage(body: string, url = FEED) {
  const served = `<!doctype html><html><body>${body}</body></html>`;
  const dom = new JSDOM(served, { url, runScripts: 'outside-only' });
  const w = dom.window as unknown as { eval: (s: string) => unknown };
  return {
    evaluate: jest.fn(async (expr: string) => w.eval(expr)),
    // the double's server bytes (the response body the page was served with; page scripts cannot change it)
    content: jest.fn(async () => served),
    goto: jest.fn(async () => undefined),
    waitForTimeout: jest.fn(async () => undefined),
    url: () => url,
    screenshot: jest.fn(async () => Buffer.from('')),
    close: jest.fn(async () => undefined),
  };
}

describe('PURE check', () => {
  it.each([
    ['the bound member', urn(BOUND), BOUND, 'match'],
    ['the bound member, bound as a urn', urn(BOUND), urn(BOUND), 'match'],
    ['another member', urn(OTHER), BOUND, 'mismatch'],
    ['no signal', null, BOUND, 'unreadable'],
    ['a malformed signal', 'urn:li:fsd_profile:x', BOUND, 'unreadable'],
    ['a bound id that is not a member id', urn(BOUND), 'acct-1', 'mismatch'],
  ])('linkedin, %s -> %s', (_n, memberUrn, bound, verdict) => {
    expect(checkRpaSessionAccountIdentity('linkedin', bound as string, { kind: 'linkedin_member', memberUrn: memberUrn as string | null }).verdict).toBe(verdict);
  });
  it('a platform with no identity probe is unverifiable (fail closed), whatever it shows', () => {
    for (const p of ['twitter', 'facebook', 'instagram', 'reddit']) {
      expect(checkRpaSessionAccountIdentity(p, BOUND, { kind: 'linkedin_member', memberUrn: urn(BOUND) })).toEqual({ verdict: 'unverifiable', code: 'RPA_SESSION_IDENTITY_UNVERIFIABLE' });
    }
    expect(checkRpaSessionAccountIdentity('LinkedIn', BOUND, { kind: 'linkedin_member', memberUrn: urn(BOUND) }).verdict).toBe('match');
  });
});

/** The isolated-world evaluator over a synthetic page (the double: the wrapped expression runs in its JSDOM window). */
const evaluatorOf = (page: { evaluate: (s: string) => Promise<unknown> }) => createIsolatedEvaluator(secureBrowserCdp(page));
function secureBrowserCdp(page: { evaluate: (s: string) => Promise<unknown> }) {
  return {
    async send(method: string, params: any = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      try { return { result: { value: await page.evaluate(params.expression) } }; } catch { return { exceptionDetails: {} }; }
    },
  };
}

describe('observe: THE reader evaluated (isolated-world evaluator) on the synthetic page', () => {
  it('reads exactly one Me member; two different Me members are unreadable (no single identity)', async () => {
    expect(await observeRpaPageIdentity('linkedin', evaluatorOf(syntheticPage(meCode(urn(BOUND)))))).toEqual({ kind: 'linkedin_member', memberUrn: urn(BOUND) });
    expect(await observeRpaPageIdentity('linkedin', evaluatorOf(syntheticPage(meCode(urn(BOUND)) + meCode(urn(OTHER)))))).toEqual({ kind: 'linkedin_member', memberUrn: null });
  });
  it('the reader leaves no global on the page; a page that PRE-DEFINES the reader global (impersonation) is unreadable', async () => {
    const page = syntheticPage(meCode(urn(BOUND)));
    expect(await observeRpaPageIdentity('linkedin', evaluatorOf(page))).toEqual({ kind: 'linkedin_member', memberUrn: urn(BOUND) });
    expect(await page.evaluate('typeof globalThis.omnivyraSalesNavReader + "/" + typeof globalThis.omnivyraProfileUrl')).toBe('undefined/undefined');
    // the page is logged in as OTHER, and its own script defines a fake reader that claims BOUND
    const spoof = syntheticPage(meCode(urn(OTHER)));
    await spoof.evaluate(`window.omnivyraSalesNavReader = { readMemberUrn: function () { return ${JSON.stringify(urn(BOUND))}; } }`);
    expect(await observeRpaPageIdentity('linkedin', evaluatorOf(spoof))).toEqual({ kind: 'linkedin_member', memberUrn: null });
    expect(await verifyRpaSessionIdentity('linkedin', BOUND, evaluatorOf(spoof))).toMatchObject({ verdict: 'unreadable' });
  });
  it('no evaluator (a raw page), a missing reader script, a throwing or oversized evaluation is unreadable, never a match', async () => {
    expect(await observeRpaPageIdentity('linkedin', null)).toEqual({ kind: 'linkedin_member', memberUrn: null });
    expect(await observeRpaPageIdentity('linkedin', evaluatorOf(syntheticPage(meCode(urn(BOUND)))), () => null)).toEqual({ kind: 'linkedin_member', memberUrn: null });
    expect(await observeRpaPageIdentity('linkedin', evaluatorOf({ evaluate: async () => { throw new Error('target closed'); } }))).toEqual({ kind: 'linkedin_member', memberUrn: null });
    expect(await observeRpaPageIdentity('linkedin', { evaluateJson: async () => ({ ok: true as const, json: JSON.stringify('x'.repeat(5000)) }) })).toEqual({ kind: 'linkedin_member', memberUrn: null });
    expect(await verifyRpaSessionIdentity('linkedin', BOUND, evaluatorOf(syntheticPage('<div>no bootstrap</div>')))).toMatchObject({ verdict: 'unreadable' });
  });
});

describe('the REAL runner: identity on the NEUTRAL page before the target (5th review finding 3)', () => {
  const task = (platform = 'linkedin', target = FEED) => ({
    tenant_id: 'org-1', organization_id: 'org-1', platform, action_type: 'like' as const,
    target_url: target, action_id: 'act-1', provider_account_id: BOUND,
  });
  const LIKE: RpaScript = { targetUrl: FEED, steps: [{ kind: 'click', selectors: [{ css: 'button.like' } as any] }] };
  let dbl: SecureBrowserDouble;
  const launchWith = (p: unknown) => { dbl = secureBrowserDouble(p); mockLaunch.mockResolvedValue(dbl.browser); };
  beforeEach(() => {
    mockLaunch.mockReset();
    (markRpaSessionReauthRequired as jest.Mock).mockClear();
    (resolveSelector as jest.Mock).mockClear();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('another member logged in -> RPA_SESSION_ACCOUNT_MISMATCH, TERMINAL, target never requested, the session wiped fenced, NO step', async () => {
    launchWith(syntheticPage(meCode(urn(OTHER))));
    const r = await runRpaScript(task(), LIKE);
    expect(r).toEqual({ success: false, terminal: true, target_visited: false, error: 'RPA_SESSION_ACCOUNT_MISMATCH' });
    expect(dbl.visited).toEqual([RPA_IDENTITY_PAGE.linkedin]);
    expect(markRpaSessionReauthRequired).toHaveBeenCalledWith(
      { organizationId: 'org-1', platform: 'linkedin', providerAccountId: BOUND, purpose: 'rpa_linkedin_action' }, 'account_mismatch',
      { source: 'rpa_runner' }, { updatedAt: '2026-11-28T10:00:00.000Z' });
    expect(resolveSelector).not.toHaveBeenCalled();
    // the identity read ran in an isolated world with universal access OFF
    expect(dbl.worlds.length).toBeGreaterThan(0);
    expect(dbl.worlds.every((w) => w.grantUniveralAccess === false)).toBe(true);
  });
  it('CONTROL: the bound member logged in -> identity page, THEN the target; the steps run; nothing is wiped', async () => {
    launchWith(syntheticPage(meCode(urn(BOUND))));
    const r = await runRpaScript(task(), LIKE);
    expect(r.success).toBe(true);
    expect(dbl.visited).toEqual([RPA_IDENTITY_PAGE.linkedin, FEED]);
    expect(resolveSelector).toHaveBeenCalled();
    expect(markRpaSessionReauthRequired).not.toHaveBeenCalled();
  });
  it('no identity on the page -> RPA_SESSION_IDENTITY_UNREADABLE, TERMINAL, target never requested, nothing wiped, no step', async () => {
    launchWith(syntheticPage('<div>nothing</div>'));
    expect(await runRpaScript(task(), LIKE)).toEqual({ success: false, terminal: true, target_visited: false, error: 'RPA_SESSION_IDENTITY_UNREADABLE' });
    expect(dbl.visited).toEqual([RPA_IDENTITY_PAGE.linkedin]);
    expect(markRpaSessionReauthRequired).not.toHaveBeenCalled();
    expect(resolveSelector).not.toHaveBeenCalled();
  });
  it('review MEDIUM 2 + re-review LOW 1: the served page names ANOTHER member but a page script rewrote the DOM to the bound one -> ACCOUNT_MISMATCH and the FENCED WIPE (mismatch before conflict), no step; control: the DOM alone claims the bound member', async () => {
    const p = syntheticPage(meCode(urn(OTHER)));
    await p.evaluate(`document.querySelector('code').textContent = ${JSON.stringify(JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: urn(BOUND), plainId: 1 }, included: [] }))}`);
    // FAILING CONTROL: a DOM-only read is fooled
    expect(await observeRpaPageIdentity('linkedin', evaluatorOf(p))).toEqual({ kind: 'linkedin_member', memberUrn: urn(BOUND) });
    launchWith(p);
    expect(await runRpaScript(task(), LIKE)).toEqual({ success: false, terminal: true, target_visited: false, error: 'RPA_SESSION_ACCOUNT_MISMATCH' });
    expect(markRpaSessionReauthRequired).toHaveBeenCalledWith(
      { organizationId: 'org-1', platform: 'linkedin', providerAccountId: BOUND, purpose: 'rpa_linkedin_action' }, 'account_mismatch',
      { source: 'rpa_runner' }, { updatedAt: '2026-11-28T10:00:00.000Z' });
    expect(dbl.visited).toEqual([RPA_IDENTITY_PAGE.linkedin]);
    expect(resolveSelector).not.toHaveBeenCalled();
  });
  it('re-review LOW 1: the server names the BOUND member but the DOM was forged to another -> UNREADABLE (conflict), nothing wiped; control above: server = another -> wipe', async () => {
    const p = syntheticPage(meCode(urn(BOUND)));
    await p.evaluate(`document.querySelector('code').textContent = ${JSON.stringify(JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: urn(OTHER), plainId: 1 }, included: [] }))}`);
    launchWith(p);
    expect(await runRpaScript(task(), LIKE)).toEqual({ success: false, terminal: true, target_visited: false, error: 'RPA_SESSION_IDENTITY_UNREADABLE' });
    expect(markRpaSessionReauthRequired).not.toHaveBeenCalled();
    expect(resolveSelector).not.toHaveBeenCalled();
  });
  it('review LOW 9: a TRANSPORT failure on the neutral page (HTTP 503) is RETRYABLE (not terminal), target never requested; control: a wrong account stays terminal', async () => {
    const p = syntheticPage(meCode(urn(BOUND)));
    dbl = secureBrowserDouble(p, { statusFor: (u) => (u === RPA_IDENTITY_PAGE.linkedin ? 503 : 200) });
    mockLaunch.mockResolvedValue(dbl.browser);
    const r = await runRpaScript(task(), LIKE);
    expect(r).toEqual({ success: false, target_visited: false, error: 'RPA_IDENTITY_PAGE_UNCONFIRMED' });
    expect((r as { terminal?: boolean }).terminal).toBeUndefined();
    expect(dbl.visited).toEqual([RPA_IDENTITY_PAGE.linkedin]);
    expect(markRpaSessionReauthRequired).not.toHaveBeenCalled();
    // CONTROL: the identity was READ and is another member -> terminal (never retried)
    launchWith(syntheticPage(meCode(urn(OTHER))));
    expect(await runRpaScript(task(), LIKE)).toMatchObject({ terminal: true, error: 'RPA_SESSION_ACCOUNT_MISMATCH' });
  });
  it('review LOW 9: the target URL changed after load (pushState) to a page that is NOT an action target -> RPA_TARGET_URL_DIVERGED, no step; control: same divergence to an allowed target proceeds', async () => {
    const IDENTITY = RPA_IDENTITY_PAGE.linkedin;
    const p = syntheticPage(meCode(urn(BOUND)), IDENTITY);              // page.url() stays on /feed/ (not a target)
    dbl = secureBrowserDouble(p, { responseUrlFor: (u) => u });          // the network URL is what was navigated
    mockLaunch.mockResolvedValue(dbl.browser);
    expect(await runRpaScript(task(), LIKE)).toEqual({ success: false, target_visited: true, error: 'RPA_TARGET_URL_DIVERGED' });
    expect(resolveSelector).not.toHaveBeenCalled();
    // CONTROL: the page URL diverges to ANOTHER allowed action target -> the steps run
    const OTHER_POST = 'https://www.linkedin.com/posts/someone_activity-2/';
    const p2 = syntheticPage(meCode(urn(BOUND)), OTHER_POST);
    dbl = secureBrowserDouble(p2, { responseUrlFor: (u) => (u === IDENTITY ? OTHER_POST : u) });
    mockLaunch.mockResolvedValue(dbl.browser);
    expect((await runRpaScript(task(), LIKE)).success).toBe(true);
    expect(resolveSelector).toHaveBeenCalled();
  });
  it('a platform with no identity probe is refused BEFORE any browser launch (TERMINAL, RPA_SESSION_IDENTITY_UNVERIFIABLE)', async () => {
    launchWith(syntheticPage(meCode(urn(BOUND)), 'https://x.example.invalid/status/1'));
    expect(await runRpaScript(task('twitter', 'https://x.example.invalid/status/1'), { ...LIKE, targetUrl: 'https://x.example.invalid/status/1' }))
      .toEqual({ success: false, terminal: true, target_visited: false, error: 'RPA_SESSION_IDENTITY_UNVERIFIABLE' });
    expect(mockLaunch).not.toHaveBeenCalled();
    expect(resolveSelector).not.toHaveBeenCalled();
  });
  it.each([
    ['an internal address', 'http://10.0.0.5/'],
    ['a file URL', 'file:///etc/passwd'],
    ['a javascript URL', 'javascript:alert(1)'],
    ['an IP literal over https', 'https://127.0.0.1/feed/update/x'],
    ['another host', 'https://evil.example/feed/update/x'],
    ['a LinkedIn PROFILE (a profile view would be recorded)', 'https://www.linkedin.com/in/someone/'],
  ])('a target off the allow-list (%s) is refused BEFORE any launch (RPA_TARGET_URL_NOT_ALLOWED, terminal)', async (_n, url) => {
    launchWith(syntheticPage(meCode(urn(BOUND))));
    expect(await runRpaScript(task('linkedin', url), { ...LIKE, targetUrl: url }))
      .toEqual({ success: false, terminal: true, target_visited: false, error: 'RPA_TARGET_URL_NOT_ALLOWED' });
    expect(mockLaunch).not.toHaveBeenCalled();
  });
});
