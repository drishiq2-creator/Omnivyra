/**
 * W2 (integration, 2026-11-29): salesNavDispatchWiring.startSalesNavDispatch hands the dispatcher the OTHER agents'
 * production ports instead of the *_NOT_WIRED defaults:
 *   governance    B evaluateExecutionGovernance(ctx, 'rpa')
 *   entitlement   C decideSalesNavRunEntitlement({ organizationId, runId })   (units 0)
 *   readerSession E openSalesNavReaderSession via salesNavReaderSessionPort (restore exactly (org, linkedin, member);
 *                 login wall / mismatch wipe fenced on the restored version; E's codes -> A's vocabulary)
 * Every port is asserted THROUGH the deps startSalesNavDispatch passes (captured from createSalesNavDispatcher).
 * Failing control: the pre-W2 salesNavDispatchWiring.ts -> every test in this file except the flag test fails
 * (governance_not_wired / entitlement_not_wired / not_wired answers; C, B and E never asked).
 */
const created: { deps: any } = { deps: null };
jest.mock('../../services/workerDispatch/salesNavDispatchLoop', () => ({
  createSalesNavDispatcher: jest.fn((deps: unknown) => { created.deps = deps; return { start: jest.fn(), stop: jest.fn(), idle: jest.fn() }; }),
}));
jest.mock('../../services/workerDispatch/workerIdentity', () => ({
  workerIdentity: jest.fn(() => ({ workerId: 'w-1', bootNonce: 'n-1', owner: 'worker:w-1:n-1' })),
}));
jest.mock('../../services/automationControlPlane/executionGovernance', () => ({
  evaluateExecutionGovernance: jest.fn(async () => ({ decision: 'closed', reason: 'legal_not_cleared' })),
}));
jest.mock('../../services/entitlement/entitlementDecision', () => ({
  decideSalesNavRunEntitlement: jest.fn(async () => ({ decision: 'unavailable', reason: 'plan_unreadable' })),
}));
jest.mock('../../services/browserSecurity/salesNavReaderSession', () => ({
  openSalesNavReaderSession: jest.fn(async () => ({ ok: false, code: 'RPA_BROWSER_LAUNCH_FAILED', targetVisited: false, identityPageVisited: false })),
}));
jest.mock('../../services/rpaWorker/rpaSessionStore', () => ({
  restoreRpaSession: jest.fn(async () => ({ ok: false, reason: 'not_found' })),
  markRpaSessionReauthRequired: jest.fn(async () => ({ wiped: true })),
}));
jest.mock('../../services/rpaWorker/salesNavReaderScript', () => ({ loadSalesNavReaderScript: jest.fn(() => '/* reader */') }));

import { startSalesNavDispatch } from '../../services/workerDispatch/salesNavDispatchWiring';
import { salesNavWorkerDispatchEnabled } from '../../services/workerDispatch/dispatchFlag';
import { evaluateExecutionGovernance } from '../../services/automationControlPlane/executionGovernance';
import { decideSalesNavRunEntitlement } from '../../services/entitlement/entitlementDecision';
import { openSalesNavReaderSession } from '../../services/browserSecurity/salesNavReaderSession';
import { markRpaSessionReauthRequired, restoreRpaSession } from '../../services/rpaWorker/rpaSessionStore';
import { loadSalesNavReaderScript } from '../../services/rpaWorker/salesNavReaderScript';

const gov = evaluateExecutionGovernance as jest.Mock;
const ent = decideSalesNavRunEntitlement as jest.Mock;
const openE = openSalesNavReaderSession as jest.Mock;
const restore = restoreRpaSession as jest.Mock;
const wipe = markRpaSessionReauthRequired as jest.Mock;
const script = loadSalesNavReaderScript as jest.Mock;

const ORG = '00000000-0000-4000-8000-0000000000d2';
const RUN = '00000000-0000-4000-8000-0000000000d3';
const MEMBER = 'ACoAAAw2Member000001';
const KEY = { organizationId: ORG, platform: 'linkedin', providerAccountId: MEMBER, purpose: 'salesnav_read' };   // C1
const VERSION = { updatedAt: '2026-11-29T10:00:00Z' };
const STATE = { cookies: [], origins: [] };
const ctx = { organizationId: ORG, initiatedBy: 'user-d2' };

const deps = () => {
  created.deps = null;
  expect(startSalesNavDispatch()).not.toBeNull();
  return created.deps;
};
const RUN_USER = 'user-d2';
const openFor = (urlKind = 'lead_list', memberId: string = MEMBER, userId: string | null = RUN_USER) =>
  deps().readerSession.open({ organizationId: ORG, memberId, urlKind, userId });

beforeEach(() => {
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  for (const m of [gov, ent, openE, restore, wipe]) m.mockClear();
  restore.mockResolvedValue({ ok: true, state: STATE, keyId: 'k1', version: VERSION, boundByUserId: RUN_USER });
  script.mockReturnValue('/* reader */');
});

describe('W2 governance: B decides before every claim', () => {
  it.each([
    [{ decision: 'open', reason: 'cleared' }, { decision: 'open' }],
    [{ decision: 'closed', reason: 'legal_not_cleared' }, { decision: 'closed', reason: 'legal_not_cleared' }],
    [{ decision: 'unreadable', reason: 'tpig_agreement:unreadable' }, { decision: 'unreadable', reason: 'tpig_agreement:unreadable' }],
  ])('B %j -> the port %j, asked for the rpa engine', async (b, expected) => {
    gov.mockResolvedValueOnce(b);
    expect(await deps().governance(ctx, 'rpa')).toEqual(expected);
    expect(gov).toHaveBeenCalledWith(ctx, 'rpa');
  });
});

describe('W2 entitlement: C decides after the claim (units 0, keyed by the run)', () => {
  const req = { organizationId: ORG, resource: 'automation_executions', requestKey: `salesnav_run:${RUN}`, units: 0 };
  it.each([
    [{ decision: 'allowed' }, { decision: 'allowed' }],
    [{ decision: 'quota_exceeded', periodEnd: '2026-12-01T00:00:00Z' }, { decision: 'quota_exceeded', periodEnd: '2026-12-01T00:00:00Z' }],
    [{ decision: 'unavailable', reason: 'timeout' }, { decision: 'unavailable', reason: 'timeout' }],
  ])('C %j -> %j', async (c, expected) => {
    ent.mockResolvedValueOnce(c);
    expect(await deps().entitlement(req)).toEqual(expected);
    expect(ent).toHaveBeenCalledWith({ organizationId: ORG, runId: RUN });
  });
  it('a malformed key never reaches C (unavailable)', async () => {
    expect(await deps().entitlement({ ...req, requestKey: 'x' })).toEqual({ decision: 'unavailable', reason: 'invalid_request' });
    expect(ent).not.toHaveBeenCalled();
  });
});

describe('W2 reader session: E\'s opener behind A\'s port', () => {
  it('ready = the reader script is present; control: absent -> false', async () => {
    expect(await deps().readerSession.ready()).toBe(true);
    script.mockReturnValue(null);
    expect(await deps().readerSession.ready()).toBe(false);
  });

  it('restores exactly (org, linkedin, member) and opens E with the member URN, the reader url kind and that state', async () => {
    const readPage = jest.fn(); const close = jest.fn(async () => undefined);
    openE.mockResolvedValueOnce({ ok: true, readPage, readerVersion: 'v-reader', isAvailable: () => true, diagnostics: () => ({}), close });
    const r = await openFor('people_search', `urn:li:fsd_profile:${MEMBER}`);
    expect(restore).toHaveBeenCalledWith(KEY);
    expect(openE).toHaveBeenCalledWith({ actingMemberUrn: `urn:li:fsd_profile:${MEMBER}`, urlKind: 'search', storageState: STATE });
    // disconnect: E's readPage is wrapped by the per-page stored-session re-check (salesNavReaderSessionRevokedMidDrive.test.ts)
    expect(r).toMatchObject({ ok: true, session: { observedMemberId: MEMBER, readerVersion: 'v-reader' } });
    expect(typeof r.session.readPage).toBe('function');
    await r.session.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(wipe).not.toHaveBeenCalled();
  });

  it.each([
    ['RPA_SESSION_LOGIN_WALL', 'login_wall', 'login_wall'],
    ['RPA_SESSION_ACCOUNT_MISMATCH', 'identity_mismatch', 'account_mismatch'],
  ])('%s -> %s and the stored session is wiped (%s) fenced on the RESTORED version', async (code, failure, reason) => {
    openE.mockResolvedValueOnce({ ok: false, code, targetVisited: false, identityPageVisited: true });
    expect(await openFor()).toEqual({ ok: false, code: failure });
    expect(wipe).toHaveBeenCalledWith(KEY, reason, { source: 'salesnav_dispatch' }, VERSION);
  });

  it.each([
    ['RPA_SESSION_IDENTITY_UNREADABLE', 'session_invalid'],
    ['RPA_IDENTITY_PAGE_UNCONFIRMED', 'env_not_ready'],
    ['RPA_IDENTITY_PAGE_NOT_ALLOWED', 'env_not_ready'],
    ['RPA_SALESNAV_READER_MISSING', 'reader_missing'],
    ['RPA_EGRESS_GUARD_UNAVAILABLE', 'env_not_ready'],
    ['RPA_BROWSER_LAUNCH_FAILED', 'launch_failed'],
    ['RPA_ISOLATION_UNAVAILABLE', 'isolation_unavailable'],
  ])('CONTROL: %s -> %s, nothing wiped', async (code, failure) => {
    openE.mockResolvedValueOnce({ ok: false, code, targetVisited: false, identityPageVisited: false });
    expect(await openFor()).toEqual({ ok: false, code: failure });
    expect(wipe).not.toHaveBeenCalled();
  });

  it.each([
    [{ ok: false, reason: 'not_found' }, 'no_session'],
    [{ ok: false, reason: 'read_failed' }, 'env_not_ready'],
    [{ ok: false, reason: 'expired' }, 'session_invalid'],
  ])('restore %j -> %s; E is never opened', async (answer, failure) => {
    restore.mockResolvedValueOnce(answer);
    expect(await openFor()).toEqual({ ok: false, code: failure });
    expect(openE).not.toHaveBeenCalled();
  });

  // P0-5 (review finding 2): the binder is checked on the row actually restored, not only at eligibility time
  it.each([
    ['another user rebound the member', 'user-OTHER'],
    ['the binder is unknown', null],
  ])('the restored login was bound by %s -> no_session; E is never opened, nothing wiped', async (_n, binder) => {
    restore.mockResolvedValueOnce({ ok: true, state: STATE, keyId: 'k1', version: VERSION, boundByUserId: binder });
    expect(await openFor()).toEqual({ ok: false, code: 'no_session' });
    expect(openE).not.toHaveBeenCalled();
    expect(wipe).not.toHaveBeenCalled();
  });
  it('a run with no user -> no_session before any restore', async () => {
    expect(await openFor('lead_list', MEMBER, null)).toEqual({ ok: false, code: 'no_session' });
    expect(await openFor('lead_list', MEMBER, '')).toEqual({ ok: false, code: 'no_session' });
    expect(restore).not.toHaveBeenCalled();
  });
  it('CONTROL: the run owner own login (binder = run user) opens', async () => {
    openE.mockResolvedValueOnce({ ok: true, readPage: jest.fn(), readerVersion: 'v', isAvailable: () => true, diagnostics: () => ({}), close: jest.fn(async () => undefined) });
    expect(await openFor()).toMatchObject({ ok: true });
    expect(openE).toHaveBeenCalledTimes(1);
  });

  it('an invalid member -> no_session and an unknown url kind -> reader_missing, before any restore', async () => {
    expect(await openFor('lead_list', 'not a member')).toEqual({ ok: false, code: 'no_session' });
    expect(await openFor('company_search')).toEqual({ ok: false, code: 'reader_missing' });
    expect(restore).not.toHaveBeenCalled();
  });
});

describe('the dispatch switch stays OFF by default', () => {
  it('strict \'true\' only', () => {
    expect(salesNavWorkerDispatchEnabled({})).toBe(false);
    expect(salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: 'TRUE' })).toBe(false);
    expect(salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: 'true' })).toBe(true);
  });
});
