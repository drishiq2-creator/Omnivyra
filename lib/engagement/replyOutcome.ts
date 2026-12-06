/**
 * ONE reading of /api/engagement/reply answers for every client that POSTs it (useReply, ReplyComposer's own fetch
 * path, pages/engagement-inbox.tsx, pages/whatsapp/inbox.tsx). G D3/D4/D5: an unknown outcome is never shown or
 * counted as sent, and never as a plain failure that invites a resend.
 *
 *   sent            - 2xx, status 'executed', success true
 *   queued          - 202 / status 'queued' / mode 'browser': handed to the extension, not delivered yet
 *   failed          - ANY 4xx, or a 5xx carrying a NAMED code the route returns BEFORE executeAction runs
 *   outcome_unknown - everything else: code OUTCOME_UNKNOWN, the route's catch-all 500, any other 5xx (gateway,
 *                     timeout), an unparsable body, an odd 2xx, and a rejected fetch (G D5 C-13, lost-response class:
 *                     the provider call may have started, so the reply MAY ALREADY HAVE BEEN SENT)
 */
export type ReplyResponseKind = 'sent' | 'sent_unconfirmed' | 'already_posted' | 'queued' | 'outcome_unknown' | 'failed';

/** The route's distinct code for an execution whose outcome is unknown (reply.ts; executor skipped/OUTCOME_UNKNOWN). */
export const REPLY_OUTCOME_UNKNOWN_CODE = 'OUTCOME_UNKNOWN';

/**
 * 5xx answers reply.ts gives BEFORE any send (so nothing can have been posted): the governance and lookup refusals,
 * the draft approval failure, and the executor's own definite failure. Any 5xx NOT named here is outcome_unknown.
 * (4xx answers are all pre-execution and are 'failed' whatever their code.)
 */
export const REPLY_PRE_EXECUTION_5XX_CODES: ReadonlySet<string> = new Set([
  'PLATFORM_EXECUTION_FAILED',
  'CONTACT_GOVERNANCE_UNAVAILABLE',
  'SIGNAL_LOOKUP_FAILED',
  'CAMPAIGN_LOOKUP_ERROR',
  'AI_DRAFT_LOOKUP_ERROR',
  'AI_DRAFT_APPROVE_FAILED',
  'PRIOR_SEND_STATE_UNREADABLE',
]);

/** G D7 C-16: the route refused an identical reply while an earlier one is unconfirmed (nothing new was sent). */
export const REPLY_DUPLICATE_PENDING_CODE = 'DUPLICATE_REPLY_PENDING_CONFIRMATION';
export const REPLY_ALREADY_POSTED_MESSAGE =
  'This reply was already posted and is waiting for confirmation. Check the conversation before sending it again.';

export const REPLY_MAY_HAVE_BEEN_SENT_MESSAGE =
  'This reply may already have been sent: the platform call started but its result was not confirmed. Check the conversation (and the queue) before sending it again.';
/** G D6 C-14: the platform accepted the post (sent_unverified) but did not confirm it. */
export const REPLY_SENT_UNCONFIRMED_MESSAGE =
  'Your reply was posted but not confirmed by the platform. Check the conversation before sending it again.';
export const REPLY_QUEUED_MESSAGE =
  'This reply was queued for delivery and the platform has not confirmed it yet. Check the queue before sending it again.';

/** `json` is null when the body could not be parsed. */
export function classifyReplyResponse(status: number, json: unknown): ReplyResponseKind {
  const j = (json && typeof json === 'object' ? json : null) as
    { code?: unknown; error?: unknown; outcome_unknown?: unknown; status?: unknown; mode?: unknown; success?: unknown } | null;
  if (status === 409 && j && j.code === REPLY_DUPLICATE_PENDING_CODE) return 'already_posted';
  // G D11 C-26 / K4: a key reused for another draft whose prior may be POSTED is already_posted (renew + clear, amber);
  // otherwise it is a definite 4xx failure (renew, red). Never outcome_unknown (that keeps the key -> 409 forever).
  if (status === 409 && j && j.code === 'IDEMPOTENCY_KEY_REUSED' && (j as { prior_posted?: unknown }).prior_posted === true) return 'already_posted';
  if (status >= 400 && status < 500) return 'failed';
  if (status >= 500) {
    if (!j || j.code === REPLY_OUTCOME_UNKNOWN_CODE || j.outcome_unknown === true) return 'outcome_unknown';
    const named = typeof j.code === 'string' ? j.code : typeof j.error === 'string' ? j.error : '';
    return REPLY_PRE_EXECUTION_5XX_CODES.has(named) ? 'failed' : 'outcome_unknown';
  }
  if (status >= 200 && status < 300) {
    if (!j) return 'outcome_unknown';
    if (status === 202 || j.status === 'queued' || j.mode === 'browser') return 'queued';
    if (j.status === 'executed' && j.success === true) return 'sent';
    // G D6 C-14: accepted by the platform, not confirmed - never 'sent', never 'failed'
    if (j.status === 'sent_unverified' && j.success === true) return 'sent_unconfirmed';
  }
  return 'outcome_unknown';
}

export interface ReplyRequestResult {
  kind: ReplyResponseKind;
  /** null when the request never got an answer (rejected fetch). */
  status: number | null;
  /** null when there was no parsable body. */
  json: Record<string, unknown> | null;
}

type FetchLike = (url: string, init: RequestInit) => Promise<{ status: number; json: () => Promise<unknown> }>;

/**
 * POST /api/engagement/reply and classify the answer. A rejected fetch and an unparsable body are caught here and
 * become outcome_unknown - never an exception that a caller would show as "failed, try again".
 */
export async function sendReplyRequest(body: unknown, fetchImpl?: FetchLike): Promise<ReplyRequestResult> {
  // SSRF guard (check-outbound-ssrf): the default transport calls fetch with the same-origin CONSTANT path, never a
  // variable URL - this helper only ever POSTs /api/engagement/reply.
  const doFetch: FetchLike = fetchImpl ?? ((_url, init) => fetch('/api/engagement/reply', init) as unknown as ReturnType<FetchLike>);
  let res: { status: number; json: () => Promise<unknown> };
  try {
    res = await doFetch('/api/engagement/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    });
  } catch {
    return { kind: 'outcome_unknown', status: null, json: null };
  }
  let parsed: unknown = null;
  try { parsed = await res.json(); } catch { parsed = null; }
  const json = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  return { kind: classifyReplyResponse(res.status, json), status: res.status, json };
}

export type ReplyPageOutcome = { kind: 'sent' } | { kind: 'notice'; message: string } | { kind: 'error'; message: string };

/** G D5 C-12: the ONE page branch - success, an amber notice (queued / may have been sent) or a red error. */
export function replyPageOutcome(r: ReplyRequestResult): ReplyPageOutcome {
  if (r.kind === 'sent') return { kind: 'sent' };
  if (r.kind === 'queued') return { kind: 'notice', message: REPLY_QUEUED_MESSAGE };
  if (r.kind === 'sent_unconfirmed') return { kind: 'notice', message: REPLY_SENT_UNCONFIRMED_MESSAGE };
  if (r.kind === 'already_posted') return { kind: 'notice', message: REPLY_ALREADY_POSTED_MESSAGE };
  if (r.kind === 'outcome_unknown') return { kind: 'notice', message: REPLY_MAY_HAVE_BEEN_SENT_MESSAGE };
  const err = r.json && typeof r.json.error === 'string' && r.json.error ? r.json.error : 'Reply failed';
  return { kind: 'error', message: err };
}

/**
 * G D9 C-22: what every reply surface does with its draft key and text after an answer (ONE rule for ReplyComposer and
 * both pages). renewKey: the next attempt is a NEW one - after a confirmed send, when the reply is known to exist
 * (sent_unconfirmed / already_posted), or after a definite failure (nothing was sent). clearText: the reply exists.
 * queued / outcome_unknown keep the key (a resend must replay, never post again) and the text.
 */
export function replyDraftDisposition(kind: ReplyResponseKind): { renewKey: boolean; clearText: boolean } {
  if (kind === 'sent' || kind === 'sent_unconfirmed' || kind === 'already_posted') return { renewKey: true, clearText: true };
  if (kind === 'failed') return { renewKey: true, clearText: false };
  return { renewKey: false, clearText: false };
}

/** The draft-key surface sendDraftReply needs (hooks/useReplyDraftKey). */
export interface ReplyDraftKeyLike {
  keyFor: (text: string) => string;
  renew: (text: string) => void;
}

/**
 * G D10 C-24: THE send step of the reply pages (engagement inbox, WhatsApp) - one tested helper instead of key handling
 * in each page: take the draft's key, POST the body with it, then apply replyDraftDisposition (renew the key only when
 * the next attempt is a new one). The page clears its text from the returned disposition.
 */
export async function sendDraftReply(input: {
  draftKey: ReplyDraftKeyLike;
  text: string;
  body: Record<string, unknown>;
  send?: (body: Record<string, unknown>) => Promise<ReplyRequestResult>;
}): Promise<{ sent: ReplyRequestResult; disposition: { renewKey: boolean; clearText: boolean } }> {
  const text = input.text.trim();
  const idempotencyKey = input.draftKey.keyFor(text);
  const send = input.send ?? ((b: Record<string, unknown>) => sendReplyRequest(b));
  const sent = await send({ ...input.body, idempotency_key: idempotencyKey });
  const disposition = replyDraftDisposition(sent.kind);
  if (disposition.renewKey) input.draftKey.renew(text);
  return { sent, disposition };
}
