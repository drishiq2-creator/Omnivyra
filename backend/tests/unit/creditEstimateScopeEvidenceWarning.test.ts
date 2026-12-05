/**
 * WP F3 (SH-8): POST /api/active-leads/credit-estimate must not go silent on UNKNOWN scope evidence.
 * health.scope_evidence_unknown_warnings > 0 gives its own "scope evidence unknown" warning, distinct from the
 * revoked-scope warning (which is unchanged). Each request reads only its own company's aggregate.
 */
export {};

const mockAggregates: Record<string, any> = {};
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/userContextService', () => ({
  enforceCompanyAccess: jest.fn(async ({ companyId }: { companyId: string }) => ({ companyId })),
}));
jest.mock('../../services/capabilityCacheService', () => ({
  getCachedCapabilityAggregate: jest.fn(async (companyId: string) => mockAggregates[companyId]),
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const handler = require('../../../pages/api/active-leads/credit-estimate').default;
const cache = require('../../services/capabilityCacheService');
/* eslint-enable @typescript-eslint/no-var-requires */

const CO_A = 'company-A';
const CO_B = 'company-B';
const aggregate = (health: Partial<{ revoked_scope_warnings: number; scope_evidence_unknown_warnings: number }>) => ({
  platforms: [{ platform: 'twitter', is_connected: true, monitoring_ready: false }],
  health: { stale_consents: 0, revoked_scope_warnings: 0, scope_evidence_unknown_warnings: 0, orphan_capabilities: 0, invalid_sources: 0, ...health },
});

async function estimate(companyId: string): Promise<string[]> {
  let status = 0;
  let body: any;
  const res: any = { status: (c: number) => { status = c; return res; }, json: (b: unknown) => { body = b; return res; }, setHeader: () => res };
  await handler({ method: 'POST', body: { companyId, mode: 'daily', platforms: ['twitter'], keywordCount: 3 }, headers: {}, query: {} }, res);
  expect(status).toBe(200); // scenario exists: the estimate was produced
  return body.readiness_warnings as string[];
}
const scopeWarnings = (w: string[]) => w.filter((x) => /scope/i.test(x));

beforeEach(() => {
  for (const k of Object.keys(mockAggregates)) delete mockAggregates[k];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('credit-estimate scope warnings', () => {
  it('unknown evidence > 0 -> a distinct "scope evidence unknown" warning (not the revoked one)', async () => {
    mockAggregates[CO_A] = aggregate({ scope_evidence_unknown_warnings: 2 });
    const w = scopeWarnings(await estimate(CO_A));
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/scope evidence unknown/i);
    expect(w[0]).not.toMatch(/scope warning\(s\)/);
  });
  it('control: revoked > 0 -> the existing revoked-scope warning, unchanged', async () => {
    mockAggregates[CO_A] = aggregate({ revoked_scope_warnings: 1 });
    expect(scopeWarnings(await estimate(CO_A))).toEqual(['1 scope warning(s) — monitoring may surface fewer signals.']);
  });
  it('control: both 0 -> no scope warning', async () => {
    mockAggregates[CO_A] = aggregate({});
    expect(scopeWarnings(await estimate(CO_A))).toEqual([]);
  });
  it("tenant: B's unknown evidence never warns on A's estimate; B's own estimate warns (paired)", async () => {
    mockAggregates[CO_A] = aggregate({});
    mockAggregates[CO_B] = aggregate({ scope_evidence_unknown_warnings: 1 });
    expect(scopeWarnings(await estimate(CO_A))).toEqual([]);
    expect(cache.getCachedCapabilityAggregate).toHaveBeenLastCalledWith(CO_A);
    expect(scopeWarnings(await estimate(CO_B))[0]).toMatch(/scope evidence unknown/i);
  });
});
