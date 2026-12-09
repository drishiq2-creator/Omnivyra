/**
 * @jest-environment jsdom
 *
 * CT C-1 (G review of 388925c9d): the InboxDashboard WIRING of the extension state, rendered. The data hooks and the
 * child surfaces are doubles; InboxDashboard itself, useBrowserAssistState and extensionPanelAuth are REAL. InboxHeader
 * is a double that records the props InboxDashboard hands it, so each panel prop is checked where it is built.
 * Also C-4: the reply path's bootstrap (useReply deps) refuses another company's session.
 */
import React from 'react';
import { act, render } from '@testing-library/react';

const headerProps: any[] = [];
const replyDeps: any[] = [];
const orchestratorDeps: any[] = [];
const mockBrowserData: { auth: unknown } = { auth: null };

// owner 2026-12-07: the extension dot is admin-only; the role answer comes from the seen route (here: an admin)
jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ available: true, seen: [], is_admin: true, recorded: 0, record_error: false }) })) }));
jest.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: jest.fn(), replace: jest.fn(), pathname: '/engagement' }) }));
jest.mock('@/components/engagement/inbox/InboxHeader', () => ({ InboxHeader: (p: unknown) => { headerProps.push(p); return null; } }));
jest.mock('@/components/engagement/inbox/InboxLayout', () => ({
  InboxLayout: (p: Record<string, unknown>) => {
    const R = jest.requireActual('react');
    return R.createElement('div', null, ...Object.values(p).filter((v) => R.isValidElement(v)));
  },
}));
jest.mock('@/components/engagement/ThreadList', () => ({ ThreadList: () => null }));
jest.mock('@/components/engagement/ThreadView', () => ({ ThreadView: () => null }));
jest.mock('@/components/engagement/AIEngagementAssistant', () => ({ AIEngagementAssistant: () => null }));
jest.mock('@/components/engagement/inbox/InboxSyncNoticeCard', () => ({ InboxSyncNoticeCard: () => null }));
jest.mock('@/hooks/usePlatformCounts', () => ({ usePlatformCounts: () => ({ counts: {}, loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useWorkQueue', () => ({ useWorkQueue: () => ({ workQueue: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useCompanyIntegrations', () => ({
  useCompanyIntegrations: () => ({ platforms: [{ platform: 'linkedin' }], reconnectPlatforms: [], error: null, listState: 'ready', refresh: jest.fn() }),
}));
jest.mock('@/hooks/useEngagementInbox', () => ({ useEngagementInbox: () => ({ items: [], loading: false, error: null, refresh: jest.fn(), patchThread: jest.fn() }) }));
jest.mock('@/hooks/useEngagementMessages', () => ({ useEngagementMessages: () => ({ messages: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useReply', () => ({ useReply: (d: unknown) => { replyDeps.push(d); return { executeReply: jest.fn(), retryQueuedDelivery: jest.fn() }; } }));
jest.mock('@/hooks/useInboxOrchestrator', () => ({
  useInboxOrchestrator: (d: unknown) => (orchestratorDeps.push(d), {
    runPlatformSyncAndRefresh: jest.fn(), handleRefresh: jest.fn(),
    recommendationState: { recommendedThread: null, recommendationIsFading: false },
    threadState: { handleSelectThread: jest.fn(), handleSelectThreadById: jest.fn(), handleSelectPlatform: jest.fn(), handleIgnore: jest.fn(),
      handleMarkResolved: jest.fn(), hideThreadAfterResponse: jest.fn(), handleReplySent: jest.fn() },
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
      extensionStatus: { runtimeId: 'rt-1', version: '1.5.9' }, extensionAuth: mockBrowserData.auth, extensionLoading: false,
      extensionError: null, refreshExtension: jest.fn(), mergedPlatforms: [], updatingBrowserPlatform: null, extensionAuthenticating: false,
      setBrowserPlatformEnabled: jest.fn(), authenticateExtensionViaClaimCode: jest.fn(), pollExtensionCommandsNow: jest.fn(),
      triggerPlatformSync: jest.fn(), executePlatformAction: jest.fn(), workspacePreferenceMap: {}, workspacePreferencesLoading: false,
      refreshWorkspacePreferences: jest.fn(), updatingWorkspacePlatform: null, setWorkspacePlatformEnabled: jest.fn(),
      linkedinOverview: null, linkedinOverviewLoading: false, linkedinSyncing: false, linkedinOverviewError: null,
      linkedinLastSyncResult: null, refreshLinkedInOverview: jest.fn(), syncLinkedInNow: jest.fn(),
    }),
    // the real handlers are exercised in engagementOtherCompanySessionActions; here bootstrap is the REAL guard's input
    useBrowserAssistEffects: () => undefined,
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxDashboard } = require('../../../components/engagement/InboxDashboard');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function renderWith(auth: unknown) {
  headerProps.length = 0; replyDeps.length = 0; orchestratorDeps.length = 0;
  mockBrowserData.auth = auth;
  render(<InboxDashboard organizationId={COMPANY} />);
  const last = headerProps[headerProps.length - 1];
  if (!last) throw new Error('InboxHeader was not rendered - the double set-up is incomplete');
  const linkedInChip = (last.chips as Array<{ slug: string; attention: { reason: string } | null }>).find((c) => c.slug === 'linkedin');
  return { linkedInDot: linkedInChip?.attention?.reason ?? null, reply: replyDeps[replyDeps.length - 1], orch: orchestratorDeps[orchestratorDeps.length - 1] };
}

// Engagement redesign C8: the extension panels left /engagement (they are on /settings/integrations/linkedin, where
// engagementPlatformSettingsC4C7 pins "signed in for THIS company"). On /engagement the same answer drives the LinkedIn
// chip's warning dot.
async function settledDot(auth: unknown) {
  renderWith(auth);
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const last = headerProps[headerProps.length - 1];
  return ((last.chips as Array<{ slug: string; attention: { reason: string } | null }>).find((c) => c.slug === 'linkedin')?.attention?.reason) ?? null;
}

describe('InboxDashboard: the LinkedIn chip dot reads "signed in for THIS company", not "signed in anywhere" (company admin)', () => {
  it('another company: the LinkedIn chip carries the extension dot', async () => {
    const linkedInDot = await settledDot({ isAuthenticated: true, orgId: OTHER });
    expect(linkedInDot).toBe('extension_not_connected');
  });
  it('CONTROL: this company -> no dot', async () => {
    const linkedInDot = await settledDot({ isAuthenticated: true, orgId: COMPANY });
    expect(linkedInDot).toBeNull();
  });
  it('CONTROL: an older build (no orgId) keeps the old behaviour: authenticated, no dot', async () => {
    const linkedInDot = await settledDot({ isAuthenticated: true });
    expect(linkedInDot).toBeNull();
  });
});

describe('the browser-mode reply bootstrap (useReply deps) refuses another company\'s session', () => {
  it('another company -> rejects naming it (useReply then cancels its unclaimed action and says delivery could not start)', async () => {
    const { reply } = renderWith({ isAuthenticated: true, orgId: OTHER });
    await expect(reply.bootstrapExtensionAuth()).rejects.toThrow(/another company/);
  });
  it.each([['this company', { isAuthenticated: true, orgId: COMPANY }], ['an older build', { isAuthenticated: true }]])('CONTROL: %s -> resolves', async (_n, auth) => {
    const { reply } = renderWith(auth);
    await expect(reply.bootstrapExtensionAuth()).resolves.toBeUndefined();
  });
});

// G D2 C-5 / C-6: the two new guards reach their hooks from InboxDashboard
describe('InboxDashboard passes the company check to the sync choke point and to the reply path', () => {
  it('another company -> orchestrator extensionForOtherCompany true; useReply ensureExtensionForThisCompany throws', () => {
    const { orch, reply } = renderWith({ isAuthenticated: true, orgId: OTHER });
    expect(orch.extensionForOtherCompany).toBe(true);
    expect(() => reply.ensureExtensionForThisCompany()).toThrow(/another company/);
  });
  it.each([['this company', { isAuthenticated: true, orgId: COMPANY }], ['an older build', { isAuthenticated: true }]])('CONTROL: %s -> false / no throw', (_n, auth) => {
    const { orch, reply } = renderWith(auth);
    expect(orch.extensionForOtherCompany).toBe(false);
    expect(() => reply.ensureExtensionForThisCompany()).not.toThrow();
  });
});
