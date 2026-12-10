/**
 * RPA browser-automation LOGIN BLOCK (owner decision #17, 2026-11-10; narrowed by C11, owner 2026-12-07).
 *
 * Sessions are sealed (AES-256-GCM through the ENCRYPTION_KEY ring, rpaSessionStore, purpose-scoped since C1); the
 * plaintext concern that started #17 is closed. What stays closed FOREVER (owner 2026-12-07) is SESSION HAND-OVER:
 * every route that issues an RPA auth token for a client-captured session or saves one answers 410 before doing
 * anything else - /api/rpa/auth/start, /api/rpa/auth/save-session and /api/rpa/auth/complete
 * (RPA_LOGIN_DISABLED, below). /api/rpa/auth/callback stays (read-only status).
 *
 * C11: the ONE login path is the Sales Navigator SERVER-BROWSER sign-in (browserSecurity/remoteLoginSession): the user
 * signs in themselves in a browser Omnivyra runs; the session is sealed with purpose 'salesnav_read' (only that module
 * seals it - pinned by a source scan). SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED is therefore false: tenant session
 * eligibility, engine selection, readiness and session availability accept such a session - and ONLY such a session
 * (tenantSessionEligibility restores purpose 'salesnav_read'; an unscoped or action session is purpose_mismatch).
 * Everything else still has to open: the legal switch, the company flags, the final notice + ack, TPIG, the worker
 * dispatch flag and the sign-in WebSocket switch (all default OFF).
 *
 * There is deliberately NO environment flag for either constant: changing them is a code change. They are typed
 * `boolean` so TypeScript does not treat the code after a guard as unreachable.
 */
import type { NextApiResponse } from 'next';

/** The three hand-over routes answer 410 (owner: forever). */
export const RPA_LOGIN_DISABLED: boolean = true;

/** C11: Playwright Sales Navigator sessions captured by the server-browser sign-in are usable (see header). */
export const SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED: boolean = false;

export const RPA_DISABLED_BODY = Object.freeze({
  error: 'RPA_DISABLED',
  reason: 'Browser-automation logins are disabled until encrypted session storage ships.',
});

export function rejectRpaLogin(res: NextApiResponse): void {
  res.status(410).json(RPA_DISABLED_BODY);
}
