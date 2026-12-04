/**
 * @jest-environment jsdom
 *
 * Review G of 5847f4d29 (2026-12-03): the data layer under the suspended-sync inbox notice.
 *   M-1  useCompanyIntegrations: a cold load (data undefined) or a non-array answer is NOT "nothing connected";
 *        listState says loading / unknown, and linkedInConnectionFromList never turns that into "not_connected".
 *   L-1  useLinkedInEngagementWorkspace.syncNow: a refusal before the work (4xx) is 'refused'; a network drop, a
 *        5xx or an unreadable 200 is 'unknown' (the server may have stored comments).
 *   L-4  syncNow shares one in-flight check per org between the inbox notice and the LinkedIn panel button.
 *   L-5  client BROWSER_SYNC_SUSPENDED is tied to the server EXTENSION_BROWSER_INGESTION_SUSPENDED.
 */
import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockApiFetch = jest.fn();
jest.mock('../../../lib/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

import { useCompanyIntegrations } from '../../../hooks/useCompanyIntegrations';
import { useLinkedInEngagementWorkspace } from '../../../hooks/useLinkedInEngagementWorkspace';
import { SWR_GLOBAL_CONFIG } from '../../../lib/swr/swrClient';
import { linkedInConnectionFromList, LinkedInSyncError } from '../../../lib/engagement/inboxSyncNotice';
import { BROWSER_SYNC_SUSPENDED } from '../../../lib/engagement/browserSyncSuspension';
import { EXTENSION_BROWSER_INGESTION_SUSPENDED } from '../../../backend/services/extensionIngestionSuspension';

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ ...SWR_GLOBAL_CONFIG, provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);

beforeEach(() => {
  mockApiFetch.mockReset();
});

describe('L-5 client/server suspension parity', () => {
  test('the client flag equals the server flag (one cannot be lifted without the other)', () => {
    expect(BROWSER_SYNC_SUSPENDED).toBe(EXTENSION_BROWSER_INGESTION_SUSPENDED);
  });
});

describe('M-1 linkedInConnectionFromList', () => {
  test('ready + LinkedIn present -> connected; ready + absent -> not_connected (CONTROL)', () => {
    expect(linkedInConnectionFromList('ready', true)).toBe('connected');
    expect(linkedInConnectionFromList('ready', false)).toBe('not_connected');
  });
  test('loading or unknown is never not_connected', () => {
    expect(linkedInConnectionFromList('loading', false)).toBe('loading');
    expect(linkedInConnectionFromList('unknown', false)).toBe('unknown');
  });
});

describe('M-1 useCompanyIntegrations listState', () => {
  test('cold load: loading (not an empty "ready" list), then ready with the platforms', async () => {
    let answer: (value: unknown) => void = () => {};
    mockApiFetch.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => useCompanyIntegrations('org-m1'), { wrapper });
    expect(result.current.listState).toBe('loading');
    expect(result.current.platforms).toEqual([]);
    await act(async () => {
      answer(reply(200, { platforms: ['linkedin'], reconnect_platforms: [] }));
    });
    await waitFor(() => expect(result.current.listState).toBe('ready'));
    expect(result.current.platforms.map((p) => p.platform)).toEqual(['linkedin']);
  });

  test('a 200 without an array: unknown, not ready', async () => {
    mockApiFetch.mockResolvedValue(reply(200, { platforms: 'linkedin' }));
    const { result } = renderHook(() => useCompanyIntegrations('org-m1b'), { wrapper });
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalled());
    await waitFor(() => expect(result.current.listState).toBe('unknown'));
  });

  test('CONTROL: a 200 with an empty array is ready (genuinely nothing connected)', async () => {
    mockApiFetch.mockResolvedValue(reply(200, { platforms: [], reconnect_platforms: [] }));
    const { result } = renderHook(() => useCompanyIntegrations('org-m1c'), { wrapper });
    await waitFor(() => expect(result.current.listState).toBe('ready'));
  });
});

describe('L-1 / L-4 useLinkedInEngagementWorkspace.syncNow', () => {
  function stub(post: () => Promise<unknown>) {
    mockApiFetch.mockImplementation((url: string, init?: { method?: string }) => {
      if (init?.method === 'POST') return post();
      return Promise.resolve(reply(200, { overview: null }));
    });
  }

  async function syncOutcome(post: () => Promise<unknown>) {
    stub(post);
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-l1', true), { wrapper });
    let caught: unknown = null;
    await act(async () => {
      try { await result.current.syncNow(); } catch (error) { caught = error; }
    });
    return caught as LinkedInSyncError;
  }

  test.each<[string, number]>([['403', 403], ['400', 400]])('a %s refusal is "refused"', async (_name, status) => {
    const error = await syncOutcome(() => Promise.resolve(reply(status, { error: 'Forbidden' })));
    expect(error).toBeInstanceOf(LinkedInSyncError);
    expect(error.outcome).toBe('refused');
    expect(error.message).toBe('Forbidden');
  });

  test.each<[string, () => Promise<unknown>]>([
    ['a network drop', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500 partway', () => Promise.resolve(reply(500, { error: 'LinkedIn sync failed' }))],
    ['an unreadable 200', () => Promise.resolve({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } })],
  ])('%s is "unknown" (the server may have stored comments)', async (_name, post) => {
    const error = await syncOutcome(post);
    expect(error).toBeInstanceOf(LinkedInSyncError);
    expect(error.outcome).toBe('unknown');
  });

  test('CONTROL: a 200 success resolves with the result', async () => {
    stub(() => Promise.resolve(reply(200, { success: true, result: { platform: 'linkedin', processedPosts: 1 } })));
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-l1c', true), { wrapper });
    let value: unknown = null;
    await act(async () => { value = await result.current.syncNow(); });
    expect(value).toEqual({ platform: 'linkedin', processedPosts: 1 });
  });

  test('L-4 two overlapping callers (inbox notice + LinkedIn panel) share ONE POST', async () => {
    let answer: (value: unknown) => void = () => {};
    stub(() => new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-l4', true), { wrapper });
    let a: Promise<unknown> = Promise.resolve();
    let b: Promise<unknown> = Promise.resolve();
    act(() => {
      a = result.current.syncNow();
      b = result.current.syncNow();
    });
    await act(async () => {
      answer(reply(200, { success: true, result: { platform: 'linkedin', processedPosts: 2 } }));
      await Promise.all([a, b]);
    });
    const posts = mockApiFetch.mock.calls.filter((call) => (call[1] as { method?: string } | undefined)?.method === 'POST');
    expect(posts).toHaveLength(1);
    await expect(b).resolves.toEqual({ platform: 'linkedin', processedPosts: 2 });
  });
});
