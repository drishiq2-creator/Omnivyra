/**
 * G pass (a) round 4 NB-c: the errors in the Community-AI token path that are TRANSIENT (defer + retry). Anything else
 * thrown there is a bug and takes the bounded pre-send failure path. Keyed on the error NAME so callers need not import
 * the (heavier) modules that define them: TokenStoreReadError / TokenTemporarilyUnavailableError (platformTokenService),
 * PlatformOAuthConfigUnreadableError (platformOauthConfigService), RefreshStateUnknownError (tokenRefreshCore).
 * No dependencies on purpose.
 */
export const TRANSIENT_TOKEN_PATH_ERRORS: ReadonlySet<string> = new Set([
  'TokenStoreReadError',
  'TokenTemporarilyUnavailableError',
  'PlatformOAuthConfigUnreadableError',
  'RefreshStateUnknownError',
]);

export function isTransientTokenPathError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' && TRANSIENT_TOKEN_PATH_ERRORS.has(name);
}
