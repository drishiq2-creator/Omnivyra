/**
 * SN switch-on P2 (CT decisions E/F + D1, 2026-12-11) - salesNavRouteGate steps 3-4 are the SN AGREEMENT, not the
 * retired restriction acknowledgement:
 *   3. the SN agreement in the catalogue is APPROVED (a draft / placeholder never passes)  -> notice_not_final
 *   4. decideIntegrationAgreement for salesnav:linkedin_sales_navigator is allowed           -> tpig_agreement:<state>
 * Step 4 uses DECIDE, not assert: SN is closed until accepted in EVERY TPIG mode (independent of TPIG_ENFORCED_CATEGORIES).
 * A read failure is never "not accepted": catalogue/decide failures -> tpig_agreement:unreadable.
 * Steps 1-2 (legal switch, tenant flags) are unchanged and still come first.
 */
const readAckSpy = jest.fn();
jest.mock('../../services/salesNav/restrictionAck', () => ({
  ...jest.requireActual('../../services/salesNav/restrictionAck'),
  readLatestSalesNavAck: (...a: unknown[]) => readAckSpy(...a),
}));

import { salesNavRouteGate, salesNavLegalSwitch, SALESNAV_EXTRACTION_FLAG } from '../../services/salesNav/gate';
import { getAgreementCatalogue } from '../../services/tpig/agreementCatalogue';
import type { TpigDecision } from '../../services/tpig/governanceService';
import { SALESNAV_TPIG_ENTRY_POINT, SALESNAV_TPIG_PROVIDER_KEY } from '../../services/tpig/salesNavTpigCondition';
import { approvedCatalogue, ledgerAccepting, ORG } from '../helpers/tpigGateHarness';

const ctx = { organizationId: ORG, initiatedBy: 'user-1' };
const flagsOn = async () => ({ enabled: true, reason: 'on' }) as never;
const LEGAL = { [salesNavLegalSwitch('unipile')]: 'true' };
const dec = (state: string, allowed = false): TpigDecision =>
  ({ allowed, state, providerKey: SALESNAV_TPIG_PROVIDER_KEY, agreementId: 'a', agreementVersion: 'v1', missingScopes: [] }) as never;

beforeEach(() => readAckSpy.mockReset());

describe('P2 gate step 3 - the SN agreement must be APPROVED', () => {
  it('the REPOSITORY catalogue (SN agreement is a draft fixture) -> notice_not_final; decide is never consulted', async () => {
    expect(getAgreementCatalogue().agreements.get('provider-salesnav-linkedin_sales_navigator')?.status).toBe('draft');
    const decide = jest.fn(async () => dec('current', true));
    expect(await salesNavRouteGate(ctx, 'unipile', { env: LEGAL, evaluate: flagsOn, decide } as never))
      .toEqual({ allowed: false, reason: 'notice_not_final' });
    expect(decide).not.toHaveBeenCalled();
  });
  it('a catalogue that cannot be read -> tpig_agreement:unreadable (never "accept")', async () => {
    const throwing = new Proxy({}, { get() { throw new Error('catalogue down'); } });
    expect(await salesNavRouteGate(ctx, 'unipile', { env: LEGAL, evaluate: flagsOn, catalogue: throwing } as never))
      .toEqual({ allowed: false, reason: 'tpig_agreement:unreadable' });
  });
});

describe('P2 gate step 4 - decide, not assert; reasons name the agreement state', () => {
  const open = () => ({ env: LEGAL, evaluate: flagsOn, catalogue: approvedCatalogue() });

  it('CONTROL: approved agreement + decision allowed -> cleared; decide gets the SN provider + entry point + company', async () => {
    const decide = jest.fn(async () => dec('current', true));
    expect(await salesNavRouteGate(ctx, 'unipile', { ...open(), decide } as never)).toEqual({ allowed: true, reason: 'cleared' });
    expect(decide).toHaveBeenCalledWith(
      { organizationId: ORG, providerKey: SALESNAV_TPIG_PROVIDER_KEY, entryPoint: SALESNAV_TPIG_ENTRY_POINT },
      expect.objectContaining({ catalogue: expect.anything() }),
    );
  });
  it.each(['required', 'withdrawn', 'superseded', 'text_changed', 'scope_not_accepted', 'tenant_unresolved'])(
    'decision %s -> tpig_agreement:%s', async (state) => {
      expect(await salesNavRouteGate(ctx, 'unipile', { ...open(), decide: async () => dec(state) } as never))
        .toEqual({ allowed: false, reason: `tpig_agreement:${state}` });
    });
  it('decision unreadable -> tpig_agreement:unreadable', async () => {
    expect((await salesNavRouteGate(ctx, 'unipile', { ...open(), decide: async () => dec('unreadable') } as never)).reason)
      .toBe('tpig_agreement:unreadable');
  });
  it('decide THROWS or answers nothing usable -> tpig_agreement:unreadable (fail closed, never "not accepted")', async () => {
    const boom = async () => { throw new Error('x'); };
    expect((await salesNavRouteGate(ctx, 'unipile', { ...open(), decide: boom } as never)).reason).toBe('tpig_agreement:unreadable');
    expect((await salesNavRouteGate(ctx, 'unipile', { ...open(), decide: async () => null } as never)).reason).toBe('tpig_agreement:unreadable');
    expect((await salesNavRouteGate(ctx, 'unipile', { ...open(), decide: async () => ({ allowed: true }) } as never)).reason)
      .toBe('tpig_agreement:unreadable');
  });
  it('allowed:true for ANOTHER provider never opens SN', async () => {
    const other = async () => ({ ...dec('current', true), providerKey: 'crm:hubspot' });
    expect((await salesNavRouteGate(ctx, 'unipile', { ...open(), decide: other } as never)).reason).toBe('tpig_agreement:provider_mismatch');
  });

  it('REAL decide, TPIG mode OFF (env unset): not accepted -> CLOSED tpig_agreement:required; accepted -> cleared', async () => {
    const cat = approvedCatalogue();
    const env = { ...LEGAL };   // no TPIG_ENFORCEMENT_MODE, no TPIG_ENFORCED_CATEGORIES
    expect(await salesNavRouteGate(ctx, 'unipile', { env, evaluate: flagsOn, catalogue: cat, read: ledgerAccepting(cat, []) } as never))
      .toEqual({ allowed: false, reason: 'tpig_agreement:required' });
    expect(await salesNavRouteGate(ctx, 'unipile', { env, evaluate: flagsOn, catalogue: cat, read: ledgerAccepting(cat, [SALESNAV_TPIG_PROVIDER_KEY]) } as never))
      .toEqual({ allowed: true, reason: 'cleared' });
  });
  it('the agreement is company-wide: the same acceptance clears every cleared transport', async () => {
    const cat = approvedCatalogue();
    const env = { [salesNavLegalSwitch('unipile')]: 'true', [salesNavLegalSwitch('extension')]: 'true' };
    const deps = { env, evaluate: flagsOn, catalogue: cat, read: ledgerAccepting(cat, [SALESNAV_TPIG_PROVIDER_KEY]) };
    expect((await salesNavRouteGate(ctx, 'unipile', deps as never)).allowed).toBe(true);
    expect((await salesNavRouteGate(ctx, 'extension', deps as never)).allowed).toBe(true);
  });
  it('the retired restriction acknowledgement is never read and never opens anything', async () => {
    readAckSpy.mockResolvedValue({ consent_version: 'whatever', granted_by: 'u', granted_at: '2026-01-01T00:00:00Z' });
    const cat = approvedCatalogue();
    expect((await salesNavRouteGate(ctx, 'unipile', { env: LEGAL, evaluate: flagsOn, catalogue: cat, read: ledgerAccepting(cat, []) } as never)).reason)
      .toBe('tpig_agreement:required');
    expect(readAckSpy).not.toHaveBeenCalled();
  });
});

describe('P2 gate - steps 1-2 unchanged and FIRST (the agreement is not LinkedIn permission)', () => {
  it('legal switch off -> legal_not_cleared even with an accepted agreement; nothing else consulted', async () => {
    const decide = jest.fn(async () => dec('current', true));
    const evaluate = jest.fn(flagsOn);
    expect(await salesNavRouteGate(ctx, 'unipile', { env: {}, evaluate, catalogue: approvedCatalogue(), decide } as never))
      .toEqual({ allowed: false, reason: 'legal_not_cleared' });
    expect(decide).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();
  });
  it('company flag off -> tenant_flag_off before the agreement', async () => {
    const decide = jest.fn(async () => dec('current', true));
    const evaluate = async () => ({ enabled: false, reason: 'x' }) as never;
    expect((await salesNavRouteGate(ctx, 'unipile', { env: LEGAL, evaluate, catalogue: approvedCatalogue(), decide } as never)).reason)
      .toBe(`tenant_flag_off:${SALESNAV_EXTRACTION_FLAG}`);
    expect(decide).not.toHaveBeenCalled();
  });
});
