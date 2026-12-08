/**
 * CSV GA §4 — the mapping-proposal ROUTE reports WHY AI did not assist (`aiStatus.reason`), from the real observed
 * proposer, and `aiAssisted` is derived from the same status so the two cannot disagree.
 *
 * Harness: the piLdbMappingProposalRoute convention (collaborators mocked by path, routeFactory identity), except
 * that the proposer chain is REAL down to the billed-completion helper: the real gatewayProposer and the real
 * observer run, and only `runBilledAiCompletion` (the billing + gateway boundary) is doubled. The engine double calls
 * the proposer it is given and degrades exactly as mappingEngine does (one '*' entry, error NAME only).
 */
import { CsvGaFakeDb } from '../helpers/csvGaFakeDb';

// D-1: the route now reads/writes the company's cached first AI answer (api_idempotency_keys) through the write
// seam. A fresh in-memory store per test keeps this suite hermetic (no real client) and every call a cache MISS.
let db = new CsvGaFakeDb();
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => db.table(t) }));

const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const checkRateLimit = jest.fn();
const billed = jest.fn();

jest.mock('@/config', () => ({ config: {} }), { virtual: true });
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

// The engine, doubled to the one behaviour that matters here: it CALLS the proposer and degrades like the real one.
jest.mock('../../services/leadMapping/mappingEngine', () => ({
  fingerprintSchema: (headers: readonly string[]) => require('crypto').createHash('sha256').update(headers.join('|')).digest('hex'),
  proposeFieldMappings: async (input: { headers: string[] }, proposer: (r: unknown) => Promise<Array<{ sourceField: string }>>) => {
    const degraded: Array<{ sourceField: string; cause: string }> = [];
    let voted = new Set<string>();
    try {
      const raw = await proposer({ headers: input.headers, samples: {}, allowedTargets: require('../../services/leadMapping/canonicalFieldRegistry').allowedTargets() });
      voted = new Set(raw.map((r) => r.sourceField));
    } catch (error) {
      degraded.push({ sourceField: '*', cause: `proposer_unavailable:${error instanceof Error ? error.name : 'unknown'}` });
    }
    return {
      sourceSchemaFingerprint: 'f'.repeat(64),
      proposals: input.headers.map((h) => ({
        sourceField: h, status: 'review_required', candidate: null, alternatives: [], ambiguity: null, reasoning: '',
        requiresTenantApproval: true, provenance: 'deterministic', validation: null,
        model: voted.has(h) ? { selfReportedConfidence: null, reasoning: null } : null,
      })),
      requiresReview: true, profile: null, degraded,
    };
  },
}));

import handler from '../../../pages/api/lead-ingestion/mapping-proposal';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const USER = '00000000-0000-4000-8000-0000000000c1';

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
const makeRes = (): Res => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  return r as Res;
};
const call = async () => {
  const res = makeRes();
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)({
    method: 'POST', query: { company_id: ORG }, headers: {},
    body: { source: 'csv', headers: ['Email', 'Company'], samples: { Email: ['a@b.co'] } },
  } as unknown as NextApiRequest, res);
  return res;
};

let warn: jest.SpyInstance;
beforeEach(() => {
  db = new CsvGaFakeDb();
  enforceCompanyAccess.mockResolvedValue({ userId: USER });
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: USER } });
  checkRateLimit.mockResolvedValue({ allowed: true, remaining: 29, resetAt: 0, bypassed: false });
  billed.mockReset();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('aiStatus names the reason AI did not assist', () => {
  it('a replayed request (same user, same file) -> unavailable / already_requested, aiAssisted false', async () => {
    billed.mockRejectedValue(new Error('[runBilledAiCompletion] orchestrator did not execute: status=already_confirmed'));
    const res = await call();
    expect(res._status).toBe(200);
    expect(res._json.aiStatus).toEqual({ state: 'unavailable', reason: 'already_requested', retryable: false });
    expect(res._json.aiAssisted).toBe(false);
    // The legacy degraded entry is still passed through unchanged for existing clients.
    expect(res._json.degraded).toEqual([{ sourceField: '*', cause: 'proposer_unavailable:GatewayProposerError' }]);
  });

  it('no credits -> insufficient_credits, and the failure is LOGGED with the reason (diagnosable in production)', async () => {
    billed.mockRejectedValue(Object.assign(new Error('billing refused: INSUFFICIENT_CREDITS'), { name: 'BillingRefusalError', code: 'INSUFFICIENT_CREDITS', httpStatus: 402 }));
    const res = await call();
    expect((res._json.aiStatus as { reason: string }).reason).toBe('insufficient_credits');
    const line = warn.mock.calls.find((c) => c[0] === '[lead-mapping] ai_mapping_unavailable');
    expect(line).toBeDefined();
    expect(JSON.parse(String(line![1]))).toMatchObject({ reason: 'insufficient_credits', organizationId: ORG, columns: 2 });
  });

  it('a provider timeout is retryable', async () => {
    billed.mockRejectedValue(Object.assign(new Error('openai request timed out after 30000ms'), { code: 'ETIMEDOUT' }));
    const res = await call();
    expect(res._json.aiStatus).toEqual({ state: 'unavailable', reason: 'provider_timeout', retryable: true });
  });

  it('CONTROL: a real model answer -> assisted, aiAssisted true, nothing logged', async () => {
    billed.mockResolvedValue({ text: JSON.stringify({ proposals: [{ sourceField: 'Email', target: 'email' }] }) });
    const res = await call();
    expect(res._json.aiStatus).toEqual({ state: 'assisted', reason: null, retryable: false });
    expect(res._json.aiAssisted).toBe(true);
    expect(warn.mock.calls.some((c) => c[0] === '[lead-mapping] ai_mapping_unavailable')).toBe(false);
  });

  it('CONTROL: the model was reached but suggested nothing usable -> no_suggestions (not "unavailable")', async () => {
    billed.mockResolvedValue({ text: JSON.stringify({ proposals: [] }) });
    const res = await call();
    expect(res._json.aiStatus).toEqual({ state: 'no_suggestions', reason: null, retryable: false });
    expect(res._json.aiAssisted).toBe(false);
  });

  it('the billed call is made with the SAME approved context as before (tenant, actor, fixed pricing)', async () => {
    billed.mockResolvedValue({ text: '{"proposals":[]}' });
    await call();
    expect(billed).toHaveBeenCalledTimes(1);
    expect(billed.mock.calls[0][0]).toMatchObject({
      orgId: ORG, userId: USER, action: 'lead_attribute_mapping',
      fixedPricing: { provider: 'openai', model: 'gpt-4o-mini' },
      completion: { operation: 'leadAttributeMapping' },
    });
  });
});
