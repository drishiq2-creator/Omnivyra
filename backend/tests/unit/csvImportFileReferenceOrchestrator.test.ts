/**
 * Owner UAT 3 (2026-12-07) - ingestLeadBatch carries the CSV import file reference (sanitized by the route) to the
 * lead-level provenance writer (prospect_source_contributions.source_metadata), and to nothing else.
 *
 * Harness copied from r30OrchestratorProspectOutcome.test.ts (REAL: ingestLeadBatch, registry, csv adapter; DOUBLED:
 * identity, account, prospect resolution, provenance boundary, duplicates, flags, sink, contribution writer).
 */
export {};

const ORG = '00000000-0000-4000-8000-0000000000aa';
const REF = 'imp_0123456789abcdef01234567';

type Verdict = 'created' | 'matched' | 'insufficient_evidence';

function load(verdictFor: Record<string, Verdict>, opts: { provenanceThrows?: boolean } = {}) {
  const contribution = jest.fn(async (_input: Record<string, unknown>) => ({ status: 'inserted', id: 'c-1', role: 'originating', roleDowngraded: false }));
  jest.resetModules();
  process.env.ENABLE_LEAD_INGESTION = 'true';
  jest.doMock('../../services/featureFlagService', () => ({
    evaluateFeatureFlag: jest.fn(async () => ({ enabled: true, reason: 'test' })),
  }));
  jest.doMock('../../services/prospectIdentity/ingestionBoundary', () => ({
    ingestSourceRecord: jest.fn(async () => { if (opts.provenanceThrows) throw new Error('provenance down'); return ({
      sourceRecordId: 'sr-1', outcome: 'created', assertionsRecorded: 1, assertionsAlreadyPresent: 0,
      canonicalApplied: [], canonicalWithheld: [],
    }); }),
  }));
  jest.doMock('../../services/identityResolutionService', () => ({
    resolveUnifiedPerson: jest.fn(async () => ({ unifiedPersonId: 'person-1', matchedBy: 'email', created: false })),
  }));
  jest.doMock('../../services/prospectIdentity/accountResolution', () => ({
    resolveOrCreateAccount: jest.fn(async () => ({ accountId: 'account-1', outcome: 'created' })),
    attachPersonToAccount: jest.fn(async () => undefined),
  }));
  const resolver = jest.fn(async (organizationId: string, input: { fullName?: string | null }) => {
    const verdict = verdictFor[input?.fullName ?? ''] ?? 'matched';
    return {
      organizationId,
      prospectId: verdict === 'insufficient_evidence' ? null : `prospect-${input?.fullName}`,
      subjectId: 'subject-1', outcome: verdict, externalLeadKey: 'K', reason: verdict,
    };
  });
  jest.doMock('../../services/prospectIdentity/prospectResolution', () => ({ resolveOrCreateProspect: resolver }));
  jest.doMock('../../services/prospectIdentity/personDuplicates', () => ({
    detectAndParkDuplicates: jest.fn(async () => ({ detected: [], parked: 0, alreadyOpen: 0 })),
  }));
  jest.doMock('../../services/leadIntelligence/durableLeadIntelligenceSink', () => ({
    durableLeadIntelligenceSink: {
      emit: jest.fn(async () => ({ status: 'persisted', leadId: 'lead-1', reason: null, warnings: [], error: null })),
    },
  }));
  jest.doMock('../../services/prospectProvenance/ingestion/piIngestionContribution', () => ({
    ...(jest.requireActual('../../services/prospectProvenance/ingestion/piIngestionContribution') as object),
    recordPiIngestionContribution: contribution,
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
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { tallyProspectOutcomes } = require('../../../lib/prospects/prospectOutcomeTally') as typeof import('../../../lib/prospects/prospectOutcomeTally');
  return { orch, tallyProspectOutcomes, resolver, contribution };
}

const rec = (name: string) => ({ referenceId: 'ref-' + name, fullName: name, email: name.toLowerCase() + '@x.example' });

const savedIngestion = process.env.ENABLE_LEAD_INGESTION;
afterEach(() => {
  jest.resetModules();
  jest.dontMock('../../services/prospectIdentity/prospectResolution');
  if (savedIngestion === undefined) delete process.env.ENABLE_LEAD_INGESTION; else process.env.ENABLE_LEAD_INGESTION = savedIngestion;
});

describe('the batch file reference reaches lead-level provenance', () => {
  it('RED-FIRST: every record contribution receives the batch importFile', async () => {
    const { orch, contribution } = load({ A: 'created', B: 'matched' });
    const r = await orch.ingestLeadBatch({ organizationId: ORG, source: 'csv', records: [rec('A'), rec('B')], importFile: { fileName: 'leads.csv', batchRef: REF } });
    expect(r.succeeded).toBe(2);
    expect(contribution).toHaveBeenCalledTimes(2);
    for (const call of contribution.mock.calls) expect(call[0].importFile).toEqual({ fileName: 'leads.csv', batchRef: REF });
  });

  it('it is never written into the record or the evidence payload', async () => {
    const { orch } = load({ A: 'created' });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const boundary = require('../../services/prospectIdentity/ingestionBoundary') as { ingestSourceRecord: jest.Mock };
    await orch.ingestLeadBatch({ organizationId: ORG, source: 'csv', records: [rec('A')], importFile: { fileName: 'leads.csv', batchRef: REF } });
    expect(JSON.stringify(boundary.ingestSourceRecord.mock.calls)).not.toContain('leads.csv');
    expect(JSON.stringify(boundary.ingestSourceRecord.mock.calls)).not.toContain(REF);
  });

  it('CONTROL: without it the contribution input has no importFile key', async () => {
    const { orch, contribution } = load({ A: 'created' });
    await orch.ingestLeadBatch({ organizationId: ORG, source: 'csv', records: [rec('A')] });
    expect(contribution).toHaveBeenCalledTimes(1);
    expect(contribution.mock.calls[0][0]).not.toHaveProperty('importFile');
  });
});
