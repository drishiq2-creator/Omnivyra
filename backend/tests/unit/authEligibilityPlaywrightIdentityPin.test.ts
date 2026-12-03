/**
 * Round 4 (Agent A) - PIN: the Playwright engine's provider evidence is E's identity on the NEUTRAL page, verified
 * BEFORE any target page exists, and only a 'match' yields a session.
 *
 *   openSalesNavReaderSession (E, browserSecurity/salesNavReaderSession.ts): the page reader (the only thing that ever
 *     requests a list / search page) is created ONLY after verifyIdentityOnNeutralPage answered 'match'; every other
 *     verdict refuses with targetVisited false and creates no reader.
 *   salesNavReaderSessionPort (A): passes E's refusal on as the auth / transient vocabulary, and on ok hands over the
 *     run's bound member as observedMemberId - which the dispatcher then re-checks (authEligibilityPlaywrightDispatch).
 * The launcher, secure context, identity probe and reader factory are module doubles (no browser, no network).
 * Failing control: make openSalesNavReaderSession create the reader before (or regardless of) the identity verdict ->
 * the "reader never created" assertions fail; the it.each covers every non-match verdict.
 */
jest.mock('../../services/browserRuntime/browserLauncher', () => ({
  launchBrowser: jest.fn(async () => ({ close: async () => undefined })),
  releaseBrowserResources: jest.fn(async () => undefined),
}));
jest.mock('../../services/browserSecurity/secureBrowserContext', () => ({
  secureLaunchOptions: jest.fn(async () => ({ proxy: { server: 'http://127.0.0.1:1' }, extraArgs: [], egress: { close: async () => undefined, stats: () => ({ allowed: 0, refused: 0 }) } })),
  createSecureContext: jest.fn(async () => ({ context: {}, page: {}, target: { isClosed: () => false }, blockedHosts: () => [], close: async () => undefined })),
}));
jest.mock('../../services/rpaWorker/rpaSessionIdentity', () => ({ verifyIdentityOnNeutralPage: jest.fn() }));
jest.mock('../../services/rpaWorker/salesNavPlaywrightReader', () => ({ createSalesNavPlaywrightReader: jest.fn() }));

import { openSalesNavReaderSession } from '../../services/browserSecurity/salesNavReaderSession';
import { salesNavReaderSessionPort } from '../../services/workerDispatch/salesNavReaderSessionPort';
import { verifyIdentityOnNeutralPage } from '../../services/rpaWorker/rpaSessionIdentity';
import { createSalesNavPlaywrightReader } from '../../services/rpaWorker/salesNavPlaywrightReader';

const verify = verifyIdentityOnNeutralPage as jest.Mock;
const makeReader = createSalesNavPlaywrightReader as jest.Mock;
const MEMBER = 'ACoAAAauthPinMember1';
const URN = `urn:li:fsd_profile:${MEMBER}`;
const order: string[] = [];

beforeEach(() => {
  order.length = 0;
  verify.mockReset();
  makeReader.mockReset();
  makeReader.mockImplementation(() => { order.push('reader'); return { ok: true, readPage: jest.fn() }; });
});
const open = () => openSalesNavReaderSession({ actingMemberUrn: URN, urlKind: 'lead_list', storageState: {}, deps: { readerScript: () => '/* r */' } });

describe('E: only an identity MATCH on the neutral page creates the page reader', () => {
  it('CONTROL: match -> ok, and the identity was verified BEFORE the reader existed', async () => {
    verify.mockImplementation(async () => { order.push('identity'); return { verdict: 'match' }; });
    const r = await open();
    expect(r.ok).toBe(true);
    expect(order).toEqual(['identity', 'reader']);
    expect(verify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ boundProviderAccountId: URN }));
  });
  it.each([
    [{ verdict: 'mismatch', code: 'RPA_SESSION_ACCOUNT_MISMATCH' }],
    [{ verdict: 'login_wall', code: 'RPA_SESSION_LOGIN_WALL' }],
    [{ verdict: 'unreadable', code: 'RPA_SESSION_IDENTITY_UNREADABLE' }],
    [{ verdict: 'unverifiable', code: 'RPA_SESSION_IDENTITY_UNVERIFIABLE' }],
    [{ verdict: 'navigation_failed', code: 'RPA_IDENTITY_PAGE_UNCONFIRMED' }],
    [{ verdict: 'navigation_refused', code: 'RPA_IDENTITY_PAGE_NOT_ALLOWED' }],
  ])('%j -> refused with that code, targetVisited false, NO reader created', async (v) => {
    verify.mockResolvedValue(v);
    expect(await open()).toEqual({ ok: false, code: v.code, targetVisited: false, identityPageVisited: true });
    expect(makeReader).not.toHaveBeenCalled();
  });
  it('a THROWING identity probe is not a match (refused, no reader)', async () => {
    verify.mockRejectedValue(new Error('boom'));
    expect(await open()).toMatchObject({ ok: false, code: 'RPA_IDENTITY_PAGE_UNCONFIRMED' });
    expect(makeReader).not.toHaveBeenCalled();
  });
});

describe('A\'s port: E\'s verdict becomes the dispatcher\'s evidence', () => {
  const restore = jest.fn(async () => ({ ok: true, state: {}, keyId: 'k', version: { updatedAt: 'v' }, boundByUserId: 'u-pin' }));
  const port = () => salesNavReaderSessionPort({ restore: restore as never, wipe: jest.fn(async () => ({ wiped: true })) as never, readerScript: () => '/* r */' });
  it('CONTROL: match -> a session whose observedMemberId is the bound member', async () => {
    verify.mockResolvedValue({ verdict: 'match' });
    const r = await port().open({ organizationId: 'org-pin', memberId: URN, urlKind: 'lead_list', userId: 'u-pin' });
    expect(r).toMatchObject({ ok: true, session: { observedMemberId: MEMBER } });
  });
  it.each([
    ['RPA_SESSION_ACCOUNT_MISMATCH', 'identity_mismatch'],
    ['RPA_SESSION_LOGIN_WALL', 'login_wall'],
    ['RPA_SESSION_IDENTITY_UNREADABLE', 'session_invalid'],
  ])('%s -> no session (%s): the dispatcher pauses auth_expired, nothing is ever read', async (code, failure) => {
    verify.mockResolvedValue({ verdict: 'x', code });
    expect(await port().open({ organizationId: 'org-pin', memberId: URN, urlKind: 'lead_list', userId: 'u-pin' })).toEqual({ ok: false, code: failure });
    expect(makeReader).not.toHaveBeenCalled();
  });
});
