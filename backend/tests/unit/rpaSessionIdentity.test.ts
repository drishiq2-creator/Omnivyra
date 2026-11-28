/**
 * Workstream B - server-side account identity of a RESTORED session (rpaWorker/rpaSessionIdentity.ts) and its use by
 * the REAL runner (rpaPlaywrightRunner.runRpaScript). The page's identity signal is read by THE ONE reader
 * (lib/salesnav/salesNavPageReader.js readMemberUrn), evaluated for real in a JSDOM window holding a SYNTHETIC page:
 * the fake Playwright page's evaluate(expression) runs the expression in that window. No browser, no network, no real
 * site, no real session (the store is stubbed; the wipe call is asserted).
 *
 * Every refusal is paired with a CONTROL that differs in one input (the logged-in member) and runs the steps.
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

const BOUND = 'ACoAAAboundMember0001';
const OTHER = 'ACoAAAotherMember0002';
const urn = (id: string) => `urn:li:fsd_profile:${id}`;
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
const FEED = 'https://www.linkedin.com/feed/update/urn:li:activity:1/';

/** A fake Playwright page whose evaluate() really runs the expression in a JSDOM window of `body`. */
function syntheticPage(body: string, url = FEED) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { url, runScripts: 'outside-only' });
  const w = dom.window as unknown as { eval: (s: string) => unknown };
  return {
    evaluate: jest.fn(async (expr: string) => w.eval(expr)),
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

describe('observe: THE reader evaluated on the synthetic page', () => {
  it('reads exactly one Me member; two different Me members are unreadable (no single identity)', async () => {
    expect(await observeRpaPageIdentity('linkedin', syntheticPage(meCode(urn(BOUND))))).toEqual({ kind: 'linkedin_member', memberUrn: urn(BOUND) });
    expect(await observeRpaPageIdentity('linkedin', syntheticPage(meCode(urn(BOUND)) + meCode(urn(OTHER))))).toEqual({ kind: 'linkedin_member', memberUrn: null });
  });
  it('the reader leaves no global on the page; a page that PRE-DEFINES the reader global (impersonation) is unreadable', async () => {
    const page = syntheticPage(meCode(urn(BOUND)));
    expect(await observeRpaPageIdentity('linkedin', page)).toEqual({ kind: 'linkedin_member', memberUrn: urn(BOUND) });
    expect(await page.evaluate('typeof globalThis.omnivyraSalesNavReader + "/" + typeof globalThis.omnivyraProfileUrl')).toBe('undefined/undefined');
    // the page itself is logged in as OTHER, and its own script defines a fake reader that claims BOUND
    const spoof = syntheticPage(meCode(urn(OTHER)));
    await spoof.evaluate(`window.omnivyraSalesNavReader = { readMemberUrn: function () { return ${JSON.stringify(urn(BOUND))}; } }`);
    expect(await observeRpaPageIdentity('linkedin', spoof)).toEqual({ kind: 'linkedin_member', memberUrn: null });
    expect(await verifyRpaSessionIdentity('linkedin', BOUND, spoof)).toMatchObject({ verdict: 'unreadable' });
  });
  it('a missing reader script or a throwing page is unreadable, never a match', async () => {
    expect(await observeRpaPageIdentity('linkedin', syntheticPage(meCode(urn(BOUND))), () => null)).toEqual({ kind: 'linkedin_member', memberUrn: null });
    expect(await observeRpaPageIdentity('linkedin', { evaluate: async () => { throw new Error('target closed'); } })).toEqual({ kind: 'linkedin_member', memberUrn: null });
    expect(await verifyRpaSessionIdentity('linkedin', BOUND, syntheticPage('<div>no bootstrap</div>'))).toMatchObject({ verdict: 'unreadable' });
  });
});

describe('the REAL runner uses the restored session only for the bound account', () => {
  const task = (platform = 'linkedin') => ({
    tenant_id: 'org-1', organization_id: 'org-1', platform, action_type: 'like' as const,
    target_url: FEED, action_id: 'act-1', provider_account_id: BOUND,
  });
  const LIKE: RpaScript = { targetUrl: FEED, steps: [{ kind: 'click', selectors: [{ css: 'button.like' } as any] }] };
  const launchWith = (p: unknown) => mockLaunch.mockResolvedValue({
    newContext: async () => ({ newPage: async () => p, close: async () => undefined }), close: async () => undefined,
  });
  beforeEach(() => {
    mockLaunch.mockReset();
    (markRpaSessionReauthRequired as jest.Mock).mockClear();
    (resolveSelector as jest.Mock).mockClear();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('another member logged in -> RPA_SESSION_ACCOUNT_MISMATCH, the session is wiped fenced on the restored version, NO step runs', async () => {
    launchWith(syntheticPage(meCode(urn(OTHER))));
    const r = await runRpaScript(task(), LIKE);
    expect(r).toEqual({ success: false, error: 'RPA_SESSION_ACCOUNT_MISMATCH' });
    expect(markRpaSessionReauthRequired).toHaveBeenCalledWith(
      { organizationId: 'org-1', platform: 'linkedin', providerAccountId: BOUND }, 'account_mismatch',
      { source: 'rpa_runner' }, { updatedAt: '2026-11-28T10:00:00.000Z' });
    expect(resolveSelector).not.toHaveBeenCalled();
  });
  it('CONTROL: the bound member logged in -> the steps run and the task succeeds; nothing is wiped', async () => {
    launchWith(syntheticPage(meCode(urn(BOUND))));
    const r = await runRpaScript(task(), LIKE);
    expect(r.success).toBe(true);
    expect(resolveSelector).toHaveBeenCalled();
    expect(markRpaSessionReauthRequired).not.toHaveBeenCalled();
  });
  it('no identity on the page -> RPA_SESSION_IDENTITY_UNREADABLE, nothing wiped, no step', async () => {
    launchWith(syntheticPage('<div>nothing</div>'));
    expect(await runRpaScript(task(), LIKE)).toEqual({ success: false, error: 'RPA_SESSION_IDENTITY_UNREADABLE' });
    expect(markRpaSessionReauthRequired).not.toHaveBeenCalled();
    expect(resolveSelector).not.toHaveBeenCalled();
  });
  it('a platform with no identity probe never uses a restored session (RPA_SESSION_IDENTITY_UNVERIFIABLE)', async () => {
    launchWith(syntheticPage(meCode(urn(BOUND)), 'https://x.example.invalid/status/1'));
    expect(await runRpaScript(task('twitter'), { ...LIKE, targetUrl: 'https://x.example.invalid/status/1' }))
      .toEqual({ success: false, error: 'RPA_SESSION_IDENTITY_UNVERIFIABLE' });
    expect(resolveSelector).not.toHaveBeenCalled();
  });
});
