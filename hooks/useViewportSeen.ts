/**
 * G B-2 (owner rule "seen = rows actually displayed"): which queue rows have really been ON SCREEN for the viewer.
 *
 * A row counts only after it has intersected the viewport while the page is visible
 * (document.visibilityState === 'visible') AND the list pane is shown (`enabled`: not the hidden mobile list while
 * the Conversation / AI pane is open). A row below the fold counts when it scrolls in; a background tab or a hidden
 * pane counts nothing. A row that is on screen while the tab is hidden counts when the tab becomes visible again.
 *
 * Fail safe: without IntersectionObserver nothing counts (nothing is recorded, nothing is hidden by it).
 */
import { useCallback, useEffect, useRef, useState } from 'react';

function pageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export function useViewportSeen(enabled: boolean): {
  /** Attach to each row: rowRef(threadId, element). */
  rowRef: (threadId: string, el: Element | null) => void;
  /** Thread ids that have been on screen (visible tab, list pane shown) in this page view. */
  onScreen: ReadonlySet<string>;
} {
  const [onScreen, setOnScreen] = useState<ReadonlySet<string>>(() => new Set());
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const intersecting = useRef<Map<string, boolean>>(new Map());
  const elements = useRef<Map<string, Element>>(new Map());
  const observerRef = useRef<IntersectionObserver | null>(null);

  const markIntersectingNow = useCallback(() => {
    if (!enabledRef.current || !pageVisible()) return;
    const add: string[] = [];
    intersecting.current.forEach((on, id) => { if (on) add.push(id); });
    if (add.length === 0) return;
    setOnScreen((cur) => {
      if (add.every((id) => cur.has(id))) return cur;
      const next = new Set(cur);
      add.forEach((id) => next.add(id));
      return next;
    });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.IntersectionObserver !== 'function') return;
    const observer = new window.IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset?.seenThreadId;
        if (id) intersecting.current.set(id, entry.isIntersecting);
      }
      markIntersectingNow();
    });
    observerRef.current = observer;
    elements.current.forEach((el) => observer.observe(el));
    return () => { observer.disconnect(); observerRef.current = null; };
  }, [markIntersectingNow]);

  // the tab becomes visible again / the list pane is shown again: rows on screen now count
  useEffect(() => {
    const onVisibility = () => markIntersectingNow();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [markIntersectingNow]);
  useEffect(() => { if (enabled) markIntersectingNow(); }, [enabled, markIntersectingNow]);

  // Callback refs churn (null then the same element) on every re-render; that must not forget an on-screen row. A
  // null only schedules a check: the row is dropped when its element really left the document.
  const rowRef = useCallback((threadId: string, el: Element | null) => {
    const previous = elements.current.get(threadId);
    if (!el) {
      if (previous) {
        Promise.resolve().then(() => {
          if (elements.current.get(threadId) === previous && !previous.isConnected) {
            observerRef.current?.unobserve(previous);
            elements.current.delete(threadId);
            intersecting.current.delete(threadId);
          }
        });
      }
      return;
    }
    if (previous && previous !== el) {
      observerRef.current?.unobserve(previous);
      intersecting.current.delete(threadId);
    }
    if (previous !== el) {
      (el as HTMLElement).dataset.seenThreadId = threadId;
      elements.current.set(threadId, el);
      observerRef.current?.observe(el);
    }
  }, []);

  return { rowRef, onScreen };
}
