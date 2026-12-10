/**
 * @jest-environment jsdom
 *
 * Engagement redesign C3 (map 4a): the pairing machinery stays on /engagement with NOTHING rendered for it. The
 * extension panel moves to /settings/integrations/linkedin; the automatic pairing (useBrowserAssistEffects Effect 2 ->
 * bootstrapExtensionAuth -> authenticateExtensionViaClaimCode) must keep running from InboxDashboard alone, with the
 * SAME product-less call (one argument: the company id).
 *
 * InboxHeader renders nothing here (no panel in the tree); useBrowserAssistState / Handlers / Effects are REAL.
 * Control: with the effects hook removed, nothing pairs - so the pass is the hook's, not the panel's.
 */
import React from 'react';
import { render, waitFor, act } from '@testing-library/react';

const authenticate = jest.fn(async (_org: string) => undefined);
const mockEffectsOff = { value: false };

jest.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: jest.fn(), replace: jest.fn(), pathname: '/engagement' }) }));
jest.mock('@/components/engagement/inbox/InboxHeader', () => ({ InboxHeader: () => null }));
jest.mock('@/components/engagement/inbox/InboxLayout', () => ({ InboxLayout: () => null }));
jest.mock('@/hooks/usePlatformCounts', () => ({ usePlatformCounts: () => ({ counts: {}, loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useWorkQueue', () => ({ useWorkQueue: () => ({ workQueue: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useCompanyIntegrations', () => ({
  useCompanyIntegrations: () => ({ platforms: [{ platform: 'linkedin' }], reconnectPlatforms: [], error: null, listState: 'ready', refresh: jest.fn() }),
}));
jest.mock('@/hooks/useEngagementInbox', () => ({ useEngagementInbox: () => ({ items: [], loading: false, error: null, refresh: jest.fn(), patchThread: jest.fn() }) }));
jest.mock('@/hooks/useEngagementMessages', () => ({ useEngagementMessages: () => ({ messages: [], loading: false, refresh: jest.fn() }) }));
jest.mock('@/hooks/useReply', () => ({ useReply: () => ({ executeReply: jest.fn(), retryQueuedDelivery: jest.fn() }) }));
jest.mock('@/hooks/useInboxOrchestrator', () => ({
  useInboxOrchestrator: () => ({
    runPlatformSyncAndRefresh: jest.fn(async () => undefined), handleRefresh: jest.fn(),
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
      extensionStatus: { runtimeId: 'rt-1', version: '1.5.9' }, extensionAuth: { isAuthenticated: false }, extensionLoading: false,
      extensionError: null, refreshExtension: jest.fn(), mergedPlatforms: [], updatingBrowserPlatform: null, extensionAuthenticating: false,
      setBrowserPlatformEnabled: jest.fn(), authenticateExtensionViaClaimCode: authenticate, pollExtensionCommandsNow: jest.fn(),
      triggerPlatformSync: jest.fn(), executePlatformAction: jest.fn(), workspacePreferenceMap: {}, workspacePreferencesLoading: false,
      refreshWorkspacePreferences: jest.fn(), updatingWorkspacePlatform: null, setWorkspacePlatformEnabled: jest.fn(),
      linkedinOverview: null, linkedinOverviewLoading: false, linkedinSyncing: false, linkedinOverviewError: null,
      linkedinLastSyncResult: null, refreshLinkedInOverview: jest.fn(), syncLinkedInNow: jest.fn(),
    }),
    useBrowserAssistEffects: (...args: unknown[]) => (mockEffectsOff.value ? undefined : actual.useBrowserAssistEffects(...args)),
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxDashboard } = require('../../../components/engagement/InboxDashboard');
const ORG = '11111111-2222-4333-8444-555555555555';

beforeEach(() => {
  authenticate.mockClear();
  mockEffectsOff.value = false;
  try { window.localStorage.clear(); window.sessionStorage.clear(); } catch { /* jsdom */ }
});

describe('C3: /engagement pairs automatically with no extension panel rendered', () => {
  it('auto-pair fires from InboxDashboard alone, product-less (one argument)', async () => {
    const { container } = render(<InboxDashboard organizationId={ORG} />);
    await waitFor(() => expect(authenticate).toHaveBeenCalled());
    expect(authenticate.mock.calls[0]).toEqual([ORG]);
    expect(container.textContent ?? '').not.toMatch(/Connect extension|Omnivyra for LinkedIn extension/);
  });

  it('CONTROL: without the effects hook nothing pairs', async () => {
    mockEffectsOff.value = true;
    render(<InboxDashboard organizationId={ORG} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(authenticate).not.toHaveBeenCalled();
  });
});
