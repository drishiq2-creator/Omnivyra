/**
 * Client side of the company-wide "seen" for the /engagement queues (owner queue rules 2026-12-07).
 * Rules: lib/engagement/queueRules.ts (seenKeyOf, queueKindOf, hiddenBySeen). Server: POST /api/engagement/thread-seen.
 *
 *  - READ: for every candidate thread (the full Messages + Reactions lists) the hook asks which (thread, latest
 *    message) keys a company admin has already seen. The FIRST successful answer that covers a key is frozen for this
 *    page view: "seen before this view" decides whether a reaction is hidden, so a reaction first shown in this view
 *    stays on screen until the page is opened again.
 *  - RECORD: the threads actually DISPLAYED (after the read answered) are sent once with record:true. The server
 *    records only for an active company admin. A failed record is logged and retried on the next display change; it is
 *    never treated as seen.
 *  - FAIL SAFE: no answer yet, available:false, an HTTP error or a network error = nothing is hidden, nothing recorded.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';
import {
  hiddenBySeen,
  queueKindOf,
  seenKeyOf,
  type QueueKind,
  type ThreadSeenState,
} from '@/lib/engagement/queueRules';

type SeenThread = {
  thread_id: string;
  latest_message_type?: string | null;
  latest_message_id?: string | null;
  latest_message_time?: string | null;
};

type SeenItem = { thread_id: string; seen_key: string; kind: QueueKind };

const ENDPOINT = '/api/engagement/thread-seen';
/** G D-2: record POSTs are batched to at most about one per second. */
export const RECORD_MIN_INTERVAL_MS = 1000;

function toItem(thread: SeenThread): SeenItem | null {
  const kind = queueKindOf(thread);
  const key = seenKeyOf(thread);
  if (!kind || !key || !thread.thread_id) return null;
  return { thread_id: thread.thread_id, seen_key: key, kind };
}

const itemId = (i: { thread_id: string; seen_key: string }) => `${i.thread_id}|${i.seen_key}`;

function toItems(threads: readonly SeenThread[]): SeenItem[] {
  const out: SeenItem[] = [];
  const ids = new Set<string>();
  for (const t of threads) {
    const item = toItem(t);
    if (!item || ids.has(itemId(item))) continue;
    ids.add(itemId(item));
    out.push(item);
  }
  return out;
}

async function postSeen(organizationId: string, items: SeenItem[], record: boolean): Promise<{
  available: boolean; seen: Array<{ thread_id: string; seen_key: string; first_seen_at: string }>;
  is_admin: boolean; record_error: boolean;
} | null> {
  try {
    const res = await apiFetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ organization_id: organizationId, record, threads: items }),
    });
    if (!res.ok) {
      console.warn('[engagement] thread-seen request failed; nothing is hidden', { status: res.status, record });
      return null;
    }
    const body = await res.json().catch(() => null);
    if (!body || typeof body !== 'object') return null;
    return {
      available: body.available === true,
      seen: Array.isArray(body.seen) ? body.seen : [],
      is_admin: body.is_admin === true,
      record_error: body.record_error === true,
    };
  } catch (err) {
    console.warn('[engagement] thread-seen request threw; nothing is hidden', { record, message: (err as Error)?.message });
    return null;
  }
}

/** A stable string for a list of threads (thread + latest-message key), for effect dependencies. */
export function seenListKey(threads: readonly SeenThread[]): string {
  return toItems(threads).map(itemId).join(',');
}

export function useThreadSeen(
  organizationId: string,
  candidates: readonly SeenThread[],
): {
  ready: boolean;
  seenState: (thread: SeenThread) => ThreadSeenState | undefined;
  isHidden: (thread: SeenThread) => boolean;
  /** Call with the rows actually on screen (from an effect keyed by seenListKey(displayed) and this function). */
  recordDisplayed: (displayed: readonly SeenThread[]) => void;
  /**
   * Owner 2026-12-07: whether the viewer is an active COMPANY_ADMIN of the company, as the seen route resolves it
   * (rbacService.getUserRole). False until the server says true; any failure stays false.
   */
  isCompanyAdmin: boolean;
} {
  const [firstSeenAt, setFirstSeenAt] = useState<Record<string, string>>({});
  const [frozen, setFrozen] = useState<Record<string, boolean>>({});
  const [ready, setReady] = useState(false);
  const [isCompanyAdmin, setIsCompanyAdmin] = useState(false);
  const orgRef = useRef(organizationId);
  orgRef.current = organizationId;
  const recordedRef = useRef<Set<string>>(new Set());
  const queueRef = useRef<Map<string, SeenItem>>(new Map());
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFlushAtRef = useRef(0);
  useEffect(() => () => { if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current); }, []);

  useEffect(() => {
    setFirstSeenAt({});
    setFrozen({});
    setReady(false);
    setIsCompanyAdmin(false);
    recordedRef.current = new Set();
    queueRef.current = new Map();
    if (flushTimerRef.current !== null) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null; }
    if (!organizationId) return;
    // a role-only read (no threads): the admin answer must not depend on there being anything in the queue
    const org = organizationId;
    let cancelled = false;
    void (async () => {
      const answer = await postSeen(org, [], false);
      if (cancelled || orgRef.current !== org) return;
      setIsCompanyAdmin(answer?.is_admin === true);
    })();
    return () => { cancelled = true; };
  }, [organizationId]);

  const candidateItems = useMemo(() => toItems(candidates), [candidates]);
  const readKey = useMemo(() => candidateItems.map(itemId).sort().join(','), [candidateItems]);

  useEffect(() => {
    if (!organizationId || candidateItems.length === 0) return;
    const org = organizationId;
    let cancelled = false;
    void (async () => {
      const answer = await postSeen(org, candidateItems, false);
      if (cancelled || orgRef.current !== org || !answer || !answer.available) return;
      const rows: Record<string, string> = {};
      for (const r of answer.seen) rows[itemId(r)] = r.first_seen_at;
      setFirstSeenAt((current) => ({ ...current, ...rows }));
      setFrozen((current) => {
        const next = { ...current };
        for (const item of candidateItems) {
          const id = itemId(item);
          if (!(id in next)) next[id] = id in rows;
        }
        return next;
      });
      setReady(true);
    })();
    return () => { cancelled = true; };
    // readKey stands for candidateItems' identity-relevant content
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organizationId, readKey]);

  // Identity changes when a read freezes new keys, so the caller's effect re-runs and records newly-known rows.
  const recordDisplayed = useCallback((displayed: readonly SeenThread[]) => {
    if (!organizationId) return;
    const pending = toItems(displayed).filter((i) => itemId(i) in frozen && !recordedRef.current.has(itemId(i)));
    if (pending.length === 0) return;
    for (const i of pending) {
      recordedRef.current.add(itemId(i));
      queueRef.current.set(itemId(i), i);
    }
    // G D-2: at most one record POST per RECORD_MIN_INTERVAL_MS; keys arriving meanwhile are coalesced into it
    if (flushTimerRef.current !== null) return;
    const org = organizationId;
    const wait = Math.max(0, lastFlushAtRef.current + RECORD_MIN_INTERVAL_MS - Date.now());
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null;
      if (orgRef.current !== org) return;
      const batch = Array.from(queueRef.current.values());
      queueRef.current = new Map();
      if (batch.length === 0) return;
      lastFlushAtRef.current = Date.now();
      void (async () => {
        const answer = await postSeen(org, batch, true);
        if (orgRef.current !== org) return;
        if (!answer || !answer.available || answer.record_error) {
          console.warn('[engagement] seen not recorded; will retry', { count: batch.length });
          for (const i of batch) recordedRef.current.delete(itemId(i));
        }
      })();
    }, wait);
  }, [organizationId, frozen]);

  const seenState = useCallback((thread: SeenThread): ThreadSeenState | undefined => {
    const item = toItem(thread);
    if (!item) return undefined;
    const id = itemId(item);
    if (!(id in frozen)) return undefined;
    return { firstSeenAt: firstSeenAt[id] ?? null, seenBeforeThisView: frozen[id] === true };
  }, [firstSeenAt, frozen]);

  const isHidden = useCallback((thread: SeenThread): boolean => {
    const kind = queueKindOf(thread);
    if (!kind) return false;
    return hiddenBySeen(kind, seenState(thread), Date.now());
  }, [seenState]);

  return { ready, seenState, isHidden, recordDisplayed, isCompanyAdmin };
}
