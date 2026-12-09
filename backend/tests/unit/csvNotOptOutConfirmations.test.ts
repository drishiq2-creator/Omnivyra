/**
 * Owner decision Q3 (2026-12-06) - a "This column is not an opt-out" confirmation is RECORDED with the import.
 *
 * Body: `mapping.notOptOutConfirmations?: Array<{ column: string }>` (<= 50 entries, column non-blank, <= 200 chars,
 * no other keys). Malformed -> 400 INVALID_NOT_OPT_OUT_CONFIRMATIONS before anything is written. Accepted -> the
 * column NAMES are recorded in the batch's `lead.ingestion_batch` event metadata. It never reaches ingestLeadBatch.
 *
 * REAL: the CSV route and parseNotOptOutConfirmations / verifyImportMapping. DOUBLED: membership, capability, the
 * gates (open), the orchestrator's ingestion write, telemetry, and the mapping-profile read.
 */
const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const trackEvent = jest.fn();
const ingestLeadBatch = jest.fn();

jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: (...a: unknown[]) => enforceCompanyAccess(...a) }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => requireCapability(...a) }));
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: (...a: unknown[]) => trackEvent(...a) }));
jest.mock('../../services/leadIngestion/orchestrator', () => ({
  ingestLeadBatch: (...a: unknown[]) => ingestLeadBatch(...a),
  isLeadIngestionEnabled: () => true,
  resolveLeadIngestionGate: async () => ({ allowed: true, reason: 'test' }),
  MAX_BATCH_SIZE: 100,
}));
jest.mock('../../services/leadIngestion/prospectImportGate', () => ({
  ...jest.requireActual('../../services/leadIngestion/prospectImportGate'),
  resolveProspectImportGate: async () => ({ allowed: true, reason: 'tenant_flag:test' }),
}));
jest.mock('../../services/leadIngestion', () => ({ registerBuiltInLeadSources: () => undefined }));
// CSV GA §14: the POST is wrapped in withIdempotency (replay is proven in csvImportIdempotency.test.ts); this suite
// tests the handler, so the wrapper is a pass-through here - the repository's convention for wrapped routes.
jest.mock('../../middleware/withIdempotency', () => ({ withIdempotency: (h: unknown) => h }));
jest.mock('../../services/leadMapping/mappingProfileStore', () => ({ loadActiveProfile: async () => null }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/lead-ingestion/csv';
import { parseNotOptOutConfirmations } from '../../services/leadMapping/importMappingProvenance';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const FP = 'a'.repeat(64);
const RECORDS = [{ email: 'dana@example.com', fullName: 'Dana', marketing_flag: 'no' }];
const OK = { source: 'csv', total: 1, succeeded: 1, failed: 0, projected: 1, notProjected: 0, outcomes: [] };
const mapping = (extra: Record<string, unknown> = {}) => ({
  schemaFingerprint: FP, profileId: null, fields: [{ sourceField: 'Email', target: 'email', method: 'tenant_confirmed' }], ...extra,
});

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
const post = async (body: Record<string, unknown>) => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const req = { method: 'POST', query: { company_id: ORG_A }, body, url: '/api/lead-ingestion/csv' } as unknown as NextApiRequest;
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(req, r as Res);
  return r as Res;
};
const eventMetadata = () => trackEvent.mock.calls[0][0].metadata as Record<string, unknown>;

beforeEach(() => {
  jest.clearAllMocks();
  enforceCompanyAccess.mockResolvedValue({ userId: 'u-1' });
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'u-1' } });
  ingestLeadBatch.mockResolvedValue(OK);
});

describe('accepted and recorded', () => {
  it('confirmations -> 200, the column NAMES recorded in the batch event, never a cell value', async () => {
    const res = await post({
      records: RECORDS, ingestionRunId: 'run-1',
      mapping: mapping({ notOptOutConfirmations: [{ column: 'marketing_flag' }, { column: 'Active?' }, { column: 'marketing_flag' }] }),
    });
    expect(res._status).toBe(200);
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(eventMetadata().notOptOutConfirmations).toEqual(['marketing_flag', 'Active?']);
    expect(JSON.stringify(eventMetadata())).not.toContain('dana@example.com');
  });

  it('it is NOT a parser input: ingestLeadBatch receives exactly what it receives without it', async () => {
    await post({ records: RECORDS, ingestionRunId: 'run-1', mapping: mapping() });
    await post({ records: RECORDS, ingestionRunId: 'run-1', mapping: mapping({ notOptOutConfirmations: [{ column: 'marketing_flag' }] }) });
    expect(ingestLeadBatch).toHaveBeenCalledTimes(2);
    // approvedAt is the submission clock (verifyImportMapping's `now`), so it alone may differ between the two calls.
    const stable = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'approvedAt' ? '<now>' : x)));
    expect(stable(ingestLeadBatch.mock.calls[1][0])).toEqual(stable(ingestLeadBatch.mock.calls[0][0]));
    expect(ingestLeadBatch.mock.calls[0][0].mappingProvenance).toBeDefined(); // scenario: the mapping really was applied
    expect(JSON.stringify(ingestLeadBatch.mock.calls[1][0])).not.toContain('notOptOutConfirmations');
  });
});

describe('absent -> unchanged behaviour', () => {
  it.each([
    ['no mapping at all', undefined],
    ['a mapping without the key', mapping()],
    ['an empty list', mapping({ notOptOutConfirmations: [] })],
  ])('%s -> 200, no notOptOutConfirmations key in the event', async (_l, m) => {
    const res = await post({ records: RECORDS, ingestionRunId: 'run-1', ...(m ? { mapping: m } : {}) });
    expect(res._status).toBe(200);
    expect(eventMetadata()).not.toHaveProperty('notOptOutConfirmations');
  });
});

describe('malformed -> 400 INVALID_NOT_OPT_OUT_CONFIRMATIONS, nothing ingested, nothing recorded', () => {
  it.each([
    ['null', null],
    ['a string', 'marketing_flag'],
    ['an object', { column: 'x' }],
    ['bare strings', ['marketing_flag']],
    ['a non-string column', [{ column: 7 }]],
    ['a blank column', [{ column: '   ' }]],
    ['an extra key', [{ column: 'x', value: 'no' }]],
    ['a missing column', [{ col: 'x' }]],
    ['a 201-char column', [{ column: 'c'.repeat(201) }]],
    ['51 entries', Array.from({ length: 51 }, (_, i) => ({ column: `c${i}` }))],
  ])('%s', async (_l, value) => {
    const res = await post({ records: RECORDS, ingestionRunId: 'run-1', mapping: mapping({ notOptOutConfirmations: value }) });
    expect(res._status).toBe(400);
    expect(res._json.code).toBe('INVALID_NOT_OPT_OUT_CONFIRMATIONS');
    expect(ingestLeadBatch).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('CONTROL: the bounds themselves are accepted (50 entries, a 200-char column)', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => ({ column: i === 0 ? 'c'.repeat(200) : `c${i}` }));
    const res = await post({ records: RECORDS, ingestionRunId: 'run-1', mapping: mapping({ notOptOutConfirmations: fifty }) });
    expect(res._status).toBe(200);
    expect((eventMetadata().notOptOutConfirmations as string[])).toHaveLength(50);
  });

  it('a malformed list refuses even when the rest of the mapping is malformed (which alone only downgrades provenance)', () => {
    expect(parseNotOptOutConfirmations({ notOptOutConfirmations: 'x' }).ok).toBe(false);
  });
});

describe('G review item 5 - an opt-out / consent heading can never be confirmed "not an opt-out"', () => {
  it.each(['Opt Out', 'unsubscribed', 'DoNotCall', 'GDPR_Consent', 'email_opt_in', 'optOut', 'phoneOptOut'])(
    'column %p -> 400, nothing ingested or recorded',
    async (column) => {
      const res = await post({ records: RECORDS, ingestionRunId: 'run-1', mapping: mapping({ notOptOutConfirmations: [{ column }] }) });
      expect(res._status).toBe(400);
      expect(res._json.code).toBe('INVALID_NOT_OPT_OUT_CONFIRMATIONS');
      expect(String(res._json.error)).toContain('opt-out or consent heading');
      expect(ingestLeadBatch).not.toHaveBeenCalled();
    },
  );

  it('CONTROL: a heading only the VALUE detector would flag (marketing_flag, Active?) is accepted', async () => {
    const res = await post({ records: RECORDS, ingestionRunId: 'run-1', mapping: mapping({ notOptOutConfirmations: [{ column: 'marketing_flag' }, { column: 'Active?' }] }) });
    expect(res._status).toBe(200);
  });
});
