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
import { classifyResultCertainty } from '../communityAiPersistedStatus';

export type LikeExecutionClass = 'liked' | 'unconfirmed' | 'failed';

type ResultLike = {
  ok?: boolean;
  status?: string | null;
  reason?: string | null;
  error?: unknown;
  response?: unknown;
};

/**
 * G pass (b) round 2 item 1: no second classifier. This maps THE send-certainty classification
 * (communityAiPersistedStatus.classifyResultCertainty) onto the three like outcomes:
 *   confirmed_sent     -> liked
 *   confirmed_not_sent -> failed
 *   everything else    -> unconfirmed (sent_unconfirmed, outcome_unknown, in_flight): never offered as a retry.
 * The previous own classifier fell through to 'failed' for any shape it did not know (fail-open).
 */
export function classifyLikeExecution(result: ResultLike | null | undefined): LikeExecutionClass {
  const certainty = classifyResultCertainty(result as Parameters<typeof classifyResultCertainty>[0]);
  if (certainty === 'confirmed_sent') return 'liked';
  if (certainty === 'confirmed_not_sent') return 'failed';
  return 'unconfirmed';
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
