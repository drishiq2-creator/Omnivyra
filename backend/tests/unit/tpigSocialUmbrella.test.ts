/**
 * P1b (SN switch-on, CT decision A 2026-12-11) - THE social umbrella: one agreement `social-platforms` (provider key
 * `social:all`) covers every social:* AND community:* provider. One acceptance answers all of them (ledger platform
 * `tpig:social:all`); a newly catalogued social platform is covered without a new acceptance; an UNKNOWN social key is
 * provider_unresolved (no wildcard). Every other category stays per provider (D-5). The repository umbrella is a DRAFT
 * placeholder until counsel approves: never current, in every mode.
 */
const mockUpdates: Array<{ table: string; values: Record<string, unknown>; filters: Array<[string, unknown[]]> }> = [];
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const rec = { table, values: {} as Record<string, unknown>, filters: [] as Array<[string, unknown[]]> };
    const chain: any = {
      update: (v: Record<string, unknown>) => { rec.values = v; mockUpdates.push(rec); return chain; },
      eq: (...a: unknown[]) => { rec.filters.push(['eq', a]); return chain; },
      in: (...a: unknown[]) => { rec.filters.push(['in', a]); return chain; },
      then: (ok: (r: unknown) => unknown) => Promise.resolve({ error: null }).then(ok),
    };
    return chain;
  },
}));

import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import {
  type AgreementCatalogue, agreementKeyFor, getAgreementCatalogue, loadAgreementCatalogue, resolveProvider,
} from '../../services/tpig/agreementCatalogue';
import { assertIntegrationAgreement, decideIntegrationAgreement, TpigAgreementRequired } from '../../services/tpig/governanceService';
import { acceptIntegrationAgreement, resolvePendingRequestHook, TpigAcceptRefused } from '../../services/tpig/acceptanceService';
import type { TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';

const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2027-03-15T12:00:00.000Z');
type Raw = Record<string, unknown>;
const RAW = catalogueJson as unknown as Raw & { providers: Array<Record<string, unknown>> };

const synthetic = (over: Raw = {}): Raw => ({
  agreementId: 'social-platforms', kind: 'provider', providerKey: 'social:all', version: 'v1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'Synthetic umbrella',
  sections: [{ heading: 'Synthetic', body: 'Synthetic umbrella test text.' }], scopes: ['openid', 'threads_basic'], ...over,
});
const crm = (over: Raw = {}): Raw => synthetic({ agreementId: 'provider-crm-hubspot', providerKey: 'crm:hubspot', title: 'Synthetic CRM', scopes: [], ...over });
const load = (sources: Raw[], raw: Raw = RAW) => loadAgreementCatalogue(raw as never, sources as never);
const CAT = load([synthetic(), crm()]);

const rowFor = (c: AgreementCatalogue, agreementId: string, version = 'v1'): TpigLedgerRow => ({
  id: '44444444-4444-4444-8444-444444444444', consent_version: version, granted_by: ADMIN, granted_at: '2027-03-02T00:00:00.000Z',
  revoked_at: null, scope_snapshot: ['openid', 'threads_basic'],
  metadata: { agreement_id: agreementId, agreement_status: 'approved', text_sha256: c.agreements.get(agreementId)!.textSha256 },
});
/** A ledger holding exactly ONE acceptance, at `platform`. */
const ledgerWith = (platform: string, row: TpigLedgerRow) => jest.fn(async (_o: string, _c: string, p: string) => (p === platform ? [row] : []));
const SOCIAL_AND_COMMUNITY = RAW.providers.map((p) => String(p.key)).filter((k) => /^(social|community):/.test(k) && k !== 'social:all');

describe('the umbrella in the repository catalogue', () => {
  const repo = getAgreementCatalogue();
  it('every social:* and community:* provider is category social and points at social-platforms, decided under social:all', () => {
    expect(SOCIAL_AND_COMMUNITY.length).toBeGreaterThanOrEqual(16);
    for (const k of SOCIAL_AND_COMMUNITY) {
      const p = resolveProvider(repo, k)!;
      expect([k, p.category, p.agreementId, agreementKeyFor(repo, p)]).toEqual([k, 'social', 'social-platforms', 'social:all']);
    }
  });
  it('non-social categories stay per provider (D-5): their own agreement, decided under their own key', () => {
    for (const k of ['crm:hubspot', 'cms:wordpress', 'data_vendor:apollo', 'salesnav:linkedin_sales_navigator']) {
      const p = resolveProvider(repo, k)!;
      expect(p.agreementId).not.toBe('social-platforms');
      expect(agreementKeyFor(repo, p)).toBe(k);
    }
  });
  it('the repository umbrella is a DRAFT placeholder (counsel pending): kind provider, key social:all', () => {
    const a = repo.agreements.get('social-platforms')!;
    expect([a.kind, a.providerKey, a.status, a.placeholder]).toEqual(['provider', 'social:all', 'draft', true]);
  });
});

describe('one acceptance answers every social and community provider', () => {
  it('social:x, social:threads, social:linkedin and community:meta are all current from ONE tpig:social:all row', async () => {
    const read = ledgerWith('tpig:social:all', rowFor(CAT, 'social-platforms'));
    for (const k of ['social:x', 'social:threads', 'social:linkedin', 'community:meta']) {
      const d = await decideIntegrationAgreement({ organizationId: ORG, providerKey: k }, { catalogue: CAT, read: read as never, now: () => NOW });
      expect([k, d.state, d.allowed, d.agreementId]).toEqual([k, 'current', true, 'social-platforms']);
    }
    expect(new Set(read.mock.calls.map((c) => c[2]))).toEqual(new Set(['tpig:social:all']));
  });
  it('entry points resolve through the umbrella too (oauth:threads, community:youtube)', async () => {
    const read = ledgerWith('tpig:social:all', rowFor(CAT, 'social-platforms'));
    for (const entryPoint of ['oauth:threads', 'community:youtube']) {
      const d = await decideIntegrationAgreement({ organizationId: ORG, entryPoint }, { catalogue: CAT, read: read as never, now: () => NOW });
      expect([entryPoint, d.state]).toEqual([entryPoint, 'current']);
    }
  });
  it('a NEWLY catalogued social platform is covered by the same acceptance (no new acceptance)', async () => {
    const raw = { ...RAW, providers: [...RAW.providers, { key: 'social:newnet', category: 'social', name: 'NewNet', integrationName: 'NewNet', agreementId: 'social-platforms', entryPoints: ['oauth:newnet'] }] };
    const c = load([synthetic(), crm()], raw);
    const d = await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:newnet' }, { catalogue: c, read: ledgerWith('tpig:social:all', rowFor(c, 'social-platforms')) as never, now: () => NOW });
    expect(d.state).toBe('current');
  });
  it('no umbrella acceptance -> every social provider is required (one refusal, not per platform)', async () => {
    const read = jest.fn(async () => []);
    for (const k of ['social:threads', 'community:reddit']) {
      expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: k }, { catalogue: CAT, read: read as never, now: () => NOW })).state).toBe('required');
    }
  });
  it('CROSS-CATEGORY: the umbrella does NOT open crm:hubspot, and a crm acceptance does NOT open social', async () => {
    const umbrellaOnly = ledgerWith('tpig:social:all', rowFor(CAT, 'social-platforms'));
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: CAT, read: umbrellaOnly as never, now: () => NOW })).state).toBe('required');
    const crmOnly = ledgerWith('tpig:crm:hubspot', rowFor(CAT, 'provider-crm-hubspot'));
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:threads' }, { catalogue: CAT, read: crmOnly as never, now: () => NOW })).state).toBe('required');
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: CAT, read: crmOnly as never, now: () => NOW })).state).toBe('current');
  });
  it('an UNKNOWN social key is provider_unresolved - no wildcard - and reads nothing', async () => {
    const read = jest.fn(async () => [rowFor(CAT, 'social-platforms')]);
    for (const k of ['social:foo', 'community:foo', 'social:all_but_not']) {
      expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: k }, { catalogue: CAT, read: read as never, now: () => NOW })).state).toBe('provider_unresolved');
    }
    expect(read).not.toHaveBeenCalled();
  });
  it('version rules apply to the umbrella: material v2 -> superseded; immaterial v2 -> current_immaterial_update', async () => {
    const row = rowFor(CAT, 'social-platforms', 'v1');
    const v2 = load([synthetic({ version: 'v2', sections: [{ heading: 'S', body: 'Materially different umbrella text.' }] }), crm()]);
    const v2i = load([synthetic({ version: 'v2', material: false, sections: [{ heading: 'S', body: 'Editorial fix.' }] }), crm()]);
    const read = ledgerWith('tpig:social:all', row);
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:x' }, { catalogue: v2, read: read as never, now: () => NOW })).state).toBe('superseded');
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:x' }, { catalogue: v2i, read: read as never, now: () => NOW })).state).toBe('current_immaterial_update');
  });
});

describe('the DRAFT / placeholder umbrella is never current, in every mode', () => {
  const row = rowFor(CAT, 'social-platforms');
  const cases: Array<[string, AgreementCatalogue]> = [
    ['repository draft', getAgreementCatalogue()],
    ['status draft', load([synthetic({ status: 'draft' }), crm()])],
    ['approved but placeholder wording', load([synthetic({ sections: [{ heading: 'S', body: '[DRAFT FIXTURE - NOT AGREEMENT TEXT] [OMNIVYRA LEGAL ENTITY NAME]' }] }), crm()])],
  ];
  it.each(cases)('%s: decide -> draft_agreement (not allowed), even with an acceptance row', async (_l, c) => {
    const d = await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:threads' }, { catalogue: c, read: (async () => [row]) as never, now: () => NOW });
    expect([d.state, d.allowed]).toEqual(['draft_agreement', false]);
  });
  it.each(cases)('%s: enforce refuses (403 class, never allowed); observe reports it; off reads nothing', async (_l, c) => {
    const read = jest.fn(async () => [row]);
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'social' };
    await expect(assertIntegrationAgreement({ organizationId: ORG, providerKey: 'social:x' }, { catalogue: c, read: read as never, env })).rejects.toBeInstanceOf(TpigAgreementRequired);
    const obs = await assertIntegrationAgreement({ organizationId: ORG, providerKey: 'social:x' }, { catalogue: c, read: read as never, env: { ...env, TPIG_ENFORCEMENT_MODE: 'observe' }, log: () => undefined });
    expect(obs.decision!.allowed).toBe(false);
    read.mockClear();
    expect(await assertIntegrationAgreement({ organizationId: ORG, providerKey: 'social:x' }, { catalogue: c, read: read as never, env: {} })).toEqual({ mode: 'off', decision: null });
    expect(read).not.toHaveBeenCalled();
  });
  it('the repository draft umbrella cannot be accepted', async () => {
    const repo = getAgreementCatalogue();
    const a = repo.agreements.get('social-platforms')!;
    await expect(acceptIntegrationAgreement({
      organizationId: ORG, userId: ADMIN, kind: 'provider', providerKey: 'social:threads', shownVersion: a.version, shownTextSha256: a.textSha256,
      legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: 'key-umbrella-0001',
    }, { catalogue: repo, isAdmin: async () => true, readRows: async () => [], record: jest.fn() as never, now: () => NOW })).rejects.toMatchObject({ code: 'agreement_not_approved' });
  });
});

describe('acceptance through ANY social or community key records the umbrella', () => {
  const a = CAT.agreements.get('social-platforms')!;
  const accept = (providerKey: string, record: jest.Mock) => acceptIntegrationAgreement({
    organizationId: ORG, userId: ADMIN, kind: 'provider', providerKey, shownVersion: a.version, shownTextSha256: a.textSha256,
    legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: `key-${providerKey.replace(':', '-')}-01`,
  }, { catalogue: CAT, isAdmin: async () => true, readRows: async () => [], record: record as never, now: () => NOW });
  const ok = { replayed: false, consentRecordId: '66666666-6666-4666-8666-666666666666', documentId: '77777777-7777-4777-8777-777777777777' };
  it.each(['social:threads', 'social:instagram', 'community:meta'])('%s -> provider_key social:all, platform tpig:social:all, agreement social-platforms', async (k) => {
    const record = jest.fn(async () => ok);
    const r = await accept(k, record);
    expect(r).toMatchObject({ agreementId: 'social-platforms', agreementVersion: 'v1' });
    expect((record.mock.calls[0] as unknown as [Record<string, unknown>])[0]).toMatchObject({ platform: 'tpig:social:all', provider_key: 'social:all', agreement_id: 'social-platforms' });
  });
  it('an unknown social key is refused provider_unresolved (no wildcard acceptance)', async () => {
    await expect(accept('social:foo', jest.fn())).rejects.toBeInstanceOf(TpigAcceptRefused);
    await expect(accept('social:foo', jest.fn())).rejects.toMatchObject({ code: 'provider_unresolved' });
  });
  it('a scope the umbrella does not cover is refused (the acceptance never widens it)', async () => {
    await expect(acceptIntegrationAgreement({
      organizationId: ORG, userId: ADMIN, kind: 'provider', providerKey: 'social:threads', shownVersion: a.version, shownTextSha256: a.textSha256,
      legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: 'key-scope-0001', requestedScopes: ['threads_delete'],
    }, { catalogue: CAT, isAdmin: async () => true, readRows: async () => [], record: jest.fn() as never, now: () => NOW })).rejects.toMatchObject({ code: 'scope_not_covered' });
  });
});

describe('pending agreement requests are resolved by the umbrella acceptance', () => {
  beforeEach(() => { mockUpdates.length = 0; });
  const ctx = (providerKey: string) => ({ organizationId: ORG, kind: 'provider' as const, providerKey, result: { replayed: false, consentRecordId: '66666666-6666-4666-8666-666666666666', documentId: 'd' } });
  it('a social:all acceptance resolves requests filed for social:threads / community:meta (every key the umbrella covers)', async () => {
    await resolvePendingRequestHook(ADMIN, { catalogue: CAT }).run(ctx('social:all') as never);
    expect(mockUpdates).toHaveLength(1);
    const inFilter = mockUpdates[0].filters.find(([op]) => op === 'in')!;
    expect(inFilter[1][0]).toBe('provider_key');
    const keys = new Set(inFilter[1][1] as string[]);
    for (const k of ['social:all', 'social:threads', 'social:x', 'community:meta']) expect(keys.has(k)).toBe(true);
    expect(keys.has('crm:hubspot')).toBe(false);
    expect(mockUpdates[0].filters).toEqual(expect.arrayContaining([['eq', ['organization_id', ORG]], ['eq', ['status', 'pending']]]));
  });
  it('CONTROL: a crm acceptance resolves only crm:hubspot requests (per provider, unchanged)', async () => {
    await resolvePendingRequestHook(ADMIN, { catalogue: CAT }).run(ctx('crm:hubspot') as never);
    const inFilter = mockUpdates[0].filters.find(([op]) => op === 'in')!;
    expect(inFilter[1][1]).toEqual(['crm:hubspot']);
  });
});

describe('gate-test harness (SN-82 conditions): umbrella-aware in place, non-umbrella agreements unchanged', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const h = require('../helpers/tpigGateHarness');
  const cat: AgreementCatalogue = h.approvedCatalogue();
  /** The PRE-P1b construction of one provider's synthetic agreement (verbatim shape), for the identity pin. */
  const before = (p: { key: string; agreementId: string }) => loadAgreementCatalogue({ ...RAW, categoryAgreements: undefined, categoryAliases: undefined, providers: [{ key: p.key, category: p.key.split(':')[0], name: 'n', integrationName: 'i', agreementId: p.agreementId, entryPoints: [] }] } as never, [{
    agreementId: p.agreementId, kind: 'provider', providerKey: p.key, version: 'v1', status: 'approved', publishedAt: '2027-03-01T00:00:00.000Z', material: true,
    title: `Synthetic ${p.agreementId}`, sections: [{ heading: 'Synthetic', body: 'Synthetic test text.' }], scopes: [],
  }] as never).agreements.get(p.agreementId);
  it('salesnav / crm / cms / data_vendor synthetic agreements deep-equal the pre-change construction', () => {
    for (const k of ['salesnav:linkedin_sales_navigator', 'crm:hubspot', 'cms:wordpress', 'data_vendor:apollo']) {
      const p = resolveProvider(cat, k)!;
      expect([k, cat.agreements.get(p.agreementId)]).toEqual([k, before(p)]);
    }
  });
  it('the umbrella is ONE approved synthetic agreement keyed social:all', () => {
    const a = cat.agreements.get('social-platforms')!;
    expect([a.status, a.providerKey]).toEqual(['approved', 'social:all']);
  });
  it('ledgerAccepting translates per provider (social:instagram -> social:all), never across categories, and throws on an unknown key', async () => {
    const read = h.ledgerAccepting(cat, ['social:instagram']);
    expect(await read(h.ORG, 'c', 'tpig:social:all')).toHaveLength(1);
    expect(await read(h.ORG, 'c', 'tpig:crm:hubspot')).toEqual([]);
    expect(await h.ledgerAccepting(cat, ['crm:hubspot'])(h.ORG, 'c', 'tpig:social:all')).toEqual([]);
    expect(() => h.ledgerAccepting(cat, ['social:not_a_provider'])).toThrow(/unknown provider/);
  });
});

describe('the loader: the umbrella is data-declared and narrow', () => {
  const withProviders = (mut: (ps: Array<Record<string, unknown>>) => Array<Record<string, unknown>>, extra: Raw = {}) =>
    ({ ...RAW, ...extra, providers: mut(RAW.providers.map((p) => ({ ...p }))) });
  it('a per-provider SOCIAL agreement cannot coexist with the umbrella', () => {
    expect(() => load([synthetic(), crm(), synthetic({ agreementId: 'provider-social-linkedin', providerKey: 'social:linkedin' })])).toThrow(/umbrella/);
  });
  it('a social provider pointing at another agreement is refused', () => {
    const raw = withProviders((ps) => ps.map((p) => (p.key === 'social:x' ? { ...p, agreementId: 'provider-social-x' } : p)));
    expect(() => load([synthetic(), crm()], raw)).toThrow(/social:x/);
  });
  it('the umbrella agreement must carry the umbrella key', () => {
    expect(() => load([synthetic({ providerKey: 'social:linkedin' }), crm()])).toThrow(/social:all/);
  });
  it('categoryAgreements must name a catalogued provider of that category', () => {
    expect(() => load([synthetic(), crm()], { ...RAW, categoryAgreements: { social: 'social:nowhere' } })).toThrow(/categoryAgreements/);
    expect(() => load([synthetic(), crm()], { ...RAW, categoryAgreements: { social: 'crm:hubspot' } })).toThrow(/categoryAgreements/);
  });
  it('the alias exception is narrow: crm:x with category social is still refused', () => {
    const raw = withProviders((ps) => [...ps, { key: 'crm:x', category: 'social', name: 'X', integrationName: 'X', agreementId: 'social-platforms', entryPoints: [] }]);
    expect(() => load([synthetic(), crm()], raw)).toThrow(/crm:x/);
  });
  it('an alias to a category WITHOUT an umbrella is refused', () => {
    expect(() => load([synthetic(), crm()], { ...RAW, categoryAliases: { community: 'social', webhook: 'cms' } })).toThrow(/categoryAliases/);
  });
  it('with the alias, a community:* provider must be category social (category community is refused)', () => {
    const raw = withProviders((ps) => ps.map((p) => (p.key === 'community:x' ? { ...p, category: 'community' } : p)));
    expect(() => load([synthetic(), crm()], raw)).toThrow(/community:x/);
  });
});

// ── G conditions on P1b (88880c5dd), 2026-12-11 ──────────────────────────────────────────────────────────────────
describe('G S3: the umbrella key is an agreement handle, never a platform (no wildcard)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { socialProviderKey } = require('../../services/tpig/integrationGate');
  it('a bogus platform "all" (socialProviderKey("all") = social:all) is provider_unresolved even with the umbrella accepted', async () => {
    expect(socialProviderKey('all')).toBe('social:all');
    const read = ledgerWith('tpig:social:all', rowFor(CAT, 'social-platforms'));
    const d = await decideIntegrationAgreement({ organizationId: ORG, providerKey: socialProviderKey('all') }, { catalogue: CAT, read: read as never, now: () => NOW });
    expect([d.state, d.allowed]).toEqual(['provider_unresolved', false]);
    expect(read).not.toHaveBeenCalled();
    await expect(assertIntegrationAgreement({ organizationId: ORG, providerKey: 'social:all' }, { catalogue: CAT, read: read as never, env: { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'social' } }))
      .rejects.toMatchObject({ decision: expect.objectContaining({ state: 'provider_unresolved' }) });
  });
  it('CONTROL: a real platform with the same acceptance is current', async () => {
    const read = ledgerWith('tpig:social:all', rowFor(CAT, 'social-platforms'));
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: socialProviderKey('instagram') }, { catalogue: CAT, read: read as never, now: () => NOW })).state).toBe('current');
  });
  it('acceptance through the umbrella key itself still records the umbrella (accept may use it)', async () => {
    const a = CAT.agreements.get('social-platforms')!;
    const record = jest.fn(async () => ({ replayed: false, consentRecordId: '66666666-6666-4666-8666-666666666666', documentId: '77777777-7777-4777-8777-777777777777' }));
    await acceptIntegrationAgreement({
      organizationId: ORG, userId: ADMIN, kind: 'provider', providerKey: 'social:all', shownVersion: a.version, shownTextSha256: a.textSha256,
      legalCompanyName: 'Acme', authorityConfirmed: true, acceptedByName: 'Ada', timezone: 'UTC', idempotencyKey: 'key-umbrella-direct',
    }, { catalogue: CAT, isAdmin: async () => true, readRows: async () => [], record: record as never, now: () => NOW });
    expect((record.mock.calls[0] as unknown as [Record<string, unknown>])[0]).toMatchObject({ provider_key: 'social:all', platform: 'tpig:social:all' });
  });
  it('the history view shows the umbrella row with the umbrella state (decided through a covered provider), not provider_unresolved', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { buildAgreementsView } = require('../../services/tpig/agreementHistoryService');
    const row = { ...rowFor(CAT, 'social-platforms'), platform: 'tpig:social:all', capability: 'tpig_provider_agreement', revoked_by: null };
    const view = await buildAgreementsView(ORG, { catalogue: CAT, listRows: async () => [row], now: () => NOW });
    const umbrella = view.providers.find((p: { key: string }) => p.key === 'social:all');
    expect(umbrella.decision).toMatchObject({ allowed: true, state: 'current' });
    expect(view.providers.find((p: { key: string }) => p.key === 'social:threads').decision.state).toBe('current');
  });
});

describe('G S1: "community" is not a category - the token is ignored WITH the warning, never silently enforcing nothing', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const gov = require('../../services/tpig/governanceService');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PROVIDER_CATEGORIES } = require('../../services/tpig/agreementCatalogue');
  it('PROVIDER_CATEGORIES has no community', () => {
    expect(PROVIDER_CATEGORIES).not.toContain('community');
  });
  it('TPIG_ENFORCED_CATEGORIES=community: ignoredTokens [community], enforced [], warn-once fires; community:meta is OFF', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: ' community ' };
    expect(gov.tpigEnforcementStatus(env)).toMatchObject({ enforcedCategories: [], ignoredTokens: ['community'] });
    expect(warn).toHaveBeenCalledWith('[tpig] TPIG_ENFORCED_CATEGORIES has unknown tokens (ignored)', expect.stringContaining('community'));
    expect(gov.tpigModeForRequest({ providerKey: 'community:meta' }, getAgreementCatalogue(), env)).toBe('off');
    warn.mockRestore();
  });
  it('CONTROL: social,community enforces social only (community:meta IS enforced, through social) and warns about community', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'social, community' };
    expect(gov.tpigEnforcementStatus(env)).toMatchObject({ enforcedCategories: ['social'], ignoredTokens: ['community'] });
    expect(gov.tpigModeForRequest({ providerKey: 'community:meta' }, getAgreementCatalogue(), env)).toBe('enforce');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('G N1 / N4: the alias and the umbrella are exactly what the catalogue declares', () => {
  it('the repository categoryAliases is EXACTLY { community: social } and categoryAgreements EXACTLY { social: social:all }', () => {
    const repo = getAgreementCatalogue();
    expect({ ...repo.categoryAliases }).toEqual({ community: 'social' });
    expect({ ...repo.categoryAgreements }).toEqual({ social: 'social:all' });
  });
  it('an alias whose PREFIX is itself a category is refused ({ social: crm }, { crm: social })', () => {
    expect(() => load([synthetic(), crm()], { ...RAW, categoryAliases: { community: 'social', social: 'crm' } })).toThrow(/categoryAliases/);
    expect(() => load([synthetic(), crm()], { ...RAW, categoryAliases: { community: 'social', crm: 'social' } })).toThrow(/categoryAliases/);
  });
  it('prototype keys never resolve: constructor:x / __proto__:x / toString:x are null categories; the loader map has no prototype', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const gov = require('../../services/tpig/governanceService');
    for (const k of ['constructor:x', '__proto__:x', 'toString:x', 'hasOwnProperty:x']) expect([k, gov.tpigRequestCategory({ providerKey: k }, CAT)]).toEqual([k, null]);
    expect(Object.getPrototypeOf(CAT.categoryAliases)).toBeNull();
    expect(agreementKeyFor(CAT, { key: 'x:y', category: 'constructor' as never })).toBe('x:y');
  });
  it('G N4: a NON-social provider pointing at the social umbrella agreement is refused', () => {
    const raw = withProvidersN4((ps) => ps.map((p) => (p.key === 'crm:hubspot' ? { ...p, agreementId: 'social-platforms' } : p)));
    expect(() => load([synthetic()], raw)).toThrow(/crm:hubspot.*cannot use the social umbrella/);
  });
});

describe('G N5: withdrawing the umbrella withdraws every social and community provider', () => {
  it('a revoked social:all row -> social:threads and community:meta are withdrawn (not allowed)', async () => {
    const withdrawn = { ...rowFor(CAT, 'social-platforms'), revoked_at: '2027-03-10T00:00:00.000Z' };
    const read = ledgerWith('tpig:social:all', withdrawn);
    for (const k of ['social:threads', 'community:meta', 'social:x']) {
      const d = await decideIntegrationAgreement({ organizationId: ORG, providerKey: k }, { catalogue: CAT, read: read as never, now: () => NOW });
      expect([k, d.state, d.allowed]).toEqual([k, 'withdrawn', false]);
    }
  });
});

function withProvidersN4(mut: (ps: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) {
  return { ...RAW, providers: mut(RAW.providers.map((p) => ({ ...p }))) };
}
