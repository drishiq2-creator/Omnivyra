/**
 * Agent E: a Playwright-shaped BROWSER DOUBLE with exactly the surfaces browserSecurity/createSecureContext uses
 * (newContext -> route / routeWebSocket / on / newPage / newCDPSession / close; page.goto returning a response with
 * url / status / request().redirectedFrom; a CDP session answering Page.getFrameTree, Page.createIsolatedWorld and
 * Runtime.evaluate).
 *
 * It wraps the simple fake pages the runner suites already use. Runtime.evaluate runs the (isolated-world-wrapped)
 * expression through the fake page's own evaluate() (a JSDOM window in the identity suites) - a DOUBLE of the
 * isolated world, NOT the isolation itself: the isolation is proven against real Chromium in
 * browserSecurityAdversarial.test.ts.
 */
import { createIsolatedEvaluator } from '../../services/browserSecurity/isolatedPageEval';

export interface SecureBrowserDoubleOptions {
  /** Called with every newContext(options) (the suites assert the storageState handed over). */
  readonly onNewContext?: (opts: unknown) => void;
  /** The response status the double reports (default 200). */
  readonly status?: number;
  /** The response status for one navigation (overrides `status`). */
  readonly statusFor?: (gotoUrl: string) => number;
  /** The NETWORK url the response reports for a navigation (default: the page's url) - to model pushState divergence. */
  readonly responseUrlFor?: (gotoUrl: string) => string;
  /** C2: the response headers for one navigation (lower-case names, as Playwright's response.headers()). */
  readonly headersFor?: (gotoUrl: string) => Record<string, string>;
  /**
   * C5: extra CDP methods the double answers (Page.startScreencast, Input.*, ...): every call is recorded in
   * `cdpCalls`; a method listed here returns its value, any other unknown method still throws.
   */
  readonly cdpMethods?: Record<string, (params: any) => unknown>;
  /** C5: what context.storageState() returns (absent: the method is missing, as in older doubles). */
  readonly storageState?: () => unknown;
}

export interface SecureBrowserDouble {
  readonly browser: { newContext: (opts?: unknown) => Promise<any>; close: () => Promise<void> };
  /** Every URL page.goto was called with, in order (identity page first, then the target). */
  readonly visited: string[];
  /** Every Runtime.evaluate the double answered. */
  readonly evaluations: string[];
  /** Isolated worlds created, with their grantUniveralAccess flag. */
  readonly worlds: Array<{ worldName: string; grantUniveralAccess: unknown }>;
  /** C5: every CDP call answered through `cdpMethods` (method + params), in order. */
  readonly cdpCalls: Array<{ method: string; params: any }>;
  /** C5: deliver a CDP event (e.g. Page.screencastFrame) to every listener registered with cdp.on. */
  emitCdp(event: string, payload: unknown): void;
}

export function secureBrowserDouble(fakePage: any, opts: SecureBrowserDoubleOptions = {}): SecureBrowserDouble {
  const visited: string[] = [];
  const evaluations: string[] = [];
  const worlds: Array<{ worldName: string; grantUniveralAccess: unknown }> = [];
  const cdpCalls: Array<{ method: string; params: any }> = [];
  const listeners: Array<[string, (p: unknown) => void]> = [];
  let current = 'about:blank';
  let closed = false;
  const mainFrame = { id: 'main-frame' };
  const urlNow = () => (typeof fakePage.url === 'function' ? String(fakePage.url()) : current);
  const response = (u: string) => ({
    url: () => u, status: () => opts.status ?? 200,
    request: () => ({ url: () => u, redirectedFrom: () => null }),
    // the "server bytes" of the double: the fake page's own HTML (content()), as a real response body would be
    text: async () => (typeof fakePage.content === 'function' ? String(await fakePage.content()) : ''),
  });
  const page: any = Object.create(fakePage);
  Object.assign(page, {
    async goto(url: string, o?: unknown) {
      visited.push(url);
      if (typeof fakePage.goto === 'function') await fakePage.goto(url, o);
      current = url;
      const r = { ...response(opts.responseUrlFor ? opts.responseUrlFor(url) : urlNow()), headers: () => (opts.headersFor ? opts.headersFor(url) : {}) };
      return opts.statusFor ? { ...r, status: () => opts.statusFor!(url) } : r;
    },
    url: () => urlNow(),
    isClosed: () => closed,
    mainFrame: () => mainFrame,
    waitForTimeout: typeof fakePage.waitForTimeout === 'function' ? fakePage.waitForTimeout : async () => undefined,
    async close() { closed = true; if (typeof fakePage.close === 'function') await fakePage.close(); },
  });
  let ctxId = 1;
  const cdp = {
    async send(method: string, params: any = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: mainFrame.id } } };
      if (method === 'Page.createIsolatedWorld') {
        worlds.push({ worldName: params.worldName, grantUniveralAccess: params.grantUniveralAccess });
        ctxId += 1;
        return { executionContextId: ctxId };
      }
      if (method === 'Runtime.evaluate') {
        evaluations.push(String(params.expression));
        if (typeof fakePage.evaluate !== 'function') return { exceptionDetails: { text: 'no evaluate in this double' } };
        try {
          const value = await fakePage.evaluate(params.expression);
          return { result: { type: typeof value, value } };
        } catch (e) {
          return { exceptionDetails: { text: String((e as Error)?.message ?? e) } };
        }
      }
      if (opts.cdpMethods && Object.prototype.hasOwnProperty.call(opts.cdpMethods, method)) {
        cdpCalls.push({ method, params });
        return opts.cdpMethods[method](params);
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    on(event: string, fn: (p: unknown) => void) { listeners.push([event, fn]); },
    async detach() { /* nothing */ },
  };
  const context = {
    async route() { /* the double serves no network */ },
    async routeWebSocket() { /* idem */ },
    on() { /* no events */ },
    async newPage() { return page; },
    async newCDPSession() { return cdp; },
    ...(opts.storageState ? { async storageState() { return opts.storageState!(); } } : {}),
    async close() { /* nothing */ },
  };
  return {
    browser: {
      async newContext(o?: unknown) { opts.onNewContext?.(o); return context; },
      async close() { /* nothing */ },
    },
    visited, evaluations, worlds, cdpCalls,
    emitCdp(event: string, payload: unknown) { for (const [e, fn] of listeners) if (e === event) fn(payload); },
  };
}

/**
 * A SecureBrowsingTarget DOUBLE over a simple page double (goto / url / evaluate / isClosed): navigate() reports the
 * commanded URL and the page's URL as the hops, the page URL as the network URL (status 200), or a failure when
 * goto throws; the evaluator is the REAL isolated-world evaluator over a CDP double that runs the wrapped expression
 * through the page double's evaluate() (a JSDOM window). Not the isolation itself (that is the Chromium suite).
 */
export function secureTargetDouble(fakePage: {
  goto: (url: string, o?: unknown) => Promise<unknown>; url: () => string; evaluate: (e: string) => Promise<unknown>; isClosed?: () => boolean;
}) {
  const cdp = {
    async send(method: string, params: any = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 3 };
      if (method === 'Runtime.evaluate') {
        try { return { result: { value: await fakePage.evaluate(params.expression) } }; } catch (e) { return { exceptionDetails: { text: String(e) } }; }
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
  };
  return {
    isClosed: () => { try { return fakePage.isClosed?.() === true; } catch { return true; } },
    evaluator: createIsolatedEvaluator(cdp),
    async navigate(url: string) {
      try {
        await fakePage.goto(url);
      } catch (e) {
        return { kind: 'failed' as const, hops: [url], networkUrl: null, pageUrl: fakePage.url(), status: null, error: String((e as Error)?.message ?? e) };
      }
      const now = fakePage.url();
      return { kind: 'loaded' as const, hops: now === url ? [url] : [url, now], networkUrl: now, pageUrl: now, status: 200 };
    },
  };
}
