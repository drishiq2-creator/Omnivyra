/**
 * @jest-environment jsdom
 *
 * Engagement redesign - hooks/useThreadSeen (client side of the owner's company-wide "seen", 2026-12-07).
 * apiFetch is the only double. Proves:
 *   1. a reaction seen in an EARLIER view is hidden; one first shown in THIS view stays (frozen per view);
 *   2. a skipped message is hidden 2 days after first_seen_at, shown before (control);
 *   3. a NEW latest message (new key) is shown again;
 *   4. fail safe: available:false, a 500 or a network error hides nothing, records nothing;
 *   5. displayed threads are recorded once (record:true), only after the read answered; a record failure is logged
 *      and retried, never treated as seen.
 */
import { useEffect } from 'react';
import { renderHook, waitFor, act } from '@testing-library/react';

const calls: Array<{ body: any }> = [];
let responder: (body: any) => Promise<Response> | Response;
jest.mock('@/lib/apiFetch', () => ({
  apiFetch: jest.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ body });
    return responder(body);
  }),
}));

import { seenListKey, useThreadSeen } from '@/hooks/useThreadSeen';

/** What InboxDashboard does: read for the candidates, record the displayed rows from a content-keyed effect. */
function useHarness(org: string, candidates: any[], displayed: any[]) {
  const s = useThreadSeen(org, candidates);
  const key = seenListKey(displayed);
  useEffect(() => { s.recordDisplayed(displayed); }, [s.recordDisplayed, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return s;
}

const ORG = '11111111-1111-4111-8111-111111111111';
const HOUR = 3_600_000;
const ok = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;
const T = (id: string, type: string, msgId: string) => ({
  thread_id: id, platform: 'linkedin', latest_message_type: type, latest_message_id: msgId,
  latest_message_time: '2026-12-07T10:00:00.000Z', latest_message_direction: 'incoming',
});
const R1 = T('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'comment', 'c1');
const R2 = T('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'mention', 'c2');
const M1 = T('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab1', 'direct_message', 'm1');
const M2 = T('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab2', 'dm', 'm2');

let seenRows: Array<{ thread_id: string; seen_key: string; first_seen_at: string }> = [];
beforeEach(() => {
  calls.length = 0;
  seenRows = [];
  responder = (body) => ok({ available: true, seen: body.record ? [] : seenRows, is_admin: true, recorded: body.record ? body.threads.length : 0, record_error: false });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// the role read (no threads) is not a seen read
const reads = () => calls.filter((c) => c.body.record === false && c.body.threads.length > 0);
const records = () => calls.filter((c) => c.body.record === true);

describe('useThreadSeen', () => {
  it('a reaction seen in an earlier view is hidden; one first shown in this view stays', async () => {
    seenRows = [{ thread_id: R1.thread_id, seen_key: 'id:c1', first_seen_at: new Date(Date.now() - HOUR).toISOString() }];
    const { result } = renderHook(() => useHarness(ORG, [R1, R2], []));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.isHidden(R1)).toBe(true);
    expect(result.current.isHidden(R2)).toBe(false);
    expect(reads()[0].body.threads).toEqual([
      { thread_id: R1.thread_id, seen_key: 'id:c1', kind: 'reaction' },
      { thread_id: R2.thread_id, seen_key: 'id:c2', kind: 'reaction' },
    ]);
  });

  it('R2 stays visible in this view even after a later read reports it seen (it was first seen here)', async () => {
    let cands = [R2];
    const { result, rerender } = renderHook(() => useHarness(ORG, cands, cands));
    await waitFor(() => expect(records()).toHaveLength(1));
    seenRows = [{ thread_id: R2.thread_id, seen_key: 'id:c2', first_seen_at: new Date().toISOString() }];
    cands = [R2, M1];
    rerender();
    await waitFor(() => expect(reads()).toHaveLength(2));
    await waitFor(() => expect(result.current.isHidden(M1)).toBe(false));
    expect(result.current.isHidden(R2)).toBe(false);
  });

  it('a skipped message stays 2 days from first_seen_at, then drops out', async () => {
    seenRows = [
      { thread_id: M1.thread_id, seen_key: 'id:m1', first_seen_at: new Date(Date.now() - 47 * HOUR).toISOString() },
      { thread_id: M2.thread_id, seen_key: 'id:m2', first_seen_at: new Date(Date.now() - 49 * HOUR).toISOString() },
    ];
    const { result } = renderHook(() => useHarness(ORG, [M1, M2], []));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.isHidden(M1)).toBe(false);
    expect(result.current.isHidden(M2)).toBe(true);
  });

  it('a new latest message from the other party is a new key: shown again', async () => {
    seenRows = [{ thread_id: M2.thread_id, seen_key: 'id:m2', first_seen_at: new Date(Date.now() - 49 * HOUR).toISOString() }];
    const newer = { ...M2, latest_message_id: 'm3' };
    const { result } = renderHook(() => useHarness(ORG, [newer], []));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.isHidden(newer)).toBe(false);
    expect(result.current.isHidden(M2)).toBe(false); // not a candidate of this read: unknown = shown
  });

  it.each([
    ['available:false', () => ok({ available: false, seen: [], is_admin: false, recorded: 0, record_error: false })],
    ['a 500', () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) }) as unknown as Response],
    ['a network error', () => { throw new Error('network'); }],
  ])('fail safe: %s hides nothing and records nothing', async (_label, make) => {
    seenRows = [{ thread_id: R1.thread_id, seen_key: 'id:c1', first_seen_at: new Date(Date.now() - HOUR).toISOString() }];
    responder = () => make();
    const { result } = renderHook(() => useHarness(ORG, [R1, M2], [R1, M2]));
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(result.current.isHidden(R1)).toBe(false);
    expect(result.current.isHidden(M2)).toBe(false);
    expect(records()).toHaveLength(0);
  });

  it('isCompanyAdmin comes from the server (the seen route COMPANY_ADMIN resolution), even with no candidates', async () => {
    responder = (body) => ok({ available: true, seen: [], is_admin: true, recorded: 0, record_error: !body });
    const { result } = renderHook(() => useHarness(ORG, [], []));
    await waitFor(() => expect(result.current.isCompanyAdmin).toBe(true));
    expect(calls[0].body).toEqual({ organization_id: ORG, record: false, threads: [] });
  });

  it.each([
    ['a member', () => ok({ available: true, seen: [], is_admin: false, recorded: 0, record_error: false })],
    ['a 500', () => ({ ok: false, status: 500, json: async () => ({}) }) as unknown as Response],
    ['a network error', () => { throw new Error('network'); }],
  ])('isCompanyAdmin is false for %s', async (_l, make) => {
    responder = () => make();
    const { result } = renderHook(() => useHarness(ORG, [], []));
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(result.current.isCompanyAdmin).toBe(false);
  });

  it('G D-2: record calls in the same moment are coalesced into ONE POST', async () => {
    const { result } = renderHook(() => useThreadSeen(ORG, [R1, R2, M1]));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => {
      result.current.recordDisplayed([R1]);
      result.current.recordDisplayed([R2]);
      result.current.recordDisplayed([M1, R1]);
    });
    await waitFor(() => expect(records()).toHaveLength(1));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(records()).toHaveLength(1);
    expect(records()[0].body.threads.map((t: any) => t.seen_key).sort()).toEqual(['id:c1', 'id:c2', 'id:m1']);
  });

  it('G D-2: at most about one record POST per second; later keys wait and are sent together', async () => {
    const { result } = renderHook(() => useThreadSeen(ORG, [R1, R2, M1]));
    await waitFor(() => expect(result.current.ready).toBe(true));
    act(() => { result.current.recordDisplayed([R1]); });
    await waitFor(() => expect(records()).toHaveLength(1));
    const firstAt = Date.now();
    act(() => { result.current.recordDisplayed([R2]); });
    await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
    act(() => { result.current.recordDisplayed([M1]); });
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(records()).toHaveLength(1);                     // still inside the 1 s window
    await waitFor(() => expect(records()).toHaveLength(2), { timeout: 2000 });
    expect(Date.now() - firstAt).toBeGreaterThanOrEqual(900);
    expect(records()[1].body.threads.map((t: any) => t.seen_key).sort()).toEqual(['id:c2', 'id:m1']);
  });

  it('records displayed threads once, after the read answered', async () => {
    const { rerender } = renderHook(({ shown }) => useHarness(ORG, [R1, M1], shown), { initialProps: { shown: [R1, M1] } });
    await waitFor(() => expect(records()).toHaveLength(1));
    expect(records()[0].body.threads).toEqual([
      { thread_id: R1.thread_id, seen_key: 'id:c1', kind: 'reaction' },
      { thread_id: M1.thread_id, seen_key: 'id:m1', kind: 'message' },
    ]);
    // order: the read came first
    expect(calls[0].body.record).toBe(false);
    rerender({ shown: [M1, R1] });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(records()).toHaveLength(1);
  });

  it('fresh array identities on every render (the loading inbox) do not loop or re-post', async () => {
    renderHook(() => useHarness(ORG, [R1], [R1].slice()));
    await waitFor(() => expect(records()).toHaveLength(1));
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(reads()).toHaveLength(1);
    expect(records()).toHaveLength(1);
  });

  it('does not record threads that are not displayed', async () => {
    renderHook(() => useHarness(ORG, [R1, M1], [M1]));
    await waitFor(() => expect(records()).toHaveLength(1));
    expect(records()[0].body.threads.map((t: any) => t.thread_id)).toEqual([M1.thread_id]);
  });

  it('a failed record is logged and retried on the next display change, never treated as seen', async () => {
    responder = (body) => (body.record
      ? ok({ available: true, seen: [], is_admin: true, recorded: 0, record_error: true })
      : ok({ available: true, seen: [], is_admin: false, recorded: 0, record_error: false }));
    const { result, rerender } = renderHook(({ shown }) => useHarness(ORG, [R1, M1], shown), { initialProps: { shown: [R1] } });
    await waitFor(() => expect(records()).toHaveLength(1));
    await waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(result.current.isHidden(R1)).toBe(false);
    rerender({ shown: [R1, M1] });
    await waitFor(() => expect(records()).toHaveLength(2));
    expect(records()[1].body.threads.map((t: any) => t.thread_id)).toEqual([R1.thread_id, M1.thread_id]);
  });
});
