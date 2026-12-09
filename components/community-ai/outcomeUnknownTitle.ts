/**
 * Tooltip for the "Outcome unknown" badge on /community-ai actions (components/CommunityActionsView.tsx).
 * Never prints null / undefined / empty parens: a 'failed' row has no skip_reason (PL-202 makes a failed row with a
 * provider message id outcome_unknown, and a reaper-mislabelled failed row was already flagged).
 */
const TAIL = 'it may have been sent. Check the platform before acting again.';

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function hasProviderMessageId(er: unknown): boolean {
  if (!er || typeof er !== 'object') return false;
  const r = er as Record<string, unknown>;
  if (nonEmpty(r.platform_id)) return true;
  const resp = r.response && typeof r.response === 'object' ? (r.response as Record<string, unknown>) : null;
  return !!resp && nonEmpty(resp.platform_id);
}

export function outcomeUnknownTitle(action: { skip_reason?: string | null; execution_result?: unknown }): string {
  if (nonEmpty(action.skip_reason)) return `Outcome unknown (${action.skip_reason.trim()}): ${TAIL}`;
  if (hasProviderMessageId(action.execution_result)) {
    return `Outcome unknown: the provider returned a message id, so ${TAIL}`;
  }
  return `Outcome unknown: ${TAIL}`;
}
