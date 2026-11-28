/**
 * TPIG onboarding guard (Phase B, Workstream H - PREPARATION ONLY).
 *
 * Tells a page / API whether the company must still complete the general TPIG acknowledgement step. It is NOT wired
 * into any page or navigation in this phase; onboardingJourneyService uses it for the 'integration_governance' stage
 * only when TPIG_ONBOARDING_ENABLED === 'true'.
 *
 *   - flag off (anything but the exact string 'true'): { enabled: false, mustComplete: false } - today's behaviour;
 *     nothing is read.
 *   - flag on, D-1 platform selection unresolved (null): mustComplete, configurationPending - the step can never be
 *     completed against an invented platform list.
 *   - flag on, otherwise: the central decision (decideGeneralAcknowledgement). Only an allowed decision completes the
 *     step; unreadable / tenant unresolved fail closed (mustComplete).
 *
 * A declaration never authorises a provider: completing this step says nothing about any provider agreement, OAuth
 * permission or activation switch.
 */
import { type AgreementCatalogue, getAgreementCatalogue } from './agreementCatalogue';
import { decideGeneralAcknowledgement, type GovernanceDeps, type TpigState } from './governanceService';

export function tpigOnboardingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  try {
    return env.TPIG_ONBOARDING_ENABLED === 'true';
  } catch {
    return false;
  }
}

export interface TpigOnboardingRequirement {
  enabled: boolean;
  mustComplete: boolean;
  configurationPending: boolean;
  state: TpigState | null;
}

export interface TpigOnboardingDeps {
  env?: Record<string, string | undefined>;
  catalogue?: AgreementCatalogue;
  decide?: (organizationId: unknown, deps?: GovernanceDeps) => ReturnType<typeof decideGeneralAcknowledgement>;
  governance?: GovernanceDeps;
}

export async function tpigOnboardingRequirement(organizationId: unknown, deps: TpigOnboardingDeps = {}): Promise<TpigOnboardingRequirement> {
  if (!tpigOnboardingEnabled(deps.env)) return { enabled: false, mustComplete: false, configurationPending: false, state: null };
  let c: AgreementCatalogue;
  try {
    c = deps.catalogue ?? getAgreementCatalogue();
  } catch {
    return { enabled: true, mustComplete: true, configurationPending: false, state: 'agreement_unavailable' };
  }
  if (!c.onboardingPlatforms.selection) {
    return { enabled: true, mustComplete: true, configurationPending: true, state: null };
  }
  try {
    const d = await (deps.decide ?? decideGeneralAcknowledgement)(organizationId, { catalogue: c, ...(deps.governance ?? {}) });
    return { enabled: true, mustComplete: d.allowed !== true, configurationPending: false, state: d.state };
  } catch {
    return { enabled: true, mustComplete: true, configurationPending: false, state: 'unreadable' };
  }
}
