import type { BrowserLaunchProxy } from '../browserRuntime/browserLauncher';
import { settleWithin } from '../browserRuntime/settleWithin';
import { startEgressProxy, type EgressProxyHandle, type EgressProxyOptions } from './egressProxy';
import { createIsolatedEvaluator, type IsolatedEvaluator } from './isolatedPageEval';
import { SERVER_BYTES_MAX_CHARS, type ServerIdentityBytes } from './serverIdentity';
import {
  isAllowedNavigation, isAllowedSubresourceHost, isIpLiteralHost, redactUrlsInText, type BrowsingPurpose,
} from './navigationPolicy';

/**
 * Agent E (RESULT-REPORTING.md sections 3.1-3.3, 6): the ONLY way an automation page is opened, navigated and read.
 *
 *   secureLaunchOptions(purpose)  starts the egress proxy (egressProxy.ts) and returns the launch options that force
 *                                 every connection through it (proxy + bypass '<-loopback>', no non-proxied UDP for
 *                                 WebRTC, no QUIC). Passed to browserLauncher.launchBrowser's EXISTING proxy/extraArgs
 *                                 options - the reconcile-scope launcher is not changed.
 *   createSecureContext(browser)  ONE context per (organization, platform, provider account) and task / drive, never
 *                                 persistent, never shared: service workers blocked, downloads off, no permissions;
 *                                 a route guard (scheme / IP literal / host allow-list; main-frame navigations against
 *                                 the NAVIGATION allow-list); WebSockets filtered; popups closed; every main-frame
 *                                 navigation request recorded (redirect hops included) so the caller can check EVERY
 *                                 hop; a CDP session for the isolated-world evaluator.
 *   target.navigate(url)          the one sanctioned page.goto (scripts/check-outbound-ssrf.js allows `.goto(<var>)`
 *                                 nowhere else). Never throws; it reports facts (hops, network URL, page URL, status)
 *                                 and the caller decides.
 * Nothing here logs a URL's query, a cookie, the storage state or page content.
 */

export interface SecureNavResult {
  readonly kind: 'loaded' | 'failed';
  /** Every main-frame navigation request of this navigation, in order (the commanded URL first, then redirect hops). */
  readonly hops: readonly string[];
  /** The final network response URL (history.pushState cannot change it), or null without a response. */
  readonly networkUrl: string | null;
  /** page.url() after the navigation. */
  readonly pageUrl: string;
  readonly status: number | null;
  /**
   * C2: the main document's Retry-After header, RAW and bounded (<= 64 chars), captured ONLY for an HTTP 429 (null
   * otherwise / absent). Never logged; the caller turns a stated value into a time and never infers one.
   */
  readonly retryAfterHeader?: string | null;
  /** Redacted (origin + path only) error text of a failed navigation. */
  readonly error?: string;
  /**
   * Agent E (review MEDIUM 2): the SERVER's bytes of this navigation - the main document body and any voyager "me"
   * response bodies - read in Node before page scripts could alter anything. Never logged; used only for identity.
   */
  readonly serverBytes?: ServerIdentityBytes;
}

/** What a reader / identity check needs from a page. Doubles implement it in tests; production gets it from here. */
export interface SecureBrowsingTarget {
  isClosed(): boolean;
  navigate(url: string, timeoutMs: number): Promise<SecureNavResult>;
  readonly evaluator: IsolatedEvaluator;
}

export interface SecureLaunch {
  readonly proxy: BrowserLaunchProxy;
  readonly extraArgs: readonly string[];
  readonly egress: EgressProxyHandle;
}

/** Chromium switches that keep traffic on the proxy (UNVERIFIED switch set on Chromium 147: the WebRTC test asserts it). */
export const SECURE_BROWSER_ARGS: readonly string[] = Object.freeze([
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-quic',
]);

/** B-3: the bound on each step of SecureContextHandle.close() (cdp detach, page close, context close). */
export const SECURE_CONTEXT_CLOSE_STEP_MS = 5_000;

/** Start the egress proxy for `purpose` and return the launch options that route every connection through it. */
export async function secureLaunchOptions(
  purpose: BrowsingPurpose, proxyOverrides: Partial<EgressProxyOptions> = {},
): Promise<SecureLaunch> {
  const egress = await startEgressProxy({ allowHost: (h) => isAllowedSubresourceHost(purpose, h), ...proxyOverrides });
  return { proxy: { server: egress.server, bypass: '<-loopback>' }, extraArgs: SECURE_BROWSER_ARGS, egress };
}

/**
 * PURE: may this request leave the browser? (the route guard's rule; the proxy re-checks every connection)
 * `navigation` is true for ANY navigation request - the main frame AND every iframe (security review MEDIUM 3): a
 * document in any frame must be on the NAVIGATION allow-list, never merely on an allowed host.
 */
export function requestAllowed(purpose: BrowsingPurpose, url: string, navigation: boolean): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (navigation) return isAllowedNavigation(purpose, url);
  if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
  if (u.protocol !== 'https:' && u.protocol !== 'wss:') return false;
  if (u.username || u.password || (u.port && u.port !== '443')) return false;
  if (isIpLiteralHost(u.hostname)) return false;
  return isAllowedSubresourceHost(purpose, u.hostname);
}

export interface SecureContextHandle {
  readonly context: any;
  readonly page: any;
  readonly target: SecureBrowsingTarget;
  /** Requests the route guard refused (host only - never a path or query). */
  blockedHosts(): readonly string[];
  close(): Promise<void>;
}

export interface CreateSecureContextOptions {
  readonly purpose: BrowsingPurpose;
  /** The restored session (Playwright storageState) of exactly one tenant + provider account, or undefined. */
  readonly storageState?: unknown;
  readonly evalDeadlineMs?: number;
}

const hostOf = (url: string) => { try { return new URL(url).hostname; } catch { return ''; } };

/**
 * re-review LOW 3: a response whose body may be used as SERVER identity: LinkedIn's own API host ONLY
 * (https://www.linkedin.com, default port) and the voyager "me" path - never another allowed host (*.licdn.com, a
 * static CDN that could serve attacker-controlled JSON) and never linkedin.com without www.
 */
export function isVoyagerMeResponseUrl(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'www.linkedin.com' || u.port || u.username || u.password) return false;
  return /^\/voyager\/api\/me(\/|$)/.test(u.pathname);
}

/** A service worker's main / imported script fetch (`Service-Worker: script`) or a request issued by a worker. */
export function isServiceWorkerRequest(req: any): boolean {
  try {
    const h = typeof req.headers === 'function' ? req.headers() : {};
    if (String(h?.['service-worker'] ?? '').toLowerCase() === 'script') return true;
  } catch { return true; }
  try { if (typeof req.serviceWorker === 'function' && req.serviceWorker()) return true; } catch { return true; }
  return false;
}

/**
 * The route guard's verdict for one request (security review MEDIUM 3). Exported so tests can layer fixtures UNDER
 * the guard (a fixture is served only when the guard would let the request leave):
 *   - a service-worker script / worker request is aborted (isServiceWorkerRequest);
 *   - the request must belong to THIS context's one page: a popup's (or any other page's) requests - including its
 *     very first navigation - are aborted; a request with no frame (a worker's) is aborted;
 *   - a navigation request in ANY frame must be on the navigation allow-list; any other request on the
 *     sub-resource rule (requestAllowed).
 */
export function guardVerdict(purpose: BrowsingPurpose, req: any, page: any): boolean {
  // security review LOW-MEDIUM 4: a service-worker SCRIPT is never fetched (Playwright's serviceWorkers:'block' is a
  // main-world override a page bypasses via ServiceWorkerContainer.prototype.register), nor any worker's request
  if (isServiceWorkerRequest(req)) return false;
  let frame: any;
  try { frame = req.frame(); } catch { return false; }
  let owner: any;
  try { owner = frame?.page?.(); } catch { return false; }
  if (!page || !owner || owner !== page) return false;
  let navigation = false;
  try { navigation = req.isNavigationRequest() === true; } catch { return false; }
  return requestAllowed(purpose, String(req.url()), navigation);
}
const isMainFrameNav = (req: any, page: any): boolean => {
  try { return req.isNavigationRequest() === true && page !== null && req.frame() === page.mainFrame(); } catch { return false; }
};

/** One isolated, policy-enforced context + page + isolated evaluator. Throws only when it cannot be built (fail closed). */
export async function createSecureContext(browser: any, opts: CreateSecureContextOptions): Promise<SecureContextHandle> {
  const purpose = opts.purpose;
  const context = await browser.newContext({
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
    // review LOW-MEDIUM 4: 'allow', NOT 'block'. Measured on Chromium 147: with 'block' Playwright only patches
    // navigator.serviceWorker.register in the main world AND stops routing worker traffic, so a prototype-bypassed
    // registration fetched /sw.js straight to the network (2 proxy CONNECTs, never seen by the route guard). With
    // 'allow' every service-worker script fetch and worker request is ROUTED, and guardVerdict aborts it.
    serviceWorkers: 'allow', acceptDownloads: false, permissions: [], bypassCSP: false, ignoreHTTPSErrors: false,
  });
  const blocked: string[] = [];
  let page: any = null;
  let hops: string[] = [];
  try {
    await context.route('**/*', (route: any) => {
      const req = route.request();
      const url = String(req.url());
      if (guardVerdict(purpose, req, page)) return route.continue();
      if (blocked.length < 500) blocked.push(hostOf(url));
      return route.abort('blockedbyclient');
    });
    if (typeof context.routeWebSocket === 'function') {
      await context.routeWebSocket(() => true, (ws: any) => {
        const url = String(ws.url());
        if (requestAllowed(purpose, url, false)) return ws.connectToServer();
        if (blocked.length < 500) blocked.push(hostOf(url));
        return ws.close({ code: 1008, reason: 'blocked' });
      });
    }
    context.on('request', (req: any) => { if (isMainFrameNav(req, page)) hops.push(String(req.url())); });
    // the voyager "me" API responses of THIS page (server bytes), captured during a navigation only
    let meBodies: Array<Promise<string | null>> | null = null;
    context.on('response', (res: any) => {
      try {
        if (!meBodies || res.frame().page() !== page) return;
        if (!isVoyagerMeResponseUrl(String(res.url()))) return;
        meBodies.push(res.text().then((t: string) => (typeof t === 'string' && t.length <= SERVER_BYTES_MAX_CHARS ? t : null), () => null));
      } catch { /* a response without a frame (service worker) is never identity */ }
    });
    page = await context.newPage();
    context.on('page', (p: any) => { if (p !== page) p.close().catch(() => undefined); });
    const cdp = await context.newCDPSession(page);
    const evaluator = createIsolatedEvaluator(cdp, {
      deadlineMs: opts.evalDeadlineMs,
      // a hung page (busy-loop, renderer stuck) is never reused
      onDeadline: () => { page?.close().catch(() => undefined); },
    });
    const target: SecureBrowsingTarget = {
      isClosed: () => { try { return page.isClosed() === true; } catch { return true; } },
      evaluator,
      async navigate(url: string, timeoutMs: number): Promise<SecureNavResult> {
        hops = [];
        meBodies = [];
        let resp: any = null;
        let error: string | undefined;
        try {
          // ssrf-ok: THE sanctioned automation navigation - every caller checks `url` against the navigation allow-list first, the route guard re-checks it, and every connection (redirect hops included) goes through the egress allow-list proxy
          resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        } catch (e) {
          error = redactUrlsInText((e as Error)?.message ?? 'NAVIGATION_FAILED');
        }
        const chain: string[] = [];
        try {
          for (let r = resp?.request?.() ?? null; r; r = r.redirectedFrom()) chain.unshift(String(r.url()));
        } catch { /* hops below still hold the chain */ }
        const all = [...hops];
        for (const c of chain) if (!all.includes(c)) all.push(c);
        let pageUrl = '';
        try { pageUrl = String(page.url()); } catch { pageUrl = ''; }
        let networkUrl: string | null = null;
        let status: number | null = null;
        try { networkUrl = resp ? String(resp.url()) : null; status = resp ? Number(resp.status()) : null; } catch { networkUrl = null; }
        let retryAfterHeader: string | null = null;
        if (status === 429) {
          try {
            const h = resp && typeof resp.headers === 'function' ? resp.headers() : null;
            const v = h && typeof h['retry-after'] === 'string' ? h['retry-after'].trim() : '';
            retryAfterHeader = v && v.length <= 64 ? v : null;
          } catch { retryAfterHeader = null; }
        }
        // the main document's body as the SERVER sent it (Playwright reads it from the network layer, not the DOM)
        let documentHtml: string | null = null;
        let readFailed = false;
        if (resp && !error) {
          // bounded: a hung renderer must not hold the drive (the read is then a transport failure, never identity)
          const t = await Promise.race([
            resp.text().catch(() => undefined),
            new Promise<undefined>((r) => setTimeout(() => r(undefined), 3_000)),
          ]);
          if (typeof t === 'string') documentHtml = t.length <= SERVER_BYTES_MAX_CHARS ? t : null;
          else readFailed = true;
        }
        const pending = meBodies ?? [];
        meBodies = null;
        const settled = await Promise.race([
          Promise.all(pending),
          new Promise<Array<string | null>>((r) => setTimeout(() => r([]), 2_000)),
        ]);
        const meJson = settled.filter((t): t is string => typeof t === 'string');
        return {
          kind: resp && !error ? 'loaded' : 'failed', hops: all, networkUrl, pageUrl, status, retryAfterHeader, ...(error ? { error } : {}),
          serverBytes: { documentHtml, meJson, readFailed },
        };
      },
    };
    return {
      context, page, target,
      blockedHosts: () => blocked.slice(),
      // B-3: every step bounded (a hung page / context close never keeps the caller - e.g. the sign-in registry slot)
      async close() {
        await settleWithin(() => cdp.detach?.(), SECURE_CONTEXT_CLOSE_STEP_MS);
        await settleWithin(() => page?.close(), SECURE_CONTEXT_CLOSE_STEP_MS);
        await settleWithin(() => context.close(), SECURE_CONTEXT_CLOSE_STEP_MS);
      },
    };
  } catch (e) {
    try { await context.close(); } catch { /* gone */ }
    throw e;
  }
}

/**
 * PURE: the verdict on a finished navigation, for `purpose` and the commanded URL:
 *   off_allowlist  a hop, the network URL or the page URL is off the navigation allow-list (nothing is read);
 *   failed         no response / an error / HTTP >= 400 (the page was attempted: unconfirmed);
 *   url_diverged   the page URL is not the network URL (history.pushState after landing): unconfirmed;
 *   ok             finalUrl = the network URL.
 */
export function navigationVerdict(purpose: BrowsingPurpose, nav: SecureNavResult):
  | { readonly verdict: 'ok'; readonly finalUrl: string }
  | { readonly verdict: 'off_allowlist' | 'failed' | 'url_diverged' } {
  const urls = [...nav.hops, ...(nav.networkUrl ? [nav.networkUrl] : [])];
  if (urls.some((u) => !isAllowedNavigation(purpose, u))) return { verdict: 'off_allowlist' };
  // a failed navigation leaves the page on Chromium's error page (chrome-error://...): that URL is not a hop, so it is
  // judged only for a LOADED page
  if (nav.kind !== 'loaded' || !nav.networkUrl || nav.status === null || nav.status >= 400) return { verdict: 'failed' };
  if (!isAllowedNavigation(purpose, nav.pageUrl)) return { verdict: 'off_allowlist' };
  const noHash = (u: string) => u.split('#')[0];
  if (noHash(nav.pageUrl) !== noHash(nav.networkUrl)) return { verdict: 'url_diverged' };
  return { verdict: 'ok', finalUrl: nav.networkUrl };
}
