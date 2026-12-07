/**
 * CSV GA §4 — observes the ONE approved AI mapping call and reports, honestly and specifically, whether AI
 * assisted a mapping proposal and, when it did not, why.
 *
 * ─── WHY THIS EXISTS ──────────────────────────────────────────────────────
 * The owner saw "AI assistance was unavailable for this file, so nothing here was AI-assisted" in production and
 * nobody could say why. Three facts made that undiagnosable:
 *   1. gatewayProposer wraps EVERY billing/provider failure in one `GatewayProposerError('gateway_unavailable')`,
 *      keeping only the message;
 *   2. mappingEngine records only `proposer_unavailable:<error.name>`, so the wizard sees the same cause for an
 *      empty credit balance, a provider timeout, a billing replay and a missing configuration;
 *   3. nothing on that path logs the failure.
 *
 * ─── WHAT IT CHANGES, AND WHAT IT DOES NOT ────────────────────────────────
 * It changes nothing about WHEN or HOW the model is called, what is charged, or how the engine scores. It is the
 * same `createGatewayMappingProposer` with the same context; the only difference is that the billed-completion
 * function it already accepts as a dependency (`GatewayProposerDeps.runCompletion`) is supplied here, wrapped so the
 * ORIGINAL error can be classified before gatewayProposer re-wraps it. The real helper is resolved exactly as
 * gatewayProposer resolves it (a dynamic import at call time), so the billing graph is still not loaded by merely
 * importing this module. No billing or credit behaviour changes (owner PRICING HOLD).
 *
 * Classification keys on TYPED signals (error name, refusal code, HTTP status, error code) and on two stable
 * message prefixes written by runBilledAiCompletion / aiGateway. It never shows error text to a tenant: the client
 * gets a reason CODE from shared/leadMapping/aiMappingStatus.ts.
 */
import type { runBilledAiCompletion } from '../billing/runBilledAiCompletion';
import { createGatewayMappingProposer, type GatewayProposerContext } from './gatewayProposer';
import type { DegradedField, FieldMappingProposal, MappingProposer } from './mappingTypes';
import {
  isRetryableAiMappingReason,
  type AiMappingStatus,
  type AiMappingUnavailableReason,
} from '../../../shared/leadMapping/aiMappingStatus';

type BilledCompletion = typeof runBilledAiCompletion;

interface ErrorLike {
  name?: unknown;
  code?: unknown;
  kind?: unknown;
  status?: unknown;
  statusCode?: unknown;
  httpStatus?: unknown;
  message?: unknown;
  response?: { status?: unknown } | null;
  cause?: unknown;
}

const asErr = (e: unknown): ErrorLike => (e && typeof e === 'object' ? (e as ErrorLike) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** BillingRefusalError.code (shared/billing/billingRefusalCodes.ts) -> reason. */
const BILLING_REFUSAL_REASON: Readonly<Record<string, AiMappingUnavailableReason>> = {
  INSUFFICIENT_CREDITS: 'insufficient_credits',
  NO_CREDIT_ACCOUNT: 'no_credit_account',
  ORG_SCOPE_VIOLATION: 'not_a_member',
  ORG_CONTROL_BLOCKED: 'org_control_blocked',
  BILLING_REFUSED: 'blocked_by_policy',
  PRICING_UNAVAILABLE: 'pricing_unavailable',
};

/** runBilledAiCompletion: `[runBilledAiCompletion] orchestrator did not execute: status=<status>`. */
const ORCHESTRATOR_STATUS = /^\[runBilledAiCompletion\] orchestrator did not execute: status=([a-z_]+)/;

const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * Classifies ONE failure of the AI mapping call. Pure. Order matters: the most specific typed signal wins, and
 * anything not positively identified is `unknown` — never a guess.
 */
export function classifyAiMappingFailure(error: unknown): AiMappingUnavailableReason {
  const e = asErr(error);
  const name = str(e.name);
  const code = str(e.code);
  const kind = str(e.kind);
  const message = str(e.message);

  // gatewayProposer's own refusals (it sets `kind`).
  if (name === 'MappingInputTooLargeError' || kind === 'input_too_large') return 'input_too_large';
  if (kind === 'malformed_response') return 'malformed_response';

  // Billing refused before the executor ran (runBilledAiCompletion.BillingRefusalError, matched by name so the
  // billing graph is never imported here).
  if (name === 'BillingRefusalError' && BILLING_REFUSAL_REASON[code]) return BILLING_REFUSAL_REASON[code];
  if (name === 'PricingMissingError') return 'pricing_unavailable';

  // The orchestrator answered with a non-executed, non-refusal status. `already_confirmed` / `already_released`
  // are the billing idempotency key absorbing a repeat of the SAME (user, column set, samples) request.
  const orchestrator = ORCHESTRATOR_STATUS.exec(message);
  if (orchestrator) {
    if (orchestrator[1] === 'already_confirmed') return 'already_requested';
    if (orchestrator[1] === 'already_released') return 'previous_attempt_failed';
    return 'unknown';
  }

  // The platform AI request guard (backend/services/ai/aiRequestGuard.ts) and the cost estimator.
  if (name === 'AiGuardError') return num(e.status) === 429 ? 'rate_limited' : 'blocked_by_policy';
  if (code === 'COST_BLOCKED') return 'blocked_by_policy';

  // Wiring / configuration: the billing guard enforced without a handle, or no transport for the provider.
  if (message.startsWith('[aiGateway] BILLING_REQUIRED')) return 'configuration';
  if (name === 'GatewayUnsupportedProviderError' || name === 'GatewayTransportNotImplementedError') return 'configuration';

  // Provider answers, by HTTP status first.
  const status = num(e.status) ?? num(e.statusCode) ?? num(e.response?.status ?? null);
  if (status === 401 || status === 403) return 'provider_auth';
  if (status === 429) return 'provider_rate_limited';
  if (status === 408 || status === 504) return 'provider_timeout';
  if (status !== null && status >= 500) return 'provider_error';

  if (code === 'ETIMEDOUT' || /timed out|timeout/i.test(message)) return 'provider_timeout';
  if (NETWORK_CODES.has(code) || /fetch failed|network/i.test(message)) return 'provider_error';

  return 'unknown';
}

/** What the observer saw. Exported for tests. */
export interface ObservedAiCall {
  /** The proposer was called (the engine asked the model a question). */
  invoked: boolean;
  /** The proposer returned without throwing. */
  succeeded: boolean;
  /** Set when the proposer threw. */
  reason: AiMappingUnavailableReason | null;
}

export interface ObservedMappingProposer {
  proposer: MappingProposer;
  observed: () => ObservedAiCall;
}

export interface ObservedProposerDeps {
  /** Test seam: replaces the dynamic import of the real billed-completion helper. */
  loadBilledCompletion?: () => Promise<BilledCompletion>;
  /** Test seam for the structured log line. */
  log?: (line: string, payload: Record<string, unknown>) => void;
}

const defaultLoad = async (): Promise<BilledCompletion> =>
  (await import('../billing/runBilledAiCompletion')).runBilledAiCompletion;

const defaultLog = (line: string, payload: Record<string, unknown>) => {
  // One line, JSON payload: greppable in Vercel logs as `ai_mapping_unavailable`.
  console.warn(line, JSON.stringify(payload));
};

/** A load failure of the billing/AI graph (e.g. `@/config` refusing to start without its environment). */
class AiMappingConfigurationError extends Error {
  constructor(readonly original: unknown) {
    super('AI mapping billing helper could not be loaded');
    this.name = 'AiMappingConfigurationError';
  }
}

/**
 * The approved gateway proposer, observed. Same context, same billed call, same failure behaviour (it still throws,
 * so the engine still degrades to deterministic mapping exactly as before).
 */
export function createObservedMappingProposer(
  ctx: GatewayProposerContext,
  deps: ObservedProposerDeps = {},
): ObservedMappingProposer {
  const load = deps.loadBilledCompletion ?? defaultLoad;
  const log = deps.log ?? defaultLog;
  const state: ObservedAiCall = { invoked: false, succeeded: false, reason: null };
  // The classification of the ORIGINAL error, before gatewayProposer re-wraps it.
  let rawReason: AiMappingUnavailableReason | null = null;
  let rawError: unknown = null;

  const runCompletion = (async (args: Parameters<BilledCompletion>[0]) => {
    let run: BilledCompletion;
    try {
      run = await load();
    } catch (loadError) {
      rawReason = 'configuration';
      rawError = loadError;
      throw new AiMappingConfigurationError(loadError);
    }
    try {
      return await run(args);
    } catch (error) {
      rawReason = classifyAiMappingFailure(error);
      rawError = error;
      throw error;
    }
  }) as BilledCompletion;

  const inner = createGatewayMappingProposer(ctx, { runCompletion });

  const proposer: MappingProposer = async (request) => {
    state.invoked = true;
    try {
      const out = await inner(request);
      state.succeeded = true;
      return out;
    } catch (error) {
      // gatewayProposer's own refusals (too large, malformed) are classified from ITS error; a billing/provider
      // failure from the original one captured above.
      const own = classifyAiMappingFailure(error);
      state.reason = own === 'input_too_large' || own === 'malformed_response' ? own : (rawReason ?? own);
      const source = asErr(rawError ?? error);
      log('[lead-mapping] ai_mapping_unavailable', {
        reason: state.reason,
        errorName: str(source.name) || null,
        errorCode: str(source.code) || null,
        httpStatus: num(source.status) ?? num(source.httpStatus) ?? num(source.statusCode) ?? null,
        organizationId: ctx.tenantId,
        source: ctx.sourceType,
        schemaFingerprint: ctx.schemaFingerprint,
        columns: request.headers.length,
        // Error TEXT only where no typed signal identified the cause, bounded. Never a sample or a heading.
        ...(state.reason === 'unknown' || state.reason === 'configuration'
          ? { detail: str(asErr(rawError instanceof AiMappingConfigurationError ? rawError.original : rawError ?? error).message).slice(0, 200) }
          : {}),
      });
      throw error;
    }
  };

  return { proposer, observed: () => ({ ...state }) };
}

const isWholeCallDegrade = (d: DegradedField) => d.sourceField === '*' || d.cause.startsWith('proposer_unavailable');

/**
 * The ONE authority for "was this proposal AI-assisted, and if not, why". `aiAssisted` on the response is derived
 * from it, so the two can never disagree.
 */
export function deriveAiMappingStatus(args: {
  observed: ObservedAiCall | null;
  degraded: readonly DegradedField[];
  proposals: readonly Pick<FieldMappingProposal, 'model'>[];
}): AiMappingStatus {
  const unavailable = (reason: AiMappingUnavailableReason): AiMappingStatus =>
    ({ state: 'unavailable', reason, retryable: isRetryableAiMappingReason(reason) });

  if (args.observed?.reason) return unavailable(args.observed.reason);
  const whole = args.degraded.find(isWholeCallDegrade);
  if (whole) {
    // The engine recorded a whole-call failure the observer did not see (a different proposer). Only the error
    // NAME is in the cause; anything but the size refusal is honestly unknown.
    return unavailable(whole.cause === 'proposer_unavailable:MappingInputTooLargeError' ? 'input_too_large' : 'unknown');
  }
  const contributed = args.proposals.some((p) => p.model !== null && p.model !== undefined);
  if (contributed) return { state: 'assisted', reason: null, retryable: false };
  if (args.observed?.succeeded) return { state: 'no_suggestions', reason: null, retryable: false };
  return { state: 'not_requested', reason: null, retryable: false };
}
