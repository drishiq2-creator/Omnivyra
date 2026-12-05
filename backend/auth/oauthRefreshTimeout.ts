import { AsyncLocalStorage } from 'async_hooks';

/**
 * Per-request timeout for OAuth token-refresh calls (ms).
 *
 * axios waits forever by default (timeout 0). A refresh runs inside
 * recentPublishedPostsIngest (ingestComments refreshes an expiring or rejected
 * token), whose timer re-arms only after its body returns while its lease keeps
 * renewing - so one OAuth endpoint that never answered froze comment ingestion for
 * every tenant. With this timeout a hung refresh becomes an ordinary failed refresh,
 * which every caller already handles. Timeout only: no refresh logic changes.
 */
export const OAUTH_REFRESH_TIMEOUT_MS = 15_000;

/**
 * D2 policy (virality-e9, option B): a refresh TIMEOUT says nothing about whether the
 * token is valid, so it must never consume the reauth ceiling (RETRY_CEILING in
 * recordRefreshOutcome). A 5xx or any other transient failure still does.
 */
export const REFRESH_TIMEOUT_ERROR = 'refresh_timeout';

/**
 * STRUCTURAL only (GOV-SECURITY, virality-83): the axios error CODE of a request that
 * timed out (ECONNABORTED; ETIMEDOUT for a TCP connect timeout). Never the message or
 * the provider's response body - provider-influenced text must not be able to mark a
 * failure as a timeout and so escape the reauth ceiling.
 */
export function isRefreshTimeoutError(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return code === 'ECONNABORTED' || code === 'ETIMEDOUT';
}

/**
 * The persisted error is EXACTLY the constant, which only this codebase writes, and
 * only after isRefreshTimeoutError. No substring match: an X provider description
 * that merely contains "timeout" or "ECONNABORTED" is NOT a timeout and still counts
 * (that loop once reached refresh_retry_count 4104).
 */
export function isRefreshTimeoutText(text: string | null | undefined): boolean {
  return String(text ?? '').trim() === REFRESH_TIMEOUT_ERROR;
}

/**
 * The per-platform refreshers swallow their error and return null, so the wrapper
 * (refreshPlatformToken) cannot see WHY a refresh failed. Each refresher's catch
 * notes a timeout into the note of the CURRENT refresh call, which the wrapper
 * creates with runWithRefreshNote (AsyncLocalStorage). Scoped per call, not per
 * account (Orchestration review): non-X refreshes take no lock, so two refreshes of
 * one account can overlap, and a shared note would let one call's timeout classify
 * the other's 5xx. Outside a wrapper call there is no store and noting is a no-op.
 */
type OAuthTokenErrorCode = 'invalid_grant' | 'invalid_client';
type RefreshNote = { timedOut: boolean; providerError: OAuthTokenErrorCode | null };
const refreshNoteStore = new AsyncLocalStorage<RefreshNote>();

/**
 * SH-6: STRUCTURAL only, like isRefreshTimeoutError. The RFC 6749 s5.2 `error` CODE of a 400/401 token-endpoint
 * answer, when it is exactly invalid_grant or invalid_client; else null. Never the message, error_description or any
 * other provider text (GOV-SECURITY, virality-83). A Graph-style `error: {...}` object is not a code and reads null.
 */
export function oauthTokenErrorCode(error: unknown): OAuthTokenErrorCode | null {
  const r = (error as { response?: { status?: unknown; data?: { error?: unknown } | null } } | null)?.response;
  const status = Number(r?.status);
  const code = r?.data?.error;
  if ((status === 400 || status === 401) && (code === 'invalid_grant' || code === 'invalid_client')) return code;
  return null;
}

export function noteRefreshFailure(_accountId: string, error: unknown): void {
  const note = refreshNoteStore.getStore();
  if (!note) return;
  if (isRefreshTimeoutError(error)) { note.timedOut = true; return; }
  // The LAST provider answer of this call decides (a refresher may try a fallback request after a first failure):
  // a later non-terminal failure clears an earlier code, so an ambiguous call reads transient, never terminal.
  note.providerError = oauthTokenErrorCode(error);
}

/**
 * Run one refresh with its own note; returns its result, whether IT timed out, and the provider's structural
 * OAuth error code (invalid_grant / invalid_client) if its last failure carried one.
 */
export async function runWithRefreshNote<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; timedOut: boolean; providerError: OAuthTokenErrorCode | null }> {
  const note: RefreshNote = { timedOut: false, providerError: null };
  const result = await refreshNoteStore.run(note, fn);
  return { result, timedOut: note.timedOut, providerError: note.providerError };
}
