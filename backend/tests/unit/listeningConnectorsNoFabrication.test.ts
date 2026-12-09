/**
 * PL-212 (CT, 2026-12-09): every lead-listening connector returned a FIXED fabricated post (facebook.com/mock-<region>-1,
 * u/mock_<region>, ...) for every search; the lead job then ran AI qualification (qualifyLead) on it and stored it as a
 * listening signal. Every connector without a real, authorised source now refuses with a typed
 * LISTENING_CONNECTOR_NOT_IMPLEMENTED: no fabricated row, no AI qualification spend, nothing stored, and no
 * unimplemented platform is advertised as a public listening source. Mocked DB / AI (fixtures only).
 */
type Row = Record<string, any>;
const updates: Row[] = [];
let jobRow: Row;

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (_t: string) => {
    const b: any = {
      select: () => b, eq: () => b, in: () => b, order: () => b, limit: () => b, maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({ data: jobRow, error: null }),
      update: (p: Row) => {
        updates.push(p);
        const u: any = { eq: () => u, select: () => u, maybeSingle: async () => ({ data: null, error: null }), single: async () => ({ data: null, error: null }),
          then: (ok: any, ko: any) => Promise.resolve({ data: null, error: null }).then(ok, ko) };
        return u;
      },
      insert: async () => ({ data: null, error: null }),
      upsert: async () => ({ data: null, error: null }),
      then: (ok: any, ko: any) => Promise.resolve({ data: [], error: null }).then(ok, ko),
    };
    return b;
  },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) } }));
jest.mock('@/backend/services/context/canonicalProfileAdapter', () => ({ getCanonicalProfile: jest.fn(async () => ({})) }), { virtual: true });
jest.mock('../../services/contextResolver', () => ({ buildUnifiedContext: jest.fn(async () => '') }));
const mockQualify = jest.fn();
const mockPredictive = jest.fn();
const mockWriteSignal = jest.fn();
const mockDeduct = jest.fn();
jest.mock('../../services/leadQualifier', () => ({ qualifyLead: (...a: unknown[]) => mockQualify(...a) }));
jest.mock('../../services/leadPredictiveQualifier', () => ({ qualifyPredictiveLead: (...a: unknown[]) => mockPredictive(...a) }));
jest.mock('../../services/canonicalLeadSignalService', () => ({ writeLeadSignal: (...a: unknown[]) => mockWriteSignal(...a) }));
jest.mock('../../services/prospectProvenance/communityBridge', () => ({ bridgeScheduledDetectionSignal: jest.fn() }));
jest.mock('../../services/creditExecutionService', () => ({ deductCreditsIfValueAwaited: (...a: unknown[]) => mockDeduct(...a) }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn() }));
jest.mock('../../services/leadClusterService', () => ({ generateIntentClusters: jest.fn(async () => []) }));

import { getConnector, getPublicListeningPlatforms, getSupportedPlatforms, LISTENING_CONNECTOR_NOT_IMPLEMENTED, ListeningConnectorNotImplementedError } from '../../services/postDiscoveryConnectors';
import { processLeadJobV1 } from '../../services/leadJobProcessor';

const PLATFORMS = ['facebook', 'instagram', 'twitter', 'x', 'linkedin', 'hackernews', 'reddit'];

beforeEach(() => { updates.length = 0; mockQualify.mockReset(); mockPredictive.mockReset(); mockWriteSignal.mockReset(); mockDeduct.mockReset(); });

describe('PL-212: no listening connector fabricates posts', () => {
  it.each(PLATFORMS)('CRITICAL: %s refuses with LISTENING_CONNECTOR_NOT_IMPLEMENTED and returns no row', async (p) => {
    const connector = getConnector(p);
    expect(connector).not.toBeNull();
    const err = await connector!({ region: 'IN', keywords: ['crm'] }).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(ListeningConnectorNotImplementedError);
    expect(err.code).toBe(LISTENING_CONNECTOR_NOT_IMPLEMENTED);
  });

  it('CRITICAL: no unimplemented platform is advertised as a public listening source or as supported', () => {
    expect(getPublicListeningPlatforms()).toEqual([]);
    expect(getSupportedPlatforms()).toEqual([]);
  });

  it('CRITICAL: a lead job over every platform makes NO AI qualification, writes NO signal, spends NO credits, and ends FAILED with the typed reason', async () => {
    jobRow = { id: 'job-1', company_id: 'co-1', status: 'PENDING', mode: 'REACTIVE', platforms: ['facebook', 'linkedin', 'twitter'], regions: ['IN'], keywords: ['crm'], context_payload: null };
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    await processLeadJobV1('job-1');
    expect(mockQualify).not.toHaveBeenCalled();
    expect(mockPredictive).not.toHaveBeenCalled();
    expect(mockWriteSignal).not.toHaveBeenCalled();
    expect(mockDeduct).not.toHaveBeenCalled();
    // The FINAL status update (G NB: assert on its own fields, not on the whole update log).
    const final = updates.filter((u) => 'completed_at' in u).pop();
    expect(final).toMatchObject({ status: 'FAILED', progress_stage: 'FINISHED', confidence_index: null });
    expect(final!.error).toMatch(/^facebook: LISTENING_CONNECTOR_NOT_IMPLEMENTED/);
    expect(final!.error).toMatch(/linkedin: LISTENING_CONNECTOR_NOT_IMPLEMENTED/);
  });
});
