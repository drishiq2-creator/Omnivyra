/**
 * Owner 2026-12-06 (LinkedIn Engagement, G F-W2): after a user revokes their OWN LinkedIn Engagement extension sessions
 * on the Engagement page, that page must not quietly pair the extension again (useBrowserAssist bootstrapExtensionAuth
 * would otherwise re-pair this browser within a minute or two, undoing the revoke here).
 *
 * Scope: ONE company, THIS browser tab session only (sessionStorage: gone when the tab closes; another company is never
 * affected). Cleared by an explicit "Connect extension" press for that company. Storage failures fail OPEN for the
 * flag write (nothing stored = auto-pair behaves as before) and are never thrown.
 */
const KEY_PREFIX = 'omnivyra.extension.autoPairSuppressed.';

function store(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function suppressExtensionAutoPair(companyId: string): void {
  if (!companyId) return;
  try { store()?.setItem(KEY_PREFIX + companyId, '1'); } catch { /* storage unavailable: nothing suppressed */ }
}

export function clearExtensionAutoPairSuppression(companyId: string): void {
  if (!companyId) return;
  try { store()?.removeItem(KEY_PREFIX + companyId); } catch { /* nothing to clear */ }
}

export function isExtensionAutoPairSuppressed(companyId: string): boolean {
  if (!companyId) return false;
  try { return store()?.getItem(KEY_PREFIX + companyId) === '1'; } catch { return false; }
}
