import { isIP } from 'net';
import { parseSalesNavUrl } from '../salesNav/contract';

/**
 * Agent E (RESULT-REPORTING.md section 3.4): WHERE an automation browser may go. Pure; never throws.
 *
 * Two lists per purpose:
 *   navigation   - a MAIN-FRAME document URL (the commanded URL, and every redirect hop of it);
 *   sub-resource - the HOST of any other request (scripts, images, XHR, iframes, WebSockets) - enforced by the context
 *                  route guard AND, decisively, by the egress proxy (egressProxy.ts), which also refuses any host that
 *                  resolves to a private / loopback / link-local / metadata address.
 * Anything else is refused. Every list is UNVERIFIED against live LinkedIn: a host LinkedIn needs that is missing here
 * makes the page fail to render, which fails SAFE (page unrecognised / unconfirmed), never open.
 */

/**
 * C4: 'linkedin_login' is the server-browser SIGN-IN (browserSecurity/remoteLoginSession): the user signs in
 * themselves; sign-in, checkpoint and two-step pages are navigable, never a list, a profile or a post.
 */
export type BrowsingPurpose = 'salesnav_read' | 'rpa_linkedin_action' | 'linkedin_login';

const LINKEDIN_HOSTS: ReadonlySet<string> = new Set(['www.linkedin.com', 'linkedin.com']);
/** Sub-resource host suffixes (a label must precede the suffix: 'licdn.com' itself is not matched). */
const SUBRESOURCE_SUFFIXES: readonly string[] = ['.licdn.com'];

/** LinkedIn sign-in / checkpoint pages: a redirect TARGET only (the reader reports auth_expired); never commanded. */
export const LINKEDIN_AUTH_PATH = /^\/(login|checkpoint|authwall|uas\/login|uas\/request-password-reset|sales\/login|signup\/cold-join)(\/|$)/i;

/** C4: THE page a sign-in starts on (the only URL remoteLoginSession commands besides SALESNAV_IDENTITY_PAGE). */
export const LINKEDIN_LOGIN_START_URL = 'https://www.linkedin.com/login';
/**
 * C4: the main-frame paths of LinkedIn's sign-in flow for 'linkedin_login': sign-in, the login submit, checkpoint /
 * challenge / two-step verification, and /feed/ (where a successful sign-in lands before the identity check).
 */
export const LINKEDIN_LOGIN_FLOW_PATH = /^\/(?:(?:login|checkpoint|uas|authwall|sales\/login)(?:\/|$)|feed\/?$)/i;
/**
 * C4 - UNVERIFIED: the hosts LinkedIn's sign-in CHALLENGE (CAPTCHA) is believed to load in a frame and fetch from.
 * NOT observed against live LinkedIn; to be CONFIRMED (or corrected) in the owner-run first sign-in from the egress
 * proxy's refused-host diagnostics. Allowed for 'linkedin_login' ONLY (never for a read or an action).
 */
export const LINKEDIN_LOGIN_CHALLENGE_HOSTS_UNVERIFIED: readonly string[] = Object.freeze([
  'client-api.arkoselabs.com',
  'linkedin-api.arkoselabs.com',
]);
const LOGIN_CHALLENGE_HOSTS: ReadonlySet<string> = new Set(LINKEDIN_LOGIN_CHALLENGE_HOSTS_UNVERIFIED);
/**
 * G-SEC F9 - UNVERIFIED: the challenge FRAME (document) paths on those hosts. A navigation to any other path there is
 * refused. Sub-resources (scripts / images / XHR the frame loads) stay host-scoped: the egress proxy sees only a
 * CONNECT host, so it cannot judge paths - the frame-path rule is the only path control possible. To be CONFIRMED in
 * the owner-run first sign-in (the route guard's blocked-host diagnostics name what LinkedIn actually loads).
 */
export const LINKEDIN_LOGIN_CHALLENGE_FRAME_PATHS_UNVERIFIED: readonly RegExp[] = Object.freeze([/^\/fc\//, /^\/v2\//]);

/** The neutral page the logged-in identity is read on, BEFORE any target (5th review finding 3). Nothing is "viewed". */
export const RPA_IDENTITY_PAGE: Readonly<Record<string, string>> = Object.freeze({ linkedin: 'https://www.linkedin.com/feed/' });
/** Sales Navigator's neutral page (UNVERIFIED that it carries the voyager "Me" record - activation check). */
export const SALESNAV_IDENTITY_PAGE = 'https://www.linkedin.com/sales/home';

/** Paths an RPA action on LinkedIn may target (reply / like on a post). Profiles (/in/) are deliberately absent. */
const RPA_LINKEDIN_TARGET_PATHS: readonly RegExp[] = [/^\/feed\/update\/[^/]+\/?$/, /^\/posts\/[^/]+\/?$/];

const stripBrackets = (h: string) => (h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h);

/** True when `host` is an IPv4 / IPv6 literal (never allowed: no name, no allow-list match). */
export function isIpLiteralHost(host: string): boolean {
  return isIP(stripBrackets(String(host ?? ''))) !== 0;
}

/** An https URL with no credentials, no explicit port, a name host - or null. */
export function parseSafeHttpsUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4000) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (!u.hostname || isIpLiteralHost(u.hostname)) return null;
  return u;
}

/** May a request to `host` (any non-main-frame resource, or the proxy's CONNECT) leave the browser? */
export function isAllowedSubresourceHost(purpose: BrowsingPurpose, host: string): boolean {
  const h = String(host ?? '').toLowerCase().replace(/\.$/, '');
  if (!h || isIpLiteralHost(h)) return false;
  if (LINKEDIN_HOSTS.has(h)) return true;
  if (purpose === 'linkedin_login' && LOGIN_CHALLENGE_HOSTS.has(h)) return true;
  return SUBRESOURCE_SUFFIXES.some((s) => h.endsWith(s) && h.length > s.length);
}

/** Is `url` a target an RPA action on `platform` may navigate to? Only LinkedIn has a list; every other platform: no. */
export function isAllowedRpaTarget(platform: unknown, url: unknown): boolean {
  if (String(platform ?? '').trim().toLowerCase() !== 'linkedin') return false;
  const u = parseSafeHttpsUrl(url);
  if (!u || !LINKEDIN_HOSTS.has(u.hostname.toLowerCase())) return false;
  return RPA_LINKEDIN_TARGET_PATHS.some((re) => re.test(u.pathname));
}

const isAuthPage = (u: URL) => LINKEDIN_HOSTS.has(u.hostname.toLowerCase()) && LINKEDIN_AUTH_PATH.test(u.pathname);
const samePage = (u: URL, page: string) => {
  const p = new URL(page);
  return u.hostname.toLowerCase() === p.hostname && u.pathname.replace(/\/$/, '') === p.pathname.replace(/\/$/, '');
};

/**
 * May the MAIN FRAME be at `url` (the commanded URL, a redirect hop, or the final URL)?
 *   salesnav_read        an allowed Sales Navigator list/search (contract.parseSalesNavUrl), the Sales Navigator
 *                        identity page, or a LinkedIn sign-in / checkpoint page (so the reader can say auth_expired);
 *   rpa_linkedin_action  an allowed LinkedIn action target, the LinkedIn identity page, or a sign-in / checkpoint page.
 */
export function isAllowedNavigation(purpose: BrowsingPurpose, url: unknown): boolean {
  const u = parseSafeHttpsUrl(url);
  // C4: a sign-in CHALLENGE frame (UNVERIFIED hosts) - for the sign-in purpose only
  if (u && purpose === 'linkedin_login' && LOGIN_CHALLENGE_HOSTS.has(u.hostname.toLowerCase())) {
    return LINKEDIN_LOGIN_CHALLENGE_FRAME_PATHS_UNVERIFIED.some((re) => re.test(u.pathname));
  }
  if (!u || !LINKEDIN_HOSTS.has(u.hostname.toLowerCase())) return false;
  if (purpose === 'linkedin_login') return LINKEDIN_LOGIN_FLOW_PATH.test(u.pathname) || samePage(u, SALESNAV_IDENTITY_PAGE);
  if (isAuthPage(u)) return true;
  if (purpose === 'salesnav_read') return parseSalesNavUrl(u.href).ok || samePage(u, SALESNAV_IDENTITY_PAGE);
  if (purpose === 'rpa_linkedin_action') return isAllowedRpaTarget('linkedin', u.href) || samePage(u, RPA_IDENTITY_PAGE.linkedin);
  return false;
}

/** Is `url` a LinkedIn sign-in / checkpoint page (a login wall)? */
export function isLinkedinAuthPage(url: unknown): boolean {
  const u = parseSafeHttpsUrl(url);
  return Boolean(u && isAuthPage(u));
}

/** A path segment that looks like a token (a signed / random id), not a route word. */
function tokenLikeSegment(seg: string): boolean {
  if (!seg) return false;
  if (seg.includes(',')) return true;                       // /sales/lead/<id>,<search>,<authToken>
  if (seg.length >= 40) return true;
  return seg.length >= 16 && /[A-Za-z]/.test(seg) && /\d/.test(seg) && /^[A-Za-z0-9_\-.~%=+]+$/.test(seg);
}

// scheme://host/path?q, //host/path, or host.tld/path - the scheme is optional (security review LOW 8)
const URLISH = /(?:\b([a-z][a-z0-9+.-]*:)\/\/|(?<![\w.\/-])\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,63}(?::\d{1,5})?)(\/[^\s'"<>?#]*)?([?#][^\s'"<>]*)?/gi;

/**
 * Error text that may leave the worker (a result's `error`, a log line). Every URL in it, with or without a scheme,
 * is cut to host + path: the query and fragment are dropped, and a path segment that looks like a token
 * (`/checkpoint/challenge/<token>`, `/sales/lead/<id>,<search>,<token>`) becomes `:redacted`. Then the first line, at
 * most `max` characters.
 */
/** Input bound BEFORE the URL scan (re-review LOW 2): the URLISH scan is super-linear on long host-like runs. */
export const REDACT_INPUT_MAX_CHARS = 2_000;

export function redactUrlsInText(text: unknown, max = 300): string {
  // bound FIRST: only the first line, at most REDACT_INPUT_MAX_CHARS, is ever scanned (40k chars took 3.4 s before)
  const raw = String(text ?? '');
  const nl = raw.search(/\r?\n/);
  const first = (nl >= 0 ? raw.slice(0, nl) : raw).slice(0, REDACT_INPUT_MAX_CHARS);
  const cut = first.replace(URLISH, (whole, scheme: string | undefined, host: string, p: string | undefined, q: string | undefined) => {
    if (!p && !q) return whole;
    const prefix = scheme ? `${scheme}//` : (whole.startsWith('//') ? '//' : '');
    const path = (p ?? '').split('/').map((seg) => (tokenLikeSegment(seg) ? ':redacted' : seg)).join('/');
    return `${prefix}${host}${path}`;
  });
  return cut.slice(0, max);
}
