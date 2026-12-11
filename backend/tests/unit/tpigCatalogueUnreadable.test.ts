/**
 * P1b C2a (CT + SN-82, 2026-12-11) - the decide side of the catalogue boundary (the alias + mode rules: C2b):
 *
 * 1. ALIAS: an UNRESOLVED key's category comes from its prefix THROUGH catalogue.categoryAliases (community -> social),
 *    so an unknown community:foo under TPIG_ENFORCED_CATEGORIES=social is evaluated (provider_unresolved, closed) -
 *    never silently 'off'.
 * 2. CATALOGUE UNREADABLE fails CLOSED: with the global mode on and >= 1 category listed, a request whose category
 *    cannot be read is treated as enforced (the global mode) and decide() answers the EXISTING 'unreadable' state
 *    (503 INTEGRATION_AGREEMENT_UNREADABLE - never "accept") with unreadableSource 'catalogue' and an ERROR log.
 *    Cost (named, accepted by CT): during a catalogue outage EVERY TPIG-wrapped integration closes, CMS/CRM included.
 *    A ledger failure is unreadableSource 'ledger'; any other throw inside decide is 'internal' (never 'catalogue').
 * Mode 'off' still reads NOTHING (the env checks run first).
 */
export {}; // a MODULE, not a global script (CI TS2451: ORG collided with another test file)
jest.mock('../../services/tpig/agreementCatalogue', () => {
  const actual = jest.requireActual('../../services/tpig/agreementCatalogue');
  return { ...actual, getAgreementCatalogue: jest.fn(() => actual.getAgreementCatalogue()) };
});

/* eslint-disable @typescript-eslint/no-var-requires */
const catalogue = require('../../services/tpig/agreementCatalogue');
const gov = require('../../services/tpig/governanceService');
const { LEDGER_UNREADABLE } = require('../../services/tpig/integrationAgreementLedger');
const { reReadAcceptance } = require('../../../components/prospects/salesnav/onboarding/useSalesNavGovernance');
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG = '11111111-1111-4111-8111-111111111111';
const enforce = (categories: string) => ({ TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: categories });
const catalogueThrows = () => (catalogue.getAgreementCatalogue as jest.Mock).mockImplementation(() => { throw new Error('catalogue.json is malformed'); });

let errorLog: jest.SpyInstance;
beforeEach(() => {
  (catalogue.getAgreementCatalogue as jest.Mock).mockImplementation(() => jest.requireActual('../../services/tpig/agreementCatalogue').getAgreementCatalogue());
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => errorLog.mockRestore());

// The ALIAS (unknown community:foo -> social) and the MODE-layer fail-closed pins land with C2b, rebased onto SN-82's
// P1a F1 (which returns null for an unplaceable category and routes it to the global mode).

describe('catalogue unreadable: decide answers the existing unreadable state, source catalogue, ERROR log', () => {
  it.each(['community:foo', 'cms:foo', 'social:threads', 'crm:hubspot'])('catalogue throws: decide(%s) -> unreadable, source catalogue, no ledger read, error log', async (providerKey) => {
    catalogueThrows();
    const read = jest.fn(async () => []);
    const d = await gov.decideIntegrationAgreement({ organizationId: ORG, providerKey }, { read });
    expect([d.state, d.allowed, d.unreadableSource]).toEqual(['unreadable', false, 'catalogue']);
    expect(read).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith('[tpig] catalogue unreadable', expect.stringContaining('"unreadableSource":"catalogue"'));
  });
  it('social enforced + catalogue throws: a social request is refused UNREADABLE -> 503 {error, provider} exactly', async () => {
    catalogueThrows();
    const e = await gov.assertIntegrationAgreement({ organizationId: ORG, providerKey: 'social:threads' }, { read: jest.fn(), env: enforce('social') }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(gov.TpigAgreementUnreadable);
    expect(gov.tpigErrorResponse(e)).toEqual({ status: 503, body: { error: 'INTEGRATION_AGREEMENT_UNREADABLE', provider: 'social:threads' } });
  });
  it('mode off (env unset) reads NOTHING - not the catalogue, not the ledger', async () => {
    (catalogue.getAgreementCatalogue as jest.Mock).mockClear();
    const read = jest.fn(async () => []);
    expect(await gov.assertIntegrationAgreement({ organizationId: ORG, providerKey: 'social:threads' }, { read, env: {} })).toEqual({ mode: 'off', decision: null });
    expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it('CONTROL: categories unset -> off even with the catalogue broken: nothing read, nothing logged', async () => {
    catalogueThrows();
    const read = jest.fn(async () => []);
    expect(await gov.assertIntegrationAgreement({ organizationId: ORG, providerKey: 'community:foo' }, { read, env: { TPIG_ENFORCEMENT_MODE: 'enforce' } })).toEqual({ mode: 'off', decision: null });
    expect(read).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });
  it('the general acknowledgement: a catalogue throw is unreadable source catalogue (same rule)', async () => {
    catalogueThrows();
    const d = await gov.decideGeneralAcknowledgement(ORG, { read: jest.fn() });
    expect([d.state, d.unreadableSource]).toEqual(['unreadable', 'catalogue']);
  });
  it('a logging failure never changes the decision (logging never decides)', async () => {
    catalogueThrows();
    errorLog.mockImplementation(() => { throw new Error('log sink down'); });
    const d = await gov.decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:x' }, { read: jest.fn() });
    expect([d.state, d.unreadableSource]).toEqual(['unreadable', 'catalogue']);
  });
});

describe('the cause is distinguishable: ledger vs internal vs catalogue', () => {
  // an APPROVED synthetic crm agreement so decide reaches the ledger read
  const approvedCat = () => catalogue.loadAgreementCatalogue(undefined, [{
    agreementId: 'provider-crm-hubspot', kind: 'provider', providerKey: 'crm:hubspot', version: 'v1', status: 'approved',
    publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'Synthetic CRM', sections: [{ heading: 'S', body: 'Synthetic.' }], scopes: [],
  }]);
  it('a ledger read failure -> unreadable, source ledger (not catalogue); no catalogue error log', async () => {
    const d = await gov.decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: approvedCat(), read: async () => LEDGER_UNREADABLE });
    expect([d.state, d.unreadableSource]).toEqual(['unreadable', 'ledger']);
    expect(errorLog).not.toHaveBeenCalledWith('[tpig] catalogue unreadable', expect.anything());
  });
  it('a throw AFTER the catalogue loaded (the ledger reader itself throws) -> source internal, NOT catalogue', async () => {
    const d = await gov.decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: approvedCat(), read: async () => { throw new Error('boom'); } });
    expect(d.state).toBe('unreadable');
    expect(d.unreadableSource).not.toBe('catalogue');
    expect(['internal', 'ledger']).toContain(d.unreadableSource);
  });
  it('a throw while resolving the provider (a malformed catalogue object passed in) -> internal, NOT catalogue', async () => {
    const broken = { ...approvedCat(), providers: null };
    const d = await gov.decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: broken, read: jest.fn() });
    expect([d.state, d.unreadableSource]).toEqual(['unreadable', 'internal']);
  });
});

describe('no consumer turns a catalogue-unreadable refusal into an acceptance prompt', () => {
  it('the 503 body carries nothing an accept screen acts on (no state, no agreement id, no version)', async () => {
    catalogueThrows();
    const e = await gov.assertIntegrationAgreement({ organizationId: ORG, providerKey: 'social:x' }, { read: jest.fn(), env: enforce('social') }).catch((x: unknown) => x);
    const body = gov.tpigErrorResponse(e).body;
    expect(Object.keys(body).sort()).toEqual(['error', 'provider']);
  });
  it('the decision keeps the EXISTING unreadable shape (state unreadable, not allowed, no agreement) - consumers handle it unchanged', async () => {
    catalogueThrows();
    const d = await gov.decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:x' }, { read: jest.fn() });
    expect(d).toMatchObject({ allowed: false, state: 'unreadable', agreementId: null, agreementVersion: null, consentRecordId: null });
  });
  it('the SN onboarding re-read answers "unreadable" (reload), never "not_accepted" (which would ask to accept)', async () => {
    const decision = { allowed: false, state: 'unreadable', unreadableSource: 'catalogue', acceptedVersion: null };
    const out = await reReadAcceptance(async () => ({ state: { surface: 'enabled', readable: true, decision } }), 'v1');
    expect(out).toBe('unreadable');
  });
});

// ── C2b (rebased onto SN-82's P1a F1 e165b6f76): the alias on the prefix path + the mode-layer fail-closed rule ──────
describe('C2b: an unknown community key is decided under its aliased category (social)', () => {
  it('tpigRequestCategory: community:foo -> social (alias); social:foo -> social; crm:foo -> crm; nonsense:foo -> null (F1)', () => {
    expect(gov.tpigRequestCategory({ providerKey: 'community:foo' })).toBe('social');
    expect(gov.tpigRequestCategory({ providerKey: 'social:foo' })).toBe('social');
    expect(gov.tpigRequestCategory({ providerKey: 'crm:foo' })).toBe('crm');
    expect(gov.tpigRequestCategory({ providerKey: 'nonsense:foo' })).toBeNull();
  });
  it('social enforced: unknown community:foo is EVALUATED and closed (provider_unresolved), the ledger is never read', async () => {
    const read = jest.fn(async () => []);
    const e = await gov.assertIntegrationAgreement({ organizationId: ORG, providerKey: 'community:foo' }, { read, env: enforce('social') }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(gov.TpigAgreementRequired);
    expect(e.decision.state).toBe('provider_unresolved');
    expect(read).not.toHaveBeenCalled();
  });
  it('CONTROL: only salesnav listed -> community:foo is off (social is not listed): no decision, nothing read', async () => {
    const read = jest.fn(async () => []);
    expect(await gov.assertIntegrationAgreement({ organizationId: ORG, providerKey: 'community:foo' }, { read, env: enforce('salesnav') })).toEqual({ mode: 'off', decision: null });
    expect(read).not.toHaveBeenCalled();
  });
});

describe('C2b: a catalogue outage under ANY listed category closes every request (F1: null -> global mode), source catalogue', () => {
  it.each(['community:foo', 'cms:foo', 'crm:hubspot', 'social:threads'])('social enforced + catalogue throws: %s -> TpigAgreementUnreadable, source catalogue, 503, ERROR log', async (providerKey) => {
    catalogueThrows();
    const read = jest.fn(async () => []);
    const e = await gov.assertIntegrationAgreement({ organizationId: ORG, providerKey }, { read, env: enforce('social') }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(gov.TpigAgreementUnreadable);
    expect([e.decision.state, e.decision.unreadableSource]).toEqual(['unreadable', 'catalogue']);
    expect(gov.tpigErrorResponse(e)).toEqual({ status: 503, body: { error: 'INTEGRATION_AGREEMENT_UNREADABLE', provider: providerKey } });
    expect(read).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith('[tpig] catalogue unreadable', expect.stringContaining('"unreadableSource":"catalogue"'));
  });
});
