/**
 * @jest-environment jsdom
 *
 * G D3 finding 6: the other-company choke point in runPlatformSyncAndRefresh runs BEFORE the suspension check. With
 * browser sync SUSPENDED (today's production value) and another company's session, the page shows the other-company
 * block (and wakes / queues nothing); moving the check after the suspension would show the suspension notice instead.
 * CONTROL: this company's session under the suspension shows the suspension notice.
 */
import { act, renderHook } from '@testing-library/react';

jest.mock('@/lib/engagement/browserSyncSuspension', () => ({
  BROWSER_SYNC_SUSPENDED: true,
  BROWSER_SYNC_SUSPENDED_NOTICE: 'Browser collection is suspended (test notice).',
}));
const mockServerSync = jest.fn();
jest.mock('@/components/engagement/inbox/helpers', () => ({
  ...jest.requireActual('@/components/engagement/inbox/helpers'),
  requestServerPlatformSync: (...a: unknown[]) => mockServerSync(...a),
}));
jest.mock('@/lib/engagementTelemetry', () => ({ trackEngagementEvent: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useInboxOrchestrator } = require('../../../hooks/useInboxOrchestrator');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { EXTENSION_OTHER_COMPANY_MESSAGE } = require('../../../hooks/useBrowserAssist');

function run(extensionForOtherCompany: boolean) {
  const d = { poll: jest.fn(async () => ({})), trigger: jest.fn(async () => ({})), setTrust: jest.fn() };
  const { result } = renderHook(() => useInboxOrchestrator({
    organizationId: 'org-1', router: { query: {}, push: jest.fn(), replace: jest.fn(), pathname: '/engagement' } as any,
    items: [], error: null, loading: false, refresh: jest.fn(), patchThread: jest.fn(), messages: [], refreshMessages: jest.fn(),
    refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(), pollExtensionCommandsNow: d.poll, triggerPlatformSync: d.trigger,
    refreshLinkedInOverview: jest.fn(), setBrowserAssistError: jest.fn(),
    platformSyncTrust: { status: 'idle', lastSyncedAt: null, message: null } as any, setPlatformSyncTrust: d.setTrust,
    attemptedExtensionAuthRef: { current: null }, lastPlatformSyncAtRef: { current: 0 }, selectedPlatform: 'all',
    setSelectedPlatform: jest.fn(), selectedThread: null, setSelectedThread: jest.fn(), setMobileTab: jest.fn(),
    setAiDrawerOpen: jest.fn(), authorFilter: null, threadIdFromUrl: null, filteredItems: [], visibleQueueItems: [],
    actionableThreads: 0, syncableBrowserPlatforms: ['linkedin'], getBrowserActionPlatform: (p: string) => p, handleLike: jest.fn(),
    extensionForOtherCompany,
  }));
  return { result, d };
}
const lastMessage = (setTrust: jest.Mock) =>
  setTrust.mock.calls.map((c: any[]) => (typeof c[0] === 'function' ? c[0]({ lastSyncedAt: null }) : c[0])).pop()?.message;

beforeEach(() => mockServerSync.mockReset());

it('suspended + another company -> the OTHER-COMPANY block (not the suspension notice); nothing woken or queued', async () => {
  const { result, d } = run(true);
  await act(async () => { await result.current.runPlatformSyncAndRefresh(['linkedin']); });
  expect(lastMessage(d.setTrust)).toBe(EXTENSION_OTHER_COMPANY_MESSAGE);
  expect(d.poll).not.toHaveBeenCalled();
  expect(mockServerSync).not.toHaveBeenCalled();
  expect(d.trigger).not.toHaveBeenCalled();
});
it('CONTROL: suspended + this company -> the suspension notice; nothing woken or queued', async () => {
  const { result, d } = run(false);
  await act(async () => { await result.current.runPlatformSyncAndRefresh(['linkedin']); });
  expect(lastMessage(d.setTrust)).toBe('Browser collection is suspended (test notice).');
  expect(d.poll).not.toHaveBeenCalled();
  expect(mockServerSync).not.toHaveBeenCalled();
});
