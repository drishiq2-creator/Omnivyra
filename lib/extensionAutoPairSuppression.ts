/**
 * Owner 2026-12-06 (LinkedIn Engagement, G F-W2 + D-2/D-3): after a user's OWN LinkedIn Engagement extension sessions
 * are confirmed revoked from the Engagement page, Omnivyra pages in THIS BROWSER must not quietly pair the extension
 * again (useBrowserAssist bootstrapExtensionAuth would otherwise re-pair it within a minute or two, undoing the revoke).
 *
 * Scope (owner choice "whole browser"): localStorage, keyed by Omnivyra user AND company, so every Engagement tab in this
 * browser sees it, another company is never affected, and another person signing in on this browser is never affected.
 * It is set ONLY after the server confirmed the revoke (a refused or unknown revoke changes nothing). Cleared by an
 * explicit "Connect extension" press for that company. Unknown user or company = never suppressed (behaves as before).
 * Storage failures are never thrown.
 */
const KEY_PREFIX = 'omnivyra.extension.autoPairSuppressed.v1.';

function store(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function key(userId: string | null | undefined, companyId: string | null | undefined): string | null {
  if (!userId || !companyId) return null;
  return `${KEY_PREFIX}${userId}.${companyId}`;
}

export function suppressExtensionAutoPair(userId: string | null | undefined, companyId: string | null | undefined): void {
  const k = key(userId, companyId);
  if (!k) return;
  try { store()?.setItem(k, '1'); } catch { /* storage unavailable: nothing suppressed */ }
}

export function clearExtensionAutoPairSuppression(userId: string | null | undefined, companyId: string | null | undefined): void {
  const k = key(userId, companyId);
  if (!k) return;
  try { store()?.removeItem(k); } catch { /* nothing to clear */ }
}

export function isExtensionAutoPairSuppressed(userId: string | null | undefined, companyId: string | null | undefined): boolean {
  const k = key(userId, companyId);
  if (!k) return false;
  try { return store()?.getItem(k) === '1'; } catch { return false; }
}
