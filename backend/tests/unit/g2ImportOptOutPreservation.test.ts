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

interface Entry { companyId: string; channel: string; target: string; reason: string; active: boolean; metadata: Record<string, unknown>; createdAt?: string; store?: 'canonical' | 'legacy' }

const norm = (t: string) => t.trim().toLowerCase();
const key = (c: string, ch: string, t: string) => `${c}|${ch}|${norm(t)}`;

function load(opts: { suppressionThrows?: boolean; suppressionIncomplete?: boolean; readFailsClosed?: boolean; readThrows?: boolean; readAnswer?: () => unknown } = {}) {
  jest.resetModules();
  process.env.ENABLE_LEAD_INGESTION = 'true';
  const log: string[] = [];
  const store = new Map<string, Entry>();
  // Every write stamps a NEW created time, like a row being rewritten, so a byte-identical check can tell
  // "left alone" from "rewritten with the same reason".
  let writeSeq = 0;

  const addSuppression = jest.fn(async (input: { companyId: string; channel?: string; target: string; reason: string; metadata?: Record<string, unknown> }) => {
    log.push('suppression');
    if (opts.suppressionThrows) throw new Error('governance write failed');
    const channel = input.channel ?? '*';
    store.set(key(input.companyId, channel, input.target), {
      companyId: input.companyId, channel, target: norm(input.target), reason: input.reason, active: true, metadata: input.metadata ?? {},
      createdAt: `written-${++writeSeq}`, store: 'canonical',
    });
    return opts.suppressionIncomplete
      ? { id: null, canonicalId: 'g-1', legacyRecorded: false, legacyError: 'legacy_write_failed', complete: false }
      : { id: 'l-1', canonicalId: 'g-1', legacyRecorded: true, legacyError: null, complete: true };
  });
  // The answer shape as the tests read it. Malformed answers (readAnswer) are deliberately loose, so every field is
  // `unknown`: the type only declares which keys a test may read (backend-tests typecheck, PR #494).
  type SuppressionReadAnswer = { suppressed?: unknown; reason?: unknown; store?: unknown };
  const isSuppressed = jest.fn(async (companyId: string, channel: string, target: string): Promise<SuppressionReadAnswer> => {
    // The real service's fail-closed shapes: a read it could not complete answers suppressed:true with a
    // `*_failclosed` reason, or (defensively) the call itself rejects.
    if (opts.readThrows) throw new Error('governance read exploded');
    if (opts.readAnswer) return opts.readAnswer() as SuppressionReadAnswer;
    if (opts.readFailsClosed) return { suppressed: true, reason: 'governance_lookup_failed_failclosed', store: 'canonical' };
    const hit = [...store.values()].find((e) => e.active && e.companyId === companyId && (e.channel === '*' || e.channel === channel) && e.target === norm(target));
    // Seeded rows default to the LEGACY store (a suppression_entries row), like the dsar/legal_hold rows of today.
    return hit ? { suppressed: true, reason: hit.reason, store: hit.store ?? 'legacy' } : { suppressed: false };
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
    expect((await t.isSuppressed(ORG_A, 'email', EMAIL))).toMatchObject({ suppressed: true, reason: 'consent_withdrawn' });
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
  describe('an import never OVERWRITES an existing opt-out (read before write)', () => {
    const DSAR: Entry = { companyId: ORG_A, channel: '*', target: EMAIL, reason: 'dsar', active: true, metadata: { origin: 'dsar', ticket: 'D-1' }, createdAt: '2026-01-01T00:00:00.000Z' };
    const seedDsar = (t: ReturnType<typeof load>) => t.store.set(key(ORG_A, '*', EMAIL), { ...DSAR, metadata: { ...DSAR.metadata } });

    it('existing dsar row + import optOut=true -> the row is byte-identical (reason, metadata, created time), counted as preserved', async () => {
      const t = load();
      seedDsar(t);
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toEqual(DSAR);                         // scenario exists
      expect((await t.isSuppressed(ORG_A, '*', EMAIL)).suppressed).toBe(true);
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(r.outcomes[0].ok).toBe(true);
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toEqual(DSAR);                         // untouched
      expect(t.addSuppression.mock.calls.some((c) => c[0].channel === '*' && norm(c[0].target) === EMAIL)).toBe(false);
      expect(r.outcomes[0].suppressionsPreserved).toBe(1);
      // the phone had no restriction, so it IS written: preservation is per (channel, address), not per row
      expect(r.outcomes[0].suppressionsRecorded).toBe(1);
      expect(t.store.get(key(ORG_A, '*', PHONE))).toMatchObject({ reason: 'unsubscribe', metadata: { source: `${source}_import` } });
    });

    // G-S delta LOW (pre-existing race): the standing restriction is RELEASED between the import's read and the end
    // of the record. It used to be skipped as preserved and the import's own opt-out was lost; it is now re-checked.
    it('a concurrent RELEASE of the preserving row -> the re-check sees it gone and writes the import opt-out', async () => {
      const t = load();
      seedDsar(t);
      const real = t.isSuppressed.getMockImplementation()!;
      let firstRead = true;
      t.isSuppressed.mockImplementation(async (companyId: string, channel: string, target: string) => {
        const answer = await real(companyId, channel, target);
        if (firstRead && channel === '*' && norm(target) === EMAIL) {
          firstRead = false;
          t.store.get(key(ORG_A, '*', EMAIL))!.active = false;   // an operator's release lands right after this read
        }
        return answer;
      });
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(firstRead).toBe(false);                                                       // scenario: the race happened
      expect(r.outcomes[0].ok).toBe(true);
      expect(t.addSuppression).toHaveBeenCalledWith(expect.objectContaining({ channel: '*', target: EMAIL, reason: 'unsubscribe' }));
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);
      expect(r.outcomes[0].suppressionsPreserved).toBeUndefined();
    });

    it('CONTROL (race): the preserving row still stands at the re-check -> left byte-identical, counted as preserved', async () => {
      const t = load();
      seedDsar(t);
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toEqual(DSAR);
      expect(r.outcomes[0].suppressionsPreserved).toBe(1);
    });

    it('CONTROL: no existing row -> written, nothing counted as preserved', async () => {
      const t = load();
      expect(t.store.size).toBe(0);                                                       // scenario: nothing there
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toMatchObject({ reason: 'unsubscribe', createdAt: expect.stringMatching(/^written-/) });
      expect(r.outcomes[0].suppressionsPreserved).toBeUndefined();
      expect(r.outcomes[0].suppressionsRecorded).toBe(2);
    });

    it('a wider existing restriction (*) covers a narrower import (emailOptOut) -> preserved, not rewritten', async () => {
      const t = load();
      seedDsar(t);
      const r = await ingest(t.orch, ORG_A, [row({ emailOptOut: 'yes' })]);
      expect(r.outcomes[0]).toMatchObject({ ok: true, suppressionsPreserved: 1 });
      expect(t.addSuppression).not.toHaveBeenCalled();
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toEqual(DSAR);
    });

    it('a NARROWER existing restriction (email only) does not cover an all-channel import -> * is written, the email row untouched', async () => {
      const t = load();
      const EMAIL_ONLY: Entry = { ...DSAR, channel: 'email', reason: 'manual', metadata: { origin: 'operator' } };
      t.store.set(key(ORG_A, 'email', EMAIL), { ...EMAIL_ONLY, metadata: { ...EMAIL_ONLY.metadata } });
      expect((await t.isSuppressed(ORG_A, 'email', EMAIL)).suppressed).toBe(true);        // scenario exists
      expect((await t.isSuppressed(ORG_A, '*', EMAIL)).suppressed).toBe(false);           // ... and does not cover '*'
      await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toMatchObject({ reason: 'unsubscribe' });
      expect(t.store.get(key(ORG_A, 'email', EMAIL))).toEqual(EMAIL_ONLY);
    });

    it('a TEMPORARY restriction (deferred) does not stand in for an opt-out -> the opt-out is still recorded', async () => {
      const t = load();
      t.store.set(key(ORG_A, '*', EMAIL), { ...DSAR, reason: 'deferred', metadata: {}, store: 'canonical' });
      expect((await t.isSuppressed(ORG_A, '*', EMAIL)).reason).toBe('deferred');          // scenario exists
      await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(t.addSuppression).toHaveBeenCalledWith(expect.objectContaining({ channel: '*', target: EMAIL, reason: 'unsubscribe' }));
    });

    it("another tenant's restriction does not count as preserved here -> A's opt-out is written", async () => {
      const t = load();
      t.store.set(key(ORG_B, '*', EMAIL), { ...DSAR, companyId: ORG_B });
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(r.outcomes[0].suppressionsPreserved).toBeUndefined();
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toMatchObject({ reason: 'unsubscribe' });
      expect(t.store.get(key(ORG_B, '*', EMAIL))).toEqual({ ...DSAR, companyId: ORG_B });
    });

    it('the existing-state read FAILS CLOSED -> row refused suppression_write_failed; nothing written, nothing created', async () => {
      const t = load({ readFailsClosed: true });
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(t.isSuppressed).toHaveBeenCalled();                                          // scenario: the read happened
      expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'suppression_write_failed' });
      expect(t.addSuppression).not.toHaveBeenCalled();
      expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
      expect(t.resolveUnifiedPerson).not.toHaveBeenCalled();
      // CONTROL: the same failing read never touches a row with no opt-out.
      const c = load({ readFailsClosed: true });
      expect((await ingest(c.orch, ORG_A, [row({})])).outcomes[0].ok).toBe(true);
    });

    it.each([
      ['undefined', () => undefined],
      ['an empty object', () => ({})],
      ['suppressed as a string', () => ({ suppressed: 'false' })],
    ])('a MALFORMED read answer (%s) -> row refused, never read as "absent"', async (_l, answer) => {
      const t = load({ readAnswer: answer });
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(t.isSuppressed).toHaveBeenCalled();                                          // scenario: the read happened
      expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'suppression_write_failed' });
      expect(t.addSuppression).not.toHaveBeenCalled();
      expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
    });

    it('the existing-state read THROWS -> row refused, never read as "absent"', async () => {
      const t = load({ readThrows: true });
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'suppression_write_failed' });
      expect(t.addSuppression).not.toHaveBeenCalled();
      expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
    });
  });
  describe('C-1: only an OBJECTION or do-not-contact covers an import opt-out (allow-list)', () => {
    const seed = (t: ReturnType<typeof load>, reason: string, store: 'canonical' | 'legacy') =>
      t.store.set(key(ORG_A, '*', EMAIL), { companyId: ORG_A, channel: '*', target: EMAIL, reason, active: true, metadata: { origin: 'seed' }, createdAt: 'seeded', store });

    it.each([
      ['canonical bounce_hard (a broken address a correction fixes)', 'bounce_hard', 'canonical'],
      ['canonical invalid_contact (our data is wrong, not their refusal)', 'invalid_contact', 'canonical'],
      ['legacy bounce', 'bounce', 'legacy'],
      ['an UNKNOWN canonical type', 'some_future_type', 'canonical'],
      ['an UNKNOWN legacy reason', 'some_future_reason', 'legacy'],
    ] as const)('existing %s -> the opt-out is STILL written', async (_l, reason, store) => {
      const t = load();
      seed(t, reason, store);
      expect(await t.isSuppressed(ORG_A, '*', EMAIL)).toMatchObject({ suppressed: true, reason, store });   // scenario exists
      const r = await ingest(t.orch, ORG_A, [row({ optOut: 'yes' })]);
      expect(r.outcomes[0].ok).toBe(true);
      expect(t.addSuppression).toHaveBeenCalledWith(expect.objectContaining({ companyId: ORG_A, channel: '*', target: EMAIL, reason: 'unsubscribe' }));
      expect(r.outcomes[0].suppressionsPreserved).toBeUndefined();
    });

    it.each([
      ['canonical unsubscribe', 'unsubscribe', 'canonical'],
      ['canonical consent_withdrawn', 'consent_withdrawn', 'canonical'],
      ['canonical complaint', 'complaint', 'canonical'],
      ['canonical dnc_permanent', 'dnc_permanent', 'canonical'],
      ['legacy dsar (erasure)', 'dsar', 'legacy'],
      ['legacy legal_hold', 'legal_hold', 'legacy'],
      ['legacy manual (explicit do-not-contact)', 'manual', 'legacy'],
      ['legacy unsubscribe', 'unsubscribe', 'legacy'],
    ] as const)('CONTROL: existing %s -> preserved untouched, nothing written for it', async (_l, reason, store) => {
      const t = load();
      seed(t, reason, store);
      const before = { ...t.store.get(key(ORG_A, '*', EMAIL)) };
      const r = await ingest(t.orch, ORG_A, [row({ emailOptOut: 'yes' })]);
      expect(r.outcomes[0]).toMatchObject({ ok: true, suppressionsPreserved: 1 });
      expect(t.addSuppression).not.toHaveBeenCalled();
      expect(t.store.get(key(ORG_A, '*', EMAIL))).toEqual(before);
    });

    it.each(['dsar', 'unsubscribe'])('a suppressed answer that names NO store (reason %p) is not trusted to cover -> the opt-out is written', async (reason) => {
      const t = load({ readAnswer: () => ({ suppressed: true, reason }) });
      expect(await t.isSuppressed(ORG_A, '*', EMAIL)).toEqual({ suppressed: true, reason });   // scenario: no `store` key
      const r = await ingest(t.orch, ORG_A, [row({ emailOptOut: 'yes' })]);
      expect(r.outcomes[0].ok).toBe(true);
      expect(t.addSuppression).toHaveBeenCalledWith(expect.objectContaining({ channel: 'email', target: EMAIL }));
      expect(r.outcomes[0].suppressionsPreserved).toBeUndefined();
    });

    it('canonical dnc_channel on the SAME channel covers that channel (control for the channel-specific DNC)', async () => {
      const t = load();
      t.store.set(key(ORG_A, 'email', EMAIL), { companyId: ORG_A, channel: 'email', target: EMAIL, reason: 'dnc_channel', active: true, metadata: {}, createdAt: 'seeded', store: 'canonical' });
      const r = await ingest(t.orch, ORG_A, [row({ emailOptOut: 'yes' })]);
      expect(r.outcomes[0]).toMatchObject({ ok: true, suppressionsPreserved: 1 });
      expect(t.addSuppression).not.toHaveBeenCalled();
    });
  });

  describe('C-2: a variant opt-out key is REFUSED, never silently ignored', () => {
    it.each([
      'opt_out', 'OptOut', 'optout', 'Opt-Out', 'opt out', 'email_opt_out', 'EmailOptOut', 'phone_opt_out',
      'unsubscribed', 'unsubscribe', 'Unsubscribed', 'doNotContact', 'do_not_contact', 'Do Not Contact', 'DoNotContact',
      'consent_withdrawn', 'ConsentWithdrawn', 'dnc', 'DNC', 'HasOptedOutOfEmail', 'Unsubscribed from all email',
      // delta D1-1: the standard Salesforce / Dynamics do-not fields
      'DoNotCall', 'DoNotEmail', 'DoNotPhone', 'DoNotBulkEmail', 'donotsms',
      // delta LOW: '.' and '/' separators
      'Opt.Out', 'opt/out', 'Do.Not.Contact',
      // delta 2 D2-1: a key that merely STARTS WITH an accepted field is not that field (exact match only)
      'optOutReason', 'emailOptOutDate', 'phoneOptOutSource', 'consentWithdrawnAt',
    ])('key %p -> row refused, the key and the four accepted fields named; nothing written or created', async (k) => {
      const t = load();
      const r = await ingest(t.orch, ORG_A, [row({ [k]: true })]);
      expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'normalization_failed' });
      expect(r.outcomes[0].error).toContain(`'${k}'`);
      for (const f of ['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn']) expect(r.outcomes[0].error).toContain(f);
      expect(t.addSuppression).not.toHaveBeenCalled();
      expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
    });

    it.each([
      'GDPR_Consent', 'marketing_consent', 'Consent', 'consentGiven', 'HasConsented', 'email_opt_in', 'OptIn', 'opt-in', 'SMS.Opt.In',
    ])('inverted-polarity key %p (consent / opt-in) -> row refused as unsupported, the four opt-out fields named (safe default)', async (k) => {
      const t = load();
      const r = await ingest(t.orch, ORG_A, [row({ [k]: false })]);
      expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'normalization_failed' });
      expect(r.outcomes[0].error).toContain(`'${k}'`);
      expect(r.outcomes[0].error).toContain('not supported');
      for (const f of ['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn']) expect(r.outcomes[0].error).toContain(f);
      expect(t.addSuppression).not.toHaveBeenCalled();
      expect(t.resolveOrCreateProspect).not.toHaveBeenCalled();
    });

    // delta 2: the message must not ASSERT the column is an opt-out - the screen over-matches (TodoNotes).
    const refusalText = (k: string) => `Column '${k}' may be an opt-out or consent field and is not supported by this import. Use one of: optOut, emailOptOut, phoneOptOut, consentWithdrawn, or rename the column.`;
    it.each([
      ['an opt-out spelling', 'opt_out'],
      ['a consent spelling', 'GDPR_Consent'],
      ['an OVER-MATCH (TodoNotes contains "donot")', 'TodoNotes'],
    ])('the refusal for %s is the exact "may be" text', async (_l, k) => {
      const t = load();
      const r = await ingest(t.orch, ORG_A, [row({ [k]: 'x' })]);
      expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'normalization_failed' });
      expect(r.outcomes[0].error).toBe(refusalText(k));
      expect(r.outcomes[0].error).not.toMatch(/looks like an opt-out|is a consent/);
    });

    it.each(['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn'])('CONTROL: the exact field %p is accepted', async (f) => {
      const t = load();
      expect((await ingest(t.orch, ORG_A, [row({ [f]: 'yes' })])).outcomes[0].ok).toBe(true);
    });

    it('CONTROL: an unrelated extra column is still accepted (and, on csv, reported as ignored)', async () => {
      const t = load();
      const r = await ingest(t.orch, ORG_A, [row({ Notes: 'met at a conference', 'Lead Owner': 'sam' })]);
      expect(r.outcomes[0].ok).toBe(true);
      if (source === 'csv') expect(r.outcomes[0].ignoredColumns).toEqual(['Notes', 'Lead Owner']);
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

describe('phone country code: the as-typed number reaches identity resolution as an alternate', () => {
  it('csv row with phoneCountryCode -> resolveUnifiedPerson gets the E.164 phone AND the typed form as phoneAlternates', async () => {
    const t = load();
    const r = await t.orch.ingestLeadBatch({
      organizationId: ORG_A, source: 'csv',
      records: [{ referenceId: 'R-9', fullName: 'Dana Example', phone: '07700 900123', phoneCountryCode: '+44' }],
    });
    expect(r.outcomes[0].ok).toBe(true);
    const arg = (t.resolveUnifiedPerson.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(arg.phone).toBe('+447700900123');
    expect(arg.phoneAlternates).toEqual(['07700900123']);
  });

  it('CONTROL: no country code -> no alternates passed (null), phone as supplied', async () => {
    const t = load();
    await t.orch.ingestLeadBatch({
      organizationId: ORG_A, source: 'csv',
      records: [{ referenceId: 'R-10', fullName: 'Dana Example', phone: '07700 900123' }],
    });
    const arg = (t.resolveUnifiedPerson.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(arg.phone).toBe('07700 900123');
    expect(arg.phoneAlternates ?? null).toBeNull();
  });
});
