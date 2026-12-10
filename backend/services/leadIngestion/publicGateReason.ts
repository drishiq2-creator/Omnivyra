/**
 * CSV GA G1 item (5) - a gate reason as it may appear in a RESPONSE BODY.
 *
 * The gates keep their full internal reason (gate tests pin it, and it is what an operator needs), but an
 * evaluation failure carries the thrown message after its code - e.g.
 * `flag_evaluation_failed:feature_flag_read_failed:<raw PostgREST / database text>`. That text must never reach a
 * client: it can name tables, columns, constraints or hosts. So every response boundary passes the reason through
 * here: the stable code is kept (`flag_evaluation_failed`, `ingestion:flag_evaluation_failed`,
 * `route_gate:evaluation_failed`, ...) and everything after it is dropped from the body and written to the SERVER
 * LOG instead (logger.warn 'lead_ingestion_gate_detail_withheld', with the full reason).
 *
 * Reasons without an evaluation failure are returned unchanged: they are stable machine strings built from enums
 * and flag decisions (tenant_restricted:flag_disabled, not_entitled:plan_excluded:growth,
 * entitlement_unavailable:overrides_unreadable, ...), and existing clients and tests read them.
 */
import { logger } from '../logger';

/** The code is everything up to and including the FIRST `(flag_)evaluation_failed`; anything after it is detail. */
const DETAIL_BEARING = /^(.*?(?:^|:)(?:flag_)?evaluation_failed)(:[\s\S]*)?$/;

export function toPublicGateReason(reason: string, context: Record<string, unknown> = {}): string {
  const text = typeof reason === 'string' ? reason : String(reason);
  const m = DETAIL_BEARING.exec(text);
  if (!m) return text;
  if (m[2]) logger.warn('lead_ingestion_gate_detail_withheld', { ...context, reason: text, public_reason: m[1] });
  return m[1];
}
