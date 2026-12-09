/**
 * GAP-CSV-07 (2026-12-09, 7th copy): the Super Admin vendor mapping-profiles route returns its OWN literal for the
 * closed global gate. It uses the same "Target import" wording as prospectImportGate, while the code
 * PROSPECT_IMPORT_DISABLED and the 404 are unchanged, and nothing past the gate (capability, store) is reached.
 */
import type { NextApiRequest, NextApiResponse } from 'next';

let ingestionEnabled = false;
let schemaReady = true;
const requireCapability = jest.fn();
const loadPlatformProfile = jest.fn();

jest.mock('../../services/leadIngestion/orchestrator', () => ({ isLeadIngestionEnabled: () => ingestionEnabled }));
jest.mock('../../services/leadIntelligence/piLdbSchemaReady', () => ({ isPiLdbSchemaReady: () => schemaReady }));
jest.mock('../../security/requireCapability', () => ({ requireCapability: (...a: unknown[]) => requireCapability(...a) }));
jest.mock('../../middleware/withIdempotency', () => ({ withIdempotency: (h: unknown) => h }));
jest.mock('../../services/leadMapping/mappingProfileStore', () => ({
  loadPlatformProfile: (...a: unknown[]) => loadPlatformProfile(...a),
  savePlatformProfileVersion: jest.fn(),
  MappingProfileStoreError: class extends Error {},
}));

import handler from '../../../pages/api/super-admin/mapping-profiles';

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };
const makeRes = (): Res => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r as Res) as unknown as Res['setHeader'];
  return r as Res;
};
const call = async () => {
  const res = makeRes();
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(
    { method: 'GET', query: {}, headers: {}, body: undefined } as unknown as NextApiRequest, res);
  return res;
};

beforeEach(() => { requireCapability.mockReset(); loadPlatformProfile.mockReset(); });

describe('Super Admin mapping-profiles — closed global gate wording', () => {
  it.each([
    ['ingestion off', false, true],
    ['schema not ready', true, false],
  ])('%s: 404 PROSPECT_IMPORT_DISABLED with the "Target import" text, nothing else reached', async (_l, ing, schema) => {
    ingestionEnabled = ing; schemaReady = schema;
    const res = await call();
    expect(res._status).toBe(404);
    expect(res._json).toEqual({ error: 'Target import is not enabled.', code: 'PROSPECT_IMPORT_DISABLED' });
    expect(requireCapability).not.toHaveBeenCalled();
    expect(loadPlatformProfile).not.toHaveBeenCalled();
  });
});
