/**
 * CSV GA §4 — why AI column mapping did or did not run, as ONE vocabulary shared by the mapping-proposal route
 * (which decides it) and the import wizard (which presents it).
 *
 * Before this, every gateway failure reached the wizard as the same `proposer_unavailable:GatewayProposerError`
 * cause, and the wizard could only say "AI assistance was unavailable for this file". The reason was discarded in
 * gatewayProposer (it re-wraps every billing/provider error as `gateway_unavailable`) and nothing logged it, so a
 * production report of that sentence could not be diagnosed from the product or its logs.
 *
 * Client-safe: no imports, no I/O. The server sends `{ state, reason }`; a client maps the REASON to its own copy
 * (AI_MAPPING_REASON_COPY is the default) and never shows server error text.
 */

export const AI_MAPPING_UNAVAILABLE_REASONS = [
  /** Over the cost bound (columns / prompt size). Refused before billing; nothing charged. */
  'input_too_large',
  /** The tenant's credit balance cannot cover the fixed mapping price. */
  'insufficient_credits',
  /** The tenant has no credit account. */
  'no_credit_account',
  /** An organisation spending control refused the call. */
  'org_control_blocked',
  /** The acting user is not a member of the billed organisation. */
  'not_a_member',
  /** The mapping price could not be resolved (missing / unreadable credit_cost_config row). Retryable. */
  'pricing_unavailable',
  /**
   * The SAME user already received AI suggestions for this exact column set and samples. The billing idempotency
   * key absorbs the repeat (no second charge), but no answer is stored to replay, so AI suggestions are not
   * available for the repeat. Reached by re-checking a mapping or re-uploading the same file.
   */
  'already_requested',
  /**
   * An earlier attempt for this exact column set and samples had its credit hold RELEASED: it failed, or it was cut
   * off (function kill) and the orphan-hold reaper released it. The two are indistinguishable, so the outcome is
   * reported as unknown, never as a definite failure.
   */
  'previous_attempt_failed',
  /** The platform AI request guard rate-limited the call (per org / user / burst). */
  'rate_limited',
  /** The platform cost estimator or AI request guard blocked the request. */
  'blocked_by_policy',
  /** The model provider did not answer in time. */
  'provider_timeout',
  /** The model provider refused the platform's or the tenant's credentials (401/403). */
  'provider_auth',
  /** The model provider rate-limited the call (429). */
  'provider_rate_limited',
  /** The model provider failed (5xx / network). */
  'provider_error',
  /** The model answered, but not in the agreed JSON shape. */
  'malformed_response',
  /** The AI/billing code path could not be loaded (server configuration). */
  'configuration',
  /** None of the above could be established. Never guessed. */
  'unknown',
] as const;

export type AiMappingUnavailableReason = (typeof AI_MAPPING_UNAVAILABLE_REASONS)[number];

export type AiMappingState =
  /** At least one proposal carries a model contribution and the model call did not fail. */
  | 'assisted'
  /** The model was reached and answered, but contributed no usable suggestion. */
  | 'no_suggestions'
  /** AI was attempted and could not contribute. `reason` says why. */
  | 'unavailable'
  /** No AI call was made (nothing to ask). */
  | 'not_requested';

export interface AiMappingStatus {
  state: AiMappingState;
  /** Present exactly when state === 'unavailable'. */
  reason: AiMappingUnavailableReason | null;
  /** True when retrying later may succeed on its own (timeouts, rate limits, pricing lookups). */
  retryable: boolean;
}

export function isAiMappingUnavailableReason(v: unknown): v is AiMappingUnavailableReason {
  return typeof v === 'string' && (AI_MAPPING_UNAVAILABLE_REASONS as readonly string[]).includes(v);
}

const RETRYABLE: ReadonlySet<AiMappingUnavailableReason> = new Set<AiMappingUnavailableReason>([
  'pricing_unavailable', 'rate_limited', 'provider_timeout', 'provider_rate_limited', 'provider_error',
]);

export function isRetryableAiMappingReason(reason: AiMappingUnavailableReason): boolean {
  return RETRYABLE.has(reason);
}

/**
 * Default user-facing copy, one sentence per reason. Every sentence states that the mapping shown was NOT
 * AI-assisted, so no reason can be read as "AI ran".
 */
export const AI_MAPPING_REASON_COPY: Readonly<Record<AiMappingUnavailableReason, string>> = {
  input_too_large: 'This file has too many or too long columns for AI suggestions, so none were requested and no credits were charged.',
  insufficient_credits: 'AI suggestions were not used because your company does not have enough credits. No credits were charged.',
  no_credit_account: 'AI suggestions were not used because your company has no credit account. No credits were charged.',
  org_control_blocked: "AI suggestions were not used because your company's spending controls blocked them. No credits were charged.",
  not_a_member: 'AI suggestions were not used because your account is not a member of this company for billing.',
  pricing_unavailable: 'AI suggestions are temporarily unavailable (pricing could not be checked). No credits were charged; try again shortly.',
  already_requested: 'AI suggestions for this exact file were already provided earlier and are not repeated (no second charge). The suggestions shown come from column names and values.',
  previous_attempt_failed: 'An earlier AI request for this exact file did not finish, or its outcome is unknown, so AI suggestions are not available for it. The suggestions shown come from column names and values.',
  rate_limited: 'AI suggestions are temporarily rate-limited. Try again shortly.',
  blocked_by_policy: 'AI suggestions were blocked by a platform usage policy for this request.',
  provider_timeout: 'The AI service did not respond in time. Try again shortly.',
  provider_auth: 'The AI service rejected our credentials. Omnivyra support has been notified through the server logs.',
  provider_rate_limited: 'The AI service is busy. Try again shortly.',
  provider_error: 'The AI service returned an error. Try again shortly.',
  malformed_response: 'The AI service answered in an unexpected format, so its answer was not used.',
  configuration: 'AI suggestions are not configured on this server.',
  unknown: 'AI assistance was unavailable for this file for an unidentified reason.',
};
