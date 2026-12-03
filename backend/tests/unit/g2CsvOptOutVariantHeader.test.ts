/**
 * G-2 / C-2 (review of 60c2202e7) - on /api/lead-ingestion/csv a VARIANT opt-out header (one that is not exactly
 * optOut / emailOptOut / phoneOptOut / consentWithdrawn) refuses the WHOLE batch: every row of a file shares its header,
 * so one such key means the file's opt-out column has no destination. 400, nothing ingested, nothing tracked; the
 * response names the key and the four accepted fields. (manual and crm refuse per ROW in the shared adapter -
 * g2ImportOptOutPreservation.test.ts.)
 *
 * REAL: the route handler and the shared key screen. DOUBLED: membership, capability, the import gate, the
 * orchestrator, telemetry, mapping provenance. Every refusal has an accepted control.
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
  resolveLeadIngestionGate: async () => ({ allowed: true, reason: 'tenant_flag:on' }),
  MAX_BATCH_SIZE: 100,
}));
jest.mock('../../services/leadIngestion/prospectImportGate', () => ({
  resolveProspectImportGate: async () => ({ allowed: true, reason: 'tenant_flag:on' }),
}));
jest.mock('../../services/leadIngestion', () => ({ registerBuiltInLeadSources: () => undefined }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import handler from '../../../pages/api/lead-ingestion/csv';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const OK = { source: 'csv', total: 2, succeeded: 2, failed: 0, projected: 2, notProjected: 0, outcomes: [] };
type Res = NextApiResponse & { _status: number; _json: Record<string, unknown> };

const call = async (records: Array<Record<string, unknown>>) => {
  const r: Partial<Res> = { _status: 0, _json: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = (() => r) as unknown as Res['setHeader'];
  const req = { method: 'POST', query: { company_id: ORG_A }, body: { records }, url: '/api/lead-ingestion/csv' } as unknown as NextApiRequest;
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(req, r as Res);
  return r as Res;
};

beforeEach(() => {
  jest.clearAllMocks();
  enforceCompanyAccess.mockResolvedValue({ userId: 'u-1' });
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'u-1' } });
  ingestLeadBatch.mockResolvedValue(OK);
});

describe('csv route - a variant opt-out header refuses the batch', () => {
  it.each(['opt_out', 'OptOut', 'Unsubscribed', 'do_not_contact', 'Do Not Contact', 'email_opt_out', 'DNC', 'consent_withdrawn', 'HasOptedOutOfEmail', 'DoNotCall', 'DoNotEmail', 'Opt.Out', 'opt/out', 'GDPR_Consent', 'email_opt_in', 'optOutReason', 'emailOptOutDate', 'consentWithdrawnAt'])(
    'header %p (present on the second row only) -> 400, nothing ingested, key and accepted fields named', async (k) => {
      const res = await call([{ email: 'a@example.com' }, { email: 'b@example.com', [k]: 'yes' }]);
      expect(res._status).toBe(400);
      expect(res._json.code).toBe('UNSUPPORTED_OPT_OUT_FIELD');
      expect(String(res._json.error)).toContain(`'${k}'`);
      for (const f of ['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn']) expect(String(res._json.error)).toContain(f);
      expect(ingestLeadBatch).not.toHaveBeenCalled();
      expect(trackEvent).not.toHaveBeenCalled();
    });

  it.each(['opt_out', 'GDPR_Consent', 'TodoNotes'])('header %p -> the exact "may be" text, code UNSUPPORTED_OPT_OUT_FIELD', async (k) => {
    const refusalText = (k: string) => `Column '${k}' may be an opt-out or consent field and is not supported by this import. Use one of: optOut, emailOptOut, phoneOptOut, consentWithdrawn, or rename the column.`;
    const res = await call([{ email: 'a@example.com', [k]: 'x' }]);
    expect(res._status).toBe(400);
    expect(res._json).toEqual({ error: refusalText(k), code: 'UNSUPPORTED_OPT_OUT_FIELD' });
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('CONTROL: the four exact fields are accepted (200, ingested)', async () => {
    const res = await call([{ email: 'a@example.com', optOut: 'yes', emailOptOut: 'no' }, { email: 'b@example.com', phoneOptOut: '', consentWithdrawn: 'n' }]);
    expect(res._status).toBe(200);
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: an unrelated extra column is not refused (200; reported per row as ignored by the adapter)', async () => {
    const res = await call([{ email: 'a@example.com', Notes: 'x', 'Lead Owner': 'sam' }]);
    expect(res._status).toBe(200);
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
  });
});
