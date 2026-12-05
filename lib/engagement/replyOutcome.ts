/**
 * ONE reading of /api/engagement/reply answers for every client that POSTs it (useReply, ReplyComposer's own fetch
 * path, pages/engagement-inbox.tsx, pages/whatsapp/inbox.tsx). G D3/D4: an unknown outcome is never shown or counted
 * as sent, and never as a plain failure that invites a resend.
 *
 *   sent            - 2xx, status 'executed', success true
 *   queued          - 202 / status 'queued' / mode 'browser': handed to the extension, not delivered yet
 *   outcome_unknown - non-2xx with code OUTCOME_UNKNOWN (or outcome_unknown: true): the provider call started and its
 *                     result was lost - the reply MAY ALREADY HAVE BEEN SENT; also any 2xx that is neither of the above
 *   failed          - any other non-2xx (e.g. 502 PLATFORM_EXECUTION_FAILED, 4xx refusals)
 */
export type ReplyResponseKind = 'sent' | 'queued' | 'outcome_unknown' | 'failed';

/** The route's distinct code for an execution whose outcome is unknown (reply.ts; executor skipped/OUTCOME_UNKNOWN). */
export const REPLY_OUTCOME_UNKNOWN_CODE = 'OUTCOME_UNKNOWN';

export const REPLY_MAY_HAVE_BEEN_SENT_MESSAGE =
  'This reply may already have been sent: the platform call started but its result was not confirmed. Check the conversation (and the queue) before sending it again.';
export const REPLY_QUEUED_MESSAGE =
  'This reply was queued for delivery and the platform has not confirmed it yet. Check the queue before sending it again.';

export function classifyReplyResponse(status: number, json: unknown): ReplyResponseKind {
  const j = (json && typeof json === 'object' ? json : {}) as { code?: unknown; outcome_unknown?: unknown; status?: unknown; mode?: unknown; success?: unknown };
  const ok = status >= 200 && status < 300;
  if (!ok) {
    return j.code === REPLY_OUTCOME_UNKNOWN_CODE || j.outcome_unknown === true ? 'outcome_unknown' : 'failed';
  }
  if (status === 202 || j.status === 'queued' || j.mode === 'browser') return 'queued';
  if (j.status === 'executed' && j.success === true) return 'sent';
  return 'outcome_unknown';
}
