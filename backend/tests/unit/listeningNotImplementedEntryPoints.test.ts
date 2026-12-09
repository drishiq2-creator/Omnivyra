/**
 * PL-212 G non-blocking fixes (CT, 2026-12-09): with NO listening connector implemented, nothing upstream may pretend
 * listening works.
 *   NB-1 the scheduled lead detection (07:00/18:00) enqueues nothing (it would create one FAILED job per company and
 *        burn each company's 2-per-24h throttle) and says so;
 *   NB-2 POST /api/leads/job/create refuses an unimplemented platform with a typed 422 BEFORE any insert or queueing;
 *   NB-3 GET /api/active-leads/context marks a connected-but-unimplemented platform 'connected_not_listenable', never
 *        a recommended listening source.
 * Mocked DB / queue (fixtures only).
 */
type Row = Record<string, any>;
const dbCalls: string[] = [];
const queued: unknown[] = [];

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/userContextService', () => ({
  enforceCompanyAccess: jest.fn(async () => ({ userId: 'u-1' })),
  resolveUserContext: jest.fn(async () => ({ userId: 'u-1', defaultCompanyId: 'co-1' })),
}));
const chain = (table: string) => {
  const b: any = {
    select: () => b, eq: () => b, in: () => b, gt: () => b, not: () => b, order: () => b, limit: () => b,
    maybeSingle: async () => ({ data: null, error: null }),
    single: async () => ({ data: { id: 'job-1' }, error: null }),
    insert: (p: unknown) => { dbCalls.push(`insert:${table}`); return { select: () => ({ single: async () => ({ data: { id: 'job-1' }, error: null }) }), then: (ok: any) => Promise.resolve({ data: [p], error: null }).then(ok) }; },
    then: (ok: any, ko: any) => { dbCalls.push(`read:${table}`); return Promise.resolve({ data: [], error: null, count: 0 }).then(ok, ko); },
  };
  return b;
};
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => chain(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => chain(t) }));
jest.mock('../../queue/jobQueue', () => ({ jobQueue: { add: jest.fn(async (...a: unknown[]) => { queued.push(a); }), addBulk: jest.fn(async (a: unknown) => { queued.push(a); }) } }));
jest.mock('../../middleware/queueBackpressure', () => ({ safeEnqueue: jest.fn(async (...a: unknown[]) => { queued.push(a); return true; }) }));
jest.mock('../../queue/leadQueueObservability', () => ({ recordLeadQueueEnqueue: jest.fn() }));
jest.mock('../../services/platformTokenService', () => ({ getPlatformsWithTokensForOrg: jest.fn(async () => ['linkedin', 'twitter']) }));
// The implemented set is controllable (default EMPTY = today's reality); mixed-list cases set it explicitly.
let mockImplemented = new Set<string>();
jest.mock('../../services/postDiscoveryConnectors', () => ({
  ...jest.requireActual('../../services/postDiscoveryConnectors'),
  isListeningPlatformImplemented: (p: string) => mockImplemented.has(String(p).toLowerCase()),
  getPublicListeningPlatforms: () => ['twitter', 'reddit', 'hackernews'].filter((p) => mockImplemented.has(p)),
}));
jest.mock('@/backend/services/context/canonicalProfileAdapter', () => ({ getCanonicalProfile: jest.fn(async () => ({ industry_list: ['saas'] })) }), { virtual: true });

import createJob from '../../../pages/api/leads/job/create';
import activeLeadsContext from '../../../pages/api/active-leads/context';
import { enqueueScheduledLeadDetection } from '../../scheduler/schedulerIntelligenceJobs';

function call(handler: any, req: Row) {
  return new Promise<{ status: number; body: Row }>((resolve) => {
    const res: any = {
      statusCode: 200, setHeader: () => undefined,
      status: (c: number) => { res.statusCode = c; return res; },
      json: (b: Row) => { resolve({ status: res.statusCode, body: b }); return res; },
    };
    void handler({ headers: {}, query: {}, ...req }, res);
  });
}

beforeEach(() => { dbCalls.length = 0; queued.length = 0; mockImplemented = new Set(); });

describe('NB-2: POST /api/leads/job/create refuses an unimplemented platform before anything is written', () => {
  it('CRITICAL: 422 LISTENING_CONNECTOR_NOT_IMPLEMENTED, no row inserted, nothing queued', async () => {
    const r = await call(createJob, { method: 'POST', body: { companyId: 'co-1', platforms: ['linkedin', 'reddit'], regions: ['IN'], keywords: ['crm'] } });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'LISTENING_CONNECTOR_NOT_IMPLEMENTED', platforms: ['linkedin', 'reddit'] });
    expect(dbCalls.filter((c) => c.startsWith('insert:'))).toEqual([]);
    expect(queued).toHaveLength(0);
  });
});

describe('NB-a / NB-e: mixed lists and request-shape order on job create', () => {
  it('NB-a: a MIXED list is refused naming ONLY the unimplemented platform', async () => {
    mockImplemented = new Set(['reddit']);
    const r = await call(createJob, { method: 'POST', body: { companyId: 'co-1', platforms: ['linkedin', 'reddit'], regions: ['IN'], keywords: [] } });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'LISTENING_CONNECTOR_NOT_IMPLEMENTED', platforms: ['linkedin'] });
    expect(dbCalls.filter((c) => c.startsWith('insert:'))).toEqual([]);
  });
  it('NB-e: an invalid request shape (no region) is a 400 BEFORE the 422', async () => {
    const r = await call(createJob, { method: 'POST', body: { companyId: 'co-1', platforms: ['linkedin'], regions: [], keywords: [] } });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/region/i);
  });
});

describe('NB-1: scheduled lead detection enqueues nothing while no connector is implemented', () => {
  it('CRITICAL: returns enqueued 0, reads no company, inserts no job, queues nothing', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const r = await enqueueScheduledLeadDetection();
    expect(r).toEqual({ enqueued: 0, errors: [] });
    expect(dbCalls).toEqual([]);
    expect(queued).toHaveLength(0);
    expect(info).toHaveBeenCalledWith('[scheduledLeadDetection] skipped: no implemented listening connector', expect.anything());
    info.mockRestore();
  });
});

describe('NB-3: GET /api/active-leads/context never offers an unimplemented platform as a listening source', () => {
  it('CRITICAL: connected linkedin/twitter are connected_not_listenable, never recommended', async () => {
    const r = await call(activeLeadsContext, { method: 'GET', query: { companyId: 'co-1' } });
    expect(r.status).toBe(200);
    const byId = Object.fromEntries((r.body.platforms as Row[]).map((p) => [p.id, p]));
    for (const id of ['linkedin', 'twitter']) {
      expect(byId[id]).toMatchObject({ availability: 'connected_not_listenable', recommended: false });
    }
    expect((r.body.platforms as Row[]).some((p) => p.availability === 'connected' || p.availability === 'public')).toBe(false);
  });
  it('NB-c: with no listenable source the readiness copy says so (no "public listening paths" claim)', async () => {
    const r = await call(activeLeadsContext, { method: 'GET', query: { companyId: 'co-1' } });
    expect(r.body.integrationReadiness).toMatchObject({ headline: 'No listening source is available yet', status: 'limited' });
    expect(JSON.stringify(r.body.integrationReadiness)).not.toMatch(/public listening paths/);
    expect(r.body.integrationReadiness.highlights).toEqual(expect.arrayContaining(['2 connected accounts not available for lead listening']));
  });
});

describe('static pins for non-route paths', () => {
  const read = (p: string) => require('fs').readFileSync(require('path').join(__dirname, '../../..', p), 'utf8') as string;
  it('NB-b: the operator lead simulation refuses an unimplemented platform before inserting', () => {
    const src = read('scripts/operator/db/run-lead-simulation.ts');
    const guard = src.indexOf('!isListeningPlatformImplemented(p)');
    const insert = src.indexOf(".insert({", src.indexOf('// 2) Create job'));
    expect(guard).toBeGreaterThan(-1);
    expect(insert).toBeGreaterThan(guard);
    expect(src).toMatch(/LISTENING_CONNECTOR_NOT_IMPLEMENTED/);
  });
  it('NB-d: a COMPLETED lead job ends at progress_stage FINISHED (after clustering)', () => {
    const src = read('backend/services/leadJobProcessor.ts');
    const clustering = src.indexOf("update({ progress_stage: 'CLUSTERING' })");
    const finished = src.indexOf("update({ progress_stage: 'FINISHED' })", clustering);
    expect(clustering).toBeGreaterThan(-1);
    expect(finished).toBeGreaterThan(clustering);
  });
});
