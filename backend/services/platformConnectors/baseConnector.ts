import type { CommunityAiAction } from '../communityAiActionExecutor';

export type ExecutionResult = {
  success: boolean;
  /** Best-effort platform-native identifier of the created resource
   *  (comment id, reply id, tweet id, upvote id). When absent, the UI falls
   *  back to a confirmation without an id reference. Never invented. */
  platform_id?: string | null;
  /** Raw platform response for audit / debugging. */
  platform_response?: object;
  error?: string;
  /** Review F-1: true when the request may have reached the provider and no
   *  definite refusal came back (transport failure after send, 408/5xx, an
   *  unreadable body, an empty 2xx body). The executor treats it as
   *  OUTCOME_UNKNOWN: never 'failed', never an API->browser fallback. */
  outcome_unknown?: boolean;
  /** HTTP status of the failing provider call, when one was received. */
  http_status?: number | null;
};

export interface PlatformConnector {
  /**
   * ctx.socialAccountId: the social account that OWNS authToken (G (c) N-4: a per-account check, e.g. X DM scope and
   * consent, is made against the account whose token sends, never "any account of the company").
   */
  executeAction: (action: CommunityAiAction, authToken: string, ctx?: { socialAccountId?: string | null }) => Promise<ExecutionResult>;
}

/**
 * Review F-1 (send certainty at the connector layer). A provider call that
 * failed, with what is known about whether it reached the provider:
 *   outcomeUnknown=false  the provider answered with a definite refusal
 *                         (a readable 4xx other than 408, including 429):
 *                         nothing was written; a fallback / retry is safe;
 *   outcomeUnknown=true   the request may have been processed (fetch rejected
 *                         after it was issued, 408, 5xx, the body could not be
 *                         read, a 2xx with an empty body).
 */
export class ProviderCallError extends Error {
  readonly outcomeUnknown: boolean;
  readonly httpStatus: number | null;
  constructor(message: string, outcomeUnknown: boolean, httpStatus: number | null) {
    super(message);
    this.name = 'ProviderCallError';
    this.outcomeUnknown = outcomeUnknown;
    this.httpStatus = httpStatus;
  }
}

/** 408 and every 5xx (incl. 502/504 from a gateway in front of the provider) may have been processed. */
export const isAmbiguousHttpStatus = (status: number): boolean => status === 408 || status >= 500;

/**
 * The ONE provider HTTP helper for platform connectors. Returns the parsed
 * reply of a 2xx (or an `acceptStatuses` code); throws ProviderCallError
 * otherwise, classified as above. `describe` builds the error message from
 * the provider's error body.
 *
 * Review2 S1-1: an empty 2xx is outcome-unknown BY DEFAULT. A caller opts in
 * per call with `emptyBodyOkStatuses` ONLY for an endpoint whose documented
 * success reply has no body (it must cite the provider doc at the call site
 * and read the created id from the documented header via `headers`).
 */
export async function providerRequest(
  url: string,
  init: RequestInit,
  options: {
    describe: (payload: any, status: number) => string;
    acceptStatuses?: number[];
    /** Documented success statuses whose reply body is empty (per-call opt-in; see above). */
    emptyBodyOkStatuses?: number[];
  },
): Promise<{ status: number; data: any; accepted: boolean; headers: { get(name: string): string | null } }> {
  let response: Response;
  try {
    // ssrf-ok: every caller passes a fixed provider API endpoint
    response = await fetch(url, init);
  } catch (error: any) {
    // The request may have been written to the socket before the failure.
    throw new ProviderCallError(`PROVIDER_TRANSPORT_FAILED: ${String(error?.message || error).slice(0, 200)}`, true, null);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error: any) {
    throw new ProviderCallError(`PROVIDER_BODY_UNREADABLE (${response.status}): ${String(error?.message || error).slice(0, 200)}`, true, response.status);
  }
  let payload: any = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = text || null;
  }
  const accepted = options.acceptStatuses?.includes(response.status) ?? false;
  if (!response.ok && !accepted) {
    throw new ProviderCallError(options.describe(payload, response.status), isAmbiguousHttpStatus(response.status), response.status);
  }
  if (response.ok && !text && !(options.emptyBodyOkStatuses?.includes(response.status) ?? false)) {
    // Unless the call opted in (a documented empty success), an empty 2xx
    // proves neither the write nor its absence.
    throw new ProviderCallError(`PROVIDER_EMPTY_2XX_BODY (${response.status})`, true, response.status);
  }
  const headers = {
    get: (name: string): string | null => {
      try {
        const value = (response as { headers?: { get?: (n: string) => string | null } }).headers?.get?.(name);
        return typeof value === 'string' && value.length > 0 ? value : null;
      } catch {
        return null;
      }
    },
  };
  return { status: response.status, data: payload, accepted, headers };
}

/**
 * Map a throw inside a connector's request block to a connector result. A
 * ProviderCallError carries its own classification. Any OTHER throw (a lookup
 * the connector does itself, a malformed reply) cannot prove the write was not
 * issued, so it is outcome-unknown: conservative by design (a userinfo lookup
 * that throws before the write is therefore also held, never re-sent).
 */
export function connectorFailure(error: unknown, fallbackCode: string): ExecutionResult {
  const message = (error as { message?: unknown })?.message;
  const text = typeof message === 'string' && message.length > 0 ? message : fallbackCode;
  if (error instanceof ProviderCallError) {
    return error.outcomeUnknown
      ? { success: false, error: text, outcome_unknown: true, http_status: error.httpStatus }
      : { success: false, error: text, http_status: error.httpStatus };
  }
  return { success: false, error: text, outcome_unknown: true, http_status: null };
}
