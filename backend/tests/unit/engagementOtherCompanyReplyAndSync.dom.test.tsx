/**
 * @jest-environment jsdom
 *
 * G D2 conditions (review of 95598717f..be9c073d9), both latent tenant / delivery defects on the Engagement page:
 *
 * C-5: runPlatformSyncAndRefresh (the Refresh workspace button and the inbox sync-notice action reach it through
 *      handleRefresh) woke the extension (pollExtensionCommandsNow), queued a server sync and triggered platform syncs
 *      with NO company check. Inert today only because BROWSER_SYNC_SUSPENDED is true - so this suite mocks the
 *      suspension OFF, proving the guard for the un-suspend day. With another company's session: no wake, no queue,
 *      no sync; this company's inbox DATA refresh still runs.
 *
 * C-6: useReply POSTed /api/engagement/reply (which QUEUES a community_ai_actions row) before the other-company guard
 *      threw, then cancelled best-effort and said "could not start" - a cancel that failed left a queued reply the user
 *      would send again (a duplicate DM later). Now:
 *        - browser mode known up front (the capability says mode 'browser') + another company -> refused, NO POST;
 *        - mode known only after the POST -> the cancel outcome is checked: unconfirmed (network error / !res.ok) says
 *          the reply MAY STILL BE QUEUED and to check before resending - never an invitation to try again.
 * Controls: this company, an older build (no orgId).
 */
import { act, renderHook, waitFor } from '@testing-library/react';

jest.mock('@/lib/engagement/browserSyncSuspension', () => ({
  BROWSER_SYNC_SUSPENDED: false,
  BROWSER_SYNC_SUSPENDED_NOTICE: 'suspended (test: OFF)',
}));
const mockServerSync = jest.fn();
jest.mock('@/components/engagement/inbox/helpers', () => {
  const actual = jest.requireActual('@/components/engagement/inbox/helpers');
  return {
    ...actual,
    requestServerPlatformSync: (...a: unknown[]) => mockServerSync(...a),
    readServerPlatformSyncStatus: jest.fn(async () => ({ platforms: {} })),
  };
});
jest.mock('@/lib/engagementTelemetry', () => ({ trackEngagementEvent: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useInboxOrchestrator } = require('../../../hooks/useInboxOrchestrator');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useReply } = require('../../../hooks/useReply');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const assist = require('../../../hooks/useBrowserAssist');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const suspension = require('@/lib/engagement/browserSyncSuspension');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SESSIONS: Array<[string, unknown]> = [['this company', { isAuthenticated: true, orgId: COMPANY }], ['an older build (no orgId)', { isAuthenticated: true }]];
const otherCo = (auth: unknown) => assist.extensionCompanyState(auth, COMPANY) === 'other_company';

beforeEach(() => { mockServerSync.mockReset(); mockServerSync.mockResolvedValue({ requested_at: new Date().toISOString(), commands: [] }); });

it('precondition: the suspension is mocked OFF (the guard below is proven for the un-suspend day)', () => {
  expect(suspension.BROWSER_SYNC_SUSPENDED).toBe(false);
});

function orchestrator(auth: unknown) {
  const d = {
    poll: jest.fn(async () => ({})), trigger: jest.fn(async () => ({})), refresh: jest.fn(), refreshCounts: jest.fn(),
    refreshWorkQueue: jest.fn(), refreshLinkedInOverview: jest.fn(), setTrust: jest.fn(),
  };
  const hook = renderHook(() => useInboxOrchestrator({
    organizationId: COMPANY, router: { query: {}, push: jest.fn(), replace: jest.fn(), pathname: '/engagement' } as any,
    items: [], error: null, loading: false, refresh: d.refresh, patchThread: jest.fn(), messages: [], refreshMessages: jest.fn(),
    refreshCounts: d.refreshCounts, refreshWorkQueue: d.refreshWorkQueue,
    pollExtensionCommandsNow: d.poll, triggerPlatformSync: d.trigger, refreshLinkedInOverview: d.refreshLinkedInOverview,
    setBrowserAssistError: jest.fn(), platformSyncTrust: { status: 'idle', lastSyncedAt: null, message: null } as any,
    setPlatformSyncTrust: d.setTrust, attemptedExtensionAuthRef: { current: null }, lastPlatformSyncAtRef: { current: 0 },
    selectedPlatform: 'all', setSelectedPlatform: jest.fn(), selectedThread: null, setSelectedThread: jest.fn(),
    setMobileTab: jest.fn(), setAiDrawerOpen: jest.fn(), authorFilter: null, threadIdFromUrl: null,
    filteredItems: [], visibleQueueItems: [], actionableThreads: 0, syncableBrowserPlatforms: ['linkedin', 'facebook'],
    getBrowserActionPlatform: (p: string) => p, handleLike: jest.fn(),
    extensionForOtherCompany: otherCo(auth),
  }));
  return { ...hook, d };
}

describe('C-5: runPlatformSyncAndRefresh is the ONE choke point for the company check', () => {
  it('another company: Refresh workspace wakes nothing, queues nothing, syncs nothing - but refreshes THIS company\'s inbox data', async () => {
    const { result, d } = orchestrator({ isAuthenticated: true, orgId: OTHER });
    await act(async () => { await result.current.handleRefresh(); });
    await act(async () => { await result.current.runPlatformSyncAndRefresh(['linkedin', 'facebook']); });
    expect(d.poll).not.toHaveBeenCalled();
    expect(mockServerSync).not.toHaveBeenCalled();
    expect(d.trigger).not.toHaveBeenCalled();
    expect(d.refresh).toHaveBeenCalled();                      // the data refresh for this company still runs
    const lastTrust = d.setTrust.mock.calls.map((c: any[]) => (typeof c[0] === 'function' ? c[0]({ lastSyncedAt: null }) : c[0])).pop();
    expect(lastTrust.message).toMatch(/another company/);
  });
  it.each(SESSIONS)('CONTROL: %s -> the sync queues, wakes and triggers as before', async (_n, auth) => {
    const { result, d } = orchestrator(auth);
    act(() => { void result.current.runPlatformSyncAndRefresh(['linkedin', 'facebook']); });
    await waitFor(() => expect(mockServerSync).toHaveBeenCalledWith(COMPANY, ['linkedin']));
    await waitFor(() => expect(d.poll).toHaveBeenCalled());
    await waitFor(() => expect(d.trigger).toHaveBeenCalledWith('facebook'));
  });
});

// ---- C-6 ------------------------------------------------------------------------------------------------------

type FetchPlan = { cancel: 'ok' | 'not_ok' | 'network' };
function replyHook(auth: unknown, plan: FetchPlan, extra: { bootstrapThrows?: boolean; browserEnabled?: boolean; dispatched?: number; replyStatus?: number; replyBody?: unknown; replyReject?: boolean; replyHtml?: boolean } = {}) {
  const calls: string[] = [];
  (global as any).fetch = jest.fn(async (url: string) => {
    calls.push(String(url));
    if (String(url).startsWith('/api/engagement/reply')) {
      if (extra.replyReject) throw new TypeError('Failed to fetch');
      if (extra.replyStatus) return { ok: extra.replyStatus < 300, status: extra.replyStatus, statusText: 'x', json: async () => { if (extra.replyHtml) throw new SyntaxError('Unexpected token <'); return extra.replyBody; } };
      return { ok: true, status: 202, json: async () => ({ success: true, status: 'queued', mode: 'browser', action_id: 'act-1' }) };
    }
    if (String(url).startsWith('/api/engagement/cancel-queued')) {
      if (plan.cancel === 'network') throw new Error('network down');
      return { ok: plan.cancel === 'ok', status: plan.cancel === 'ok' ? 200 : 500, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  const guard = () => { if (otherCo(auth)) throw new Error(assist.EXTENSION_OTHER_COMPANY_MESSAGE); };
  const hook = renderHook(() => useReply({
    organizationId: COMPANY, getBrowserPlatformState: () => ({ browserEnabled: extra.browserEnabled ?? true }), hideThreadAfterResponse: jest.fn(),
    bootstrapExtensionAuth: async () => { if (extra.bootstrapThrows) throw new Error(assist.EXTENSION_OTHER_COMPANY_MESSAGE); },
    ensureExtensionForThisCompany: guard,
    pollExtensionCommandsNow: jest.fn(async () => ({ commandCount: extra.dispatched ? 1 : 0, dispatchedCount: extra.dispatched ?? 0 })),
    refresh: jest.fn(), refreshMessages: jest.fn(), refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(),
  }));
  return { ...hook, calls };
}
const DM = { threadId: 't1', messageId: 'm1', platform: 'linkedin', replyText: 'hello', messageType: 'dm' };          // capability mode 'browser'
const COMMENT = { threadId: 't1', messageId: 'm1', platform: 'linkedin', replyText: 'hello', messageType: 'comment' }; // mode 'api' up front

describe('C-6: nothing is queued through another company\'s session when browser mode is known up front', () => {
  it('another company + a LinkedIn DM (browser mode) -> refused BEFORE the POST: nothing queued', async () => {
    const { result, calls } = replyHook({ isAuthenticated: true, orgId: OTHER }, { cancel: 'ok' });
    await expect(result.current.executeReply(DM)).rejects.toThrow(/another company/);
    expect(calls.filter((u) => u.startsWith('/api/engagement/reply'))).toHaveLength(0);
  });
  it.each(SESSIONS)('CONTROL: %s -> the DM is POSTed', async (_n, auth) => {
    const { result, calls } = replyHook(auth, { cancel: 'ok' });
    await act(async () => { await result.current.executeReply(DM).catch(() => undefined); });
    expect(calls.filter((u) => u.startsWith('/api/engagement/reply'))).toHaveLength(1);
  });
});

describe('C-6: when the mode is known only AFTER the POST, the cancel outcome is told honestly', () => {
  it.each([['network error', 'network'], ['a non-OK answer', 'not_ok']] as const)('cancel not confirmed (%s) -> "may still be queued", check before resending - never "try again"', async (_n, cancel) => {
    const { result, calls } = replyHook({ isAuthenticated: true, orgId: OTHER }, { cancel }, { bootstrapThrows: true });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(calls.some((u) => u.startsWith('/api/engagement/cancel-queued'))).toBe(true);
    expect(out.mode).toBe('browser_unknown');
    expect(out.message).toMatch(/may still be queued/i);
    expect(out.message).toMatch(/before (sending|you send) (it )?again/i);
    expect(out.message).not.toMatch(/could not start/i);
  });
  it('CONTROL: the cancel is confirmed -> "delivery could not start" (nothing remains queued)', async () => {
    const { result } = replyHook({ isAuthenticated: true, orgId: OTHER }, { cancel: 'ok' }, { bootstrapThrows: true });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('browser_failed');
    expect(out.message).toMatch(/could not start/);
  });
});

// The same honesty on the two other post-POST cancels (same defect class): browser delivery disabled, and a queued
// action the extension did not claim. Pinned here; each has a confirmed-cancel control.
describe('C-6: every post-POST cancel is told honestly', () => {
  it('browser delivery disabled + cancel NOT confirmed -> may still be queued (no resend invitation)', async () => {
    const { result } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'network' }, { browserEnabled: false });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('browser_unknown');
    expect(out.message).toMatch(/may still be queued/i);
  });
  it('CONTROL: browser delivery disabled + cancel confirmed -> browser_failed (disabled)', async () => {
    const { result } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'ok' }, { browserEnabled: false });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('browser_failed');
    expect(out.message).toMatch(/browser delivery is disabled/);
  });
  it('not claimed by the extension + cancel NOT confirmed -> may still be queued, never "try Send again"', async () => {
    const { result } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'not_ok' });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('browser_unknown');
    expect(out.message).not.toMatch(/try Send again/);
  }, 30000);
});

// G D3 C-8: not claimed but a tab HAD the command (dispatchedCount > 0) - the row may still be pending: attempt the
// cancel there too; confirmed -> the current wording; unconfirmed -> may still be queued / in flight, no resend invitation
describe('C-8: dispatched but not claimed - withdraw before any resend invitation', () => {
  it('cancel NOT confirmed -> browser_unknown "may still be queued or in flight", never "try Send again"', async () => {
    const { result, calls } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'not_ok' }, { dispatched: 1 });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(calls.some((u) => u.startsWith('/api/engagement/cancel-queued'))).toBe(true);
    expect(out.mode).toBe('browser_unknown');
    expect(out.message).toMatch(/may still be queued or in flight/i);
    expect(out.message).not.toMatch(/try Send again/);
  }, 30000);
  it('CONTROL: cancel confirmed -> browser_failed with the current wording (it was withdrawn)', async () => {
    const { result, calls } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'ok' }, { dispatched: 1 });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(calls.some((u) => u.startsWith('/api/engagement/cancel-queued'))).toBe(true);
    expect(out.mode).toBe('browser_failed');
    expect(out.message).toMatch(/did not claim it/);
  }, 30000);
});

// G D4 C-9 (useReply): the route's OUTCOME_UNKNOWN answer becomes an unknown RESULT, never a thrown failure
describe('C-9: useReply turns code OUTCOME_UNKNOWN into an unknown result', () => {
  it('502 OUTCOME_UNKNOWN -> mode outcome_unknown, "may already have been sent ... check", no cancel attempted', async () => {
    const { result, calls } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'ok' },
      { replyStatus: 502, replyBody: { error: 'OUTCOME_UNKNOWN', code: 'OUTCOME_UNKNOWN', outcome_unknown: true } });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('outcome_unknown');
    expect(out.message).toMatch(/may already have been sent/i);
    expect(out.message).toMatch(/check/i);
    expect(calls.some((u) => u.startsWith('/api/engagement/cancel-queued'))).toBe(false);
  });
  it('CONTROL: 502 PLATFORM_EXECUTION_FAILED -> still thrown as a failure', async () => {
    const { result } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'ok' },
      { replyStatus: 502, replyBody: { error: 'PROVIDER_REJECTED', code: 'PLATFORM_EXECUTION_FAILED' } });
    await expect(result.current.executeReply(COMMENT)).rejects.toThrow('PROVIDER_REJECTED');
  });
});

// G D5 C-13 / F-4 (useReply): a lost response is never a thrown failure
describe('C-13: useReply - a dropped request, an unnamed 5xx, an unparsable body or an odd 2xx is outcome_unknown', () => {
  it.each([
    ['a dropped network request', { replyReject: true }],
    ['the route catch-all 500', { replyStatus: 500, replyBody: { error: 'boom' } }],
    ['a 504 with an HTML body', { replyStatus: 504, replyHtml: true }],
    ['F-4: a 2xx that is neither executed nor queued', { replyStatus: 200, replyBody: { success: true, status: 'something_else' } }],
  ] as Array<[string, any]>)('%s -> mode outcome_unknown, no throw, no cancel', async (_n, extra) => {
    const { result, calls } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'ok' }, extra);
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('outcome_unknown');
    expect(out.message).toMatch(/may already have been sent/i);
    expect(calls.some((u) => u.startsWith('/api/engagement/cancel-queued'))).toBe(false);
  });
  it.each([
    ['400', { replyStatus: 400, replyBody: { error: 'reply_text required' } }, 'reply_text required'],
    ['503 SIGNAL_LOOKUP_FAILED (before execution)', { replyStatus: 503, replyBody: { error: 'signal lookup is temporarily unavailable', code: 'SIGNAL_LOOKUP_FAILED' } }, 'signal lookup'],
  ] as Array<[string, any, string]>)('CONTROL: %s -> still a thrown failure', async (_n, extra, words) => {
    const { result } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'ok' }, extra);
    await expect(result.current.executeReply(COMMENT)).rejects.toThrow(words);
  });
});

// G D6 C-14 (useReply): an accepted-but-unconfirmed post is never success and never a thrown failure
describe('C-14: useReply - 200 sent_unverified -> mode sent_unconfirmed', () => {
  it('-> mode sent_unconfirmed, "posted but not confirmed", no throw, no cancel', async () => {
    const { result, calls } = replyHook({ isAuthenticated: true, orgId: COMPANY }, { cancel: 'ok' },
      { replyStatus: 200, replyBody: { success: true, status: 'sent_unverified', confirmed: false, platform_id: 'urn:x' } });
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('sent_unconfirmed');
    expect(out.message).toMatch(/posted but not confirmed/i);
    expect(calls.some((u) => u.startsWith('/api/engagement/cancel-queued'))).toBe(false);
  });
});
