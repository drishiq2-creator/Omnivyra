/**
 * @jest-environment jsdom
 *
 * Engagement inbox honesty while browser collection is suspended (R-3, 2026-12-03).
 *
 * The owner saw "Checking latest messages" + the suspension notice + a "Check latest messages" button + an
 * empty queue. Nothing was checking: runPlatformSyncAndRefresh returns at once while BROWSER_SYNC_SUSPENDED, and
 * the button only re-read stored rows. These tests pin what the inbox says instead:
 *   - no "Checking latest messages" heading unless a check is actually running (CONTROL: it IS shown then);
 *   - browser collection, the official LinkedIn API check and the LinkedIn connection are three separate lines;
 *   - the only button offered while suspended runs the official-API comment check (POST /api/engagement/linkedin/sync
 *     via syncLinkedInNow) and never the browser sync path (platform-sync / extension wake-up);
 *   - no button when LinkedIn is not connected or the connection is unknown (CONTROL: offered when connected).
 */
import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/lib/engagementTelemetry', () => ({ trackEngagementEvent: jest.fn() }));
jest.mock('@/features/engagement/data/engagement.api', () => ({ bulkIgnoreEngagementThreads: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { deriveInboxSyncNotice } = require('../../../lib/engagement/inboxSyncNotice');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxSyncNoticeCard } = require('../../../components/engagement/inbox/InboxSyncNoticeCard');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useInboxOrchestrator } = require('../../../hooks/useInboxOrchestrator');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { BROWSER_SYNC_SUSPENDED, BROWSER_SYNC_SUSPENDED_NOTICE } = require('../../../lib/engagement/browserSyncSuspension');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PlatformHealthStrip } = require('../../../components/engagement/PlatformHealthStrip');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { LinkedInSyncError } = require('../../../lib/engagement/inboxSyncNotice');

const idleTrust = { status: 'idle', lastSyncedAt: null, message: null };

function suspendedNotice(overrides: Record<string, unknown> = {}) {
  return deriveInboxSyncNotice({
    suspended: true,
    trust: { status: 'warning', lastSyncedAt: null, message: BROWSER_SYNC_SUSPENDED_NOTICE },
    linkedInConnection: 'connected',
    officialApiCheck: { status: 'not_run' },
    officialApiCheckAvailable: true,
    ...overrides,
  });
}

describe('precondition', () => {
  test('browser sync is suspended in this build (the scenario under test exists)', () => {
    expect(BROWSER_SYNC_SUSPENDED).toBe(true);
  });
});

describe('deriveInboxSyncNotice', () => {
  test('suspended: the heading says collection is suspended, not "Checking latest messages"', () => {
    const notice = suspendedNotice();
    expect(notice.kind).toBe('browser_collection_suspended');
    expect(notice.title).toBe('Browser collection is suspended');
    expect(notice.title).not.toMatch(/checking/i);
    expect(notice.description).toBe(BROWSER_SYNC_SUSPENDED_NOTICE);
  });

  test('suspended: three separate lines - browser collection, official API, LinkedIn account', () => {
    const notice = suspendedNotice();
    expect(notice.lines.map((line: { key: string }) => line.key)).toEqual(['browser', 'official_api', 'auth']);
    const byKey = Object.fromEntries(notice.lines.map((line: { key: string; text: string }) => [line.key, line.text]));
    expect(byKey.browser).toMatch(/^Suspended\./);
    // L-2: scoped to the browser-collected platforms (WhatsApp DMs still arrive by webhook).
    expect(byKey.browser).toMatch(/LinkedIn, X, Facebook or Instagram direct messages/);
    expect(byKey.official_api).toMatch(/official LinkedIn API/);
    expect(byKey.official_api).toMatch(/direct messages are not available/i);
    expect(byKey.official_api).toMatch(/Not checked from this page yet/);
    // L-2: it runs when checked, not continuously, and the scope is bounded.
    expect(byKey.official_api).toMatch(/^When you run a check/);
    expect(byKey.official_api).toMatch(/does not run continuously/);
    expect(byKey.official_api).toMatch(/up to 20 posts published through Omnivyra in the last 30 days/);
    expect(byKey.official_api).not.toMatch(/are fetched from/);
    expect(byKey.auth).toBe('Connected');
  });

  test('suspended + connected: the action is the official-API comment check (CONTROL for the refusals below)', () => {
    expect(suspendedNotice().action).toEqual({
      label: 'Check LinkedIn post comments (official API)',
      busy: false,
      disabled: false,
    });
  });

  test('suspended + LinkedIn not connected: no button, the API line says why', () => {
    const notice = suspendedNotice({ linkedInConnection: 'not_connected' });
    expect(notice.action).toBeNull();
    const api = notice.lines.find((line: { key: string }) => line.key === 'official_api');
    expect(api.text).toBe('Not available: no LinkedIn account is connected.');
    expect(notice.lines.find((line: { key: string }) => line.key === 'auth').text).toBe('Not connected');
  });

  test('suspended + connection unknown (read failed): no button and never "Not connected"', () => {
    const notice = suspendedNotice({ linkedInConnection: 'unknown' });
    expect(notice.action).toBeNull();
    const auth = notice.lines.find((line: { key: string }) => line.key === 'auth');
    expect(auth.text).toBe('Unknown: the connected accounts could not be read.');
    expect(auth.text).not.toMatch(/not connected/i);
  });

  test('suspended + no official check wired: no button (CONTROL: connected + wired offers one, above)', () => {
    expect(suspendedNotice({ officialApiCheckAvailable: false }).action).toBeNull();
  });

  test('suspended + check running: the button is busy and disabled, and the API line says it is running', () => {
    const notice = suspendedNotice({ officialApiCheck: { status: 'running' } });
    expect(notice.action).toEqual({ label: 'Checking LinkedIn post comments…', busy: true, disabled: true });
    expect(notice.lines.find((line: { key: string }) => line.key === 'official_api').text)
      .toBe('Checking comments on your published LinkedIn posts…');
  });

  test('suspended + check done: reports the real counts, including posts that could not be read', () => {
    const notice = suspendedNotice({
      officialApiCheck: { status: 'done', processedPosts: 3, ingestedComments: 5, failedPosts: 1 },
    });
    expect(notice.lines.find((line: { key: string }) => line.key === 'official_api').text)
      .toBe('Last check: 3 posts checked, 5 comments stored, 1 post could not be read.');
    expect(notice.action?.label).toBe('Check LinkedIn post comments (official API)');
  });

  test('suspended + check done with nothing to check: says so', () => {
    const notice = suspendedNotice({
      officialApiCheck: { status: 'done', processedPosts: 0, ingestedComments: 0, failedPosts: 0 },
    });
    expect(notice.lines.find((line: { key: string }) => line.key === 'official_api').text)
      // C6 (map 1j defect): 0 processed with no published-post information no longer claims "nothing published"
      // (engagementOfficialCheckResultC6 covers the published / not-published cases)
      .toBe('Last check: no LinkedIn posts were checked.');
  });

  test('L-1 suspended + result unknown (lost response / partial): may have stored comments, never "failed"', () => {
    const notice = suspendedNotice({ officialApiCheck: { status: 'unknown' } });
    const text = notice.lines.find((line: { key: string }) => line.key === 'official_api').text;
    expect(text).toBe('The result of the last check is unknown; some comments may have been stored.');
    expect(text).not.toMatch(/failed/i);
    expect(notice.action?.label).toBe('Check LinkedIn post comments (official API)');
  });

  test('M-1 suspended + connection still loading: never "Not connected", no button yet', () => {
    const notice = suspendedNotice({ linkedInConnection: 'loading' });
    const auth = notice.lines.find((line: { key: string }) => line.key === 'auth').text;
    expect(auth).toBe('Checking…');
    expect(auth).not.toMatch(/not connected/i);
    expect(notice.lines.find((line: { key: string }) => line.key === 'official_api').text)
      .toBe('Waiting for the LinkedIn connection status.');
    expect(notice.action).toBeNull();
  });

  test('suspended + check failed: shows the failure, never a success', () => {
    const notice = suspendedNotice({ officialApiCheck: { status: 'failed', message: 'LinkedIn sync failed' } });
    expect(notice.lines.find((line: { key: string }) => line.key === 'official_api').text)
      .toBe('Last check failed: LinkedIn sync failed');
  });

  test('CONTROL not suspended + a check running: "Checking latest messages" IS the heading', () => {
    const notice = deriveInboxSyncNotice({
      suspended: false,
      trust: { status: 'syncing', lastSyncedAt: null, message: 'Checking latest platform messages...' },
      linkedInConnection: 'connected',
      officialApiCheck: { status: 'not_run' },
      officialApiCheckAvailable: true,
    });
    expect(notice.kind).toBe('checking');
    expect(notice.title).toBe('Checking latest messages');
    expect(notice.action).toEqual({ label: 'Checking latest messages…', busy: true, disabled: true });
  });

  test('not suspended + nothing running: no "Checking" heading; the button offers a check', () => {
    const notice = deriveInboxSyncNotice({
      suspended: false,
      trust: idleTrust,
      linkedInConnection: 'connected',
      officialApiCheck: { status: 'not_run' },
      officialApiCheckAvailable: true,
    });
    expect(notice.kind).toBe('unconfirmed');
    expect(notice.title).toBe('Latest messages not confirmed');
    expect(notice.title).not.toMatch(/checking/i);
    expect(notice.action).toEqual({ label: 'Check latest messages', busy: false, disabled: false });
  });
});

describe('InboxSyncNoticeCard', () => {
  test('renders heading, description, the three status lines and the action', () => {
    const onAction = jest.fn();
    render(<InboxSyncNoticeCard notice={suspendedNotice()} onAction={onAction} />);
    expect(screen.getByRole('heading', { name: 'Browser collection is suspended' })).toBeInTheDocument();
    expect(screen.queryByText('Checking latest messages')).not.toBeInTheDocument();
    expect(screen.getByTestId('inbox-sync-line-browser')).toHaveTextContent('Browser collection');
    expect(screen.getByTestId('inbox-sync-line-official_api')).toHaveTextContent('Official LinkedIn API');
    expect(screen.getByTestId('inbox-sync-line-auth')).toHaveTextContent('LinkedIn account');
    fireEvent.click(screen.getByRole('button', { name: 'Check LinkedIn post comments (official API)' }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  test('no action: no button at all (CONTROL above renders one)', () => {
    render(<InboxSyncNoticeCard notice={suspendedNotice({ linkedInConnection: 'not_connected' })} onAction={jest.fn()} />);
    expect(screen.getByRole('heading', { name: 'Browser collection is suspended' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  test('busy action is disabled', () => {
    render(
      <InboxSyncNoticeCard notice={suspendedNotice({ officialApiCheck: { status: 'running' } })} onAction={jest.fn()} />,
    );
    expect(screen.getByRole('button', { name: 'Checking LinkedIn post comments…' })).toBeDisabled();
  });
});

describe('useInboxOrchestrator while suspended', () => {
  function makeDeps(overrides: Record<string, unknown> = {}) {
    return {
      organizationId: 'org-1',
      router: { asPath: '/engagement', replace: jest.fn(async () => true) },
      items: [],
      error: null,
      loading: false,
      refresh: jest.fn(),
      patchThread: jest.fn(),
      messages: [],
      refreshMessages: jest.fn(),
      refreshCounts: jest.fn(),
      refreshWorkQueue: jest.fn(),
      pollExtensionCommandsNow: jest.fn(async () => undefined),
      triggerPlatformSync: jest.fn(async () => undefined),
      refreshLinkedInOverview: jest.fn(),
      setBrowserAssistError: jest.fn(),
      platformSyncTrust: { status: 'warning', lastSyncedAt: null, message: BROWSER_SYNC_SUSPENDED_NOTICE },
      setPlatformSyncTrust: jest.fn(),
      attemptedExtensionAuthRef: { current: null },
      lastPlatformSyncAtRef: { current: 0 },
      selectedPlatform: 'all',
      setSelectedPlatform: jest.fn(),
      selectedThread: null,
      setSelectedThread: jest.fn(),
      setMobileTab: jest.fn(),
      setAiDrawerOpen: jest.fn(),
      authorFilter: null,
      threadIdFromUrl: null,
      filteredItems: [],
      visibleQueueItems: [],
      actionableThreads: 0,
      syncableBrowserPlatforms: ['linkedin'],
      getBrowserActionPlatform: (platform: string) => platform,
      handleLike: jest.fn(),
      linkedInConnection: 'connected',
      syncLinkedInNow: jest.fn(async () => ({
        platform: 'linkedin', success: true, processedPosts: 2, ingestedComments: 4, failedPosts: 0,
        latestPublishedAt: null, threadsAfterSync: 0, messagesAfterSync: 0, syncedAt: '2026-12-03T00:00:00.000Z',
      })),
      ...overrides,
    };
  }

  test('empty queue: the empty state carries the suspended notice, and the conversation pane says the same', () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    expect(result.current.emptyState.showSyncUnverifiedState).toBe(true);
    expect(result.current.emptyState.inboxSyncNotice.title).toBe('Browser collection is suspended');
    expect(result.current.emptyState.conversationEmptyState.title).toBe('Browser collection is suspended');
    expect(result.current.emptyState.conversationEmptyState.title).not.toMatch(/checking/i);
  });

  test('the action runs the official-API check, never the browser sync path, then reloads the queue', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    await act(async () => {
      await result.current.emptyState.handleInboxSyncNoticeAction();
    });
    expect(deps.syncLinkedInNow).toHaveBeenCalledTimes(1);
    expect(deps.triggerPlatformSync).not.toHaveBeenCalled();
    expect(deps.pollExtensionCommandsNow).not.toHaveBeenCalled();
    expect(deps.refresh).toHaveBeenCalled();
    expect(deps.refreshWorkQueue).toHaveBeenCalled();
    const api = result.current.emptyState.inboxSyncNotice.lines.find((line: { key: string }) => line.key === 'official_api');
    expect(api.text).toBe('Last check: 2 posts checked, 4 comments stored.');
  });

  const apiLine = (current: any) =>
    current.emptyState.inboxSyncNotice.lines.find((line: { key: string }) => line.key === 'official_api').text;

  test('a check the server refused before running (4xx) is shown as failed', async () => {
    const deps = makeDeps({
      syncLinkedInNow: jest.fn(async () => { throw new LinkedInSyncError('Forbidden', 'refused', 403); }),
    });
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    await act(async () => {
      await result.current.emptyState.handleInboxSyncNoticeAction();
    });
    expect(apiLine(result.current)).toBe('Last check failed: Forbidden');
  });

  test.each<[string, () => unknown]>([
    ['a lost response (network drop)', () => new TypeError('Failed to fetch')],
    ['a 500 thrown partway', () => new LinkedInSyncError('LinkedIn sync failed', 'unknown', 500)],
    ['an unexpected error', () => new Error('boom')],
  ])('L-1 %s: result unknown, some comments may have been stored (not "failed")', async (_name, makeError) => {
    const deps = makeDeps({ syncLinkedInNow: jest.fn(async () => { throw makeError(); }) });
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    await act(async () => {
      await result.current.emptyState.handleInboxSyncNoticeAction();
    });
    expect(apiLine(result.current)).toBe('The result of the last check is unknown; some comments may have been stored.');
  });

  test('L-3 an org switch resets the last check result', async () => {
    const deps = makeDeps();
    const { result, rerender } = renderHook((props: { org: string }) => useInboxOrchestrator({ ...deps, organizationId: props.org }), {
      initialProps: { org: 'org-1' },
    });
    await act(async () => {
      await result.current.emptyState.handleInboxSyncNoticeAction();
    });
    expect(apiLine(result.current)).toBe('Last check: 2 posts checked, 4 comments stored.');
    rerender({ org: 'org-2' });
    expect(apiLine(result.current)).toMatch(/Not checked from this page yet/);
  });

  test('L-3 an in-flight result that belongs to the previous org is dropped', async () => {
    let resolveCheck: (value: unknown) => void = () => {};
    const syncLinkedInNow = jest.fn(() => new Promise((resolve) => { resolveCheck = resolve; }));
    const deps = makeDeps({ syncLinkedInNow });
    const { result, rerender } = renderHook((props: { org: string }) => useInboxOrchestrator({ ...deps, organizationId: props.org }), {
      initialProps: { org: 'org-1' },
    });
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.emptyState.handleInboxSyncNoticeAction();
    });
    expect(apiLine(result.current)).toBe('Checking comments on your published LinkedIn posts…');
    rerender({ org: 'org-2' });
    await act(async () => {
      resolveCheck({ platform: 'linkedin', success: true, processedPosts: 9, ingestedComments: 9, failedPosts: 0 });
      await pending;
    });
    expect(apiLine(result.current)).toMatch(/Not checked from this page yet/);
    expect(apiLine(result.current)).not.toMatch(/9 posts/);
  });

  test('CONTROL L-3: the same org keeps an in-flight result', async () => {
    let resolveCheck: (value: unknown) => void = () => {};
    const deps = makeDeps({ syncLinkedInNow: jest.fn(() => new Promise((resolve) => { resolveCheck = resolve; })) });
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.emptyState.handleInboxSyncNoticeAction();
    });
    await act(async () => {
      resolveCheck({ platform: 'linkedin', success: true, processedPosts: 9, ingestedComments: 9, failedPosts: 0 });
      await pending;
    });
    expect(apiLine(result.current)).toBe('Last check: 9 posts checked, 9 comments stored.');
  });

  test('L-4 a double click in the same tick runs one check (CONTROL: two sequential clicks run two)', async () => {
    let resolveCheck: (value: unknown) => void = () => {};
    const syncLinkedInNow = jest.fn(() => new Promise((resolve) => { resolveCheck = resolve; }));
    const deps = makeDeps({ syncLinkedInNow });
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      // Same render: the 'running' state has not reached this closure, only a ref can stop the second call.
      first = result.current.emptyState.handleInboxSyncNoticeAction();
      second = result.current.emptyState.handleInboxSyncNoticeAction();
    });
    await act(async () => {
      resolveCheck({ platform: 'linkedin', success: true, processedPosts: 1, ingestedComments: 0, failedPosts: 0 });
      await Promise.all([first, second]);
    });
    expect(syncLinkedInNow).toHaveBeenCalledTimes(1);
    await act(async () => {
      const again = result.current.emptyState.handleInboxSyncNoticeAction();
      resolveCheck({ platform: 'linkedin', success: true, processedPosts: 1, ingestedComments: 0, failedPosts: 0 });
      await again;
    });
    expect(syncLinkedInNow).toHaveBeenCalledTimes(2);
  });

  test('LinkedIn not connected: no action, and invoking the handler calls nothing (CONTROL: connected calls it)', async () => {
    const deps = makeDeps({ linkedInConnection: 'not_connected' });
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    expect(result.current.emptyState.inboxSyncNotice.action).toBeNull();
    await act(async () => {
      await result.current.emptyState.handleInboxSyncNoticeAction();
    });
    expect(deps.syncLinkedInNow).not.toHaveBeenCalled();
    expect(deps.triggerPlatformSync).not.toHaveBeenCalled();
  });

  test('M-1 connection loading: no "Not connected", no action', () => {
    const deps = makeDeps({ linkedInConnection: 'loading' });
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    const auth = result.current.emptyState.inboxSyncNotice.lines.find((line: { key: string }) => line.key === 'auth');
    expect(auth.text).toBe('Checking…');
    expect(result.current.emptyState.inboxSyncNotice.action).toBeNull();
  });

  test('connection unknown: no action', () => {
    const deps = makeDeps({ linkedInConnection: 'unknown' });
    const { result } = renderHook(() => useInboxOrchestrator(deps));
    const auth = result.current.emptyState.inboxSyncNotice.lines.find((line: { key: string }) => line.key === 'auth');
    expect(auth.text).toBe('Unknown: the connected accounts could not be read.');
    expect(result.current.emptyState.inboxSyncNotice.action).toBeNull();
  });
});

describe('PlatformHealthStrip ingress row while suspended', () => {
  const row = (extensionEvents: 'active' | 'none') => ({
    platform: 'linkedin',
    connected_via: ['api'],
    admin_configured: true,
    has_live_connection: true,
    egress: {
      reply: { api: 'ok', rpa: 'none', extension: 'none', publish_adapter: 'none' },
      like: { api: 'ok', rpa: 'none', extension: 'none', publish_adapter: 'none' },
      dm: { api: 'none', rpa: 'none', extension: 'none', publish_adapter: 'none' },
      post: { api: 'ok', rpa: 'none', extension: 'none', publish_adapter: 'none' },
    },
    ingress: { polling: 'active', webhook: 'none', extension_events: extensionEvents },
    overall: 'green',
    observed_at: '2026-12-03T00:00:00.000Z',
  });

  test('extension events read "suspended", never "active"', () => {
    render(<PlatformHealthStrip platforms={[row('active')]} selectedPlatform="linkedin" organizationId="org-1" />);
    expect(screen.getByTestId('ingress-extension_events')).toHaveTextContent('suspended');
    expect(screen.getByTestId('ingress-extension_events')).not.toHaveTextContent('active');
  });

  test('M-2 polling reads "manual only", never "active" or "scheduled", and the tooltip claims no server run', () => {
    render(<PlatformHealthStrip platforms={[row('none')]} selectedPlatform="linkedin" organizationId="org-1" />);
    const polling = screen.getByTestId('ingress-polling');
    expect(polling).toHaveTextContent('manual only');
    expect(polling).not.toHaveTextContent(/active|scheduled/);
    const title = polling.querySelector('[title]')?.getAttribute('title') ?? '';
    expect(title).not.toMatch(/The server checks/);
    expect(title).toMatch(/when someone runs a check/);
    expect(title).toMatch(/Automatic server polling is not confirmed/);
    expect(title).toMatch(/Direct messages are not polled/);
  });

  // L-5: a real control - holds at the base commit too: a key the suspension does not touch (webhook) still
  // renders the server's 'active', so the overrides above are key-specific and not a blanket relabel.
  test('CONTROL: an untouched ingress key still renders the server value ("webhook: active")', () => {
    const whatsapp = { ...row('none'), ingress: { polling: 'none', webhook: 'active', extension_events: 'none' } };
    render(<PlatformHealthStrip platforms={[whatsapp]} selectedPlatform="linkedin" organizationId="org-1" />);
    const ingress = screen.getByText('Ingress:').parentElement as HTMLElement;
    expect(ingress).toHaveTextContent(/webhook:\s*active/);
  });
});
