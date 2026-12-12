/**
 * SN switch-on P2 commit 2 (CT D1 2026-12-11): the LinkedIn-restriction ACKNOWLEDGEMENT is retired - the SN agreement
 * (accepted through the TPIG acceptance flow) is the one acceptance the gate needs (gate.ts step 4).
 *   - POST /api/salesnav/ack answers 410 ACK_REPLACED_BY_AGREEMENT for EVERY caller who passes the tenant check, and
 *     records NOTHING (the 073 ledger rows already written are untouched). A non-member still learns nothing (the
 *     tenant refusal comes first, unchanged).
 *   - the client no longer offers it: salesNavClient has no acceptSalesNavRestriction, and no production client file
 *     calls /api/salesnav/ack.
 * Every refusal asserts its scenario EXISTS first (the caller would have been allowed to record before).
 */
// P2c3 (G N-d/N-g): "nothing recorded" is asserted at the consent TABLE (helpers/consentTableProbe), not by a spy on a
// function the retired route no longer imports. Other tables delegate to the real ownedDbTable unchanged.
jest.mock('../../db/writeOwner', () =>
  require('../helpers/consentTableProbe').probeWriteOwner(jest.requireActual('../../db/writeOwner')));
import { consentTableWrites, resetConsentTableProbe } from '../helpers/consentTableProbe';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { ackHandler, type SalesNavUiDeps } from '../../apiHandlers/salesNav/uiRoutes';
import { recordSalesNavAck, SALESNAV_RESTRICTION_ACK } from '../../services/salesNav/restrictionAck';
import * as client from '../../../components/prospects/salesnav/salesNavClient';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ADMIN_ID = '00000000-0000-4000-8000-00000000bbbb';
const ROOT = path.resolve(__dirname, '../../..');

function call(method = 'POST', body: unknown = { transport: 'extension', shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256 }) {
  const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method, query: { companyId: ORG }, body, headers: {} } as any, res };
}
beforeEach(() => resetConsentTableProbe());
function deps(over: Partial<SalesNavUiDeps> = {}) {
  const requireTenant = jest.fn(async () => ({ userId: ADMIN_ID } as never));
  const userCompanyRole = jest.fn(async () => ({ role: 'COMPANY_ADMIN' as never, userId: ADMIN_ID }));
  const d: SalesNavUiDeps = { requireTenant: requireTenant as never, userCompanyRole, legalCleared: () => true, ...over };
  return { d, requireTenant, userCompanyRole };
}

describe('CONTROL: the consent-table probe really sees a write (else "nothing recorded" proves nothing)', () => {
  it('the REAL recordSalesNavAck, with a final notice, lands ONE consent_records insert in the probe', async () => {
    resetConsentTableProbe();
    await recordSalesNavAck({ organizationId: ORG, initiatedBy: ADMIN_ID },
      { transport: 'extension', shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256 },
      { notice: { ...SALESNAV_RESTRICTION_ACK, status: 'final' } });
    expect(consentTableWrites().map((c) => c.op)).toEqual(['insert']);
    resetConsentTableProbe();
  });
});

describe('POST /api/salesnav/ack is retired (410), and records nothing', () => {
  it('a Company Admin, legal switch cleared, the current shown text -> 410 ACK_REPLACED_BY_AGREEMENT; nothing recorded', async () => {
    const e = deps();
    // the scenario EXISTS: before P2 this exact caller and body were recorded (admin, cleared, current text)
    expect(await e.userCompanyRole()).toEqual({ role: 'COMPANY_ADMIN', userId: ADMIN_ID });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(410);
    expect(res._json).toEqual({ error: 'ACK_REPLACED_BY_AGREEMENT' });
    expect(consentTableWrites()).toEqual([]);
  });
  it.each([
    ['under the legal stop', { legalCleared: () => false }],
    ['an ordinary member', { userCompanyRole: async () => ({ role: 'CONTENT_CREATOR' as never, userId: ADMIN_ID }) }],
  ])('%s -> the same 410 (nothing is recordable any more; no state is revealed)', async (_l, over) => {
    const e = deps(over as never);
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(410);
    expect(res._json).toEqual({ error: 'ACK_REPLACED_BY_AGREEMENT' });
    expect(consentTableWrites()).toEqual([]);
  });
  it('a NON-MEMBER is refused by the tenant check first (unchanged): no 410, nothing recorded', async () => {
    const requireTenant = jest.fn(async (_q: unknown, r: any) => { r.status(403).json({ error: 'NOT_A_MEMBER' }); return null; });
    const e = deps({ requireTenant: requireTenant as never });
    const { req, res } = call();
    await ackHandler(req, res, e.d);
    expect(requireTenant).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(403);
    expect(consentTableWrites()).toEqual([]);
  });
  it('a GET is still 405 (the method check is first)', async () => {
    const e = deps();
    const { req, res } = call('GET');
    await ackHandler(req, res, e.d);
    expect(res._status).toBe(405);
    expect(consentTableWrites()).toEqual([]);
  });
});

describe('the client no longer offers the acknowledgement', () => {
  it('salesNavClient has no acceptSalesNavRestriction', () => {
    expect((client as Record<string, unknown>).acceptSalesNavRestriction).toBeUndefined();
    // control: the module is the real client (it still exports its other calls)
    expect(typeof (client as Record<string, unknown>).getSalesNavSetup).toBe('function');
    expect(typeof (client as Record<string, unknown>).submitSalesNavExtraction).toBe('function');
  });
  it('REPO-SCAN: no production client file calls /api/salesnav/ack (the route file and its handler are the only mentions)', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'components', 'hooks', 'lib', 'pages'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0').filter((p) => /\.(ts|tsx)$/.test(p) && !/\.test\.tsx?$/.test(p));
    expect(files.length).toBeGreaterThan(50);   // control: the scan sees the client tree
    const hits = files.filter((p) => fs.readFileSync(path.join(ROOT, p), 'utf8').includes('/api/salesnav/ack'))
      .filter((p) => p !== 'pages/api/salesnav/ack.ts');
    expect(hits).toEqual([]);
  });
});
