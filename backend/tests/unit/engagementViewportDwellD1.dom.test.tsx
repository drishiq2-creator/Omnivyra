/**
 * @jest-environment jsdom
 *
 * G D-1: a row counts as on screen only after it stayed at least half visible (threshold 0.5) for about 1 s
 * continuously, while the tab is visible and the list pane is shown. A fly-by (< 1 s), a 1-px sliver (ratio < 0.5),
 * a hidden tab or a hidden pane resets the dwell. Fake timers; IntersectionObserver and visibilityState doubled.
 */
import { act, renderHook } from '@testing-library/react';
import { useViewportSeen, VIEWPORT_SEEN_DWELL_MS, VIEWPORT_SEEN_THRESHOLD } from '@/hooks/useViewportSeen';

type Entry = { target: Element; isIntersecting: boolean; intersectionRatio: number };
const ios: Array<{ cb: (e: Entry[]) => void; options: any; els: Set<Element> }> = [];
class FakeIO {
  rec: { cb: (e: Entry[]) => void; options: any; els: Set<Element> };
  constructor(cb: (e: Entry[]) => void, options?: any) { this.rec = { cb, options, els: new Set() }; ios.push(this.rec); }
  observe(el: Element) { this.rec.els.add(el); }
  unobserve(el: Element) { this.rec.els.delete(el); }
  disconnect() { this.rec.els.clear(); }
}
let visibility: 'visible' | 'hidden' = 'visible';
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });

function view(ratio: number, id = 'r1') {
  act(() => {
    for (const o of ios) for (const el of o.els) {
      if ((el as HTMLElement).dataset.seenThreadId === id) o.cb([{ target: el, isIntersecting: ratio > 0, intersectionRatio: ratio }]);
    }
  });
}
const tick = (ms: number) => act(() => { jest.advanceTimersByTime(ms); });
function setVisibility(v: 'visible' | 'hidden') {
  visibility = v;
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
}

function mount(enabled = true) {
  const hook = renderHook(({ on }) => useViewportSeen(on), { initialProps: { on: enabled } });
  const el = document.createElement('div');
  document.body.appendChild(el);
  act(() => { hook.result.current.rowRef('r1', el); });
  return hook;
}

beforeEach(() => {
  jest.useFakeTimers();
  ios.length = 0; visibility = 'visible';
  (window as any).IntersectionObserver = FakeIO;
});
afterEach(() => { jest.useRealTimers(); delete (window as any).IntersectionObserver; document.body.innerHTML = ''; });

describe('G D-1: dwell before a row counts as seen', () => {
  it('the observer asks for threshold 0.5; the dwell is about 1 s', () => {
    mount();
    expect(VIEWPORT_SEEN_THRESHOLD).toBe(0.5);
    expect(VIEWPORT_SEEN_DWELL_MS).toBe(1000);
    expect(ios[0].options).toEqual(expect.objectContaining({ threshold: 0.5 }));
  });

  it('CONTROL: a row that stays >= 0.5 visible for 1 s is counted', () => {
    const h = mount();
    view(0.8);
    tick(999);
    expect(h.result.current.onScreen.has('r1')).toBe(false);
    tick(2);
    expect(h.result.current.onScreen.has('r1')).toBe(true);
  });

  it('a fly-by (< 1 s) is not counted', () => {
    const h = mount();
    view(1);
    tick(500);
    view(0);
    tick(2000);
    expect(h.result.current.onScreen.has('r1')).toBe(false);
  });

  it('a 1-px sliver (ratio < 0.5) is not counted, however long', () => {
    const h = mount();
    view(0.01);
    tick(5000);
    expect(h.result.current.onScreen.has('r1')).toBe(false);
    view(0.49);
    tick(5000);
    expect(h.result.current.onScreen.has('r1')).toBe(false);
  });

  it('a dwell interrupted by a hidden tab is not counted until it dwells again', () => {
    const h = mount();
    view(1);
    tick(600);
    setVisibility('hidden');
    tick(2000);
    expect(h.result.current.onScreen.has('r1')).toBe(false);
    setVisibility('visible');
    tick(600);
    expect(h.result.current.onScreen.has('r1')).toBe(false); // the earlier 600 ms do not carry over
    tick(401);
    expect(h.result.current.onScreen.has('r1')).toBe(true);
  });

  it('a dwell interrupted by the list pane hiding is not counted until it dwells again', () => {
    const h = mount();
    view(1);
    tick(600);
    h.rerender({ on: false });
    tick(2000);
    expect(h.result.current.onScreen.has('r1')).toBe(false);
    h.rerender({ on: true });
    tick(1001);
    expect(h.result.current.onScreen.has('r1')).toBe(true);
  });
});
