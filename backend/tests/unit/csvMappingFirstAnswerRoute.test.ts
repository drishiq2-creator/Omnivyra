/**
 * D-1 (owner option (a), 2026-12-08) - the mapping-proposal ROUTE reuses a company's first AI answer for the same
 * file shape, for free.
 *
 * Harness: the csvGaMappingProposalAiStatus convention (collaborators mocked by path, routeFactory identity), but with
 * the REAL mapping engine, the REAL gateway proposer and the REAL observer. Only `runBilledAiCompletion` is doubled:
 * it is the single function that holds credits, calls the model through aiGateway, confirms the charge and records
 * usage (runBilledAiCompletion.ts header: HOLD -> EXECUTE -> CONFIRM). "Not called" on that double therefore means:
 * no model call, no credit hold, no charge, no usage row. Storage is the in-memory PostgREST double behind the real
 * write seam module path (db/writeOwner).
 */
import { CsvGaFakeDb } from '../helpers/csvGaFakeDb';

const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const checkRateLimit = jest.fn();
const billed = jest.fn();
let db = new CsvGaFakeDb();

jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => db.table(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => db.table(t) } }));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: (...a: unknown[]) => enforceCompanyAccess(...a) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => requireCapability(...a) }));
jest.mock('../../services/leadIngestion/orchestrator', () => ({ isLeadIngestionEnabled: () => true }));
jest.mock('../../services/leadIngestion/prospectImportGate', () => ({
  resolveProspectImportGate: async () => ({ allowed: true, reason: 'test' }),
  prospectImportClosedMessage: () => 'closed',
}));
jest.mock('../../services/leadMapping/mappingProfileStore', () => ({
  loadProfileContext: async () => ({ profile: null, rejectedTargets: {}, rejectionSource: null }),
}));
jest.mock('../../../lib/auth/rateLimit', () => ({ checkRateLimit: (...a: unknown[]) => checkRateLimit(...a) }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/billing/runBilledAiCompletion', () => ({ runBilledAiCompletion: (...a: unknown[]) => billed(...a) }));

import handler from '../../../pages/api/lead-ingestion/mapping-proposal';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';
const USER = '00000000-0000-4000-8000-0000000000c1';
const TABLE = 'api_idempotency_keys';
const SAMPLE = 'zq-route-sample-4410@example.org';

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
const makeRes = (): Res => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  return r as Res;
};
// Headings the deterministic scorer does NOT recognise, so a mapping to them exists only through a model vote.
const HEADERS = ['Zq Contact Handle', 'Zq Employer Label'];
const call = async (org = ORG_A, samples: Record<string, string[]> = { 'Zq Contact Handle': [SAMPLE] }) => {
  const res = makeRes();
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)({
    method: 'POST', query: { company_id: org }, headers: {},
    body: { source: 'csv', headers: HEADERS, samples },
  } as unknown as NextApiRequest, res);
  return res;
};
const MODEL_TEXT = JSON.stringify({ proposals: [
  { sourceField: 'Zq Contact Handle', target: 'email', reasoning: 'A contact address.', confidence: 0.8, uncertain: false },
  { sourceField: 'Zq Employer Label', target: 'companyName', reasoning: 'The employer.', confidence: 0.6, uncertain: false },
] });

let warn: jest.SpyInstance;
beforeEach(() => {
  db = new CsvGaFakeDb();
  enforceCompanyAccess.mockResolvedValue({ userId: USER });
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: USER } });
  checkRateLimit.mockResolvedValue({ allowed: true, remaining: 29, resetAt: 0, bypassed: false });
  billed.mockReset();
  billed.mockResolvedValue({ text: MODEL_TEXT });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

const proposalsOf = (res: Res) => res._json.proposals as Array<{ sourceField: string; model: unknown; candidate: { target: string; evidence: string[] } | null }>;

describe('first answer billed once, then reused for free', () => {
  it('MISS behaves as today: the billed completion is called once, the answer is AI-assisted', async () => {
    const res = await call();
    expect(res._status).toBe(200);
    expect(billed).toHaveBeenCalledTimes(1);
    expect(billed.mock.calls[0][0]).toMatchObject({ orgId: ORG_A, action: 'lead_attribute_mapping' });
    expect(res._json.aiStatus).toEqual({ state: 'assisted', reason: null, retryable: false });
    // The scenario for the next tests: the model vote really shaped the proposal.
    const p = proposalsOf(res).find((x) => x.sourceField === 'Zq Contact Handle')!;
    expect(p.candidate?.target).toBe('email');
    expect(p.candidate?.evidence).toContain('model_vote');
    expect(db.rows(TABLE)).toHaveLength(1);
  });

  it('HIT: the same shape again returns the same response except the never-stored model reasoning (null), and does NOT call the billed completion (no model, no charge, no meter)', async () => {
    const first = await call();
    expect(billed).toHaveBeenCalledTimes(1);
    const second = await call();
    expect(billed).toHaveBeenCalledTimes(1);
    // G N-1: the miss carried the model's reasoning; the hit's echo has reasoning null and is otherwise identical.
    expect(proposalsOf(first).map((p) => (p.model as { reasoning: unknown } | null)?.reasoning)).toEqual(['A contact address.', 'The employer.']);
    expect(proposalsOf(second).map((p) => (p.model as { reasoning: unknown } | null)?.reasoning)).toEqual([null, null]);
    const strip = (j: Record<string, unknown>) => ({
      ...j,
      proposals: (j.proposals as Array<Record<string, unknown>>).map((p) => ({ ...p, model: p.model ? { ...(p.model as object), reasoning: null } : null })),
    });
    expect(strip(second._json)).toEqual(strip(first._json));
  });

  it('HIT keeps the AI provenance: aiStatus assisted, model echo present, evidence carries model_vote (MappingRow keys off it)', async () => {
    await call();
    const hit = await call();
    expect(billed).toHaveBeenCalledTimes(1); // it IS a hit
    expect(hit._json.aiStatus).toEqual({ state: 'assisted', reason: null, retryable: false });
    expect(hit._json.aiAssisted).toBe(true);
    const p = proposalsOf(hit).find((x) => x.sourceField === 'Zq Contact Handle')!;
    expect(p.model).toEqual({ selfReportedConfidence: 0.8, reasoning: null }); // G N-1: reasoning is never stored
    expect(p.candidate?.evidence).toContain('model_vote');
  });

  it('CONTROL: another company with the same shape is a miss and is billed itself', async () => {
    await call(ORG_A);
    expect(db.rows(TABLE)).toHaveLength(1); // A's row exists
    await call(ORG_B);
    expect(billed).toHaveBeenCalledTimes(2);
    expect(billed.mock.calls[1][0]).toMatchObject({ orgId: ORG_B });
  });

  it('the stored row holds no sample value from the request', async () => {
    await call();
    expect(JSON.stringify(db.rows(TABLE))).not.toContain(SAMPLE);
    expect(JSON.stringify(db.rows(TABLE))).not.toContain('zq-route-sample');
    // G N-1: and no model reasoning (CONTROL: the response carried it).
    expect(JSON.stringify(db.rows(TABLE))).not.toContain('A contact address.');
    expect(JSON.stringify(db.rows(TABLE))).not.toContain('reasoning');
    expect(JSON.stringify(db.rows(TABLE))).toContain('"target":"email"');
  });

  it('a failed model call is not cached: the next request calls the model again', async () => {
    billed.mockRejectedValueOnce(Object.assign(new Error('openai request timed out'), { code: 'ETIMEDOUT' }));
    const failed = await call();
    expect((failed._json.aiStatus as { state: string }).state).toBe('unavailable');
    expect(db.rows(TABLE)).toHaveLength(0);
    const retry = await call();
    expect(billed).toHaveBeenCalledTimes(2);
    expect((retry._json.aiStatus as { state: string }).state).toBe('assisted');
  });

  it('a cache READ error does not fail the import (200, billed as a miss)', async () => {
    db.failOp = { table: TABLE, op: 'select' };
    const res = await call();
    expect(res._status).toBe(200);
    expect(billed).toHaveBeenCalledTimes(1);
  });

  it('a cache WRITE error still returns the AI answer (200, assisted)', async () => {
    db.failOp = { table: TABLE, op: 'upsert' };
    const res = await call();
    expect(res._status).toBe(200);
    expect(db.writes.some((w) => w.op === 'upsert')).toBe(true);
    expect(res._json.aiStatus).toEqual({ state: 'assisted', reason: null, retryable: false });
  });
});
