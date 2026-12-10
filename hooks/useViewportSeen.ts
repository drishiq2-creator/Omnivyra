/**
 * G B-2 / D-1 (owner rule "seen = rows actually displayed"): which queue rows have really been ON SCREEN for the viewer.
 *
 * A row counts only after it has stayed at least VIEWPORT_SEEN_THRESHOLD (half) visible for VIEWPORT_SEEN_DWELL_MS
 * (about 1 s) continuously, while the page is visible (document.visibilityState === 'visible') AND the list pane is
 * shown (`enabled`: not the hidden mobile list while the Conversation / AI pane is open). A fly-by, a 1-px sliver, a
 * hidden tab or a hidden pane resets the dwell; it starts again from zero when the row is back.
 *
 * Fail safe: without IntersectionObserver nothing counts (nothing is recorded, nothing is hidden by it).
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export const VIEWPORT_SEEN_THRESHOLD = 0.5;
export const VIEWPORT_SEEN_DWELL_MS = 1000;

function pageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export function useViewportSeen(enabled: boolean): {
  /** Attach to each row: rowRef(threadId, element). */
  rowRef: (threadId: string, el: Element | null) => void;
  /** Thread ids that dwelt on screen (visible tab, list pane shown) in this page view. */
  onScreen: ReadonlySet<string>;
} {
  const [onScreen, setOnScreen] = useState<ReadonlySet<string>>(() => new Set());
  const onScreenRef = useRef(onScreen);
  onScreenRef.current = onScreen;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  /** true = at least half visible right now */
  const visibleEnough = useRef<Map<string, boolean>>(new Map());
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const elements = useRef<Map<string, Element>>(new Map());
  const observerRef = useRef<IntersectionObserver | null>(null);

  const eligible = (id: string) => enabledRef.current && pageVisible() && visibleEnough.current.get(id) === true;

  const stopDwell = useCallback((id: string) => {
    const t = timers.current.get(id);
    if (t !== undefined) { clearTimeout(t); timers.current.delete(id); }
  }, []);

  const updateRow = useCallback((id: string) => {
    if (onScreenRef.current.has(id)) { stopDwell(id); return; }
    if (!eligible(id)) { stopDwell(id); return; }
    if (timers.current.has(id)) return;              // already dwelling
    timers.current.set(id, setTimeout(() => {
      timers.current.delete(id);
      if (!eligible(id)) return;
      setOnScreen((cur) => {
        if (cur.has(id)) return cur;
        const next = new Set(cur);
        next.add(id);
        return next;
      });
    }, VIEWPORT_SEEN_DWELL_MS));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopDwell]);

  const updateAll = useCallback(() => {
    visibleEnough.current.forEach((_v, id) => updateRow(id));
  }, [updateRow]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.IntersectionObserver !== 'function') return;
    const observer = new window.IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset?.seenThreadId;
        if (!id) continue;
        visibleEnough.current.set(id, entry.isIntersecting && entry.intersectionRatio >= VIEWPORT_SEEN_THRESHOLD);
        updateRow(id);
      }
    }, { threshold: VIEWPORT_SEEN_THRESHOLD });
    observerRef.current = observer;
    elements.current.forEach((el) => observer.observe(el));
    const pending = timers.current;
    return () => {
      observer.disconnect();
      observerRef.current = null;
      pending.forEach((t) => clearTimeout(t));
      pending.clear();
    };
  }, [updateRow]);

  // hidden tab / hidden pane stop every dwell; visible again restarts them from zero
  useEffect(() => {
    const onVisibility = () => updateAll();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [updateAll]);
  useEffect(() => { updateAll(); }, [enabled, updateAll]);

  // Callback refs churn (null then the same element) on every re-render; that must not forget a row. A null only
  // schedules a check: the row is dropped when its element really left the document.
  const rowRef = useCallback((threadId: string, el: Element | null) => {
    const previous = elements.current.get(threadId);
    if (!el) {
      if (previous) {
        Promise.resolve().then(() => {
          if (elements.current.get(threadId) === previous && !previous.isConnected) {
            observerRef.current?.unobserve(previous);
            elements.current.delete(threadId);
            visibleEnough.current.delete(threadId);
            stopDwell(threadId);
          }
        });
      }
      return;
    }
    if (previous && previous !== el) {
      observerRef.current?.unobserve(previous);
      visibleEnough.current.delete(threadId);
      stopDwell(threadId);
    }
    if (previous !== el) {
      (el as HTMLElement).dataset.seenThreadId = threadId;
      elements.current.set(threadId, el);
      observerRef.current?.observe(el);
    }
  }, [stopDwell]);

  return { rowRef, onScreen };
}
