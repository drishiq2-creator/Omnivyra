/**
 * PROVIDER AUTHENTICATION EVIDENCE at the execution boundary (Agent A, Round 4, 2026-11-29; owner rule):
 *
 *   A request may exist while it waits for provider authentication, and an engine may be ASSIGNED and may CLAIM the
 *   run's lease. But NO engine may start a provider operation (reserve / open the first page) unless it holds POSITIVE
 *   evidence of BOTH provider authentication AND the bound provider-account identity, obtained for THIS operation.
 *   A heartbeat is never that evidence; a /bind attestation, a stored binding, an earlier page, or an availability read
 *   (sessionAvailability.ts providerAuth, which stays REPORTED) is never that evidence either.
 *   A session is never used for a different provider account.
 *
 * This module holds the two PURE evaluators (no I/O, never throw). The callers apply them before the first provider
 * operation, and on any refusal stop the run RESUMABLY with nothing reserved and nothing attempted:
 *   auth_expired / logged_out   (customer action: sign_in_linkedin - "Sign in to LinkedIn in Chrome, then press Resume")
 * A positive identity for ANOTHER account keeps the existing terminal refusal of each engine's loop
 * (refused / member_mismatch) only where that loop already decides it; see the callers.
 *
 *   extension   apiHandlers/salesNav/extensionRoutes.ts nextHandler (lease-managed run, before decideNextPage reserves)
 *   Playwright  workerDispatch/salesNavDispatchLoop.ts prepare (after the claim, before the first reservation)
 *
 * Contract: docs/automation-control-plane/contracts/SESSION-AVAILABILITY.md section 10,
 * docs/automation-control-plane/EXTENSION-LEASE-PROTOCOL.md section 12, CONTROL-PLANE-CONTRACT.md section 8.
 */
import { canonicalMemberId } from '../salesNav/contract';

/** The extension's tab observation must be at most this old when /next is sent (client-measured, monotonic). */
export const PROVIDER_ATTESTATION_MAX_AGE_MS = 60_000;

/**
 * FAIL-SAFE env read (Round 4 follow-up, Control Tower): the `attestation` object is MANDATORY on a lease-managed
 * reservation UNLESS the switch is exactly 'false'. Unset, '', 'true', 'FALSE', '0', any other value, or a read that
 * throws -> required. 'false' is the ROLLBACK only (an attestedMemberId present in THIS request, matching, is then
 * accepted without the object; a sent object is still validated) - EXTENSION-LEASE-PROTOCOL.md section 12.3.
 */
export const SALESNAV_EXTENSION_ATTESTATION_REQUIRED_ENV = 'SALESNAV_EXTENSION_ATTESTATION_REQUIRED';
export function extensionAttestationRequired(env: Record<string, string | undefined> = process.env): boolean {
  try { return env[SALESNAV_EXTENSION_ATTESTATION_REQUIRED_ENV] !== 'false'; } catch { return true; }
}

export type ProviderEvidenceRefusal =
  /** nothing in this request says which LinkedIn member is signed in (a heartbeat or a binding does not count) */
  | 'provider_identity_absent'
  /** the attestation is present but is not a valid observation (shape, source, age) */
  | 'provider_attestation_malformed'
  /** the observation is older than PROVIDER_ATTESTATION_MAX_AGE_MS */
  | 'provider_attestation_stale'
  /** the attestation object is required and was not sent */
  | 'provider_attestation_absent'
  /** a positively observed member that is NOT the run's bound member */
  | 'provider_account_mismatch';

export type ProviderEvidenceVerdict =
  | { readonly ok: true; readonly memberId: string }
  | { readonly ok: false; readonly reason: ProviderEvidenceRefusal };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const ATTESTATION_KEYS = new Set(['source', 'observedAgeMs']);

/**
 * The extension's evidence on /next for a lease-managed run, before a page is reserved:
 *   attestedMemberId   the LinkedIn member the extension read from an open, signed-in LinkedIn tab for THIS request
 *                      (the existing field; required, must canonicalise, must equal the run's bound member);
 *   attestation        { source: 'linkedin_tab', observedAgeMs: 0..60000 } - how and how recently it was read.
 *                      Validated whenever sent; mandatory when `required` (SALESNAV_EXTENSION_ATTESTATION_REQUIRED).
 * Mismatch is reported as provider_account_mismatch; the caller decides what that does (extensionRoutes leaves it to
 * the loop's existing refused/member_mismatch close, so nothing is reserved either way).
 */
export function evaluateExtensionProviderEvidence(
  input: { attestedMemberId: unknown; attestation: unknown }, boundMemberId: string, opts: { required: boolean },
): ProviderEvidenceVerdict {
  const attested = canonicalMemberId(input.attestedMemberId);
  if (!attested) return { ok: false, reason: 'provider_identity_absent' };
  const bound = canonicalMemberId(boundMemberId);
  if (!bound || attested !== bound) return { ok: false, reason: 'provider_account_mismatch' };
  const a = input.attestation;
  if (a === undefined || a === null) {
    return opts.required ? { ok: false, reason: 'provider_attestation_absent' } : { ok: true, memberId: attested };
  }
  if (!isPlainObject(a) || Object.keys(a).some((k) => !ATTESTATION_KEYS.has(k))) return { ok: false, reason: 'provider_attestation_malformed' };
  if (a.source !== 'linkedin_tab') return { ok: false, reason: 'provider_attestation_malformed' };
  const age = a.observedAgeMs;
  if (typeof age !== 'number' || !Number.isSafeInteger(age) || age < 0) return { ok: false, reason: 'provider_attestation_malformed' };
  if (age > PROVIDER_ATTESTATION_MAX_AGE_MS) return { ok: false, reason: 'provider_attestation_stale' };
  return { ok: true, memberId: attested };
}

/**
 * The Playwright engine's evidence, after the claim and before the first reservation: the member Agent E's identity
 * probe OBSERVED on the neutral Sales Navigator page (server bytes; the DOM can only refuse) for this drive's restored
 * session. openSalesNavReaderSession answers ok ONLY on an identity 'match' there (pinned by
 * authEligibilityPlaywrightIdentity.test.ts), and the port hands that member over as ReaderSession.observedMemberId.
 * Anything else - no observed member, an unparseable one, another account - is not evidence.
 */
export function evaluatePlaywrightProviderEvidence(observedMemberId: unknown, boundMemberId: string): ProviderEvidenceVerdict {
  const observed = canonicalMemberId(observedMemberId);
  if (!observed) return { ok: false, reason: 'provider_identity_absent' };
  const bound = canonicalMemberId(boundMemberId);
  if (!bound || observed !== bound) return { ok: false, reason: 'provider_account_mismatch' };
  return { ok: true, memberId: observed };
}
