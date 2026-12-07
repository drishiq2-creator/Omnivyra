/**
 * @jest-environment jsdom
 *
 * Engagement redesign C2 (+ C1 wiring + the owner's "seen" rule): InboxDashboard fetches the inbox ONCE without a
 * platform filter and filters by the selected chip on the client; the per-platform counts and the Needs Response badge
 * come from the FULL lists (the displayed list is still cut to 10); a message a company admin saw more than 2 days ago
 * is out of the queue AND out of the counts.
 *
 * The inbox double honours `filters.platform` exactly like the server, so the control fails on the old wiring.
 */
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';

const headerProps: any[] = [];
const listProps: any[] = [];
const inboxFilters: any[] = [];
const seenPosts: any[] = [];
let seenRows: Array<{ thread_id: string; seen_key: string; first_seen_at: string }> = [];

const HOUR = 3_600_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const uuid = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const dm = (n: number, platform: string) => ({
  thread_id: uuid(n), platform, latest_message_type: 'direct_message', latest_message_direction: 'incoming',
  latest_message_id: `m${n}`, latest_message_time: iso(HOUR + n * 1000), author_name: `p${n}`, unread_count: 0, priority_score: 0, message_count: 1,
});
const comment = (n: number, platform: string) => ({ ...dm(n, platform), latest_message_type: 'comment' });
let ALL: any[] = [];

jest.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: jest.fn(), replace: jest.fn(), pathname: '/engagement' }) }));
jest.mock('@/lib/apiFetch', () => ({
  apiFetch: jest.fn(async (_u: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seenPosts.push(body);
    return { ok: true, status: 200, json: async () => ({ available: true, seen: body.record ? [] : seenRows, is_admin: true, recorded: 0, record_error: false }) };
  }),
}));
jest.mock('@/components/engagement/inbox/InboxHeader', () => ({ InboxHeader: (p: unknown) => { headerProps.push(p); return null; } }));
jest.mock('@/components/engagement/inbox/InboxLayout', () => ({
  InboxLayout: (p: Record<string, unknown>) => {
    const R = jest.requireActual('react');
    return R.createElement('div', null, ...Object.values(p).filter((v) => R.isValidElement(v)));
  },
}));
jest.mock('@/components/engagement/ThreadList', () => ({ ThreadList: (p: unknown) => { listProps.push(p); return null; } }));
jest.mock('@/components/engagement/ThreadView', () => ({ ThreadView: () => null }));
jest.mock('@/components/engagement/AIEngagementAssistant', () => ({ AIEngagementAssistant: () => null }));
jest.mock('@/components/engagement/inbox/InboxSyncNoticeCard', () => ({ InboxSyncNoticeCard: () => null }));
jest.mock('@/hooks/usePlatformCounts', () => ({ usePlatformCounts: () => ({ counts: {}, loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useWorkQueue', () => ({ useWorkQueue: () => ({ workQueue: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useCompanyIntegrations', () => ({
  useCompanyIntegrations: () => ({ platforms: [{ platform: 'linkedin' }, { platform: 'twitter' }], reconnectPlatforms: [], error: null, listState: 'ready', refresh: jest.fn() }),
}));
jest.mock('@/hooks/useEngagementInbox', () => {
  const R = jest.requireActual('react');
  return {
    useEngagementInbox: (_org: string, filters: { platform?: string }) => {
      inboxFilters.push(filters);
      // the SERVER's behaviour: a platform in the query returns that platform only
      const items = R.useMemo(() => (filters?.platform ? ALL.filter((t) => t.platform === filters.platform) : ALL), [filters?.platform]);
      return { items, loading: false, error: null, refresh: jest.fn(), patchThread: jest.fn() };
    },
  };
});
jest.mock('@/hooks/useEngagementMessages', () => ({ useEngagementMessages: () => ({ messages: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useReply', () => ({ useReply: () => ({ executeReply: jest.fn(), retryQueuedDelivery: jest.fn() }) }));
jest.mock('@/hooks/useInboxOrchestrator', () => ({
  useInboxOrchestrator: (d: any) => ({
    runPlatformSyncAndRefresh: jest.fn(), handleRefresh: jest.fn(),
    recommendationState: { recommendedThread: null, recommendationIsFading: false },
    threadState: { handleSelectThread: jest.fn(), handleSelectThreadById: jest.fn(), handleSelectPlatform: (p: string) => d.setSelectedPlatform(p),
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
      extensionStatus: null, extensionAuth: null, extensionLoading: false,
      extensionError: null, refreshExtension: jest.fn(), mergedPlatforms: [], updatingBrowserPlatform: null, extensionAuthenticating: false,
      setBrowserPlatformEnabled: jest.fn(), authenticateExtensionViaClaimCode: jest.fn(), pollExtensionCommandsNow: jest.fn(),
      triggerPlatformSync: jest.fn(), executePlatformAction: jest.fn(), workspacePreferenceMap: {}, workspacePreferencesLoading: false,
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

const last = <T,>(a: T[]) => a[a.length - 1];
// C8: the header receives the chip counts ({ messages, reactions } per platform); thread_count = messages + reactions
const counts = () => {
  const by = last(headerProps).counts.byPlatform as Record<string, { messages: number; reactions: number }>;
  return Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { thread_count: v.messages + v.reactions }])) as Record<string, { thread_count: number }>;
};
/** The Messages tab badge (rendered by InboxDashboard itself). */
const messagesBadge = () => Number((document.querySelector('button[aria-pressed] span:last-child')?.textContent ?? 'NaN'));

beforeEach(() => {
  headerProps.length = 0; listProps.length = 0; inboxFilters.length = 0; seenPosts.length = 0; seenRows = [];
  ALL = [
    ...Array.from({ length: 25 }, (_, i) => dm(i + 1, 'linkedin')),
    ...Array.from({ length: 3 }, (_, i) => dm(100 + i, 'x')),
    ...Array.from({ length: 2 }, (_, i) => comment(200 + i, 'twitter')),
  ];
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('C2: fetch once, filter by chip on the client, count the full lists', () => {
  it('the inbox query carries no platform, before and after a chip is selected', async () => {
    render(<InboxDashboard organizationId={ORG} />);
    await act(async () => { last(headerProps).onSelectPlatform('linkedin'); });
    expect(inboxFilters.length).toBeGreaterThan(1);
    expect(inboxFilters.every((f) => !f?.platform)).toBe(true);
  });

  it('25 waiting LinkedIn messages count 25 (not the 10 displayed); x + twitter share one chip', async () => {
    render(<InboxDashboard organizationId={ORG} />);
    await waitFor(() => expect(counts().linkedin?.thread_count).toBe(25));
    expect(counts().twitter?.thread_count).toBe(5);
    expect(counts().x).toBeUndefined();
    expect(messagesBadge()).toBe(28);
    expect(last(listProps).items).toHaveLength(10); // the displayed list is still cut to 10
  });

  it('selecting LinkedIn leaves the X count unchanged and filters the list on the client', async () => {
    render(<InboxDashboard organizationId={ORG} />);
    await act(async () => { last(headerProps).onSelectPlatform('linkedin'); });
    expect(counts().twitter?.thread_count).toBe(5);
    expect(counts().linkedin?.thread_count).toBe(25);
    expect(messagesBadge()).toBe(25);
    expect(last(listProps).items.every((t: any) => t.platform === 'linkedin')).toBe(true);
    await act(async () => { last(headerProps).onSelectPlatform('twitter'); });
    expect(last(listProps).items.map((t: any) => t.platform).sort()).toEqual(['x', 'x', 'x']);
  });

  it('a message an admin saw over 2 days ago leaves the queue and the counts (control: 47h stays)', async () => {
    seenRows = [
      { thread_id: uuid(1), seen_key: 'id:m1', first_seen_at: iso(49 * HOUR) },
      { thread_id: uuid(2), seen_key: 'id:m2', first_seen_at: iso(47 * HOUR) },
    ];
    render(<InboxDashboard organizationId={ORG} />);
    await waitFor(() => expect(counts().linkedin?.thread_count).toBe(24));
    const shown = last(listProps).items.map((t: any) => t.thread_id);
    expect(shown).not.toContain(uuid(1));
    expect(shown).toContain(uuid(2));
  });

  it('the displayed rows (and only those) are sent for recording', async () => {
    render(<InboxDashboard organizationId={ORG} />);
    await waitFor(() => expect(seenPosts.some((b) => b.record === true)).toBe(true));
    const recorded = seenPosts.filter((b) => b.record === true).flatMap((b) => b.threads.map((t: any) => t.thread_id));
    expect(recorded).toEqual(last(listProps).items.map((t: any) => t.thread_id));
    expect(recorded).toHaveLength(10);
  });
});
