/**
 * The one classification of an executor result for a LIKE (G pass b, B-2; /api/engagement/like and
 * /api/engagement/message/bulk-like share it).
 *
 *   liked        status 'executed' (platform-confirmed).
 *   unconfirmed  the request may have reached the provider and nothing proves it did not: status 'sent_unverified',
 *                OUTCOME_UNKNOWN (provider_call_started / outcome_unknown), or handed to a worker ('dispatched' /
 *                'pending'). NEVER offered as a retry (a retry could apply the action twice / hide a lost response).
 *   failed       a definite pre-send refusal or a provider refusal: nothing was applied.
 */
export type LikeExecutionClass = 'liked' | 'unconfirmed' | 'failed';

type ResultLike = {
  ok?: boolean;
  status?: string | null;
  reason?: string | null;
  error?: unknown;
  response?: unknown;
};

const OUTCOME_UNKNOWN = 'OUTCOME_UNKNOWN';

export function classifyLikeExecution(result: ResultLike | null | undefined): LikeExecutionClass {
  if (!result) return 'unconfirmed'; // the call returned nothing: nothing proves it was not sent
  if (result.ok === true && result.status === 'executed') return 'liked';
  const response = (result.response && typeof result.response === 'object' ? result.response : {}) as Record<string, unknown>;
  const errorCode = typeof result.error === 'object' && result.error ? (result.error as { code?: unknown }).code : result.error;
  if (
    result.status === 'sent_unverified'
    || result.status === 'dispatched'
    || result.status === 'pending'
    || result.reason === OUTCOME_UNKNOWN
    || errorCode === OUTCOME_UNKNOWN
    || response.outcome_unknown === true
    || response.provider_call_started === true
  ) return 'unconfirmed';
  return 'failed';
}

/** Human / machine text for an unconfirmed like. */
export const LIKE_UNCONFIRMED_CODE = 'LIKE_OUTCOME_UNCONFIRMED';
export const LIKE_UNCONFIRMED_MESSAGE =
  'The platform may have applied this like, but it could not be confirmed. It was not retried; check on the platform.';

export function executionErrorText(result: ResultLike | null | undefined): string {
  const e = result?.error;
  if (typeof e === 'string' && e) return e;
  const code = typeof e === 'object' && e ? (e as { code?: unknown }).code : null;
  return typeof code === 'string' && code ? code : 'Execution failed';
}
