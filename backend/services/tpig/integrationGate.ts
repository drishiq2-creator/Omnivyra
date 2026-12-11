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
 * Mode 'off' (the default: TPIG_ENFORCEMENT_MODE unset or anything other than exactly 'enforce' / 'observe'; and, since
 * P1a, ANY category not listed in TPIG_ENFORCED_CATEGORIES) makes assertIntegrationAgreement return before any ledger
 * read, so every wrapped entry point behaves exactly as before. (The category comes from the catalogue alone; a
 * request that cannot be placed in a known category takes the GLOBAL mode - G F1, fail closed.) Removing access
 * (disconnect, revoke, delete) and token refresh are deliberately never routed through here.
 */
import {
  assertIntegrationAgreement, type DecideRequest, TpigAgreementRequired, TpigAgreementUnreadable, tpigErrorResponse,
  tpigModeForRequest,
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

/**
 * The Community-AI connector provider key for a stored platform name. One Meta connector covers Facebook, Instagram
 * and WhatsApp (catalogue: community:meta); 'twitter' is X. Unknown platforms resolve to a key the catalogue does not
 * hold, which the central gate answers 'provider_unresolved' (closed).
 */
export function communityProviderKey(platform: unknown): string | null {
  if (typeof platform !== 'string' || !platform.trim()) return null;
  const p = platform.trim().toLowerCase();
  if (p === 'facebook' || p === 'instagram' || p === 'whatsapp' || p === 'meta') return 'community:meta';
  return `community:${p === 'twitter' ? 'x' : p}`;
}

/**
 * Worker adapter for a USE whose company is not yet known at the call site. In mode 'off' it returns before the
 * company is resolved (no extra read of any kind); otherwise the company is resolved server-side and an unresolvable
 * or unreadable company is passed on as null, which the central gate answers 'tenant_unresolved' (closed).
 */
export async function integrationUseDecisionFor(input: {
  providerKey?: string | null;
  entryPoint?: string;
  resolveOrganizationId: () => Promise<string | null | undefined>;
}): Promise<IntegrationUse> {
  // P1a: the mode of THIS request's category - 'off' (mode unset, no categories, or an unlisted category) resolves no
  // company and reads nothing; the catalogue is consulted only when the env could enforce at all.
  if (tpigModeForRequest({
    ...(input.providerKey ? { providerKey: input.providerKey } : {}),
    ...(input.entryPoint ? { entryPoint: input.entryPoint } : {}),
  }) === 'off') return { use: true };
  let organizationId: string | null = null;
  try {
    organizationId = (await input.resolveOrganizationId()) ?? null;
  } catch {
    organizationId = null;
  }
  return integrationUseDecision({
    organizationId,
    ...(input.providerKey !== undefined ? { providerKey: input.providerKey ?? '' } : {}),
    ...(input.entryPoint ? { entryPoint: input.entryPoint } : {}),
  });
}

/** `base` with `params` appended as a query string (keeps an existing query). */
export function appendQuery(base: string, params: Record<string, string>): string {
  return `${base}${base.includes('?') ? '&' : '?'}${new URLSearchParams(params).toString()}`;
}

interface RedirectResponse { redirect(url: string): unknown }

/**
 * Browser-redirect adapter for OAuth CALLBACKS: on refusal the user is sent back to the callback's own error
 * destination (like every other callback failure) with a human message, the machine code
 * (INTEGRATION_AGREEMENT_REQUIRED / INTEGRATION_AGREEMENT_UNREADABLE) and the provider key. Returns true when it
 * redirected. Any non-TPIG error is rethrown untouched.
 */
export async function redirectIfNoIntegrationAgreement(
  res: RedirectResponse,
  toUrl: (params: Record<string, string>) => string,
  ...reqs: DecideRequest[]
): Promise<boolean> {
  try {
    await assertIntegrationAgreements(reqs);
    return false;
  } catch (e) {
    if (!redirectTpigRefusal(res, toUrl, e)) throw e;
    return true;
  }
}

/**
 * The callback redirect for a central-gate refusal `e` (the one answer redirectIfNoIntegrationAgreement gives): the
 * human message, the machine code, the provider key (+ state / missing_scopes). Returns false, writing nothing, when
 * `e` is not a TPIG refusal - the caller handles it as before. Also used where a persistence backstop throws the
 * refusal after the callback gate passed (TH-01, Threads), so the user sees the same answer.
 */
export function redirectTpigRefusal(
  res: RedirectResponse,
  toUrl: (params: Record<string, string>) => string,
  e: unknown,
): boolean {
  const answer = tpigErrorResponse(e);
  if (!answer) return false;
  const code = String(answer.body.error);
  const provider = String(answer.body.provider ?? '');
  const message = code === 'INTEGRATION_AGREEMENT_UNREADABLE'
    ? 'The integration agreement could not be verified - please try again'
    : 'Your company must accept the integration agreement for this provider before connecting it';
  const extra: Record<string, string> = {};
  if (answer.body.state) extra.state = String(answer.body.state);
  if (Array.isArray(answer.body.missingScopes)) extra.missing_scopes = (answer.body.missingScopes as string[]).join(' ');
  res.redirect(toUrl({ error: message, code, provider, ...extra }));
  return true;
}
