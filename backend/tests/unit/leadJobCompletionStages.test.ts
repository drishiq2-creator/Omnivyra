/**
 * PL-212 G delta 2 (N-3, N-4): a COMPLETED lead job ends at progress_stage FINISHED, set AFTER clustering, and a
 * failing stage write (error returned OR thrown) never rewrites the COMPLETED job as FAILED. Driven through the real
 * processLeadJobV1 with an implemented-looking connector that finds nothing (so the job completes without AI work).
 * Mocked DB / connector (fixtures only).
 */
type Row = Record<string, any>;
const updates: Row[] = [];
let jobRow: Row;
let stageFailure: null | 'error' | 'throw' = null;
const order: string[] = [];

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (_t: string) => {
    const b: any = {
      select: () => b, eq: () => b, in: () => b, order: () => b, limit: () => b,
      maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({ data: jobRow, error: null }),
      update: (p: Row) => {
        updates.push(p);
        if (p.progress_stage) order.push(`stage:${p.progress_stage}`);
        if (p.status) order.push(`status:${p.status}`);
        const isPostStatusStage = Object.keys(p).length === 1 && (p.progress_stage === 'FINISHED' || p.progress_stage === 'CLUSTERING');
        const u: any = {
          eq: () => {
            if (isPostStatusStage && stageFailure === 'throw') throw new Error('stage write exploded');
            return u;
          },
          select: () => u,
          then: (ok: any, ko: any) => Promise.resolve(
            isPostStatusStage && stageFailure === 'error' ? { data: null, error: { message: 'stage write refused' } } : { data: [{ id: 'job-1' }], error: null },
          ).then(ok, ko),
        };
        return u;
      },
      insert: async () => ({ data: null, error: null }),
      then: (ok: any, ko: any) => Promise.resolve({ data: [], error: null }).then(ok, ko),
    };
    return b;
  },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) } }));
jest.mock('@/backend/services/context/canonicalProfileAdapter', () => ({ getCanonicalProfile: jest.fn(async () => ({})) }), { virtual: true });
jest.mock('../../services/contextResolver', () => ({ buildUnifiedContext: jest.fn(async () => '') }));
jest.mock('../../services/leadQualifier', () => ({ qualifyLead: jest.fn() }));
jest.mock('../../services/leadPredictiveQualifier', () => ({ qualifyPredictiveLead: jest.fn() }));
jest.mock('../../services/canonicalLeadSignalService', () => ({ writeLeadSignal: jest.fn() }));
jest.mock('../../services/prospectProvenance/communityBridge', () => ({ bridgeScheduledDetectionSignal: jest.fn() }));
jest.mock('../../services/creditExecutionService', () => ({ deductCreditsIfValueAwaited: jest.fn() }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn() }));
jest.mock('../../services/leadClusterService', () => ({ generateIntentClusters: jest.fn(async () => { order.push('clustering'); return []; }) }));
// An implemented-looking connector that finds nothing: the job completes (no failure, nothing to qualify).
jest.mock('../../services/postDiscoveryConnectors', () => ({ getConnector: () => async () => [] }));

import { processLeadJobV1 } from '../../services/leadJobProcessor';

beforeEach(() => {
  updates.length = 0; order.length = 0; stageFailure = null;
  jobRow = { id: 'job-1', company_id: 'co-1', status: 'PENDING', mode: 'REACTIVE', platforms: ['reddit'], regions: ['IN'], keywords: ['crm'], context_payload: null };
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('N-3: a COMPLETED job ends at FINISHED, after clustering', () => {
  it('status COMPLETED, then CLUSTERING, then clustering runs, then FINISHED (the last stage write)', async () => {
    await processLeadJobV1('job-1');
    const tail = order.slice(order.indexOf('status:COMPLETED'));
    expect(tail).toEqual(['status:COMPLETED', 'stage:CLUSTERING', 'clustering', 'stage:FINISHED']);
  });
});

describe('N-4: a failing stage write never turns a COMPLETED job into FAILED', () => {
  it.each(['error', 'throw'] as const)('CRITICAL: stage write %s -> status stays COMPLETED, no FAILED write, the failure is logged', async (mode) => {
    stageFailure = mode;
    await processLeadJobV1('job-1');
    expect(order).toContain('status:COMPLETED');
    expect(order).not.toContain('status:FAILED');
    expect(updates.some((u) => u.status === 'FAILED')).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/progress_stage update (failed|threw) \(job status unchanged\)/), expect.anything());
  });
});
