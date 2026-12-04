/**
 * @jest-environment jsdom
 *
 * Review G delta 2 Info-1 (MUT9): useLinkedInEngagementWorkspace.syncNow arms a timeout per check. Once the check
 * settles - resolved or rejected - that timer must be cleared, not left to fire (and abort nothing) minutes later.
 *
 * The check's timer is identified by its distinctive delay (TIMEOUT_MS); setTimeout / clearTimeout are wrapped so the
 * test sees exactly which of those timers are still pending. Other timers (SWR's own) are ignored.
 */
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockApiFetch = jest.fn();
jest.mock('../../../lib/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

import { useLinkedInEngagementWorkspace } from '../../../hooks/useLinkedInEngagementWorkspace';
import { SWR_GLOBAL_CONFIG } from '../../../lib/swr/swrClient';

const TIMEOUT_MS = 987_654;
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ ...SWR_GLOBAL_CONFIG, provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);

const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;
let pendingCheckTimers: Set<unknown>;

beforeEach(() => {
  mockApiFetch.mockReset();
  pendingCheckTimers = new Set();
  (global as any).setTimeout = (handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    let id: unknown;
    if (delay === TIMEOUT_MS) {
      id = realSetTimeout(() => { pendingCheckTimers.delete(id); handler(...args); }, delay);
      pendingCheckTimers.add(id);
      return id;
    }
    return realSetTimeout(handler, delay, ...args);
  };
  (global as any).clearTimeout = (id: unknown) => {
    pendingCheckTimers.delete(id);
    return realClearTimeout(id as ReturnType<typeof setTimeout>);
  };
});
afterEach(() => {
  for (const id of pendingCheckTimers) realClearTimeout(id as ReturnType<typeof setTimeout>);
  global.setTimeout = realSetTimeout;
  global.clearTimeout = realClearTimeout;
});

function stub(post: () => Promise<unknown>) {
  mockApiFetch.mockImplementation((_url: string, init?: { method?: string }) =>
    init?.method === 'POST' ? post() : Promise.resolve(reply(200, { overview: null })));
}

describe('Info-1 the sync timeout is cleared once the check settles', () => {
  test('after a resolved check no check timer is left pending', async () => {
    stub(() => Promise.resolve(reply(200, { success: true, result: { platform: 'linkedin' } })));
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-t1', true, { syncTimeoutMs: TIMEOUT_MS }), { wrapper });
    await act(async () => { await result.current.syncNow(); });
    expect(pendingCheckTimers.size).toBe(0);
  });

  test('after a rejected check no check timer is left pending', async () => {
    stub(() => Promise.resolve(reply(403, { error: 'Forbidden' })));
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-t2', true, { syncTimeoutMs: TIMEOUT_MS }), { wrapper });
    await act(async () => { await result.current.syncNow().catch(() => undefined); });
    expect(pendingCheckTimers.size).toBe(0);
  });

  test('CONTROL: while a check is still running its timer IS pending (the tracker can see it)', async () => {
    stub(() => new Promise(() => {}));
    const { result } = renderHook(() => useLinkedInEngagementWorkspace('org-t3', true, { syncTimeoutMs: TIMEOUT_MS }), { wrapper });
    act(() => { void result.current.syncNow().catch(() => undefined); });
    await act(async () => { await Promise.resolve(); });
    expect(pendingCheckTimers.size).toBe(1);
  });
});
