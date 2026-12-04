/**
 * @jest-environment jsdom
 *
 * Review G delta on 1ca0b51d3 (2026-12-03): useLinkedInEngagementWorkspace.syncNow, shared by the inbox notice and
 * the LinkedIn panel.
 *   L-a  the in-flight slot is released after a check: two SEQUENTIAL calls send two POSTs (also after a rejection).
 *   L-b  a hung POST times out (AbortController) as 'unknown' - never "failed" - and releases the slot, in the hook
 *        and in the inbox orchestrator's guard.
 *   L-c  the client copy of the check bounds equals the service constants.
 *   L-d  (1) an 'unknown' outcome reads the notice's unknown wording in the panel; a refusal keeps its message.
 *        (2) a check for org A finishing while org B is on screen does not touch B's syncing / lastSyncResult / error.
 *   info a 408 is 'unknown', not 'refused'.
 */
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockApiFetch = jest.fn();
jest.mock('../../../lib/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));
// The service is server-only (supabase client, ingestion, token service); only its exported constants are read here.
jest.mock('../../../backend/db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../../backend/services/engagementIngestionService', () => ({ ingestComments: jest.fn() }));
jest.mock('../../../backend/services/platformTokenService', () => ({ getPlatformsWithTokensForOrg: jest.fn() }));
jest.mock('@/lib/engagementTelemetry', () => ({ trackEngagementEvent: jest.fn() }));
jest.mock('@/features/engagement/data/engagement.api', () => ({ bulkIgnoreEngagementThreads: jest.fn() }));

import { useLinkedInEngagementWorkspace } from '../../../hooks/useLinkedInEngagementWorkspace';
import { useInboxOrchestrator } from '../../../hooks/useInboxOrchestrator';
import { SWR_GLOBAL_CONFIG } from '../../../lib/swr/swrClient';
import {
  LinkedInSyncError,
  OFFICIAL_CHECK_LOOKBACK_DAYS,
  OFFICIAL_CHECK_MAX_POSTS,
  OFFICIAL_CHECK_UNKNOWN_TEXT,
} from '../../../lib/engagement/inboxSyncNotice';
import { MAX_SYNC_POSTS, SYNC_LOOKBACK_DAYS } from '../../../backend/services/linkedinEngagementWorkspaceService';

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const success = (processedPosts: number) =>
  reply(200, { success: true, result: { platform: 'linkedin', processedPosts } });
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ ...SWR_GLOBAL_CONFIG, provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);

type Deferred = { resolve: (value: unknown) => void; reject: (error: unknown) => void; signal?: AbortSignal };

/** Each POST gets its own deferred answer; GETs (the overview) answer at once. */
function stubPosts() {
  const posts: Deferred[] = [];
  mockApiFetch.mockImplementation((_url: string, init?: { method?: string; signal?: AbortSignal }) => {
    if (init?.method !== 'POST') return Promise.resolve(reply(200, { overview: null }));
    return new Promise((resolve, reject) => {
      posts.push({ resolve, reject, signal: init.signal });
    });
  });
  return posts;
}
const postCount = () =>
  mockApiFetch.mock.calls.filter((call) => (call[1] as { method?: string } | undefined)?.method === 'POST').length;

beforeEach(() => {
  mockApiFetch.mockReset();
});

describe('L-c client copy of the check bounds', () => {
  test('equals the service constants (MAX_SYNC_POSTS, SYNC_LOOKBACK_DAYS)', () => {
    // Both sides must exist: undefined === undefined would pass a missing export.
    expect(typeof MAX_SYNC_POSTS).toBe('number');
    expect(typeof SYNC_LOOKBACK_DAYS).toBe('number');
    expect(OFFICIAL_CHECK_MAX_POSTS).toBe(MAX_SYNC_POSTS);
    expect(OFFICIAL_CHECK_LOOKBACK_DAYS).toBe(SYNC_LOOKBACK_DAYS);
  });
});

describe('L-a the in-flight slot is released', () => {
  test('two sequential calls (first resolves) send two POSTs', async () => {
    const posts = stubPosts();
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-a1', true), { wrapper });
    await act(async () => {
      const first = result.current.syncNow();
      posts[0].resolve(success(1));
      await first;
    });
    await act(async () => {
      const second = result.current.syncNow();
      posts[1].resolve(success(2));
      await expect(second).resolves.toEqual({ platform: 'linkedin', processedPosts: 2 });
    });
    expect(postCount()).toBe(2);
  });

  test('a retry after a rejected check sends a second POST', async () => {
    const posts = stubPosts();
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-a2', true), { wrapper });
    await act(async () => {
      const first = result.current.syncNow();
      posts[0].resolve(reply(403, { error: 'Forbidden' }));
      await expect(first).rejects.toBeInstanceOf(LinkedInSyncError);
    });
    await act(async () => {
      const retry = result.current.syncNow();
      posts[1].resolve(success(3));
      await expect(retry).resolves.toEqual({ platform: 'linkedin', processedPosts: 3 });
    });
    expect(postCount()).toBe(2);
  });
});

describe('L-b a hung POST times out', () => {
  test('timeout: unknown (never refused), the request is aborted, and the slot is released', async () => {
    const posts = stubPosts();
    const { result } = renderHook(
      () => useLinkedInEngagementWorkspace('org-b1', true, { syncTimeoutMs: 30 }),
      { wrapper },
    );
    let caught: unknown = null;
    await act(async () => {
      const call = result.current.syncNow().then(() => 'RESOLVED', (error) => { caught = error; return 'REJECTED'; });
      // Without a timeout the POST hangs forever: settle it after 1 s so the suite fails here instead of hanging.
      const settled = await Promise.race([call, new Promise((resolve) => setTimeout(() => resolve('HUNG'), 1_000))]);
      if (settled === 'HUNG') {
        posts[0].resolve(success(0));
        await call;
        caught = 'HUNG';
      }
    });
    expect(caught).toBeInstanceOf(LinkedInSyncError);
    expect((caught as LinkedInSyncError).outcome).toBe('unknown');
    expect(posts[0].signal?.aborted).toBe(true);
    expect(result.current.syncing).toBe(false);
    expect(result.current.error).toBe(OFFICIAL_CHECK_UNKNOWN_TEXT);
    await act(async () => {
      const retry = result.current.syncNow();
      posts[1].resolve(success(4));
      await expect(retry).resolves.toEqual({ platform: 'linkedin', processedPosts: 4 });
    });
    expect(postCount()).toBe(2);
  });

  test('CONTROL: an answer inside the timeout is a normal result', async () => {
    const posts = stubPosts();
    const { result } = renderHook(
      () => useLinkedInEngagementWorkspace('org-b2', true, { syncTimeoutMs: 5_000 }),
      { wrapper },
    );
    await act(async () => {
      const call = result.current.syncNow();
      posts[0].resolve(success(5));
      await expect(call).resolves.toEqual({ platform: 'linkedin', processedPosts: 5 });
    });
    expect(posts[0].signal?.aborted).toBe(false);
  });

  test('the inbox orchestrator guard is released after an unknown (timed-out) check: a retry runs', async () => {
    const syncLinkedInNow = jest
      .fn()
      .mockRejectedValueOnce(new LinkedInSyncError('timed out', 'unknown', null))
      .mockResolvedValueOnce({ platform: 'linkedin', success: true, processedPosts: 1, ingestedComments: 0, failedPosts: 0 });
    const deps = {
      organizationId: 'org-b3', router: { asPath: '/engagement', replace: jest.fn(async () => true) },
      items: [], error: null, loading: false, refresh: jest.fn(), patchThread: jest.fn(), messages: [],
      refreshMessages: jest.fn(), refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(),
      pollExtensionCommandsNow: jest.fn(async () => undefined), triggerPlatformSync: jest.fn(async () => undefined),
      refreshLinkedInOverview: jest.fn(), setBrowserAssistError: jest.fn(),
      platformSyncTrust: { status: 'warning', lastSyncedAt: null, message: 'x' }, setPlatformSyncTrust: jest.fn(),
      attemptedExtensionAuthRef: { current: null }, lastPlatformSyncAtRef: { current: 0 },
      selectedPlatform: 'all', setSelectedPlatform: jest.fn(), selectedThread: null, setSelectedThread: jest.fn(),
      setMobileTab: jest.fn(), setAiDrawerOpen: jest.fn(), authorFilter: null, threadIdFromUrl: null,
      filteredItems: [], visibleQueueItems: [], actionableThreads: 0, syncableBrowserPlatforms: ['linkedin'],
      getBrowserActionPlatform: (p: string) => p, handleLike: jest.fn(),
      linkedInConnection: 'connected' as const, syncLinkedInNow,
    };
    const { result } = renderHook(() => useInboxOrchestrator(deps as any));
    const apiLine = () => result.current.emptyState.inboxSyncNotice.lines
      .find((line: { key: string }) => line.key === 'official_api')!.text;
    await act(async () => { await result.current.emptyState.handleInboxSyncNoticeAction(); });
    expect(apiLine()).toBe(OFFICIAL_CHECK_UNKNOWN_TEXT);
    await act(async () => { await result.current.emptyState.handleInboxSyncNoticeAction(); });
    expect(syncLinkedInNow).toHaveBeenCalledTimes(2);
    expect(apiLine()).toBe('Last check: 1 post checked, 0 comments stored.');
  });
});

describe('L-d (1) the panel error for an unknown outcome', () => {
  test('a 500 partway reads the unknown wording, not an error message', async () => {
    const posts = stubPosts();
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-d1', true), { wrapper });
    await act(async () => {
      const call = result.current.syncNow();
      posts[0].resolve(reply(500, { error: 'LinkedIn sync failed' }));
      await call.catch(() => undefined);
    });
    expect(result.current.error).toBe(OFFICIAL_CHECK_UNKNOWN_TEXT);
  });

  test('CONTROL: a refusal keeps the server message', async () => {
    const posts = stubPosts();
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-d1c', true), { wrapper });
    await act(async () => {
      const call = result.current.syncNow();
      posts[0].resolve(reply(403, { error: 'Forbidden' }));
      await call.catch(() => undefined);
    });
    expect(result.current.error).toBe('Forbidden');
  });
});

describe('L-d (2) an org-A check finishing under org B', () => {
  test('does not clear B syncing, nor set B lastSyncResult / error', async () => {
    const posts = stubPosts();
    const { result, rerender } = renderHook(
      (props: { org: string }) => useLinkedInEngagementWorkspace(props.org, true),
      { wrapper, initialProps: { org: 'org-A' } },
    );
    let callA: Promise<unknown> = Promise.resolve();
    let callB: Promise<unknown> = Promise.resolve();
    act(() => { callA = result.current.syncNow(); });
    rerender({ org: 'org-B' });
    act(() => { callB = result.current.syncNow(); });
    expect(result.current.syncing).toBe(true);
    await act(async () => {
      posts[0].resolve(success(7));
      await callA;
    });
    expect(result.current.syncing).toBe(true);
    expect(result.current.lastSyncResult).toBeNull();
    await act(async () => {
      posts[1].resolve(success(8));
      await callB;
    });
    expect(result.current.syncing).toBe(false);
    expect(result.current.lastSyncResult).toEqual({ platform: 'linkedin', processedPosts: 8 });
  });

  test('an org-A failure under org B does not set B error', async () => {
    const posts = stubPosts();
    const { result, rerender } = renderHook(
      (props: { org: string }) => useLinkedInEngagementWorkspace(props.org, true),
      { wrapper, initialProps: { org: 'org-A2' } },
    );
    let callA: Promise<unknown> = Promise.resolve();
    act(() => { callA = result.current.syncNow(); });
    rerender({ org: 'org-B2' });
    await act(async () => {
      posts[0].resolve(reply(403, { error: 'Forbidden for A' }));
      await callA.catch(() => undefined);
    });
    expect(result.current.error).toBeNull();
  });

  test('CONTROL: the same org gets its own result', async () => {
    const posts = stubPosts();
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-C', true), { wrapper });
    await act(async () => {
      const call = result.current.syncNow();
      posts[0].resolve(success(9));
      await call;
    });
    expect(result.current.lastSyncResult).toEqual({ platform: 'linkedin', processedPosts: 9 });
  });
});

describe('info: 408', () => {
  test('a 408 is unknown, not refused (CONTROL: a 403 is refused, in the L-d control above)', async () => {
    const posts = stubPosts();
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-i1', true), { wrapper });
    let caught: unknown = null;
    await act(async () => {
      const call = result.current.syncNow();
      posts[0].resolve(reply(408, { error: 'Request Timeout' }));
      try { await call; } catch (error) { caught = error; }
    });
    expect((caught as LinkedInSyncError).outcome).toBe('unknown');
  });
});
