/**
 * G-2 (owner-approved 2026-12-03; design: round30/CT-ROUND30B-OPEN-ACTIVATION-GATES.md section 2) - an import never
 * removes, overwrites or bypasses an opt-out, and an opt-out carried BY an import is recorded through the EXISTING
 * suppressionService before the prospect can exist.
 *
 * REAL: ingestLeadBatch, the adapter registry, the csv / manual / crm adapters (the shared manual normaliser and its
 * strict yes/no parser), the orchestrator step (the subject).
 * DOUBLED (no database in a unit test): identity, account, prospect resolution, provenance, duplicates, the flag
 * service, the durable sink, the contribution writer, reconciliation - copied from r30OrchestratorProspectOutcome -
 * and suppressionService, as an in-memory store with the service's OWN key (company, channel, target) and its own
 * read rule (channel '*' or the asked channel, same tenant). `releaseSuppression` in the double really releases, so a
 * call to it would be caught by the persistence assertions as well as by the not-called assertion.
 *
 * Every refusal / suppression assertion has a CONTROL, and every outcome assertion is preceded by an assertion that
 * its scenario exists (the opt-out row is present, the other tenant's row is present, ...).
 */
export {};

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';
const EMAIL = 'dana@example.com';
const PHONE = '+15550100000';

interface Entry { companyId: string; channel: string; target: string; reason: string; active: boolean; metadata: Record<string, unknown> }

const norm = (t: string) => t.trim().toLowerCase();
const key = (c: string, ch: string, t: string) => `${c}|${ch}|${norm(t)}`;

function load(opts: { suppressionThrows?: boolean; suppressionIncomplete?: boolean } = {}) {
  jest.resetModules();
  process.env.ENABLE_LEAD_INGESTION = 'true';
  const log: string[] = [];
  const store = new Map<string, Entry>();

  const addSuppression = jest.fn(async (input: { companyId: string; channel?: string; target: string; reason: string; metadata?: Record<string, unknown> }) => {
    log.push('suppression');
    if (opts.suppressionThrows) throw new Error('governance write failed');
    const channel = input.channel ?? '*';
    store.set(key(input.companyId, channel, input.target), {
      companyId: input.companyId, channel, target: norm(input.target), reason: input.reason, active: true, metadata: input.metadata ?? {},
    });
    return opts.suppressionIncomplete
      ? { id: null, canonicalId: 'g-1', legacyRecorded: false, legacyError: 'legacy_write_failed', complete: false }
      : { id: 'l-1', canonicalId: 'g-1', legacyRecorded: true, legacyError: null, complete: true };
  });
  const isSuppressed = jest.fn(async (companyId: string, channel: string, target: string) => {
    const hit = [...store.values()].find((e) => e.active && e.companyId === companyId && (e.channel === '*' || e.channel === channel) && e.target === norm(target));
    return hit ? { suppressed: true, reason: hit.reason } : { suppressed: false };
  });
  const releaseSuppression = jest.fn(async (companyId: string, channel: string, target: string) => {
    const e = store.get(key(companyId, channel, target));
    if (e) e.active = false;
    return { complete: true };
  });

  jest.doMock('../../services/execution/suppressionService', () => ({
    ...(jest.requireActual('../../services/execution/suppressionService') as object),
    addSuppression, isSuppressed, releaseSuppression,
  }));
  jest.doMock('../../services/featureFlagService', () => ({
    evaluateFeatureFlag: jest.fn(async () => ({ enabled: true, reason: 'test' })),
  }));
  const ingestSourceRecord = jest.fn(async () => {
    log.push('provenance');
    return { sourceRecordId: 'sr-1', outcome: 'created', assertionsRecorded: 1, assertionsAlreadyPresent: 0, canonicalApplied: [], canonicalWithheld: [] };
  });
  jest.doMock('../../services/prospectIdentity/ingestionBoundary', () => ({ ingestSourceRecord }));
  const resolveUnifiedPerson = jest.fn(async () => { log.push('identity'); return { unifiedPersonId: 'person-1', matchedBy: 'email', created: false }; });
  jest.doMock('../../services/identityResolutionService', () => ({
    ...(jest.requireActual('../../services/identityResolutionService') as object),
    resolveUnifiedPerson,
  }));
  jest.doMock('../../services/prospectIdentity/accountResolution', () => ({
    resolveOrCreateAccount: jest.fn(async () => ({ accountId: null, outcome: 'insufficient_evidence' })),
    attachPersonToAccount: jest.fn(async () => undefined),
  }));
  const resolveOrCreateProspect = jest.fn(async (organizationId: string) => {
    log.push('prospect');
    return { organizationId, prospectId: 'prospect-1', subjectId: 's-1', outcome: 'created', externalLeadKey: 'K', reason: 'created' };
  });
  jest.doMock('../../services/prospectIdentity/prospectResolution', () => ({ resolveOrCreateProspect }));
  jest.doMock('../../services/prospectIdentity/personDuplicates', () => ({
    detectAndParkDuplicates: jest.fn(async () => ({ detected: [], parked: 0, alreadyOpen: 0 })),
  }));
  jest.doMock('../../services/leadIntelligence/durableLeadIntelligenceSink', () => ({
    durableLeadIntelligenceSink: { emit: jest.fn(async () => ({ status: 'persisted', leadId: 'lead-1', reason: null, warnings: [], error: null })) },
  }));
  jest.doMock('../../services/prospectProvenance/ingestion/piIngestionContribution', () => ({
    ...(jest.requireActual('../../services/prospectProvenance/ingestion/piIngestionContribution') as object),
    recordPiIngestionContribution: jest.fn(async () => ({ status: 'inserted', id: 'c-1', role: 'originating', roleDowngraded: false })),
  }));
  jest.doMock('../../services/prospectProvenance/identityReconciliation', () => ({
    ...(jest.requireActual('../../services/prospectProvenance/identityReconciliation') as object),
    reconcileVerifiedPersonIdentities: jest.fn(async () => []),
  }));
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pkg = require('../../services/leadIngestion') as typeof import('../../services/leadIngestion');
  pkg.registerBuiltInLeadSources();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const orch = require('../../services/leadIngestion/orchestrator') as typeof import('../../services/leadIngestion/orchestrator');
  return { orch, store, log, addSuppression, isSuppressed, releaseSuppression, resolveOrCreateProspect, ingestSourceRecord, resolveUnifiedPerson };
}

const savedIngestion = process.env.ENABLE_LEAD_INGESTION;
afterEach(() => {
  jest.resetModules();
  if (savedIngestion === undefined) delete process.env.ENABLE_LEAD_INGESTION; else process.env.ENABLE_LEAD_INGESTION = savedIngestion;
});

/** One row per source, in that source's own vocabulary (crm requires its externalId; csv/manual a reference). */
const SOURCES: Array<[string, (extra: Record<string, unknown>) => Record<string, unknown>]> = [
  ['csv', (extra) => ({ referenceId: 'R-1', fullName: 'Dana Example', email: EMAIL, phone: PHONE, ...extra })],
  ['manual', (extra) => ({ referenceId: 'R-1', fullName: 'Dana Example', email: EMAIL, phone: PHONE, ...extra })],
  ['crm', (extra) => ({ externalId: 'CRM-1', fullName: 'Dana Example', email: EMAIL, phone: PHONE, ...extra })],
];

describe.each(SOURCES)('G-2 opt-out preservation through the shared ingestion path - source %s', (source, row) => {
  const ingest = (orch: ReturnType<typeof load>['orch'], org: string, records: Array<Record<string, unknown>>) =>
    orch.ingestLeadBatch({ organizationId: org, source, records });

  it('CONTROL: a row with no opt-out column ingests and records no suppression', async () => {
    const t = load();
    const r = await ingest(t.orch, ORG_A, [row({})]);
    expect(r.outcomes[0].ok).toBe(true);
    expect(t.addSuppression).not.toHaveBeenCalled();
    expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(false);
  });

  it('optOut=yes suppresses ALL channels (email and phone) through addSuppression, csv_import provenance, unsubscribe', async () => {
    const t = load();
    const r = await ingest(t.orch, ORG_A, [row({ optOut: 'Yes' })]);
    expect(r.outcomes[0].ok).toBe(true);
    expect(r.outcomes[0].suppressionsRecorded).toBe(2);
    expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);
    expect((await t.isSuppressed(ORG_A, 'phone', PHONE)).suppressed).toBe(true);
    for (const call of t.addSuppression.mock.calls) {
      expect(call[0]).toMatchObject({ companyId: ORG_A, channel: '*', reason: 'unsubscribe', metadata: { source: `${source}_import` } });
    }
  });

  it('the suppression is written BEFORE the prospect is resolved (and before identity)', async () => {
    const t = load();
    await ingest(t.orch, ORG_A, [row({ optOut: true })]);
    expect(t.log.indexOf('suppression')).toBeGreaterThan(-1);
    expect(t.log.indexOf('suppression')).toBeLessThan(t.log.indexOf('prospect'));
    expect(t.log.indexOf('suppression')).toBeLessThan(t.log.indexOf('identity'));
  });

  it('emailOptOut suppresses email only - phone stays allowed; phoneOptOut the reverse', async () => {
    const t = load();
    await ingest(t.orch, ORG_A, [row({ emailOptOut: 'y' })]);
    expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);
    expect((await t.isSuppressed(ORG_A, 'phone', PHONE)).suppressed).toBe(false);   // control
    const u = load();
    await ingest(u.orch, ORG_A, [row({ phoneOptOut: 'unsubscribed' })]);
    expect((await u.isSuppressed(ORG_A, 'phone', PHONE)).suppressed).toBe(true);
    expect((await u.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(false);   // control
  });

  it('consentWithdrawn records consent_withdrawn on all channels', async () => {
    const t = load();
    await ingest(t.orch, ORG_A, [row({ consentWithdrawn: '1' })]);
    expect(t.addSuppression).toHaveBeenCalledWith(expect.objectContaining({ reason: 'consent_withdrawn', channel: '*' }));
    expect((await t.isSuppressed(ORG_A, 'email', EMAIL))).toEqual({ suppressed: true, reason: 'consent_withdrawn' });
  });

  it('suppression write FAILS -> record refused suppression_write_failed; no prospect, no provenance, no identity', async () => {
    const t = load({ suppressionThrows: true });
    const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
    expect(t.addSuppression).toHaveBeenCalled();                  // scenario: the write was attempted
    expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'suppression_write_failed' });
    expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
    expect(t.ingestSourceRecord).not.toHaveBeenCalled();
    expect(t.resolveUnifiedPerson).not.toHaveBeenCalled();
    // CONTROL: the same failing service never touches a row that carries no opt-out.
    const c = load({ suppressionThrows: true });
    expect((await ingest(c.orch, ORG_A, [row({})])).outcomes[0].ok).toBe(true);
  });

  it('suppression write INCOMPLETE (legacy mirror refused) -> record refused, nothing created', async () => {
    const t = load({ suppressionIncomplete: true });
    const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
    expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'suppression_write_failed' });
    expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
  });

  it('an opt-out with no contactable target for its channel is refused, never imported as contactable', async () => {
    const t = load();
    const r = await ingest(t.orch, ORG_A, [row({ email: null, emailOptOut: 'yes' })]);
    expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'suppression_write_failed' });
    expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
    // Refused BY THE ORCHESTRATOR's own address check, not by a write that throws on a null target
    // (mutation M6 showed the refusal alone could pass for that wrong reason).
    expect(t.addSuppression).not.toHaveBeenCalled();
    // CONTROL: the same row WITH the email records it and ingests.
    const c = load();
    expect((await ingest(c.orch, ORG_A, [row({ emailOptOut: 'yes' })])).outcomes[0].ok).toBe(true);
  });

  it.each(['maybe', 'opt out?', 'si', '2', 'TRUEISH'])('a non yes/no value (%s) refuses the record (server-side strictness), nothing written', async (v) => {
    const t = load();
    const r = await ingest(t.orch, ORG_A, [row({ optOut: v })]);
    expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'normalization_failed' });
    expect(t.addSuppression).not.toHaveBeenCalled();
    expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
  });

  it.each(['true', 'YES', ' y ', '1', 'Opted Out', 'unsubscribed'])('accepted true token %p suppresses', async (v) => {
    const t = load();
    await ingest(t.orch, ORG_A, [row({ optOut: v })]);
    expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);
  });

  it.each(['false', 'No', 'n', '0', '', false, null])('accepted false token %p records nothing and ingests', async (v) => {
    const t = load();
    const r = await ingest(t.orch, ORG_A, [row({ optOut: v })]);
    expect(r.outcomes[0].ok).toBe(true);
    expect(t.addSuppression).not.toHaveBeenCalled();
  });

  describe('tenant isolation', () => {
    it("A's opt-out does not suppress the same email in B, and B's import (optOut=no / no column) cannot clear A's", async () => {
      const t = load();
      await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);      // scenario exists
      expect((await t.isSuppressed(ORG_B, 'email', EMAIL)).suppressed).toBe(false);     // isolation
      const r = await ingest(t.orch, ORG_B, [row({ optOut: 'no' }), row({})]);
      expect(r.outcomes.every((o) => o.ok)).toBe(true);
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);      // A unchanged
      expect((await t.isSuppressed(ORG_B, 'email', EMAIL)).suppressed).toBe(false);
      expect(t.releaseSuppression).not.toHaveBeenCalled();
      // every write was bound to the tenant of its own batch
      expect(t.addSuppression.mock.calls.every((c) => c[0].companyId === ORG_A)).toBe(true);
    });

    it("B's opt-out is written to B only (CONTROL for the direction above)", async () => {
      const t = load();
      await ingest(t.orch, ORG_B, [row({ optOut: 'yes' })]);
      expect((await t.isSuppressed(ORG_B, 'email', EMAIL)).suppressed).toBe(true);
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(false);
    });
  });

  describe('duplicate rows within one import', () => {
    it.each([
      ['opted-out first, then not', [{ optOut: 'yes' }, { optOut: 'no' }]],
      ['not first, then opted-out', [{ optOut: 'no' }, { optOut: 'yes' }]],
      ['opted-out, then no column', [{ optOut: 'yes' }, {}]],
    ])('%s -> the contact ends suppressed', async (_l, extras) => {
      const t = load();
      await ingest(t.orch, ORG_A, extras.map((e) => row(e)));
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);
      expect(t.releaseSuppression).not.toHaveBeenCalled();
    });

    it('two opted-out duplicates -> ONE suppression per (channel, target), not one per row', async () => {
      const t = load();
      await ingest(t.orch, ORG_A, [row({ optOut: 'yes' }), row({ optOut: 'yes' })]);
      expect([...t.store.keys()].sort()).toEqual([key(ORG_A, '*', EMAIL), key(ORG_A, '*', PHONE)].sort());
    });
  });

  describe('re-import of a previously opted-out contact', () => {
    const seed = (t: ReturnType<typeof load>) => {
      // An opt-out recorded by ANOTHER path (an unsubscribe link, a DSAR) before this import.
      t.store.set(key(ORG_A, '*', EMAIL), { companyId: ORG_A, channel: '*', target: EMAIL, reason: 'dsar', active: true, metadata: { origin: 'dsar' } });
    };

    it.each([
      ['no opt-out column', {}],
      ['optOut=no', { optOut: 'no' }],
      ['emailOptOut=false', { emailOptOut: false }],
    ])('%s: ingests, the existing opt-out is neither removed nor overwritten', async (_l, extra) => {
      const t = load();
      seed(t);
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);     // scenario exists
      const r = await ingest(t.orch, ORG_A, [row(extra)]);
      expect(r.outcomes[0].ok).toBe(true);
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toMatchObject({ active: true, reason: 'dsar', metadata: { origin: 'dsar' } });
      expect(t.addSuppression).not.toHaveBeenCalled();
      expect(t.releaseSuppression).not.toHaveBeenCalled();
    });

    it('opt-out persists across a re-import of the same file without the column and with "no"', async () => {
      const t = load();
      await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);     // scenario exists
      const sizeBefore = t.store.size;
      await ingest(t.orch, ORG_A, [row({})]);
      await ingest(t.orch, ORG_A, [row({ optOut: 'no' })]);
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);
      expect((await t.isSuppressed(ORG_A, 'phone', PHONE)).suppressed).toBe(true);
      expect(t.store.size).toBe(sizeBefore);
      expect(t.releaseSuppression).not.toHaveBeenCalled();
    });

    it('re-importing the opted-out file again is idempotent: same keys, no new rows', async () => {
      const t = load();
      await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      const keys = [...t.store.keys()].sort();
      await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect([...t.store.keys()].sort()).toEqual(keys);
    });
  });
});

describe('G-2 source pins', () => {
  const fs = require('fs'); const path = require('path');
  const code = (rel: string) => (fs.readFileSync(path.join(__dirname, rel), 'utf8') as string)
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('the ingestion path never releases a suppression (one-way)', () => {
    for (const f of ['../../services/leadIngestion/orchestrator.ts', '../../services/leadIngestion/adapters/manualAdapter.ts',
      '../../services/leadIngestion/adapters/csvAdapter.ts', '../../services/leadIngestion/adapters/crmAdapter.ts']) {
      expect(code(f)).not.toMatch(/releaseSuppression/);
    }
  });

  it('opt-outs are written through the EXISTING suppressionService, not a new store', () => {
    const src = code('../../services/leadIngestion/orchestrator.ts');
    expect(src).toContain("from '../execution/suppressionService'");
    expect(src).not.toMatch(/ownedDbTable\('(suppression_entries|contact_governance_records)'\)/);
  });
});
