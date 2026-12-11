/**
 * TPIG Phase B core: catalogue, central decision, enforcement mode, acceptance authority, transition (D-4 mechanism).
 * Each "passes" case is paired with a closed control. No database: the ledger read/write are injected.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AGREEMENT_SOURCES, authorityDeclaration, loadAgreementCatalogue, parseAgreement, renderAgreementText,
  resolveProviderForEntryPoint, sha256Hex, verifyAgreementFingerprint,
} from '../../services/tpig/agreementCatalogue';
import {
  assertIntegrationAgreement, decideFromRows, decideGeneralAcknowledgement, decideIntegrationAgreement,
  TpigAgreementRequired, TpigAgreementUnreadable, tpigEnforcementMode, tpigErrorResponse,
} from '../../services/tpig/governanceService';
import { LEDGER_UNREADABLE, type TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';
import { acceptIntegrationAgreement, TpigAcceptRefused, withdrawIntegrationAgreement } from '../../services/tpig/acceptanceService';
import { classifyTransition, transitionBanner, transitionGrace } from '../../services/tpig/transitionPolicy';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';

const ORG = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2027-03-15T12:00:00.000Z');

const approved = (over: Record<string, unknown> = {}) => ({
  agreementId: 'provider-crm-hubspot', kind: 'provider', providerKey: 'crm:hubspot', version: 'v1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'LinkedIn test agreement',
  sections: [{ heading: 'Synthetic', body: 'Synthetic test text.' }], scopes: ['openid', 'w_member_social'], ...over,
});
const generalApproved = (over: Record<string, unknown> = {}) => ({
  agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g1', status: 'approved',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, title: 'General test', sections: [{ heading: 'S', body: 'Synthetic.' }], scopes: [], ...over,
});
type RawCat = Parameters<typeof loadAgreementCatalogue>[0];
const rawCat = (over: Record<string, unknown> = {}) => ({ ...(catalogueJson as unknown as Record<string, unknown>), ...over }) as unknown as RawCat;
const cat = (sources: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) =>
  loadAgreementCatalogue(rawCat(over), sources as unknown as Parameters<typeof loadAgreementCatalogue>[1]);

const row = (over: Partial<TpigLedgerRow> = {}, metaOver: Record<string, unknown> = {}): TpigLedgerRow => {
  const a = parseAgreement(approved() as never);
  return {
    id: '44444444-4444-4444-8444-444444444444', consent_version: 'v1', granted_by: ADMIN, granted_at: '2027-03-02T00:00:00.000Z',
    revoked_at: null, scope_snapshot: ['openid', 'w_member_social'],
    metadata: { agreement_id: 'provider-crm-hubspot', agreement_status: 'approved', text_sha256: a.textSha256, ...metaOver }, ...over,
  };
};

describe('catalogue', () => {
  it('loads the repository catalogue; every repository agreement is a DRAFT fixture (none approved)', () => {
    const c = loadAgreementCatalogue();
    expect(c.agreements.size).toBe(AGREEMENT_SOURCES.length);
    for (const a of c.agreements.values()) {
      expect(a.status).toBe('draft');
      expect(a.text).toContain('[DRAFT FIXTURE');
    }
  });

  it('D-1 and D-4 stay unresolved in the repository (no selection, no grace duration, no start)', () => {
    const c = loadAgreementCatalogue();
    expect(c.onboardingPlatforms.selection).toBeNull();
    expect(c.transition).toEqual({ graceDays: null, startsAt: null });
    // Both candidate lists are recorded with their sources, and Threads is not silently dropped.
    expect(Object.keys(c.onboardingPlatforms.candidates)).toEqual(expect.arrayContaining(['A_backend_canonical_minus_blog', 'B_own_oauth_connect_route']));
    expect(c.providers.some((p) => p.key === 'social:threads')).toBe(true);
  });

  it('PARITY: every connectable social platform of the connect screen has a provider entry (no new platform list)', () => {
    const src = readFileSync(join(process.cwd(), 'pages/api/social-accounts/status.ts'), 'utf8');
    const social = [...src.matchAll(/key:\s*'([a-z]+)'[^\n]*category:\s*'social'/g)].map((m) => m[1]);
    expect(social.length).toBe(10);
    const c = loadAgreementCatalogue();
    for (const k of social) expect(c.providers.map((p) => p.key)).toContain(`social:${k}`);
  });

  it('PARITY: every tenant integration type and every keyed data vendor has its own provider entry', () => {
    const src = readFileSync(join(process.cwd(), 'pages/api/integrations/index.ts'), 'utf8');
    const block = /const ALLOWED_TYPES[^=]*=\s*\[([^\]]*)\]/.exec(src)![1];
    const types = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(types.length).toBeGreaterThanOrEqual(11);
    const c = loadAgreementCatalogue();
    for (const t of types) expect(c.providers.some((p) => p.entryPoints.includes(`integration:${t}`))).toBe(true);
    const vendors = readFileSync(join(process.cwd(), 'backend/services/enrichment/providers/sources.ts'), 'utf8');
    for (const v of ['apollo', 'rapidapi', 'zoominfo', 'clearbit', 'crunchbase']) {
      expect(vendors).toContain(`id: '${v}'`);
      expect(c.providers.some((p) => p.key === `data_vendor:${v}`)).toBe(true);
    }
  });

  // P1b NAMED CHANGE (CT decision A): D-5 now holds OUTSIDE the umbrella categories; inside one (social, incl.
  // community connectors) every provider shares the umbrella agreement - no generic agreement spans categories.
  it('each provider outside an umbrella category has its OWN agreement id (D-5); an umbrella category shares exactly one', () => {
    const c = loadAgreementCatalogue();
    const umbrellaCats = new Set(Object.keys(c.categoryAgreements));
    expect([...umbrellaCats]).toEqual(['social']);
    const ids = c.providers.filter((p) => !umbrellaCats.has(p.category)).map((p) => p.agreementId);
    expect(new Set(ids).size).toBe(ids.length);
    const umbrellaIds = new Set(c.providers.filter((p) => umbrellaCats.has(p.category)).map((p) => p.agreementId));
    expect([...umbrellaIds]).toEqual(['social-platforms']);
    expect(ids).not.toContain('social-platforms');
  });

  it('entry-point resolution is unambiguous; an unknown entry point resolves to nothing (never a guess)', () => {
    const c = loadAgreementCatalogue();
    expect(resolveProviderForEntryPoint(c, 'oauth:instagram')!.key).toBe('social:instagram');
    expect(resolveProviderForEntryPoint(c, 'oauth:threads')!.key).toBe('social:threads');
    expect(resolveProviderForEntryPoint(c, 'oauth:myspace')).toBeNull();
  });

  it('only the exact status "approved" is approved', () => {
    expect(parseAgreement(approved() as never).status).toBe('approved');
    for (const s of ['APPROVED', 'approved ', 'pending', undefined]) expect(parseAgreement(approved({ status: s }) as never).status).toBe('draft');
  });

  it('fingerprint = sha256 of the exact rendered text; independently verifiable; any edit breaks it', () => {
    const a = parseAgreement(approved() as never);
    expect(a.text).toBe(renderAgreementText(approved() as never));
    expect(a.textSha256).toBe(sha256Hex(a.text));
    expect(verifyAgreementFingerprint(a.text, a.textSha256)).toBe(true);
    expect(verifyAgreementFingerprint(a.text.replace('Synthetic test', 'Synthetic tost'), a.textSha256)).toBe(false);
    expect(verifyAgreementFingerprint(a.text, 'x'.repeat(64))).toBe(false);
  });

  it('the authority declaration is the owner wording with the legal name', () => {
    expect(authorityDeclaration('Acme Ltd')).toBe('I confirm that I am authorised to accept this agreement and bind Acme Ltd to its applicable terms.');
  });
});

describe('central decision (pure)', () => {
  const a = parseAgreement(approved() as never);
  const d = (rows: TpigLedgerRow[] | typeof LEDGER_UNREADABLE, extra: Record<string, unknown> = {}) =>
    decideFromRows({ agreement: a, providerKey: 'crm:hubspot', rows, now: NOW, ...extra });

  it('CONTROL: a current acceptance of the approved text is allowed', () => {
    expect(d([row()])).toMatchObject({ allowed: true, state: 'current', acceptedVersion: 'v1' });
  });
  it('missing acceptance -> required', () => expect(d([])).toMatchObject({ allowed: false, state: 'required' }));
  it('unreadable ledger -> unreadable', () => expect(d(LEDGER_UNREADABLE)).toMatchObject({ allowed: false, state: 'unreadable' }));
  it('withdrawn newest row -> withdrawn (an OLDER unrevoked row of ANOTHER version or text does not revive it)', () => {
    const OLDER = '55555555-5555-4555-8555-555555555555';
    expect(d([row({ revoked_at: '2027-03-10T00:00:00Z' }), row({ id: OLDER }, { text_sha256: 'f'.repeat(64) })])).toMatchObject({ allowed: false, state: 'withdrawn' });
    expect(d([row({ revoked_at: '2027-03-10T00:00:00Z' }), row({ id: OLDER, consent_version: 'v0' })])).toMatchObject({ allowed: false, state: 'withdrawn' });
    // Owner option (i), 2026-12-08 (CHANGED from "an older unrevoked row does not revive it"): an older LIVE row at the
    // CURRENT version AND text is itself a current acceptance (the DB index key of 20270316000100), so it stays current.
    expect(d([row({ revoked_at: '2027-03-10T00:00:00Z' }), row({ id: OLDER })])).toMatchObject({ allowed: true, state: 'current', consentRecordId: OLDER });
  });
  it('draft agreement -> draft_agreement, even with a current-looking acceptance', () => {
    expect(decideFromRows({ agreement: parseAgreement(approved({ status: 'draft' }) as never), providerKey: 'crm:hubspot', rows: [row()], now: NOW }))
      .toMatchObject({ allowed: false, state: 'draft_agreement' });
  });
  it('missing agreement -> agreement_unavailable', () => {
    expect(decideFromRows({ agreement: null, providerKey: 'x', rows: [row()], now: NOW })).toMatchObject({ allowed: false, state: 'agreement_unavailable' });
  });
  it('a newer MATERIAL version -> superseded; an IMMATERIAL one keeps the acceptance current', () => {
    const v2 = parseAgreement(approved({ version: 'v2' }) as never);
    expect(decideFromRows({ agreement: v2, providerKey: 'crm:hubspot', rows: [row()], now: NOW })).toMatchObject({ allowed: false, state: 'superseded' });
    const v2i = parseAgreement(approved({ version: 'v2', material: false }) as never);
    expect(decideFromRows({ agreement: v2i, providerKey: 'crm:hubspot', rows: [row()], now: NOW })).toMatchObject({ allowed: true, state: 'current_immaterial_update' });
  });
  it('wording edited under the same version -> text_changed', () => {
    expect(d([row({}, { text_sha256: 'f'.repeat(64) })])).toMatchObject({ allowed: false, state: 'text_changed' });
  });
  it('a recorded acceptance of a DRAFT or of another agreement never counts', () => {
    expect(d([row({}, { agreement_status: 'draft' })])).toMatchObject({ allowed: false, state: 'required' });
    expect(d([row({}, { agreement_id: 'provider-cms-wordpress' })])).toMatchObject({ allowed: false, state: 'required' });
  });
  it('requested scopes outside the accepted ones -> scope_not_accepted (material change)', () => {
    expect(d([row()], { requestedScopes: ['w_member_social', 'r_organization_admin'] }))
      .toMatchObject({ allowed: false, state: 'scope_not_accepted', missingScopes: ['r_organization_admin'] });
    expect(d([row()], { requestedScopes: ['w_member_social'] })).toMatchObject({ allowed: true });
  });
});

describe('central decision (service)', () => {
  const c = cat([approved(), generalApproved()]);
  const readOk = jest.fn(async () => [row()]);

  it('CONTROL: approved + accepted -> allowed, read for THIS company and the provider ledger platform', async () => {
    const r = await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: c, read: readOk, now: () => NOW });
    expect(r).toMatchObject({ allowed: true, state: 'current' });
    expect(readOk).toHaveBeenCalledWith(ORG, 'tpig_provider_agreement', 'tpig:crm:hubspot');
  });
  it('tenant unresolved / provider unresolved / provider without an agreement file -> closed, ledger never read', async () => {
    const read = jest.fn(async () => [row()]);
    expect((await decideIntegrationAgreement({ organizationId: 'not-a-uuid', providerKey: 'crm:hubspot' }, { catalogue: c, read })).state).toBe('tenant_unresolved');
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'social:myspace' }, { catalogue: c, read })).state).toBe('provider_unresolved');
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'cms:ghost' }, { catalogue: c, read })).state).toBe('agreement_unavailable');
    expect(read).not.toHaveBeenCalled();
  });
  it('the repository catalogue (all drafts) closes every provider', async () => {
    for (const p of loadAgreementCatalogue().providers) {
      const r = await decideIntegrationAgreement({ organizationId: ORG, providerKey: p.key }, { read: async () => [row()] });
      expect(r.allowed).toBe(false);
      // G S3 (P1b): the umbrella key 'social:all' is an agreement handle, never a platform -> provider_unresolved.
      expect(p.key === 'social:all' ? ['provider_unresolved'] : ['draft_agreement', 'agreement_unavailable']).toContain(r.state);
    }
  });
  it('an acceptance answers only ITS provider: HubSpot accepted does not open WordPress', async () => {
    const c2 = cat([approved(), approved({ agreementId: 'provider-cms-wordpress', providerKey: 'cms:wordpress', scopes: [] })]);
    const read = jest.fn(async (_o: string, _c: string, platform: string) => (platform === 'tpig:crm:hubspot' ? [row()] : []));
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'cms:wordpress' }, { catalogue: c2, read: read as never })).state).toBe('required');
  });
  it('a provider key that does not own the entry point fails closed', async () => {
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot', entryPoint: 'oauth:x' }, { catalogue: c, read: readOk })).state).toBe('provider_unresolved');
  });
  it('a throwing read is unreadable, never allowed', async () => {
    const r = await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: c, read: async () => { throw new Error('boom'); } });
    expect(r).toMatchObject({ allowed: false, state: 'unreadable' });
  });
  it('general acknowledgement: repository draft closes; approved + accepted opens', async () => {
    expect((await decideGeneralAcknowledgement(ORG, { read: async () => [] })).state).toBe('draft_agreement');
    const g = parseAgreement(generalApproved() as never);
    const gRow = row({ consent_version: 'g1' }, { agreement_id: 'tpig-general', text_sha256: g.textSha256 });
    const read = jest.fn(async () => [gRow]);
    expect((await decideGeneralAcknowledgement(ORG, { catalogue: c, read, now: () => NOW })).state).toBe('current');
    expect(read).toHaveBeenCalledWith(ORG, 'tpig_general_agreement', 'tpig');
  });
});

describe('enforcement mode', () => {
  const c = cat([approved()]);
  it('only the exact strings select observe/enforce; default and anything else is off', () => {
    expect(tpigEnforcementMode({})).toBe('off');
    expect(tpigEnforcementMode({ TPIG_ENFORCEMENT_MODE: 'enforce' })).toBe('enforce');
    expect(tpigEnforcementMode({ TPIG_ENFORCEMENT_MODE: 'observe' })).toBe('observe');
    for (const v of ['ENFORCE', 'true', '1', ' enforce']) expect(tpigEnforcementMode({ TPIG_ENFORCEMENT_MODE: v })).toBe('off');
  });
  it('off: nothing is read; observe: read and logged, never blocks', async () => {
    const read = jest.fn(async () => []);
    expect(await assertIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: c, read, env: {} })).toEqual({ mode: 'off', decision: null });
    expect(read).not.toHaveBeenCalled();
    const log = jest.fn();
    const r = await assertIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: c, read, env: { TPIG_ENFORCEMENT_MODE: 'observe', TPIG_ENFORCED_CATEGORIES: 'crm' }, log });
    expect(r.decision!.state).toBe('required');
    expect(log).toHaveBeenCalledWith({ provider: 'crm:hubspot', state: 'required', allowed: false });
  });
  it('enforce: required -> 403, unreadable -> 503, allowed passes', async () => {
    const env = { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'crm' };
    const e1 = await assertIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: c, read: async () => [], env }).catch((e) => e);
    expect(e1).toBeInstanceOf(TpigAgreementRequired);
    expect(tpigErrorResponse(e1)).toMatchObject({ status: 403, body: { error: 'INTEGRATION_AGREEMENT_REQUIRED', state: 'required' } });
    const e2 = await assertIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: c, read: async () => LEDGER_UNREADABLE, env }).catch((e) => e);
    expect(e2).toBeInstanceOf(TpigAgreementUnreadable);
    expect(tpigErrorResponse(e2)!.status).toBe(503);
    const ok = await assertIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: c, read: async () => [row()], env, now: () => NOW });
    expect(ok.decision!.allowed).toBe(true);
  });
});

describe('acceptance (D-2)', () => {
  const c = cat([approved(), generalApproved()], { onboardingPlatforms: { selection: ['linkedin', 'x'], candidates: {} } });
  const a = parseAgreement(approved() as never);
  const base = {
    organizationId: ORG, userId: ADMIN, kind: 'provider' as const, providerKey: 'crm:hubspot', shownVersion: 'v1',
    shownTextSha256: a.textSha256, legalCompanyName: '  Acme Holdings Ltd ', authorityConfirmed: true, acceptedByName: 'Ada Admin',
    timezone: 'Asia/Kolkata', idempotencyKey: 'client-key-0001',
  };
  const ok = { replayed: false, consentRecordId: '66666666-6666-4666-8666-666666666666', documentId: '77777777-7777-4777-8777-777777777777' };

  it('CONTROL: a Company Admin with the declaration records ONE atomic acceptance with every D-2 field', async () => {
    const record = jest.fn(async () => ok);
    const r = await acceptIntegrationAgreement(base, { catalogue: c, isAdmin: async () => true, readRows: async () => [], record, now: () => NOW });
    expect(r).toMatchObject({ ...ok, agreementId: 'provider-crm-hubspot', agreementVersion: 'v1' });
    const p = (record.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(p).toMatchObject({
      organization_id: ORG, accepted_by: ADMIN, agreement_kind: 'provider', platform: 'tpig:crm:hubspot', provider_key: 'crm:hubspot',
      agreement_version: 'v1', agreement_status: 'approved', accepted_text: a.text, text_sha256: a.textSha256,
      legal_company_name: 'Acme Holdings Ltd', accepted_by_name: 'Ada Admin', accepted_timezone: 'Asia/Kolkata',
      authority_declaration: 'I confirm that I am authorised to accept this agreement and bind Acme Holdings Ltd to its applicable terms.',
      accepted_at: NOW.toISOString(), idempotency_key: `${ADMIN}:client-key-0001`,
    });
    expect((p.consent_metadata as Record<string, unknown>).accepted_by_role).toBe('COMPANY_ADMIN');
  });

  it.each([
    ['not an admin', { }, { isAdmin: async () => false }, 'not_company_admin'],
    ['membership unreadable', {}, { isAdmin: async () => 'unreadable' as const }, 'membership_unknown'],
    ['authority not ticked', { authorityConfirmed: 'true' }, {}, 'authority_not_confirmed'],
    ['no legal name', { legalCompanyName: '   ' }, {}, 'legal_name_required'],
    ['stale text', { shownTextSha256: 'f'.repeat(64) }, {}, 'stale_text'],
    ['bad timezone', { timezone: 'Mars/Base' }, {}, 'invalid_timezone'],
    ['unknown provider', { providerKey: 'social:myspace' }, {}, 'provider_unresolved'],
    ['scope outside the agreement', { requestedScopes: ['r_ads'] }, {}, 'scope_not_covered'],
    ['bad key', { idempotencyKey: 'x' }, {}, 'invalid_idempotency_key'],
  ])('refuses: %s', async (_n, over, depsOver, code) => {
    const record = jest.fn(async () => ok);
    const e = await acceptIntegrationAgreement({ ...base, ...(over as object) } as never, { catalogue: c, isAdmin: async () => true, readRows: async () => [], record, ...(depsOver as object) }).catch((x) => x);
    expect(e).toBeInstanceOf(TpigAcceptRefused);
    expect(e.code).toBe(code);
    expect(record).not.toHaveBeenCalled();
  });

  it('a DRAFT agreement can never be accepted (repository catalogue)', async () => {
    const draft = loadAgreementCatalogue().agreements.get('provider-crm-hubspot')!;
    const e = await acceptIntegrationAgreement({ ...base, shownVersion: draft.version, shownTextSha256: draft.textSha256 }, { isAdmin: async () => true, readRows: async () => [], record: jest.fn() }).catch((x) => x);
    expect(e.code).toBe('agreement_not_approved');
  });

  it('the database role re-check refusal surfaces as not_company_admin', async () => {
    const { TpigLedgerWriteFailed } = jest.requireActual('../../services/tpig/integrationAgreementLedger');
    const e = await acceptIntegrationAgreement(base, { catalogue: c, isAdmin: async () => true, readRows: async () => [], record: async () => { throw new TpigLedgerWriteFailed('not_company_admin'); } }).catch((x) => x);
    expect(e.code).toBe('not_company_admin');
  });

  it('post-commit hooks run AFTER the commit; a failing hook never undoes the acceptance', async () => {
    const order: string[] = [];
    const record = jest.fn(async () => { order.push('commit'); return ok; });
    const r = await acceptIntegrationAgreement(base, {
      catalogue: c, isAdmin: async () => true, readRows: async () => [], record,
      afterCommit: [{ name: 'document', run: async () => { order.push('document'); throw new Error('render down'); } }, { name: 'email', run: async () => { order.push('email'); } }],
    });
    expect(order).toEqual(['commit', 'document', 'email']);
    expect(r.consentRecordId).toBe(ok.consentRecordId);
    expect(r.postCommit).toEqual({ document: 'failed', email: 'ok' });
  });

  it('no hook runs when the commit fails (no email for an unrecorded acceptance)', async () => {
    const hook = jest.fn();
    const e = await acceptIntegrationAgreement(base, { catalogue: c, isAdmin: async () => true, readRows: async () => [], record: async () => { throw new Error('db'); }, afterCommit: [{ name: 'email', run: hook }] }).catch((x) => x);
    expect(e.code).toBe('write_failed');
    expect(hook).not.toHaveBeenCalled();
  });

  describe('general acknowledgement + declarations', () => {
    const g = parseAgreement(generalApproved() as never);
    const gen = { ...base, kind: 'general' as const, providerKey: undefined, shownVersion: 'g1', shownTextSha256: g.textSha256 };
    it('CONTROL: every configured platform declared -> recorded with the declarations', async () => {
      const record = jest.fn(async () => ok);
      await acceptIntegrationAgreement({ ...gen, declarations: { linkedin: 'connect_now', x: 'not_intended' } }, { catalogue: c, isAdmin: async () => true, readRows: async () => [], record });
      expect((record.mock.calls[0] as unknown as [Record<string, unknown>])[0]).toMatchObject({ agreement_kind: 'general', platform: 'tpig', declarations: { linkedin: 'connect_now', x: 'not_intended' } });
    });
    it('a missing, invalid or extra declaration refuses', async () => {
      for (const d of [{ linkedin: 'connect_now' }, { linkedin: 'connect_now', x: 'maybe' }, { linkedin: 'connect_now', x: 'connect_later', myspace: 'connect_now' }]) {
        const e = await acceptIntegrationAgreement({ ...gen, declarations: d }, { catalogue: c, isAdmin: async () => true, readRows: async () => [], record: jest.fn() }).catch((x) => x);
        expect(e.code).toBe('declarations_incomplete');
      }
    });
    it('D-1 unresolved (no selection): refused, nothing completed against an invented list', async () => {
      const c0 = cat([approved(), generalApproved()]);
      const e = await acceptIntegrationAgreement({ ...gen, declarations: {} }, { catalogue: c0, isAdmin: async () => true, readRows: async () => [], record: jest.fn() }).catch((x) => x);
      expect(e.code).toBe('platform_selection_unresolved');
    });
  });

  it('withdrawal: admin only; non-admin refused before any write', async () => {
    const withdraw = jest.fn(async () => 'withdrawn' as const);
    expect((await withdrawIntegrationAgreement({ organizationId: ORG, userId: ADMIN, consentRecordId: ok.consentRecordId }, { isAdmin: async () => true, withdraw })).outcome).toBe('withdrawn');
    const e = await withdrawIntegrationAgreement({ organizationId: ORG_B, userId: ADMIN, consentRecordId: ok.consentRecordId }, { isAdmin: async () => false, withdraw }).catch((x) => x);
    expect(e.code).toBe('not_company_admin');
    expect(withdraw).toHaveBeenCalledTimes(1);
  });
});

describe('transition (D-4 mechanism, inactive)', () => {
  const policy = { graceDays: 30, startsAt: '2027-04-01T00:00:00.000Z' };
  const existing = { tenantCreatedAt: '2026-01-01T00:00:00Z', integrationEstablishedAt: '2026-06-01T00:00:00Z', policy };
  it('classifies new tenant / new integration / existing integration', () => {
    expect(classifyTransition({ ...existing, tenantCreatedAt: '2027-04-02T00:00:00Z' }, policy)).toBe('new_tenant');
    expect(classifyTransition({ ...existing, integrationEstablishedAt: null }, policy)).toBe('new_integration');
    expect(classifyTransition(existing, policy)).toBe('existing_integration');
  });
  it('grace only for an existing integration, only inside the window', () => {
    expect(transitionGrace(existing, new Date('2027-04-10T00:00:00Z'))).toEqual({ endsAt: '2027-05-01T00:00:00.000Z' });
    expect(transitionGrace(existing, new Date('2027-05-02T00:00:00Z'))).toBeNull();
    expect(transitionGrace({ ...existing, integrationEstablishedAt: null }, new Date('2027-04-10T00:00:00Z'))).toBeNull();
    expect(transitionBanner(existing, new Date('2027-05-02T00:00:00Z')).state).toBe('expired');
  });
  it('the repository policy (null duration) never grants grace', () => {
    expect(transitionGrace({ ...existing, policy: loadAgreementCatalogue().transition }, new Date('2027-04-10T00:00:00Z'))).toBeNull();
  });
  it('grace applies through the service for an existing integration without acceptance; never for an immediate-suspension provider', async () => {
    const c = cat([approved(), approved({ agreementId: 'provider-salesnav-linkedin_sales_navigator', providerKey: 'salesnav:linkedin_sales_navigator', scopes: [] })],
      { transition: policy });
    const t = { tenantCreatedAt: existing.tenantCreatedAt, integrationEstablishedAt: existing.integrationEstablishedAt };
    const now = () => new Date('2027-04-10T00:00:00Z');
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot', transition: t }, { catalogue: c, read: async () => [], now })).state).toBe('transition_grace');
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'salesnav:linkedin_sales_navigator', transition: t }, { catalogue: c, read: async () => [], now })).state).toBe('required');
    // CONTROL: no transition context (a new connection) -> required.
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: 'crm:hubspot' }, { catalogue: c, read: async () => [], now })).state).toBe('required');
  });
});
