/**
 * CSV GA B-1 — `ingestLeadBatch` honours the ROUTE's already-made tenant gate decision (`tenantGate`), so a
 * general-availability company with no per-company `lead_ingestion` row is not refused AFTER the route admitted it.
 *
 * Never widens access:
 *   - absent `tenantGate` -> exactly today's gate (resolveLeadIngestionGate, the lead_ingestion flag);
 *   - the global kill switch is still checked first, batch-wide and per record;
 *   - a refusing / throwing / malformed tenantGate fails the whole batch closed (`ingestion_disabled`).
 *
 * REAL: ingestLeadBatch, registry, csv adapter, resolveLeadIngestionGate. DOUBLED: the flag service (the
 * lead_ingestion row), identity, account, prospect, provenance, duplicates, sink, contributions, reconciliation.
 */
export {};

const ORG = '00000000-0000-4000-8000-0000000000aa';

function load(opts: { leadIngestionRow: 'absent' | 'enabled' | 'disabled' }) {
  jest.resetModules();
  process.env.ENABLE_LEAD_INGESTION = 'true';
  const evaluateFeatureFlag = jest.fn(async (input: { flagKey: string }) => {
    if (input.flagKey !== 'lead_ingestion') return { enabled: false, reason: 'unexpected_flag' };
    if (opts.leadIngestionRow === 'enabled') return { enabled: true, reason: 'enabled' };
    if (opts.leadIngestionRow === 'disabled') return { enabled: false, reason: 'disabled' };
    return { enabled: false, reason: 'no_flag_row' };
  });
  jest.doMock('../../services/featureFlagService', () => ({ evaluateFeatureFlag }));
  jest.doMock('../../services/prospectIdentity/ingestionBoundary', () => ({
    ingestSourceRecord: jest.fn(async () => ({ sourceRecordId: 'sr-1', outcome: 'created', assertionsRecorded: 1, assertionsAlreadyPresent: 0, canonicalApplied: [], canonicalWithheld: [] })),
  }));
  jest.doMock('../../services/identityResolutionService', () => ({
    ...(jest.requireActual('../../services/identityResolutionService') as object),
    resolveUnifiedPerson: jest.fn(async () => ({ unifiedPersonId: 'person-1', matchedBy: 'email', created: false })),
  }));
  jest.doMock('../../services/prospectIdentity/accountResolution', () => ({
    resolveOrCreateAccount: jest.fn(async () => ({ accountId: null, outcome: 'insufficient_evidence' })),
    attachPersonToAccount: jest.fn(async () => undefined),
  }));
  jest.doMock('../../services/prospectIdentity/prospectResolution', () => ({
    resolveOrCreateProspect: jest.fn(async (organizationId: string) => ({ organizationId, prospectId: 'prospect-1', subjectId: 's-1', outcome: 'created', externalLeadKey: 'K', reason: 'created' })),
  }));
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
  return { orch, evaluateFeatureFlag };
}

const rec = { email: 'dana@example.com', fullName: 'Dana' };
const savedFlag = process.env.ENABLE_LEAD_INGESTION;
afterEach(() => {
  jest.resetModules();
  if (savedFlag === undefined) delete process.env.ENABLE_LEAD_INGESTION; else process.env.ENABLE_LEAD_INGESTION = savedFlag;
});

describe('B-1: the route-made tenant gate decision is honoured', () => {
  it('CONTROL (today, pinned): no lead_ingestion row and NO tenantGate -> every record ingestion_disabled', async () => {
    const t = load({ leadIngestionRow: 'absent' });
    const r = await t.orch.ingestLeadBatch({ organizationId: ORG, source: 'csv', records: [rec] });
    expect(r).toMatchObject({ succeeded: 0, failed: 1 });
    expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'ingestion_disabled' });
    expect(t.evaluateFeatureFlag).toHaveBeenCalledWith(expect.objectContaining({ flagKey: 'lead_ingestion', organizationId: ORG }));
  });

  it('RED-FIRST: an eligible GA company with no lead_ingestion row INGESTS when the route passes its allowed gate', async () => {
    const t = load({ leadIngestionRow: 'absent' });
    const tenantGate = jest.fn(async () => ({ allowed: true, reason: 'entitlement:plan' }));
    const r = await t.orch.ingestLeadBatch({ organizationId: ORG, source: 'csv', records: [rec], tenantGate });
    expect(r).toMatchObject({ succeeded: 1, failed: 0 });
    expect(tenantGate).toHaveBeenCalledTimes(1);
    // The route's decision REPLACES the lead_ingestion read; it is not re-checked differently.
    expect(t.evaluateFeatureFlag).not.toHaveBeenCalled();
  });

  it('never widens: a REFUSING tenantGate (restricted / suspended) fails the whole batch closed with its reason', async () => {
    const t = load({ leadIngestionRow: 'enabled' });
    const r = await t.orch.ingestLeadBatch({
      organizationId: ORG, source: 'csv', records: [rec, rec],
      tenantGate: async () => ({ allowed: false, reason: 'tenant_restricted:disabled' }),
    });
    expect(r).toMatchObject({ succeeded: 0, failed: 2 });
    for (const o of r.outcomes) {
      expect(o).toMatchObject({ ok: false, rejection: 'ingestion_disabled' });
      expect(String(o.error)).toContain('tenant_restricted:disabled');
    }
  });

  it('never widens: a tenantGate that THROWS or answers malformed fails closed', async () => {
    const t = load({ leadIngestionRow: 'enabled' });
    const thrown = await t.orch.ingestLeadBatch({
      organizationId: ORG, source: 'csv', records: [rec],
      tenantGate: async () => { throw new Error('gate read failed'); },
    });
    expect(thrown.outcomes[0]).toMatchObject({ ok: false, rejection: 'ingestion_disabled' });
    const malformed = await t.orch.ingestLeadBatch({
      organizationId: ORG, source: 'csv', records: [rec],
      tenantGate: async () => ({ allowed: 'yes' } as unknown as { allowed: boolean; reason: string }),
    });
    expect(malformed.outcomes[0]).toMatchObject({ ok: false, rejection: 'ingestion_disabled' });
  });

  it('never widens: the global kill switch still closes a batch whose tenantGate says yes', async () => {
    const t = load({ leadIngestionRow: 'enabled' });
    process.env.ENABLE_LEAD_INGESTION = 'false';
    const tenantGate = jest.fn(async () => ({ allowed: true, reason: 'entitlement:plan' }));
    const r = await t.orch.ingestLeadBatch({ organizationId: ORG, source: 'csv', records: [rec], tenantGate });
    expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'ingestion_disabled' });
    expect(tenantGate).not.toHaveBeenCalled();
  });

  it('CONTROL: an enabled lead_ingestion row without tenantGate still ingests exactly as today', async () => {
    const t = load({ leadIngestionRow: 'enabled' });
    const r = await t.orch.ingestLeadBatch({ organizationId: ORG, source: 'csv', records: [rec] });
    expect(r).toMatchObject({ succeeded: 1, failed: 0 });
  });
});
