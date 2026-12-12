/**
 * P1a (SN switch-on design, CT decision C 2026-12-11) - TPIG enforcement PER CATEGORY.
 *
 * WHY. TPIG_ENFORCEMENT_MODE used to be ONE switch for every provider. Only four agreement texts exist, so 'enforce'
 * closed every CMS / CRM / webhook / data-vendor / analytics integration of every company as agreement_unavailable.
 * Now a category is gated ONLY when it is listed in TPIG_ENFORCED_CATEGORIES (exact, comma-separated category tokens);
 * an unlisted category behaves exactly as mode 'off': nothing is read and nothing is refused. Unset = no category.
 * The mode of a LISTED category is TPIG_ENFORCEMENT_MODE, unchanged ('enforce' / 'observe' / anything else = off).
 */
import {
  assertIntegrationAgreement, tpigEnforcedCategories, tpigEnforcementModeFor, TpigAgreementRequired,
} from '../../services/tpig/governanceService';
import { integrationUseDecisionFor } from '../../services/tpig/integrationGate';
import { approvedCatalogue, ORG } from '../helpers/tpigGateHarness';

const cat = approvedCatalogue();
const none = () => jest.fn(async () => []);

describe('tpigEnforcedCategories / tpigEnforcementModeFor', () => {
  it('unset or empty -> no category is enforced, whatever the mode', () => {
    expect([...tpigEnforcedCategories({})]).toEqual([]);
    expect([...tpigEnforcedCategories({ TPIG_ENFORCED_CATEGORIES: '' })]).toEqual([]);
    expect(tpigEnforcementModeFor('salesnav', { TPIG_ENFORCEMENT_MODE: 'enforce' })).toBe('off');
    expect(tpigEnforcementModeFor('cms', { TPIG_ENFORCEMENT_MODE: 'enforce' })).toBe('off');
  });

  it('listed categories take the mode; exact tokens only (case, unknown names and padding ignored)', () => {
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav, Social,nonsense,,social ' };
    expect([...tpigEnforcedCategories(env)].sort()).toEqual(['salesnav', 'social']);
    expect(tpigEnforcementModeFor('salesnav', env)).toBe('enforce');
    expect(tpigEnforcementModeFor('social', env)).toBe('enforce');
    expect(tpigEnforcementModeFor('cms', env)).toBe('off');
    expect(tpigEnforcementModeFor(null, env)).toBe('off');
    expect(tpigEnforcementModeFor('salesnav', { ...env, TPIG_ENFORCEMENT_MODE: 'observe' })).toBe('observe');
    expect(tpigEnforcementModeFor('salesnav', { ...env, TPIG_ENFORCEMENT_MODE: 'ENFORCE' })).toBe('off');
  });
});

describe('assertIntegrationAgreement: an UNLISTED category never reads the ledger and never refuses', () => {
  const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' };

  it.each(['cms:wordpress', 'crm:hubspot', 'webhook:lead_webhook', 'data_vendor:apollo', 'analytics:google_analytics', 'social:linkedin', 'community:meta'])(
    '%s with only salesnav listed -> mode off, no ledger read, no refusal', async (providerKey) => {
      const read = none();
      await expect(assertIntegrationAgreement({ organizationId: ORG, providerKey }, { env, catalogue: cat, read }))
        .resolves.toEqual({ mode: 'off', decision: null });
      expect(read).not.toHaveBeenCalled();
    });

  it('the same request by ENTRY POINT is off too (category from the catalogue)', async () => {
    const read = none();
    await expect(assertIntegrationAgreement({ organizationId: ORG, entryPoint: 'integration:wordpress' }, { env, catalogue: cat, read }))
      .resolves.toEqual({ mode: 'off', decision: null });
    expect(read).not.toHaveBeenCalled();
  });

  it('mode enforce with NO categories listed (the finding-1 hazard) closes nothing', async () => {
    const read = none();
    await expect(assertIntegrationAgreement({ organizationId: ORG, providerKey: 'cms:shopify' }, { env: { TPIG_ENFORCEMENT_MODE: 'enforce' }, catalogue: cat, read }))
      .resolves.toEqual({ mode: 'off', decision: null });
    expect(read).not.toHaveBeenCalled();
  });

  it('CONTROL: the LISTED category is enforced - not accepted -> TpigAgreementRequired, ledger read', async () => {
    const read = none();
    await expect(assertIntegrationAgreement({ organizationId: ORG, providerKey: 'salesnav:linkedin_sales_navigator' }, { env, catalogue: cat, read }))
      .rejects.toBeInstanceOf(TpigAgreementRequired);
    expect(read).toHaveBeenCalled();
  });

  it('CONTROL: an unknown key in a LISTED category stays closed (provider_unresolved), never "off"', async () => {
    await expect(assertIntegrationAgreement({ organizationId: ORG, providerKey: 'salesnav:somebody_else' }, { env, catalogue: cat, read: none() }))
      .rejects.toBeInstanceOf(TpigAgreementRequired);
  });
});

describe('integrationUseDecisionFor (worker USE): an unlisted category resolves no company and reads nothing', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('cms with only salesnav listed -> use, the company resolver is never called', async () => {
    process.env.TPIG_ENFORCEMENT_MODE = 'enforce';
    process.env.TPIG_ENFORCED_CATEGORIES = 'salesnav';
    const resolveOrganizationId = jest.fn(async () => ORG);
    await expect(integrationUseDecisionFor({ providerKey: 'cms:wordpress', resolveOrganizationId })).resolves.toEqual({ use: true });
    expect(resolveOrganizationId).not.toHaveBeenCalled();
  });
});

/**
 * CT 2026-12-11: the fail-safe reading ("unset / unlisted = off") must never become fail-OPEN for Sales Navigator.
 * SN execution governance (tpigSalesNavGovernance) composes TPIG's decision; 'off' for salesnav = no decision =
 * 'tpig_agreement:not_evaluated' = CLOSED. Every mode x categories combination is pinned, with an ACCEPTED ledger and
 * an approved catalogue (the most permissive inputs), so only "salesnav listed AND mode observe|enforce" can open.
 */
describe('Sales Navigator stays CLOSED unless salesnav is an enforced category (mode x categories)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { tpigSalesNavGovernance } = require('../../services/automationControlPlane/governanceTpig');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { ledgerAccepting } = require('../helpers/tpigGateHarness');
  const OPEN_GATE = { allowed: true, reason: 'cleared' };
  const MODES: Array<string | undefined> = [undefined, '', 'off', 'observe', 'enforce', 'ENFORCE', 'Observe'];
  const CATS: Array<string | undefined> = [undefined, '', 'social', 'cms,crm,social,community', 'SALESNAV', ' salesnav', 'salesnav', 'social,salesnav'];
  const cases = MODES.flatMap((m) => CATS.map((c) => [m, c] as const));

  it.each(cases)('mode=%p categories=%p', async (mode, cats) => {
    const env: Record<string, string | undefined> = {};
    if (mode !== undefined) env.TPIG_ENFORCEMENT_MODE = mode;
    if (cats !== undefined) env.TPIG_ENFORCED_CATEGORIES = cats;
    const read = jest.fn(ledgerAccepting(cat, 'all'));
    const out = await tpigSalesNavGovernance({ env, read, catalogue: cat, log: () => undefined })({ organizationId: ORG }, 'extension', OPEN_GATE);
    const listed = (cats ?? '').split(',').map((s) => s.trim()).includes('salesnav');
    const live = mode === 'observe' || mode === 'enforce';
    if (listed && live) {
      expect(out).toEqual({ allowed: true, reason: 'cleared' });          // control: the ONLY open combination
    } else {
      expect(out).toEqual({ allowed: false, reason: 'tpig_agreement:not_evaluated' });
      expect(read).not.toHaveBeenCalled();
    }
  });
});
