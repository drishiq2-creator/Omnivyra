/**
 * Login-wall detection (owner decision D2): a pure function over a page signal.
 *
 * A restored session that lands on a login / checkpoint / auth-wall page is no longer
 * authenticated. The runner calls this right after navigation and BEFORE any
 * interaction; a hit marks the session reauth_required (rpaSessionStore wipes it) and the
 * task fails definitely (nothing was touched).
 *
 * Only the URL path / host and, optionally, the page title and caller-supplied markers are
 * inspected — never cookies, page content or the query string. Unknown platforms use the
 * generic patterns only. A signal without a usable URL is NOT a login wall (the caller's
 * post-condition still decides success); this hook never turns "unknown" into "logged in".
 */

export type LoginWallSignal = {
  /** page.url() after navigation. */
  url?: string | null;
  /** document title, if the caller read it. */
  title?: string | null;
  /** Caller-detected markers, e.g. 'login_form' when a password field is visible. */
  markers?: readonly string[] | null;
};

export type LoginWallVerdict =
  | { loginWall: false }
  | { loginWall: true; cause: 'login_path' | 'login_title' | 'login_marker' };

const GENERIC_PATHS: readonly RegExp[] = [
  /^\/login(?:\/|$)/i,
  /^\/signin(?:\/|$)/i,
  /^\/sign-in(?:\/|$)/i,
];

const PLATFORM_PATHS: Record<string, readonly RegExp[]> = {
  linkedin: [
    /^\/uas\/login/i,
    /^\/checkpoint\//i,
    /^\/authwall/i,
    /^\/sales\/login/i,
    /^\/signup\/cold-join/i,
  ],
  facebook: [/^\/checkpoint\//i, /^\/login\.php/i],
  instagram: [/^\/accounts\/login/i, /^\/challenge\//i],
  twitter: [/^\/i\/flow\/login/i, /^\/account\/access/i],
  reddit: [/^\/account\/login/i],
};

const PLATFORM_ALIASES: Record<string, string> = { x: 'twitter' };

const TITLE_RE = /^\s*(?:log\s*in|sign\s*in|login)\b/i;
const MARKERS = new Set(['login_form', 'password_field', 'captcha', 'checkpoint']);

export function detectLoginWall(platform: string, signal: LoginWallSignal | null | undefined): LoginWallVerdict {
  const p = String(platform || '').trim().toLowerCase();
  const key = PLATFORM_ALIASES[p] ?? p;
  const markers = Array.isArray(signal?.markers) ? signal!.markers! : [];
  if (markers.some((m) => MARKERS.has(String(m)))) return { loginWall: true, cause: 'login_marker' };

  const raw = typeof signal?.url === 'string' ? signal.url.trim() : '';
  if (raw) {
    let pathname: string | null = null;
    try {
      pathname = new URL(raw).pathname;
    } catch {
      pathname = null;
    }
    if (pathname !== null) {
      const patterns = [...GENERIC_PATHS, ...(PLATFORM_PATHS[key] ?? [])];
      if (patterns.some((re) => re.test(pathname!))) return { loginWall: true, cause: 'login_path' };
    }
  }

  const title = typeof signal?.title === 'string' ? signal.title : '';
  if (title && TITLE_RE.test(title)) return { loginWall: true, cause: 'login_title' };
  return { loginWall: false };
}
