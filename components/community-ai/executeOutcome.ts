/**
 * Review F-5: how the actions inbox presents the answer of
 * POST /api/community-ai/actions/execute. An outcome-unknown answer (the send
 * may already have happened: an API timeout / 5xx after the request, a crash
 * after the send boundary, an earlier claim that expired unreported) is NOT an
 * "Execution failed": the user must not resend and should check the platform.
 * Pure, so it is tested without rendering the hook.
 */
export const OUTCOME_UNKNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  'EXECUTION_OUTCOME_UNKNOWN',
  'DISPATCH_OUTCOME_UNKNOWN',
]);

/**
 * Review2 S1-9: TERMINAL_WRITE_FAILED is answered twice by the execute route:
 *   503 { sent: false, retryable: true }  - a refusal before the send boundary
 *                                           whose write failed: nothing sent;
 *   500 { retryable: false }              - the write failed AFTER the send
 *                                           boundary: the row is quarantined
 *                                           outcome-unknown. Do not resend.
 * Only an explicit retryable:true is a plain (retryable) error.
 */
export const TERMINAL_WRITE_FAILED_CODE = 'TERMINAL_WRITE_FAILED';

export const OUTCOME_UNKNOWN_MESSAGE =
  'Outcome unknown: this action may already have been sent. Do not resend it - check the platform first.';

export type ExecuteOutcomeView =
  | { kind: 'done'; status: string }
  | { kind: 'outcome_unknown'; status: string; message: string }
  | { kind: 'error'; message: string };

export function describeExecuteResponse(httpOk: boolean, data: any): ExecuteOutcomeView {
  const code = typeof data?.error === 'string' ? data.error : '';
  const terminalWriteUnknown = code === TERMINAL_WRITE_FAILED_CODE && data?.retryable !== true;
  if (OUTCOME_UNKNOWN_ERROR_CODES.has(code) || terminalWriteUnknown || data?.outcome_unknown === true) {
    return { kind: 'outcome_unknown', status: String(data?.status || 'sent_unverified'), message: OUTCOME_UNKNOWN_MESSAGE };
  }
  if (!httpOk) return { kind: 'error', message: code || 'Execution failed' };
  return { kind: 'done', status: String(data?.status || 'executed') };
}
