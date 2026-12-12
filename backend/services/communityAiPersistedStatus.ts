/**
 * Round 28 — the ONLY statuses `community_ai_actions.status` may hold.
 *
 * Production's `community_ai_actions_status_check` admits exactly
 *   pending | approved | executed | failed | skipped
 * (CT-verified; repo baseline `supabase/_schema/baseline.sql:205`). The
 * executor's in-memory vocabulary is wider (`dispatched`, `blocked`,
 * `sent_unverified`), and a write of any of those is rejected by the CHECK:
 * the row then stays `pending` and is re-offered. Every persistence path maps
 * through `toPersistedCommunityActionStatus`; the in-memory/API status the
 * caller sees is unchanged.
 *
 * Lost-response class (never `failed`, which is retryable; never `executed`,
 * which claims platform confirmation):
 *   - `sent_unverified` (the send was issued, confirmation not observable)
 *     → `skipped` + skip_reason `SENT_UNVERIFIED`;
 *   - an RPA outcome the executor cannot know (timeout / post-interaction
 *     crash) arrives as `skipped` + reason `OUTCOME_UNKNOWN`
 *     → `skipped` + skip_reason `OUTCOME_UNKNOWN`.
 * `skipped` is terminal for every automated reader: the extension hand-out
 * offers only `pending`, the scheduler only `approved`, the RPA retry only
 * `approved`/`failed`, and the manual execute route only
 * `pending`/`approved`/`scheduled`.
 */

export const COMMUNITY_AI_ACTION_DB_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'approved',
  'executed',
  'failed',
  'skipped',
]);

export type CommunityAiActionDbStatus = 'pending' | 'approved' | 'executed' | 'failed' | 'skipped';

export const SENT_UNVERIFIED_SKIP_REASON = 'SENT_UNVERIFIED';
export const OUTCOME_UNKNOWN_SKIP_REASON = 'OUTCOME_UNKNOWN';

/** skip_reason values that mean "a send may have happened" (never re-send). */
export const LOST_RESPONSE_SKIP_REASONS: ReadonlySet<string> = new Set([
  SENT_UNVERIFIED_SKIP_REASON,
  OUTCOME_UNKNOWN_SKIP_REASON,
]);

type ResultLike = { status?: unknown; reason?: unknown; error?: unknown };

const reasonOf = (result: ResultLike): string | null => {
  const errorCode =
    result.error && typeof result.error === 'object' ? (result.error as { code?: unknown }).code : result.error;
  const raw = result.reason ?? errorCode ?? '';
  const text = String(raw ?? '').slice(0, 200);
  return text || null;
};

export function toPersistedCommunityActionStatus(result: ResultLike): {
  status: CommunityAiActionDbStatus;
  skip_reason: string | null;
} {
  const status = String(result?.status ?? '');
  switch (status) {
    case 'dispatched':
      // Queued for the extension; the lease fields (not the status) prove ownership.
      return { status: 'pending', skip_reason: null };
    case 'sent_unverified':
      return { status: 'skipped', skip_reason: SENT_UNVERIFIED_SKIP_REASON };
    case 'blocked':
    case 'skipped':
      return { status: 'skipped', skip_reason: reasonOf(result) };
    case 'pending':
    case 'approved':
    case 'executed':
    case 'failed':
      return { status, skip_reason: null };
    default:
      // An unmapped executor status must never reach the CHECK (rejected →
      // row stays pending → re-offered) and must never become retryable.
      return { status: 'skipped', skip_reason: `UNMAPPED_STATUS:${status}`.slice(0, 200) };
  }
}

/**
 * The status to SHOW for a stored row (API responses, dedup results): a
 * lost-response `skipped` row is presented as `sent_unverified`, the
 * vocabulary the inbox UI and webhooks already understand ("ran, not
 * confirmed"). Never used for a DB write.
 */
export function presentCommunityActionStatus(row: { status?: unknown; skip_reason?: unknown } | null | undefined): string {
  const status = String(row?.status ?? '');
  if (status === 'skipped' && LOST_RESPONSE_SKIP_REASONS.has(String(row?.skip_reason ?? ''))) return 'sent_unverified';
  return status;
}

/**
 * Execution-safety (owner 11-28, Workstream 5): the ONE send-certainty
 * classification. Real callers (review F-6; keep this list exact):
 *   classifyResultCertainty  - executor API->browser fallback
 *                              (communityAiActionExecutorRuntime.runExecution);
 *                              manual execute route outcome presentation
 *                              (pages/api/community-ai/actions/execute.ts);
 *                              like outcome presentation (classifyLikeExecution:
 *                              pages/api/engagement/like.ts and
 *                              pages/api/engagement/message/bulk-like.ts);
 *   classifyPersistedCertainty - RPA retry gate (rpaWorkerService
 *                              .checkRpaRetryAuthorised); bulk prior-send guard
 *                              (bulkEngagementPriorSendGuard); actions list
 *                              send_certainty / outcome_unknown
 *                              (pages/api/community-ai/actions.ts); operator
 *                              resolution (communityAiOutcomeResolution
 *                              .resolveOutcomeUnknownAction: only an
 *                              outcome_unknown row is resolvable);
 *   mayAutoResend            - executor API->browser fallback; RPA retry gate.
 * The scheduler, the manual execute route's claim and the extension hand-out
 * do not call it: they enforce the same rule by their claim predicate
 * (dispatch_lease_id IS NULL), and the lease reaper is SQL
 * (reap_community_ai_action_leases). It distinguishes what is known about the
 * platform side effect:
 *
 *   confirmed_sent      the platform confirmed the write ('executed');
 *   sent_unconfirmed    the send was issued, confirmation not observable
 *                       ('sent_unverified' / skip_reason SENT_UNVERIFIED);
 *   confirmed_not_sent  provably nothing reached the platform (a gate
 *                       refused, the provider answered with a refusal, the
 *                       row was never claimed);
 *   outcome_unknown     a send may or may not have happened (timeout or throw
 *                       after the provider call started, a claimed lease that
 *                       expired unreported, a reaper-mislabelled 'failed');
 *   in_flight           someone holds a live lease on it right now.
 *
 * Only `confirmed_not_sent` may ever be re-sent automatically
 * (mayAutoResend). Everything else is held: re-sending an uncertain
 * operation is the double-send this exists to prevent.
 */
export type SendCertainty =
  | 'confirmed_sent'
  | 'sent_unconfirmed'
  | 'confirmed_not_sent'
  | 'outcome_unknown'
  | 'in_flight';

const reasonCode = (result: ResultLike): string => {
  const err = result?.error;
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : null;
  return String(result?.reason ?? code ?? '');
};

/** Certainty of an in-memory executor result (before or after persist). */
export function classifyResultCertainty(result: ResultLike | null | undefined): SendCertainty {
  if (!result) return 'outcome_unknown';
  const status = String(result.status ?? '');
  if (status === 'executed') return 'confirmed_sent';
  if (status === 'sent_unverified') return 'sent_unconfirmed';
  if (status === 'dispatched') return 'in_flight';
  if (reasonCode(result) === OUTCOME_UNKNOWN_SKIP_REASON) return 'outcome_unknown';
  // G D6 C-14 / G D7 finding 3: a result whose TERMINAL WRITE failed (response.persist_error) is outcome_unknown when the
  // run WAS a send - the executor marks that with reason OUTCOME_UNKNOWN (handled just above); a provider platform id is
  // the same evidence from an older executor. A pre-provider refusal whose write failed stays confirmed_not_sent
  // (matching postExecuteDisposition: before the send boundary = provably unsent).
  const response = (result as { response?: unknown }).response;
  const platformId = (result as { platform_id?: unknown }).platform_id;
  if (response && typeof response === 'object' && (response as { persist_error?: unknown }).persist_error
      && typeof platformId === 'string' && platformId.length > 0) return 'outcome_unknown';
  if (status === 'failed' && hasProviderMessageId(result as Record<string, unknown>)) {
    // G N-3 (PL-202 mirror, in memory): a provider message id is the provider's own receipt of a send. A 'failed'
    // result carrying one (result.platform_id or result.response.platform_id - runApiExecution keeps the connector
    // reply under response) may have reached the recipient: never confirmed_not_sent, so the executor's API->browser
    // fallback (mayAutoResend) can never re-send it.
    return 'outcome_unknown';
  }
  if (status === 'failed' || status === 'blocked' || status === 'skipped') return 'confirmed_not_sent';
  return 'outcome_unknown';
}

/** Reaper codes written by reap_community_ai_action_leases() before 20270315000001: these rows were CLAIMED. */
export const LEASE_REAPER_UNKNOWN_CODES: ReadonlySet<string> = new Set([
  'DISPATCH_LEASE_EXPIRED',
  'DISPATCH_LEASE_EXPIRED_IN_FLIGHT',
  'EXECUTING_TIMEOUT',
]);

/**
 * Review3 R3-1 (wire contract W1, docs/automation-control-plane/EXTENSION-RESULT-CONTRACT.md):
 * extension error codes that mean "the send may or may not have happened".
 * A 'failed' report carrying one of these (or result.outcome_unknown === true)
 * is persisted as skipped / OUTCOME_UNKNOWN, never 'failed' (retryable).
 * Accepted without the flag so already-released extension builds are covered.
 *
 * Review3 R3-1b: the post-click codes the RELEASED extension line emits WITHOUT
 * outcome_unknown (src/feat/split-packages-20261122 background/li15Worker.js
 * writeOutcome after submit_write + sendToTab; platforms/linkedin/li15.js):
 *   POST_SUBMIT_EVIDENCE_MISSING  clicked, the post-state evidence is missing
 *   SUBMIT_NO_ANSWER              the tab gave no answer to submit_write
 *   TAB_TIMEOUT / NO_RESPONSE     sendToTab timed out / answered nothing
 *   TAB_UNREACHABLE               sendToTab rejected. ALSO emitted before delivery
 *                                 (tab closed before the message arrived): the code
 *                                 alone cannot tell, so it is uncertain (fail safe)
 *   CONTENT_SCRIPT_ERROR          the content script threw while handling the op
 *   ALREADY_SUBMITTED             the tab had already acted on this command
 * Review4 F-6: NO_RESULT (core/commandProcessor.js normalizeResult: the handler
 *   RAN and returned nothing - a write may have clicked; released builds send
 *   it without outcome_unknown).
 * Pre-click refusals (COMPOSER_NOT_FOUND, TARGET_NOT_ACTIONABLE,
 * SUBMIT_NOT_AVAILABLE, ...) are NOT here: they stay 'failed'.
 * Review4 F-5: TAB_NOT_DELIVERED (new extension builds: the submit message
 * provably never reached the tab - no receiving end / no tab - clicked:false)
 * is deliberately NOT here: it is definite and stays 'failed'
 * (EXTENSION_DEFINITE_NOT_DELIVERED_CODE). Released builds send TAB_UNREACHABLE
 * for that case too, and TAB_UNREACHABLE stays uncertain (it is also a
 * rejection AFTER delivery).
 */
export const EXTENSION_DEFINITE_NOT_DELIVERED_CODE = 'TAB_NOT_DELIVERED';
/**
 * The uncertain codes (see above).
 */
export const EXTENSION_UNCERTAIN_ERROR_CODES: ReadonlySet<string> = new Set([
  'LEASE_LOST_OUTCOME_UNKNOWN',
  'TIMEOUT',
  'HANDLER_EXCEPTION',
  'POST_SUBMIT_EVIDENCE_MISSING',
  'SUBMIT_NO_ANSWER',
  'TAB_TIMEOUT',
  'NO_RESPONSE',
  'TAB_UNREACHABLE',
  'CONTENT_SCRIPT_ERROR',
  'ALREADY_SUBMITTED',
  'NO_RESULT',
]);

/** W1: is an extension-reported outcome uncertain? (flag, or an uncertain error code) */
export function isUncertainExtensionReport(report: { outcome_unknown?: unknown; error_code?: unknown } | null | undefined): boolean {
  if (!report) return false;
  if (report.outcome_unknown === true) return true;
  return EXTENSION_UNCERTAIN_ERROR_CODES.has(String(report.error_code ?? '').trim().toUpperCase());
}

type PersistedRowLike = {
  status?: unknown;
  skip_reason?: unknown;
  execution_result?: unknown;
  dispatch_lease_id?: unknown;
  dispatch_lease_expires_at?: unknown;
};

const isNonEmptyId = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;

/** PL-202: execution_result.platform_id or execution_result.response.platform_id is a non-empty string. */
function hasProviderMessageId(er: Record<string, unknown>): boolean {
  if (isNonEmptyId(er.platform_id)) return true;
  const resp = er.response && typeof er.response === 'object' ? (er.response as Record<string, unknown>) : null;
  return !!resp && isNonEmptyId(resp.platform_id);
}

/** Certainty of a stored community_ai_actions row at `nowMs`. */
export function classifyPersistedCertainty(row: PersistedRowLike | null | undefined, nowMs: number = Date.now()): SendCertainty {
  if (!row) return 'outcome_unknown';
  const status = String(row.status ?? '');
  const skip = String(row.skip_reason ?? '');
  if (status === 'executed') return 'confirmed_sent';
  if (status === 'skipped' && skip === SENT_UNVERIFIED_SKIP_REASON) return 'sent_unconfirmed';
  if (status === 'skipped' && skip === OUTCOME_UNKNOWN_SKIP_REASON) return 'outcome_unknown';
  const er = row.execution_result && typeof row.execution_result === 'object' ? (row.execution_result as Record<string, unknown>) : null;
  if (status === 'failed' && er && er.source === 'lease_reaper' && LEASE_REAPER_UNKNOWN_CODES.has(String(er.error_code ?? ''))) {
    // R2 legacy: the old reaper labelled a claimed, unreported dispatch 'failed'.
    return 'outcome_unknown';
  }
  if (status === 'failed' && er && hasProviderMessageId(er)) {
    // PL-202: a provider message id is the provider's own receipt of a send. A row labelled 'failed' that carries one
    // (a terminal write that failed after the send, an older executor's mislabel) may have reached the recipient:
    // re-sending it is a duplicate DM. Never confirmed_not_sent.
    return 'outcome_unknown';
  }
  if (status === 'failed' && er && er.source === 'extension') {
    // Review3 R3-1: a row written 'failed' before W1 from an uncertain extension report (TIMEOUT /
    // HANDLER_EXCEPTION / LEASE_LOST_OUTCOME_UNKNOWN / outcome_unknown) may have been sent.
    const resp = er.response && typeof er.response === 'object' ? (er.response as Record<string, unknown>) : {};
    if (isUncertainExtensionReport({ outcome_unknown: resp.outcome_unknown, error_code: resp.error_code ?? er.error })) {
      return 'outcome_unknown';
    }
  }
  if (status !== 'executed' && er && er.source === 'operator_resolution' && Array.isArray(er.late_extension_results)) {
    const late = er.late_extension_results as Array<Record<string, unknown>>;
    // Review2 S1-2: the extension reported a send AFTER an operator called the row not-sent.
    if (late.some((r) => r && r.reported_status === 'success')) return 'sent_unconfirmed';
    // Review3 R3-1: ... or reported that it does not know whether it sent: the operator's "not sent" is contradicted.
    if (late.some((r) => r && (r.outcome_unknown === true || isUncertainExtensionReport(r)))) return 'outcome_unknown';
  }
  if (row.dispatch_lease_id != null && status !== 'skipped' && status !== 'failed') {
    const exp = Date.parse(String(row.dispatch_lease_expires_at ?? ''));
    // A lease that is set is never free: live = in flight, expired-unreleased = unknown.
    return Number.isFinite(exp) && exp > nowMs ? 'in_flight' : 'outcome_unknown';
  }
  return 'confirmed_not_sent';
}

/** The single re-send rule: only a provably unsent operation may be re-attempted automatically. */
export function mayAutoResend(certainty: SendCertainty): boolean {
  return certainty === 'confirmed_not_sent';
}
