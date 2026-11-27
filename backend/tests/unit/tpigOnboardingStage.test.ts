/**
 * TPIG Phase B Workstream H (preparation): the 'integration_governance' onboarding stage and the onboarding guard.
 *
 *   - flag OFF (unset or anything but 'true'): the journey is byte-identical to today (stage ids, statuses, current
 *     step, platformReady, readiness) - pinned against the pre-TPIG baseline and against the flag-on control.
 *   - flag ON: a mandatory, non-skippable stage decided ONLY by decideGeneralAcknowledgement; while the D-1 platform
 *     selection is null it is never complete (configuration pending), even if a decision would allow it.
 */
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: jest.fn() } }));
jest.mock('../../services/activationReadinessService', () => ({ buildActivationReadiness: jest.fn() }));

import { supabase } from '../../db/supabaseClient';
import { buildActivationReadiness } from '../../services/activationReadinessService';
import {
  activeJourneyStages, applyJourneyStageAction, buildOnboardingJourney, JOURNEY_STAGES, TPIG_JOURNEY_STAGE,
} from '../../services/onboardingJourneyService';
import { tpigOnboardingRequirement } from '../../services/tpig/onboardingGuard';
import { loadAgreementCatalogue } from '../../services/tpig/agreementCatalogue';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG = '11111111-1111-4111-8111-111111111111';
const mockFrom = (supabase as unknown as { from: jest.Mock }).from;
const mockActivation = buildActivationReadiness as jest.MockedFunction<typeof buildActivationReadiness>;

function makeChain(data: unknown) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'order', 'limit', 'not', 'upsert', 'update', 'insert']) chain[m] = jest.fn(() => chain);
  chain.maybeSingle = jest.fn(async () => ({ data, error: null }));
  chain.then = (resolve: (v: unknown) => unknown) => resolve({ data, error: null });
  return chain;
}
function stub(tables: Record<string, unknown>) {
  mockFrom.mockImplementation((table: string) => makeChain(tables[table] ?? null));
}
const READY_WORLD = {
  users: { id: 'u1', name: 'Jo', is_email_verified: true, active_company_id: ORG },
  company_setup_progress: {
    journey_state: {
      company_review: { status: 'skipped', at: 't', by: 'u1' },
      social_accounts: { status: 'skipped', at: 't', by: 'u1' },
      website_cms: { status: 'skipped', at: 't', by: 'u1' },
      google_analytics: { status: 'skipped', at: 't', by: 'u1' },
      google_search_console: { status: 'skipped', at: 't', by: 'u1' },
      // A forged override for the TPIG stage must never lift it.
      integration_governance: { status: 'completed', at: 't', by: 'u1' },
    },
  },
  social_accounts: [],
  analytics_integrations: [],
};

beforeEach(() => {
  mockActivation.mockResolvedValue({ companyId: ORG, generatedAt: 'now', activated: false, checks: [] } as never);
  stub(READY_WORLD);
});

const shape = (j: Awaited<ReturnType<typeof buildOnboardingJourney>>) => ({
  ids: j.stages.map((s) => s.id),
  statuses: j.stages.map((s) => s.status),
  currentStep: j.currentStep,
  platformReady: j.platformReady,
  readiness: { ...j.readiness },
  stageKeys: j.stages.map((s) => Object.keys(s).sort().join(',')),
});

// The pre-TPIG journey for READY_WORLD (fixed literal, so a change to the flag-off path cannot hide).
const BASELINE = {
  ids: ['email_verified', 'profile', 'company', 'company_review', 'social_accounts', 'website_cms', 'google_analytics', 'google_search_console'],
  statuses: ['completed', 'completed', 'completed', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped'],
  currentStep: 'platform_ready',
  platformReady: true,
};

describe('flag OFF: journey unchanged', () => {
  it.each([[undefined], [''], ['TRUE'], ['1'], ['false'], [' true']])('TPIG_ONBOARDING_ENABLED=%p -> same stages/statuses/platformReady as today', async (v) => {
    const env = v === undefined ? {} : { TPIG_ONBOARDING_ENABLED: v };
    expect(activeJourneyStages(env)).toBe(JOURNEY_STAGES);
    const j = await buildOnboardingJourney('u1', { tpig: { env, requirement: async () => { throw new Error('must not be read'); } } });
    expect(shape(j)).toMatchObject(BASELINE);
    expect(j.stages.some((s) => 'governance' in s)).toBe(false);
  });

  it('the one-argument call (every production caller) reads process.env and is identical to the explicit off call', async () => {
    const saved = process.env.TPIG_ONBOARDING_ENABLED;
    delete process.env.TPIG_ONBOARDING_ENABLED;
    try {
      const a = shape(await buildOnboardingJourney('u1'));
      const b = shape(await buildOnboardingJourney('u1', { tpig: { env: {} } }));
      expect(a).toEqual(b);
      expect(a).toMatchObject(BASELINE);
      expect(a.readiness).toEqual({
        platformReady: true, reason: 'All required steps are complete and every optional step is resolved.',
        blockingItems: [], remainingItems: [], completionPercentage: 100, estimatedRemainingSteps: 0,
        estimatedRemainingMinutes: 0, estimatedRemainingTime: 'none', recommendations: [],
      });
      expect(new Set(a.stageKeys).size).toBe(1);
      expect(a.stageKeys[0]).toBe('dependencies,dependsOn,detail,dismissible,estimatedMinutes,guidance,href,id,mandatory,overriddenAt,providers,skippable,status,title,why');
    } finally {
      if (saved !== undefined) process.env.TPIG_ONBOARDING_ENABLED = saved;
    }
  });

  it('control: flag ON changes the journey (the off assertions can fail)', async () => {
    const j = await buildOnboardingJourney('u1', { tpig: { env: { TPIG_ONBOARDING_ENABLED: 'true' } } });
    expect(shape(j)).not.toMatchObject(BASELINE);
  });

  it('flag off: the TPIG stage is not actionable (unknown stage, exactly as before)', async () => {
    const r = await applyJourneyStageAction({ companyId: ORG, userId: 'u1', stage: 'integration_governance', action: 'skip' });
    expect(r).toMatchObject({ ok: false, code: 'UNKNOWN_STAGE' });
  });
});

describe('flag ON: integration_governance stage', () => {
  const ON = { TPIG_ONBOARDING_ENABLED: 'true' };
  const approvedGeneral = { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g1', status: 'approved',
    publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'General test', sections: [{ heading: 'S', body: 'Synthetic.' }], scopes: [] };
  const catWith = (selection: string[] | null) => loadAgreementCatalogue(
    { ...(catalogueJson as Record<string, unknown>), onboardingPlatforms: { ...(catalogueJson as any).onboardingPlatforms, selection } } as never,
    [approvedGeneral] as never,
  );
  const allowedDecision = async () => ({ allowed: true, state: 'current' } as never);
  const requiredDecision = async () => ({ allowed: false, state: 'required' } as never);

  it('stage definition: mandatory, not skippable, not dismissible, after company', () => {
    expect(TPIG_JOURNEY_STAGE).toMatchObject({ id: 'integration_governance', mandatory: true, skippable: false, dismissible: false, dependsOn: ['company'] });
    const ids = activeJourneyStages(ON).map((s) => s.id);
    expect(ids.indexOf('integration_governance')).toBe(ids.indexOf('company') + 1);
  });

  it('selection null: NEVER complete, configuration pending - even when the decision would allow it and an override says completed', async () => {
    const requirement = (org: string) => tpigOnboardingRequirement(org, { env: ON, catalogue: catWith(null), decide: allowedDecision });
    const j = await buildOnboardingJourney('u1', { tpig: { env: ON, requirement } });
    const s = j.stages.find((x) => x.id === 'integration_governance')!;
    expect(s.status).toBe('pending');
    expect(s.governance).toEqual({ state: null, configurationPending: true });
    expect(s.detail).toMatch(/Configuration pending/);
    expect(j.platformReady).toBe(false);
    expect(j.readiness.blockingItems.map((b) => b.id)).toEqual(['integration_governance']);
  });

  it('control: with a selection and an allowed decision the stage completes and platformReady returns', async () => {
    const requirement = (org: string) => tpigOnboardingRequirement(org, { env: ON, catalogue: catWith(['linkedin']), decide: allowedDecision });
    const j = await buildOnboardingJourney('u1', { tpig: { env: ON, requirement } });
    expect(j.stages.find((x) => x.id === 'integration_governance')!.status).toBe('completed');
    expect(j.platformReady).toBe(true);
  });

  it('with a selection but no acknowledgement the stage stays pending (the override never lifts it)', async () => {
    const requirement = (org: string) => tpigOnboardingRequirement(org, { env: ON, catalogue: catWith(['linkedin']), decide: requiredDecision });
    const j = await buildOnboardingJourney('u1', { tpig: { env: ON, requirement } });
    const s = j.stages.find((x) => x.id === 'integration_governance')!;
    expect(s.status).toBe('pending');
    expect(s.overriddenAt).toBeNull();
    expect(j.platformReady).toBe(false);
  });

  it('a throwing requirement fails closed (not complete)', async () => {
    const j = await buildOnboardingJourney('u1', { tpig: { env: ON, requirement: async () => { throw new Error('db down'); } } });
    expect(j.stages.find((x) => x.id === 'integration_governance')!.status).not.toBe('completed');
  });

  it('the stage cannot be skipped/dismissed/completed by a stage action', async () => {
    // applyJourneyStageAction only knows JOURNEY_STAGES: the TPIG stage is never accepted as an action target.
    for (const action of ['skip', 'dismiss', 'complete'] as const) {
      const r = await applyJourneyStageAction({ companyId: ORG, userId: 'u1', stage: 'integration_governance', action });
      expect(r.ok).toBe(false);
    }
  });
});

describe('onboarding guard', () => {
  const allowed = async () => ({ allowed: true, state: 'current' } as never);
  it('flag off: nothing must be completed and nothing is read', async () => {
    const decide = jest.fn(allowed);
    const r = await tpigOnboardingRequirement(ORG, { env: {}, decide });
    expect(r).toEqual({ enabled: false, mustComplete: false, configurationPending: false, state: null });
    expect(decide).not.toHaveBeenCalled();
  });
  it('flag on + repository catalogue (D-1 unresolved): must complete, configuration pending, decision not consulted', async () => {
    const decide = jest.fn(allowed);
    const r = await tpigOnboardingRequirement(ORG, { env: { TPIG_ONBOARDING_ENABLED: 'true' }, decide });
    expect(r).toMatchObject({ enabled: true, mustComplete: true, configurationPending: true });
    expect(decide).not.toHaveBeenCalled();
  });
  it('control: flag on + a selection + an allowed decision: nothing left to complete', async () => {
    const cat = loadAgreementCatalogue(
      { ...(catalogueJson as Record<string, unknown>), onboardingPlatforms: { selection: ['linkedin'], candidates: {} } } as never,
    );
    const r = await tpigOnboardingRequirement(ORG, { env: { TPIG_ONBOARDING_ENABLED: 'true' }, catalogue: cat, decide: allowed });
    expect(r).toMatchObject({ enabled: true, mustComplete: false, configurationPending: false, state: 'current' });
  });
});
