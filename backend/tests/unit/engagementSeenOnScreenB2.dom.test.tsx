/**
 * @jest-environment jsdom
 *
 * G B-2 (owner rule "seen = rows actually displayed"): a queue row is recorded as seen only after it has intersected
 * the viewport while the tab is visible and the list pane is shown. Real InboxDashboard + real ThreadList + real
 * useThreadSeen / useViewportSeen; IntersectionObserver, matchMedia and document.visibilityState are doubled (jsdom
 * has none of them working).
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

// ---- IntersectionObserver double -------------------------------------------------------------------------------
type IOCallback = (entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>) => void;
// G D-1: a row counts after ~1 s of dwell at >= 0.5 visibility; these tests wait past it (real timers)
const DWELL = 1150;
const observers: Array<{ cb: IOCallback; els: Set<Element> }> = [];
class FakeIO {
  private rec: { cb: IOCallback; els: Set<Element> };
  constructor(cb: IOCallback) { this.rec = { cb, els: new Set() }; observers.push(this.rec); }
  observe(el: Element) { this.rec.els.add(el); }
  unobserve(el: Element) { this.rec.els.delete(el); }
  disconnect() { this.rec.els.clear(); }
}
async function intersect(threadId: string, isIntersecting = true) {
  await act(async () => {
    for (const o of observers) {
      for (const el of o.els) {
        if ((el as HTMLElement).dataset.seenThreadId === threadId) o.cb([{ target: el, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 }]);
      }
    }
    await new Promise((r) => setTimeout(r, DWELL));
  });
}
let visibility: 'visible' | 'hidden' = 'visible';
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
let mdUp = true;

// ---- app doubles -------------------------------------------------------------------------------------------------
const seenPosts: any[] = [];
jest.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: jest.fn(), replace: jest.fn(), pathname: '/engagement' }) }));
jest.mock('@/lib/apiFetch', () => ({
  apiFetch: jest.fn(async (_u: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seenPosts.push(body);
    return { ok: true, status: 200, json: async () => ({ available: true, seen: [], is_admin: true, recorded: 0, record_error: false }) };
  }),
}));
jest.mock('@/components/engagement/inbox/InboxLayout', () => ({
  InboxLayout: (p: Record<string, unknown>) => {
    const R = jest.requireActual('react');
    return R.createElement('div', null, p.threadList as any);
  },
}));
jest.mock('@/components/engagement/ThreadView', () => ({ ThreadView: () => null }));
jest.mock('@/components/engagement/AIEngagementAssistant', () => ({ AIEngagementAssistant: () => null }));
jest.mock('@/hooks/usePlatformCounts', () => ({ usePlatformCounts: () => ({ counts: {}, loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useWorkQueue', () => ({ useWorkQueue: () => ({ workQueue: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useCompanyIntegrations', () => ({
  useCompanyIntegrations: () => ({ platforms: [{ platform: 'linkedin' }], reconnectPlatforms: [], error: null, listState: 'ready', refresh: jest.fn() }),
}));
const HOUR = 3_600_000;
const uuid = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const thread = (n: number, type: string) => ({
  thread_id: uuid(n), platform: 'linkedin', latest_message_type: type, latest_message_direction: 'incoming', author_name: `p${n}`,
  latest_message_id: `m${n}`, latest_message_time: new Date(Date.now() - HOUR - n * 1000).toISOString(), latest_message: 'hi',
  unread_count: 0, priority_score: 0, message_count: 1,
});
const ITEMS = [thread(1, 'direct_message'), thread(2, 'direct_message'), thread(3, 'direct_message'),
  thread(11, 'comment'), thread(12, 'comment'), thread(13, 'comment'), thread(14, 'comment'), thread(15, 'comment')];
jest.mock('@/hooks/useEngagementInbox', () => ({
  useEngagementInbox: () => ({ items: ITEMS, loading: false, error: null, refresh: jest.fn(), patchThread: jest.fn() }),
}));
jest.mock('@/hooks/useEngagementMessages', () => ({ useEngagementMessages: () => ({ messages: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useReply', () => ({ useReply: () => ({ executeReply: jest.fn(), retryQueuedDelivery: jest.fn() }) }));
jest.mock('@/hooks/useInboxOrchestrator', () => ({
  useInboxOrchestrator: () => ({
    runPlatformSyncAndRefresh: jest.fn(), handleRefresh: jest.fn(),
    recommendationState: { recommendedThread: null, recommendationIsFading: false },
    threadState: { handleSelectThread: jest.fn(), handleSelectThreadById: jest.fn(), handleSelectPlatform: jest.fn(),
      handleIgnore: jest.fn(), handleMarkResolved: jest.fn(), hideThreadAfterResponse: jest.fn(), handleReplySent: jest.fn() },
    emptyState: { hasBlockingError: false, showSyncUnverifiedState: false, showNoActivityState: false, showAllCaughtUpState: false,
      conversationEmptyState: { title: '', description: '' }, inboxSyncNotice: null, handleInboxSyncNoticeAction: jest.fn() },
  }),
}));
jest.mock('@/hooks/useBrowserAssist', () => {
  const actual = jest.requireActual('@/hooks/useBrowserAssist');
  return {
    ...actual,
    useBrowserAssistData: () => ({
      platformHealth: [], platformHealthLoading: false, refreshPlatformHealth: jest.fn(),
      extensionStatus: null, extensionAuth: null, extensionLoading: false, extensionError: null, refreshExtension: jest.fn(),
      mergedPlatforms: [], updatingBrowserPlatform: null, extensionAuthenticating: false, setBrowserPlatformEnabled: jest.fn(),
      authenticateExtensionViaClaimCode: jest.fn(), pollExtensionCommandsNow: jest.fn(), triggerPlatformSync: jest.fn(),
      executePlatformAction: jest.fn(), workspacePreferenceMap: {}, workspacePreferencesLoading: false,
      refreshWorkspacePreferences: jest.fn(), updatingWorkspacePlatform: null, setWorkspacePlatformEnabled: jest.fn(),
      linkedinOverview: null, linkedinOverviewLoading: false, linkedinSyncing: false, linkedinOverviewError: null,
      linkedinLastSyncResult: null, refreshLinkedInOverview: jest.fn(), syncLinkedInNow: jest.fn(),
    }),
    useBrowserAssistEffects: () => undefined,
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxDashboard } = require('../../../components/engagement/InboxDashboard');
const ORG = '11111111-2222-4333-8444-555555555555';
const recorded = () => seenPosts.filter((b) => b.record === true).flatMap((b) => b.threads.map((t: any) => t.thread_id));

async function mount() {
  render(<InboxDashboard organizationId={ORG} />);
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); // the seen read answers
}

beforeEach(() => {
  seenPosts.length = 0; observers.length = 0; visibility = 'visible'; mdUp = true;
  (window as any).IntersectionObserver = FakeIO;
  (window as any).matchMedia = (q: string) => ({ matches: /min-width/.test(q) ? mdUp : false, addEventListener: () => {}, removeEventListener: () => {} });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); delete (window as any).IntersectionObserver; delete (window as any).matchMedia; });

describe('G B-2: only rows really on screen are recorded as seen', () => {
  it('rendering alone records nothing; a row is recorded when it intersects (control), a row below the fold only when it scrolls in', async () => {
    await mount();
    expect(recorded()).toEqual([]);
    await intersect(uuid(1));
    await waitFor(() => expect(recorded()).toEqual([uuid(1)]), { timeout: 5000 });
    await intersect(uuid(3)); // D-1 dwell, then D-2 batching (at most one record POST per second): waitFor below
    await waitFor(() => expect(recorded()).toEqual([uuid(1), uuid(3)]), { timeout: 5000 });
    expect(recorded()).not.toContain(uuid(2));
  });


  it('a hidden tab records nothing; the same row counts once the tab is visible again (control)', async () => {
    visibility = 'hidden';
    await mount();
    await intersect(uuid(1));
    expect(recorded()).toEqual([]);
    visibility = 'visible';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await new Promise((r) => setTimeout(r, DWELL)); });
    await waitFor(() => expect(recorded()).toEqual([uuid(1)]), { timeout: 5000 });
  });


  it('CONTROL: on a wide screen the Conversation tab does not hide the list (it is always shown there)', async () => {
    mdUp = true;
    await mount();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Conversation' })); });
    await intersect(uuid(2));
    await waitFor(() => expect(recorded()).toEqual([uuid(2)]), { timeout: 5000 });
  });

  it('fail safe: without IntersectionObserver nothing is recorded', async () => {
    delete (window as any).IntersectionObserver;
    await mount();
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(recorded()).toEqual([]);
  });
});

/**
 * Deterministic negatives (fake timers). flushAll() advances past the ~1 s dwell (D-1) AND the ~1 s record-POST batch
 * window (D-2) several times, and drains pending promises / microtasks between rounds, so a record that WOULD happen
 * late has happened before the assertion. Each negative is paired with a positive control in the same harness and the
 * same flush procedure, which proves the procedure catches a late record.
 */
describe('G B-2 deterministic: hidden pane and off-screen Reactions rows record nothing (fake timers)', () => {
  async function drain() {
    for (let k = 0; k < 20; k++) await Promise.resolve();
  }
  async function flushAll() {
    for (let round = 0; round < 4; round++) {
      await act(async () => { jest.advanceTimersByTime(1100); await drain(); });
      await act(async () => { jest.runAllTicks(); await drain(); });
    }
  }
  async function mountFake() {
    render(<InboxDashboard organizationId={ORG} />);
    await act(async () => { await drain(); });           // the seen read answers (microtasks only)
    await flushAll();
  }
  function fire(threadId: string, ratio = 1) {
    act(() => {
      for (const o of observers) for (const el of o.els) {
        if ((el as HTMLElement).dataset.seenThreadId === threadId) o.cb([{ target: el, isIntersecting: ratio > 0, intersectionRatio: ratio }]);
      }
    });
  }
  const recordPosts = () => seenPosts.filter((b) => b.record === true);

  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('NEGATIVE: the hidden mobile list pane records nothing, even after the dwell and the batch window', async () => {
    mdUp = false;
    await mountFake();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Conversation' })); });
    fire(uuid(1));
    await flushAll();
    expect(recordPosts()).toHaveLength(0);
    expect(recorded()).toEqual([]);
  });

  it('CONTROL (same harness, same flush): the list pane shown -> the visible row IS recorded', async () => {
    mdUp = false;
    await mountFake();
    fire(uuid(1));
    await flushAll();
    expect(recorded()).toEqual([uuid(1)]);
  });

  it('NEGATIVE: Reactions renders every row, but rows that never came on screen are not recorded', async () => {
    await mountFake();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Reactions/ })); });
    await flushAll();
    expect(recordPosts()).toHaveLength(0);
    for (const n of [11, 12, 13, 14, 15]) expect(screen.getByTestId(`thread-row-${uuid(n)}`)).toBeTruthy(); // rendered
    expect(recorded()).toEqual([]);
  });

  it('CONTROL (same harness, same flush): one Reactions row on screen -> exactly that row is recorded', async () => {
    await mountFake();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Reactions/ })); });
    fire(uuid(11));
    await flushAll();
    expect(recorded()).toEqual([uuid(11)]);
  });
});

describe('G B-2: the background platform sync does not run while the tab is hidden', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { renderHook } = require('@testing-library/react');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const actual = jest.requireActual('@/hooks/useBrowserAssist');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { BACKGROUND_PLATFORM_SYNC_INTERVAL_MS } = require('@/components/engagement/inbox/helpers');

  function run(vis: 'visible' | 'hidden') {
    visibility = vis;
    const sync = jest.fn(async () => undefined);
    const boot = jest.fn(async () => true);
    renderHook(() => {
      const state = actual.useBrowserAssistState();
      state.initialPlatformSyncKeyRef.current = 'skip-initial';
      actual.useBrowserAssistEffects(state, {
        organizationId: ORG, extensionStatus: null, extensionAuth: null, extensionError: 'none',
        bootstrapExtensionAuth: boot, syncableBrowserPlatforms: ['linkedin'], runPlatformSyncAndRefresh: sync, browserAssistEnabled: true,
      });
    });
    return { sync, boot };
  }

  it('hidden: the interval tick does nothing', async () => {
    jest.useFakeTimers();
    try {
      const { boot } = run('hidden');
      await act(async () => { jest.advanceTimersByTime(BACKGROUND_PLATFORM_SYNC_INTERVAL_MS + 10); });
      expect(boot).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it('CONTROL visible: the interval tick runs the sync', async () => {
    jest.useFakeTimers();
    try {
      const { boot } = run('visible');
      await act(async () => { jest.advanceTimersByTime(BACKGROUND_PLATFORM_SYNC_INTERVAL_MS + 10); });
      expect(boot).toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });
});
