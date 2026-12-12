/**
 * Owner 2026-12-01: the Sales Navigator page shows each capability's REAL readiness (readiness.ts via GET /setup).
 *   - under the legal stop every engine is 'unavailable' and names legal_not_cleared; the managed browser also names
 *     the hard login block; TPIG off and a draft agreement are named for both;
 *   - nothing is ever "available": with every known blocker cleared the answer is 'decided_at_submission' (CONTROL:
 *     proves the 'unavailable' assertions are not vacuous);
 *   - an unreadable gate / catalogue is never cleared;
 *   - the repository's real Sales Navigator agreement is a DRAFT today (pins the current state, so an accidental
 *     'approved' commit is noticed);
 *   - GET /setup carries `readiness` with NO extra read (the gate and ack readers are called exactly once each).
 */
import { buildSalesNavReadiness, salesNavProviderAgreementStatus } from '../../services/salesNav/readiness';
import { setupHandler, type SalesNavUiDeps } from '../../apiHandlers/salesNav/uiRoutes';
import { fakeDb } from '../helpers/salesNavFakeDb';

const STOP = { allowed: false, reason: 'legal_not_cleared' };
const OPEN = { allowed: true, reason: 'cleared' };
// SN switch-on P2 commit 2 (CT D1 + G C2), NAMED: the retired notice ack is not an input any more; readiness carries
// customerAgreement.acceptance (the SN agreement as the extension gate decided it).
const notice = {};

describe('buildSalesNavReadiness', () => {
  it('legal stop (switches unset): both engines unavailable, legal first; Playwright also names the login block', () => {
    const r = buildSalesNavReadiness({ extensionGate: STOP, ...notice }, { env: {}, rpaLoginDisabled: true, providerAgreement: () => 'draft' });
    expect(r.providerAuthorisation).toEqual({ extension: false, playwright: false });
    expect(r.engines.chrome).toEqual({ status: 'unavailable', reasons: ['legal_not_cleared', 'governance_off', 'provider_agreement_draft'] });
    expect(r.engines.playwright).toEqual({
      status: 'unavailable', reasons: ['legal_not_cleared', 'browser_login_disabled', 'governance_off', 'provider_agreement_draft'],
    });
    // the gate closed at the legal switch: the agreement step was never reached -> not_evaluated (not "not accepted")
    expect(r.customerAgreement).toEqual({ acceptance: 'not_evaluated', providerAgreement: 'draft' });
    expect(JSON.stringify(r)).not.toMatch(/governanceMode|"off"|observe|enforce/);   // review M-4: TPIG mode is never sent
  });

  it("only the exact 'true' clears a legal switch ('TRUE', '1', ' true' do not)", () => {
    for (const v of ['TRUE', '1', ' true', 'yes', '']) {
      const r = buildSalesNavReadiness({ extensionGate: OPEN, ...notice },
        { env: { SALESNAV_EXTENSION_LEGAL_CLEARED: v, SALESNAV_RPA_LEGAL_CLEARED: v }, rpaLoginDisabled: false, providerAgreement: () => 'approved' });
      expect(r.providerAuthorisation).toEqual({ extension: false, playwright: false });
      expect(r.engines.chrome.reasons).toContain('legal_not_cleared');
    }
  });

  it('CONTROL: every known blocker cleared -> decided_at_submission with no reasons (never "available")', () => {
    const env = { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true', SALESNAV_RPA_LEGAL_CLEARED: 'true', TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' };
    const r = buildSalesNavReadiness({ extensionGate: OPEN },
      { env, rpaLoginDisabled: false, providerAgreement: () => 'approved' });
    expect(r.engines.chrome).toEqual({ status: 'decided_at_submission', reasons: [] });
    expect(r.engines.playwright).toEqual({ status: 'decided_at_submission', reasons: [] });
    expect(JSON.stringify(r)).not.toMatch(/"available"/);
  });

  it('the route gate reasons map to the closed set; an unreadable or missing gate is never cleared', () => {
    const env = { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true', TPIG_ENFORCEMENT_MODE: 'observe', TPIG_ENFORCED_CATEGORIES: 'salesnav' };
    const reasonsFor = (gate: { allowed: boolean; reason: string } | null) =>
      buildSalesNavReadiness({ extensionGate: gate, ...notice }, { env, rpaLoginDisabled: true, providerAgreement: () => 'approved' }).engines.chrome.reasons;
    expect(reasonsFor({ allowed: false, reason: 'tenant_flag_off:salesnav_extraction' })).toEqual(['tenant_flag_off']);
    // SN switch-on P2 (CT D1 2026-12-11), NAMED CONTRACT CHANGE: the gate reasons are tpig_agreement:<state> (was ack_*)
    expect(reasonsFor({ allowed: false, reason: 'tpig_agreement:required' })).toEqual(['notice_not_accepted']);
    expect(reasonsFor({ allowed: false, reason: 'tpig_agreement:superseded' })).toEqual(['notice_not_accepted']);
    expect(reasonsFor({ allowed: false, reason: 'tpig_agreement:unreadable' })).toEqual(['gate_not_checked']);
    expect(reasonsFor({ allowed: false, reason: 'flag_unreadable:salesnav_extraction' })).toEqual(['gate_not_checked']);
    expect(reasonsFor({ allowed: false, reason: 'something_new' })).toEqual(['gate_not_checked']);
    expect(reasonsFor(null)).toEqual(['gate_not_checked']);
    expect(reasonsFor(OPEN)).toEqual([]);                                  // control
  });

  it('an unregistered agreement / unreadable catalogue is provider_agreement_unavailable, never approved', () => {
    const env = { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true', TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' };
    const r = buildSalesNavReadiness({ extensionGate: OPEN, ...notice }, { env, rpaLoginDisabled: true, providerAgreement: () => 'unavailable' });
    expect(r.engines.chrome).toEqual({ status: 'unavailable', reasons: ['provider_agreement_unavailable'] });
  });

  it('the repository Sales Navigator agreement is a DRAFT today, so the default readiness can never open an engine', () => {
    expect(salesNavProviderAgreementStatus()).toBe('draft');
    const r = buildSalesNavReadiness({ extensionGate: OPEN, ...notice },
      { env: { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true', SALESNAV_RPA_LEGAL_CLEARED: 'true', TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, rpaLoginDisabled: false });
    expect(r.engines.chrome.reasons).toEqual(['provider_agreement_draft']);
  });

  it('C11: the deployed Playwright login block is lifted (server sign-in only): by default it is no longer named; set, it is', () => {
    const r = buildSalesNavReadiness({ extensionGate: OPEN, ...notice },
      { env: { SALESNAV_RPA_LEGAL_CLEARED: 'true', TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, providerAgreement: () => 'approved' });
    expect(r.engines.playwright).toEqual({ status: 'decided_at_submission', reasons: [] });
    const blocked = buildSalesNavReadiness({ extensionGate: OPEN, ...notice },
      { env: { SALESNAV_RPA_LEGAL_CLEARED: 'true', TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, providerAgreement: () => 'approved', rpaLoginDisabled: true });
    expect(blocked.engines.playwright).toEqual({ status: 'unavailable', reasons: ['browser_login_disabled'] });
  });
});

describe('GET /setup carries readiness', () => {
  function call(query: Record<string, string>) {
    const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
    res.status = (c: number) => { res._status = c; return res; };
    res.json = (b: unknown) => { res._json = b; return res; };
    res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
    return { req: { method: 'GET', query } as any, res };
  }

  it('under the legal stop: 200 with the stop in the gate AND in readiness; one gate read, nothing else (no ack ledger read)', async () => {
    const db = fakeDb();
    const gate = jest.fn(async () => STOP);
    const deps: SalesNavUiDeps = {
      requireTenant: (async () => ({ userId: 'user-a' })) as never,
      gate,
      store: { table: db.table } as never,
      readiness: { env: {}, rpaLoginDisabled: true, providerAgreement: () => 'draft' },
    };
    const { req, res } = call({ companyId: 'org-a', transport: 'extension' });
    await setupHandler(req, res, deps);
    expect(res._status).toBe(200);
    expect(res._json.gate).toEqual(STOP);
    expect(res._json.readiness.engines.chrome.status).toBe('unavailable');
    expect(res._json.readiness.engines.chrome.reasons[0]).toBe('legal_not_cleared');
    expect(res._json.readiness.engines.playwright.reasons).toContain('browser_login_disabled');
    expect(res._json.readiness.customerAgreement.acceptance).toBe('not_evaluated');
    expect(res._json).not.toHaveProperty('acked');
    expect(res._json).not.toHaveProperty('ack');
    expect(gate).toHaveBeenCalledTimes(1);
  });

  it('an UNREADABLE agreement (gate tpig_agreement:unreadable) is "unreadable" in readiness (never "not accepted")', async () => {
    const db = fakeDb();
    const deps: SalesNavUiDeps = {
      requireTenant: (async () => ({ userId: 'user-a' })) as never,
      gate: async () => ({ allowed: false, reason: 'tpig_agreement:unreadable' }),
      store: { table: db.table } as never,
      readiness: { env: {}, rpaLoginDisabled: true, providerAgreement: () => 'draft' },
    };
    const { req, res } = call({ companyId: 'org-a' });
    await setupHandler(req, res, deps);
    expect(res._json.readiness.customerAgreement.acceptance).toBe('unreadable');
    // CONTROL: a decided "not accepted" reads as not_accepted, an open gate as accepted
    for (const [gate, want] of [[{ allowed: false, reason: 'tpig_agreement:required' }, 'not_accepted'], [OPEN, 'accepted']] as const) {
      const r2 = call({ companyId: 'org-a' });
      await setupHandler(r2.req, r2.res, { ...deps, gate: async () => gate as never });
      expect(r2.res._json.readiness.customerAgreement.acceptance).toBe(want);
    }
  });

  it('a non-extension transport: the chrome row is not computed from that transport gate (gate_not_checked, never cleared)', async () => {
    const db = fakeDb();
    const deps: SalesNavUiDeps = {
      requireTenant: (async () => ({ userId: 'user-a' })) as never,
      gate: async () => OPEN,
      store: { table: db.table } as never,
      readiness: { env: { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true', TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, rpaLoginDisabled: true, providerAgreement: () => 'approved' },
    };
    const { req, res } = call({ companyId: 'org-a', transport: 'rpa' });
    await setupHandler(req, res, deps);
    expect(res._json.readiness.engines.chrome).toEqual({ status: 'unavailable', reasons: ['gate_not_checked'] });
  });
});
