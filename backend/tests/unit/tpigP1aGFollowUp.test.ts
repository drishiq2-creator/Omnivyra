/**
 * G review of P1a (fe3acbff5..6615a7a34), findings F1, F2, F4, F5 (CT 2026-12-11).
 *
 * F1  A request the mode layer cannot place in a KNOWN category (entry point only, null / empty key, an unknown
 *     integration type, a prefix that is no category, or a catalogue that cannot be read) must NOT be 'off' while the
 *     env enforces anything: it takes the GLOBAL mode, so it is decided and closes (unreadable / provider_unresolved).
 *     A known but UNLISTED category stays off (control).
 * F2  Unknown TPIG_ENFORCED_CATEGORIES tokens are logged once per process at warn, with the effective set; the effective
 *     set is readable (tpigEnforcementStatus) for an internal ops read.
 * F4  Mode on + categories unset / empty / all-invalid: the catalogue is NOT read (getAgreementCatalogue mocked).
 * F5  CONTROL for the worker adapter: with the category listed the company resolver IS called, and a refusal or an
 *     unreadable answer is use:false.
 */
const realCatalogue = jest.requireActual('../../services/tpig/agreementCatalogue');
const getCatalogueSpy = jest.fn(() => realCatalogue.getAgreementCatalogue());
jest.mock('../../services/tpig/agreementCatalogue', () => ({
  ...jest.requireActual('../../services/tpig/agreementCatalogue'),
  getAgreementCatalogue: () => getCatalogueSpy(),
}));

import {
  assertIntegrationAgreement, TpigAgreementRequired, TpigAgreementUnreadable, tpigEnforcedCategories, tpigEnforcementStatus,
  tpigModeForRequest, tpigRequestCategory,
} from '../../services/tpig/governanceService';
import { integrationUseDecisionFor } from '../../services/tpig/integrationGate';
import { approvedCatalogue, ORG } from '../helpers/tpigGateHarness';

const cat = approvedCatalogue();
const none = () => jest.fn(async () => []);
const catalogueDown = () => getCatalogueSpy.mockImplementation(() => { throw new Error('catalogue down'); });

beforeEach(() => {
  getCatalogueSpy.mockReset();
  getCatalogueSpy.mockImplementation(() => realCatalogue.getAgreementCatalogue());
});

describe('F1 - an unplaceable request is never OFF while the env enforces anything', () => {
  it('entry point only + the catalogue cannot be read (cms listed) -> CLOSED unreadable (was: open)', async () => {
    catalogueDown();
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'cms' };
    await expect(assertIntegrationAgreement({ organizationId: ORG, entryPoint: 'integration:wordpress' }, { env, read: none() }))
      .rejects.toBeInstanceOf(TpigAgreementUnreadable);
  });
  it('a KEYED request whose catalogue cannot be read is not mapped to "unlisted" either (cms listed, crm key)', async () => {
    catalogueDown();
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'cms' };
    expect(tpigRequestCategory({ providerKey: 'crm:hubspot' })).toBeNull();
    expect(tpigModeForRequest({ providerKey: 'crm:hubspot' }, undefined, env)).toBe('enforce');
    await expect(assertIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { env, read: none() }))
      .rejects.toBeInstanceOf(TpigAgreementUnreadable);
  });
  it('an UNKNOWN integration type (entry point integration:<nosuch>) with cms listed -> CLOSED provider_unresolved', async () => {
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'cms' };
    const e = await assertIntegrationAgreement({ organizationId: ORG, entryPoint: 'integration:nosuch' }, { env, catalogue: cat, read: none() }).catch((x) => x);
    expect(e).toBeInstanceOf(TpigAgreementRequired);
    expect(e.decision.state).toBe('provider_unresolved');
  });
  it.each([null, '', '   ', ':x', 'nocategory:thing'])('a blank / non-category key %p with social listed -> CLOSED (was: open)', async (providerKey) => {
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'social' };
    const e = await assertIntegrationAgreement({ organizationId: ORG, providerKey: providerKey as never }, { env, catalogue: cat, read: none() }).catch((x) => x);
    expect(e).toBeInstanceOf(TpigAgreementRequired);
    expect(e.decision.state).toBe('provider_unresolved');
  });
  it('observe: the unplaceable request is decided (observed), not skipped', async () => {
    const env = { TPIG_ENFORCEMENT_MODE: 'observe', TPIG_ENFORCED_CATEGORIES: 'social' };
    const r = await assertIntegrationAgreement({ organizationId: ORG, providerKey: '' }, { env, catalogue: cat, read: none(), log: () => undefined });
    expect(r.mode).toBe('observe');
    expect(r.decision?.state).toBe('provider_unresolved');
  });
  it('CONTROL: a KNOWN but UNLISTED category stays off - nothing read (key and entry point)', async () => {
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' };
    for (const req of [{ providerKey: 'cms:wordpress' }, { entryPoint: 'integration:wordpress' }, { providerKey: 'cms:not_catalogued' }]) {
      const read = none();
      await expect(assertIntegrationAgreement({ organizationId: ORG, ...req }, { env, catalogue: cat, read })).resolves.toEqual({ mode: 'off', decision: null });
      expect(read).not.toHaveBeenCalled();
    }
  });
});

describe('F4 - mode on but no valid category listed: the catalogue is never read', () => {
  it.each([undefined, '', '   ', 'nonsense,Social, SALESNAV'])('categories %p', async (cats) => {
    const env: Record<string, string | undefined> = { TPIG_ENFORCEMENT_MODE: 'enforce' };
    if (cats !== undefined) env.TPIG_ENFORCED_CATEGORIES = cats;
    const read = none();
    await expect(assertIntegrationAgreement({ organizationId: ORG, entryPoint: 'integration:nosuch' }, { env, read }))
      .resolves.toEqual({ mode: 'off', decision: null });
    expect(getCatalogueSpy).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('F2 - unknown category tokens are not silent', () => {
  it('warns ONCE per process per configured value, naming the ignored tokens and the effective set; no warn when valid', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const env = { TPIG_ENFORCED_CATEGORIES: 'salesnav,Social,f2-nonsense' };
      tpigEnforcedCategories(env);
      tpigEnforcedCategories(env);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0].join(' '));
      expect(line).toContain('Social');
      expect(line).toContain('f2-nonsense');
      expect(line).toContain('salesnav');
      warn.mockClear();
      tpigEnforcedCategories({ TPIG_ENFORCED_CATEGORIES: 'salesnav,social' });
      tpigEnforcedCategories({});
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
  it('tpigEnforcementStatus exposes the effective configuration (mode, enforced set, ignored tokens)', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(tpigEnforcementStatus({ TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'social, cms ,bogus' }))
        .toEqual({ mode: 'enforce', enforcedCategories: ['cms', 'social'], ignoredTokens: ['bogus'] });
      expect(tpigEnforcementStatus({})).toEqual({ mode: 'off', enforcedCategories: [], ignoredTokens: [] });
    } finally {
      warn.mockRestore();
    }
  });
  it('a logging failure never changes the enforced set', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => { throw new Error('log down'); });
    try {
      expect([...tpigEnforcedCategories({ TPIG_ENFORCED_CATEGORIES: 'salesnav,f2-logfail' })]).toEqual(['salesnav']);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('F5 - CONTROL: a LISTED category resolves the company and a refusal / unreadable answer is use:false', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  beforeEach(() => {
    process.env.TPIG_ENFORCEMENT_MODE = 'enforce';
    process.env.TPIG_ENFORCED_CATEGORIES = 'salesnav,social';
  });

  it('refusal (company unresolvable -> tenant_unresolved) -> use:false, resolver called', async () => {
    const resolveOrganizationId = jest.fn(async () => null);
    const r = await integrationUseDecisionFor({ providerKey: 'social:linkedin', resolveOrganizationId });
    expect(resolveOrganizationId).toHaveBeenCalledTimes(1);
    expect(r.use).toBe(false);
  });
  it('unreadable (catalogue down) -> use:false, resolver called', async () => {
    catalogueDown();
    const resolveOrganizationId = jest.fn(async () => ORG);
    const r = await integrationUseDecisionFor({ providerKey: 'salesnav:linkedin_sales_navigator', resolveOrganizationId });
    expect(resolveOrganizationId).toHaveBeenCalledTimes(1);
    expect(r.use).toBe(false);
  });
});
