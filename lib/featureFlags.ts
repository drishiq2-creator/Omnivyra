/**
 * Feature flags. Keep this list small and meaningful.
 *
 * Gating rule: if a flag controls a UI surface that implies runtime coverage
 * the product cannot yet honor, it must default to OFF here and be opt-in
 * via environment variable. Prod should not carry optimistic defaults.
 */

const toBool = (value: string | undefined, fallback: boolean): boolean => {
  if (value == null) return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off', ''].includes(normalized)) return false;
  return fallback;
};

/**
 * Browser-assisted engagement runtime (Chrome extension + content-script
 * driven sends). Not shipped today — keep the scaffolding in the repo but
 * gated off so users don't see surfaces that imply non-existent capability.
 */
// UAT-001: a LITERAL `process.env.NEXT_PUBLIC_…` reference. Next.js inlines only literal references into the
// browser bundle; the dynamic lookup-by-name this used before is always undefined in the browser, so the flag
// could never turn on client-side (and server/client renders could disagree). Keep it literal.
export const isBrowserAssistRuntimeEnabled = (): boolean =>
  toBool(process.env.NEXT_PUBLIC_FEATURE_BROWSER_ASSIST, false);
