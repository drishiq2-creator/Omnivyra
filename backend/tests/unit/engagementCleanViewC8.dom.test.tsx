/**
 * @jest-environment jsdom
 *
 * Engagement redesign C8: /engagement is the clean inbox. Real InboxDashboard + real InboxHeader + real chip row;
 * data hooks doubled.
 *   - no explanation text, metric pills, extension card, operations panels or health strip; a small refresh icon (D6);
 *   - chips: All + connected inbox platforms with Messages / Reactions counts (D1, D3, D4);
 *   - warning dot -> the platform's settings page: LinkedIn not connected (D2), parked account, extension not
 *     connected for this company, server blockers; none when healthy (control);
 *   - a failed platform read keeps the explicit line with Retry and claims no "not connected";
 *   - the empty list while browser collection is suspended: ONE line + link to LinkedIn settings (D7), the R-3
 *     statement still present;
 *   - "Reconnect platform" on a load error points at the selected platform's settings page.
 */
import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const push = jest.fn();
jest.mock('next/router', () => ({ useRouter: () => ({ query: {}, push, replace: jest.fn(), pathname: '/engagement' }) }));
const role = { admin: true };
jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ available: true, seen: [], is_admin: role.admin, recorded: 0, record_error: false }) })) }));
jest.mock('@/components/engagement/inbox/InboxLayout', () => ({
  InboxLayout: (p: Record<string, unknown>) => {
    const R = jest.requireActual('react');
    return R.createElement('div', null, p.threadList as any);
  },
}));
jest.mock('@/components/engagement/ThreadList', () => ({
  ThreadList: (p: any) => {
    const R = jest.requireActual('react');
    return R.createElement('div', { 'data-testid': 'thread-list' }, p.items.length === 0 ? p.emptyState ?? null : p.items.map((t: any) => t.thread_id).join(','));
  },
}));
jest.mock('@/components/engagement/ThreadView', () => ({ ThreadView: () => null }));
jest.mock('@/components/engagement/AIEngagementAssistant', () => ({ AIEngagementAssistant: () => null }));
jest.mock('@/hooks/usePlatformCounts', () => ({ usePlatformCounts: () => ({ counts: {}, loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useWorkQueue', () => ({ useWorkQueue: () => ({ workQueue: [], loading: false, refresh: jest.fn() }) }));

const integ: { value: any } = { value: null };
jest.mock('@/hooks/useCompanyIntegrations', () => ({ useCompanyIntegrations: () => integ.value }));
const inbox: { items: any[]; error: string | null; truncated: boolean } = { items: [], error: null, truncated: false };
jest.mock('@/hooks/useEngagementInbox', () => {
  const R = jest.requireActual('react');
  return { useEngagementInbox: () => { const items = R.useMemo(() => inbox.items, []); return { items, loading: false, error: inbox.error, truncated: inbox.truncated, refresh: jest.fn(), patchThread: jest.fn() }; } };
});
jest.mock('@/hooks/useEngagementMessages', () => ({ useEngagementMessages: () => ({ messages: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useReply', () => ({ useReply: () => ({ executeReply: jest.fn(), retryQueuedDelivery: jest.fn() }) }));
const empty: { value: any } = { value: {} };
const handleRefresh = jest.fn();
jest.mock('@/hooks/useInboxOrchestrator', () => ({
  useInboxOrchestrator: (d: any) => ({
    runPlatformSyncAndRefresh: jest.fn(), handleRefresh,
    recommendationState: { recommendedThread: null, recommendationIsFading: false },
    threadState: { handleSelectThread: jest.fn(), handleSelectThreadById: jest.fn(), handleSelectPlatform: (p: string) => d.setSelectedPlatform(p),
      handleIgnore: jest.fn(), handleMarkResolved: jest.fn(), hideThreadAfterResponse: jest.fn(), handleReplySent: jest.fn() },
    emptyState: { hasBlockingError: false, showSyncUnverifiedState: false, showNoActivityState: false, showAllCaughtUpState: false,
      conversationEmptyState: { title: '', description: '' }, inboxSyncNotice: { kind: 'browser_collection_suspended', title: '', description: '', lines: [], action: null },
      handleInboxSyncNoticeAction: jest.fn(), ...empty.value },
  }),
}));
const bridge: { auth: any; error: string | null; blockers: string[] } = { auth: null, error: null, blockers: [] };
const ORG = '11111111-2222-4333-8444-555555555555';
jest.mock('@/hooks/useBrowserAssist', () => {
  const actual = jest.requireActual('@/hooks/useBrowserAssist');
  return {
    ...actual,
    useBrowserAssistData: () => ({
      platformHealth: [], platformHealthLoading: false, refreshPlatformHealth: jest.fn(),
      extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: bridge.auth, extensionLoading: false,
      extensionError: bridge.error, refreshExtension: jest.fn(), mergedPlatforms: [], updatingBrowserPlatform: null, extensionAuthenticating: false,
      setBrowserPlatformEnabled: jest.fn(), authenticateExtensionViaClaimCode: jest.fn(), pollExtensionCommandsNow: jest.fn(),
      triggerPlatformSync: jest.fn(), executePlatformAction: jest.fn(), workspacePreferenceMap: {}, workspacePreferencesLoading: false,
      refreshWorkspacePreferences: jest.fn(), updatingWorkspacePlatform: null, setWorkspacePlatformEnabled: jest.fn(),
      linkedinOverview: { blockers: bridge.blockers }, linkedinOverviewLoading: false, linkedinSyncing: false, linkedinOverviewError: null,
      linkedinLastSyncResult: null, refreshLinkedInOverview: jest.fn(), syncLinkedInNow: jest.fn(),
    }),
    useBrowserAssistEffects: () => undefined,
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxDashboard } = require('../../../components/engagement/InboxDashboard');

const ready = (platforms: string[], reconnect: string[] = []) => ({
  platforms: platforms.map((platform) => ({ platform })), reconnectPlatforms: reconnect.map((platform) => ({ platform })),
  error: null, listState: 'ready', refresh: jest.fn(),
});
const HOUR = 3_600_000;
const t = (n: number, platform: string, type: string) => ({
  thread_id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`, platform, latest_message_type: type, latest_message_direction: 'incoming',
  latest_message_id: `m${n}`, latest_message_time: new Date(Date.now() - HOUR).toISOString(), unread_count: 0, priority_score: 0, message_count: 1,
});

beforeEach(() => {
  integ.value = ready(['linkedin', 'x', 'pinterest']);
  inbox.items = [t(1, 'linkedin', 'direct_message'), t(2, 'linkedin', 'comment'), t(3, 'x', 'mention'), t(4, 'linkedin', 'direct_message')];
  inbox.error = null;
  inbox.truncated = false;
  bridge.auth = { isAuthenticated: true, orgId: ORG };
  bridge.error = null;
  bridge.blockers = [];
  empty.value = {};
  role.admin = true;
  push.mockClear(); handleRefresh.mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('C8: the clean /engagement view', () => {
  it('no explanation text, pills, extension card, operations panels or health strip; a refresh icon', () => {
    const { container } = render(<InboxDashboard organizationId={ORG} />);
    const text = container.textContent ?? '';
    for (const gone of ['Engagement Command Center', 'Queue-first engagement triage', 'Work the conversations', 'Refresh Workspace',
      'Visible threads', 'Omnivyra for LinkedIn extension', 'Connect extension', 'LinkedIn Operations', 'Browser Operations',
      'Platforms:', 'Ingress']) {
      expect(text).not.toContain(gone);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(handleRefresh).toHaveBeenCalled();
    // NAV-ENGAGEMENT-001 (owner 2026-12-08): the inbox is "Engage".
    expect(screen.getByRole('heading', { name: 'Engage' })).toBeInTheDocument();
  });

  it('chips: All + connected inbox platforms (no Pinterest: no inbox), with Messages / Reactions counts', () => {
    render(<InboxDashboard organizationId={ORG} />);
    const row = screen.getByTestId('engagement-chips');
    expect(within(row).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'All: 2 messages, 2 reactions',
      'LinkedIn: 2 messages, 1 reaction',
      'X: 0 messages, 1 reaction',
    ]);
    expect(screen.queryByTestId('chip-pinterest')).toBeNull();
    expect(screen.getByRole('button', { name: /^Messages/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Reactions/ })).toBeInTheDocument();
  });

  it('CONTROL: healthy = no warning dot anywhere', () => {
    render(<InboxDashboard organizationId={ORG} />);
    expect(screen.queryAllByTestId(/^chip-attention-/)).toHaveLength(0);
  });

  it('D2: LinkedIn not connected keeps its chip with a dot to LinkedIn settings', () => {
    integ.value = ready(['x']);
    render(<InboxDashboard organizationId={ORG} />);
    const dot = screen.getByTestId('chip-attention-linkedin');
    expect(dot).toHaveAttribute('href', '/settings/integrations/linkedin#connection');
    expect(dot).toHaveAttribute('data-reason', 'not_connected');
  });

  it('a parked platform keeps its chip with a reconnect dot to its settings', () => {
    integ.value = ready(['linkedin'], ['instagram']);
    render(<InboxDashboard organizationId={ORG} />);
    expect(screen.getByTestId('chip-attention-instagram')).toHaveAttribute('href', '/settings/integrations/instagram#connection');
  });

  it.each([
    ['extension signed in for another company', () => { bridge.auth = { isAuthenticated: true, orgId: 'other' }; }, 'extension_not_connected', '#browser-extension'],
    ['extension signed out', () => { bridge.auth = { isAuthenticated: false }; }, 'extension_not_connected', '#browser-extension'],
    ['extension not detected', () => { bridge.error = 'not reachable'; }, 'extension_not_detected', '#browser-extension'],
    ['server blockers', () => { bridge.blockers = ['No LinkedIn post has been published from this workspace in the last 30 days.']; }, 'blockers', '#readiness'],
  ])('LinkedIn dot: %s (company admin)', async (_l, arrange, reason, anchor) => {
    arrange();
    render(<InboxDashboard organizationId={ORG} />);
    const dot = await screen.findByTestId('chip-attention-linkedin');
    expect(dot).toHaveAttribute('data-reason', reason);
    expect(dot).toHaveAttribute('href', `/settings/integrations/linkedin${anchor}`);
  });

  it('a failed platform read: explicit line with Retry, LinkedIn chip without a "not connected" dot', () => {
    integ.value = { platforms: [], reconnectPlatforms: [], error: 'boom', listState: 'unknown', refresh: jest.fn() };
    render(<InboxDashboard organizationId={ORG} />);
    expect(screen.getByRole('alert')).toHaveTextContent("We couldn't load your connected platforms");
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }));
    expect(integ.value.refresh).toHaveBeenCalled();
    expect(screen.getByTestId('chip-linkedin')).toBeInTheDocument();
    expect(screen.queryByTestId('chip-attention-linkedin')).toBeNull();
  });

  it('D7: an empty list while suspended says so in ONE line with a link to LinkedIn settings', () => {
    inbox.items = [];
    empty.value = { showSyncUnverifiedState: true };
    render(<InboxDashboard organizationId={ORG} />);
    const notice = screen.getByTestId('inbox-sync-notice');
    expect(notice).toHaveAttribute('data-kind', 'browser_collection_suspended');
    expect(notice).toHaveTextContent('Browser collection is suspended, so new direct messages are not collected.');
    expect(within(notice).getByRole('link', { name: 'LinkedIn settings' })).toHaveAttribute('href', '/settings/integrations/linkedin#official-api-check');
    expect(within(notice).queryByRole('button')).toBeNull();
  });

  it('"Reconnect platform" on a load error opens the selected platform\'s settings', async () => {
    inbox.items = [];
    inbox.error = 'Engagement API failure';
    empty.value = { hasBlockingError: true };
    render(<InboxDashboard organizationId={ORG} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^X:/ })); });
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect platform' }));
    expect(push).toHaveBeenCalledWith('/settings/integrations/x#connection');
  });

  // owner 2026-12-07: the extension dot is for company admins only; real connection problems show to everyone
  it.each([
    ['extension signed out', () => { bridge.auth = { isAuthenticated: false }; }],
    ['extension not detected', () => { bridge.error = 'not reachable'; }],
    ['extension signed in for another company', () => { bridge.auth = { isAuthenticated: true, orgId: 'other' }; }],
  ])('a non-admin never gets the extension dot: %s (admin control above)', async (_l, arrange) => {
    role.admin = false;
    arrange();
    render(<InboxDashboard organizationId={ORG} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(screen.queryByTestId('chip-attention-linkedin')).toBeNull();
  });

  it.each([[true], [false]])('CONTROL: LinkedIn not connected shows the dot to admin=%s', async (admin) => {
    role.admin = admin;
    integ.value = ready(['x']);
    bridge.auth = { isAuthenticated: false };
    render(<InboxDashboard organizationId={ORG} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(screen.getByTestId('chip-attention-linkedin')).toHaveAttribute('data-reason', 'not_connected');
  });

  it.each([[true], [false]])('CONTROL: a parked account shows its dot to admin=%s', async (admin) => {
    role.admin = admin;
    integ.value = ready(['linkedin'], ['instagram']);
    render(<InboxDashboard organizationId={ORG} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(screen.getByTestId('chip-attention-instagram')).toHaveAttribute('data-reason', 'reconnect');
  });

  describe('settings gear next to refresh', () => {
    const gear = () => screen.getByRole('link', { name: 'Platform settings' });
    it('All with LinkedIn connected -> LinkedIn settings', () => {
      render(<InboxDashboard organizationId={ORG} />);
      expect(gear()).toHaveAttribute('href', '/settings/integrations/linkedin');
    });
    it('a selected chip -> that platform', async () => {
      render(<InboxDashboard organizationId={ORG} />);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^X:/ })); });
      expect(gear()).toHaveAttribute('href', '/settings/integrations/x');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^All:/ })); });
      expect(gear()).toHaveAttribute('href', '/settings/integrations/linkedin');
    });
    it('All without LinkedIn -> the first connected platform', () => {
      integ.value = ready(['facebook', 'x']);
      render(<InboxDashboard organizationId={ORG} />);
      expect(gear()).toHaveAttribute('href', '/settings/integrations/x');
    });
  });

  describe('G N-1: counts are lower bounds when the inbox read hit its 500-thread limit', () => {
    it('truncated: chips and the Messages / Reactions badges show "+"', () => {
      inbox.truncated = true;
      render(<InboxDashboard organizationId={ORG} />);
      expect(screen.getByTestId('chip-count-all')).toHaveTextContent('2+ · 2+');
      expect(screen.getByTestId('chip-count-linkedin')).toHaveTextContent('2+ · 1+');
      expect(screen.getByRole('button', { name: /^All: at least 2 messages, at least 2 reactions/ })).toBeInTheDocument();
      expect(screen.getByTestId('queue-badge-messages')).toHaveTextContent('2+');
      expect(screen.getByTestId('queue-badge-reactions')).toHaveTextContent('2+');
    });
    it('CONTROL: not truncated: exact numbers, no "+"', () => {
      render(<InboxDashboard organizationId={ORG} />);
      expect(screen.getByTestId('chip-count-all')).toHaveTextContent(/^2 · 2$/);
      expect(screen.getByTestId('queue-badge-messages')).toHaveTextContent(/^2$/);
      expect(screen.getByTestId('queue-badge-reactions')).toHaveTextContent(/^2$/);
    });
  });
});
