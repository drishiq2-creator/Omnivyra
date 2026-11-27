/**
 * TPIG Phase B, Workstream C: the entry-point adapters over THE central gate
 * (governanceService.assertIntegrationAgreement).
 *
 * NO RULE LIVES HERE. Every function forwards to assertIntegrationAgreement unchanged and only translates its
 * outcome into the caller's shape:
 *   - a route writes the central answer (tpigErrorResponse: 403 INTEGRATION_AGREEMENT_REQUIRED /
 *     503 INTEGRATION_AGREEMENT_UNREADABLE);
 *   - a worker gets a recorded skip reason instead of a throw (USE of an account stops; nothing is deleted).
 *
 * Mode 'off' (the default: TPIG_ENFORCEMENT_MODE unset or anything other than exactly 'enforce' / 'observe') makes
 * assertIntegrationAgreement return before any catalogue or ledger read, so every wrapped entry point behaves exactly
 * as before. Removing access (disconnect, revoke, delete) and token refresh are deliberately never routed through here.
 */
import {
  assertIntegrationAgreement, type DecideRequest, TpigAgreementRequired, TpigAgreementUnreadable, tpigErrorResponse,
} from './governanceService';

/**
 * The catalogue provider key for a stored social platform name (social_accounts.platform / scheduled_posts.platform).
 * 'twitter' is the legacy spelling of X. Anything without a catalogue entry resolves to no provider, which the central
 * gate answers 'provider_unresolved' (closed) - never a guess.
 */
export function socialProviderKey(platform: unknown): string | null {
  if (typeof platform !== 'string' || !platform.trim()) return null;
  const p = platform.trim().toLowerCase();
  return `social:${p === 'twitter' ? 'x' : p}`;
}

/** Every request must pass (in order); the first refusal is thrown as the central gate threw it. */
export async function assertIntegrationAgreements(reqs: readonly DecideRequest[]): Promise<void> {
  for (const r of reqs) await assertIntegrationAgreement(r);
}

interface JsonResponse { status(code: number): { json(body: unknown): unknown } }

/**
 * Route adapter. Returns true when the gate refused and the central TPIG answer has been written (the caller returns
 * at once: nothing persisted, provider not called). Any non-TPIG error is rethrown untouched.
 */
export async function refuseIfNoIntegrationAgreement(res: JsonResponse, ...reqs: DecideRequest[]): Promise<boolean> {
  try {
    await assertIntegrationAgreements(reqs);
    return false;
  } catch (e) {
    const answer = tpigErrorResponse(e);
    if (!answer) throw e;
    res.status(answer.status).json(answer.body);
    return true;
  }
}

export type IntegrationUse = { use: true } | { use: false; reason: string; code: 'TPIG_AGREEMENT_REQUIRED' | 'TPIG_AGREEMENT_UNREADABLE' };

/**
 * Worker adapter (background USE of an established integration). Never throws for a TPIG refusal: the caller skips
 * the use and records `reason`. Data is never deleted and access is never revoked from here.
 */
export async function integrationUseDecision(req: DecideRequest): Promise<IntegrationUse> {
  try {
    await assertIntegrationAgreement(req);
    return { use: true };
  } catch (e) {
    if (e instanceof TpigAgreementUnreadable) {
      return { use: false, code: 'TPIG_AGREEMENT_UNREADABLE', reason: `TPIG_AGREEMENT_UNREADABLE:${e.decision.providerKey ?? 'unresolved'}` };
    }
    if (e instanceof TpigAgreementRequired) {
      return { use: false, code: 'TPIG_AGREEMENT_REQUIRED', reason: `TPIG_AGREEMENT_REQUIRED:${e.decision.providerKey ?? 'unresolved'}:${e.decision.state}` };
    }
    throw e;
  }
}
