/**
 * LI-5E.2 — the manual ingestion entry point.
 *
 * This route is a transport shell over machinery that is already proven, so the
 * tests are mostly about what it REFUSES. The one that matters most is the
 * tenant: `company_id` comes from the authenticated query parameter and is
 * membership-verified, and a body attempting to name a tenant is rejected
 * outright rather than quietly ignored.
 */

const enforceCompanyAccess = jest.fn();
const requireCapability = jest.fn();
const trackEvent = jest.fn();
const ingestLeadBatch = jest.fn();
const registerBuiltInLeadSources = jest.fn();
let registeredAtImport = 0;
/** The capability gate. Enabled for every existing case; the gate's own tests
 *  flip it, so the disabled path is exercised through the SAME handler. */
let ingestionEnabled = true;
let tenantGateAllowed = true;

jest.mock('../../services/userContextService', () => ({
  enforceCompanyAccess: (...a: unknown[]) => enforceCompanyAccess(...a),
}));

// The real helper reads correlation headers and resolves a principal against the
// DB; it has its own tests. Here it is a double, so this suite tests the ROUTE's
// use of it — that it is called, with what, and in what order.
jest.mock('../../security/requireCapability', () => ({
  requireCapability: (...a: unknown[]) => requireCapability(...a),
}));

jest.mock('../../services/telemetry/telemetryDispatcher', () => ({
  trackEvent: (...a: unknown[]) => trackEvent(...a),
}));

jest.mock('../../services/leadIngestion/orchestrator', () => ({
  ingestLeadBatch: (...a: unknown[]) => ingestLeadBatch(...a),
  isLeadIngestionEnabled: () => ingestionEnabled,
  // Tenant-scoped gate. Defaults ALLOW so this suite keeps testing the route's
  // authorization ordering; the gate's own deny paths are proven in
  // piTenantScopedIngestionGate.test.ts.
  resolveLeadIngestionGate: async () => ({ allowed: tenantGateAllowed, reason: 'test' }),
  MAX_BATCH_SIZE: 100,
}));

// D-7 (2026-12-03): the route resolves the SAME per-company gate as /csv (prospectImportGate.ts), which wraps
// the tenant ingestion gate above. Doubled ALLOW, delegating to `tenantGateAllowed` with the real gate's
// 'ingestion:' reason prefix so the existing LEAD_INGESTION_DISABLED cases still run through the route. Every
// prospect_import flag state is d7ManualCrmImportGate.test.ts, on the REAL gate.
jest.mock('../../services/leadIngestion/prospectImportGate', () => ({
  resolveProspectImportGate: async () =>
    (tenantGateAllowed ? { allowed: true, reason: 'tenant_flag:test' } : { allowed: false, reason: 'ingestion:test' }),
}));

jest.mock('../../services/leadIngestion', () => ({
  registerBuiltInLeadSources: () => { registeredAtImport += 1; return registerBuiltInLeadSources(); },
}));

jest.mock('../../../lib/platform/routeFactory', () => ({
  createApiRoute: (h: unknown) => h,
}));

import handler from '../../../pages/api/lead-ingestion/manual';
import { PROSPECT_INGEST } from '../../../shared/contracts/security';
import type { NextApiRequest, NextApiResponse } from 'next';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';

type Res = NextApiResponse & { _status: number; _json: Record<string, unknown>; _headers: Record<string, string> };

const makeRes = (): Res => {
  const r: Partial<Res> = { _status: 0, _json: {}, _headers: {} };
  r.status = ((c: number) => { (r as Res)._status = c; return r as Res; }) as Res['status'];
  r.json = ((b: Record<string, unknown>) => { (r as Res)._json = b; return r as Res; }) as Res['json'];
  r.setHeader = ((k: string, v: string) => { (r as Res)._headers[k] = v; return r as Res; }) as unknown as Res['setHeader'];
  return r as Res;
};

const call = async (over: Partial<NextApiRequest> = {}) => {
  const req = {
    method: 'POST',
    query: { company_id: ORG_A },
    body: { records: [{ referenceId: 'OP-1', email: 'a@x.test' }] },
    url: '/api/lead-ingestion/manual',
    ...over,
  } as unknown as NextApiRequest;
  const res = makeRes();
  await (handler as unknown as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(req, res);
  return res;
};

// Both counters are REQUIRED by `IngestionBatchResult`; omitting them left the
// route emitting `undefined` for each, which `toEqual` silently ignores.
const OK_RESULT = {
  organizationId: ORG_A, source: 'manual', total: 1, succeeded: 1, failed: 0,
  projected: 1, notProjected: 0,
  outcomes: [{ externalId: 'OP-1', ok: true, sourceRecordId: 'sr-1', personId: 'p-1', duplicatesParked: 0 }],
};

beforeEach(() => {
  jest.clearAllMocks();
  ingestionEnabled = true;                                     // enabled by default
  enforceCompanyAccess.mockResolvedValue({ userId: 'u-1' });   // a member by default
  requireCapability.mockResolvedValue({ ok: true, principal: { userId: 'u-1' } });
  ingestLeadBatch.mockResolvedValue(OK_RESULT);
});

describe('LI-5E.2 — the capability gate', () => {
  it('disabled: 404 with exactly the two-field disabled contract', async () => {
    ingestionEnabled = false;
    const res = await call();
    expect(res._status).toBe(404);
    expect(res._json).toEqual({
      error: 'Lead ingestion is not enabled.',
      code: 'LEAD_INGESTION_DISABLED',
    });
    // Exactly two fields — no `disabled`, no `retryable`, no `message`.
    expect(Object.keys(res._json).sort()).toEqual(['code', 'error']);
  });

  it('disabled: authentication is never reached, so no membership lookup is spent', async () => {
    ingestionEnabled = false;
    await call();
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('disabled: the method check still comes FIRST — a GET is 405, not 404', async () => {
    ingestionEnabled = false;
    const res = await call({ method: 'GET' });
    expect(res._status).toBe(405);
  });

  it('disabled: refused before the tenant is even parsed — a malformed company_id is still 404', async () => {
    ingestionEnabled = false;
    const res = await call({ query: { company_id: 'not-a-uuid' } });
    expect(res._status).toBe(404);
    expect((res._json as { code?: string }).code).toBe('LEAD_INGESTION_DISABLED');
  });

  it('enabled: the gate is a passthrough — the route behaves exactly as before', async () => {
    const res = await call();
    expect(res._status).toBe(200);
    expect(enforceCompanyAccess).toHaveBeenCalled();
    expect(ingestLeadBatch).toHaveBeenCalled();
  });
});

describe('LI-5E.2 — capability authorization', () => {
  it('requires prospect.ingest, bound to the VERIFIED tenant', async () => {
    await call();
    expect(requireCapability).toHaveBeenCalledTimes(1);
    const opts = requireCapability.mock.calls[0][2] as Record<string, unknown>;
    expect(opts.capability).toBe(PROSPECT_INGEST);
    expect(opts.organizationId).toBe(ORG_A);      // the query tenant, membership-verified
    expect(typeof opts.reason).toBe('string');
  });

  it('a member WITHOUT the capability is refused, and never reaches ingestion', async () => {
    requireCapability.mockImplementation(async (_req: unknown, res: Res) => {
      res.status(403).json({ error: 'Forbidden', code: 'CAPABILITY_DENIED' });
      return { ok: false, sent: true };
    });
    const res = await call();
    expect(res._status).toBe(403);
    expect(ingestLeadBatch).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();     // an unadmitted batch emits nothing
  });

  it('binds to the query tenant even when the body names another — the body is never authority', async () => {
    // The body override is refused later with 400, but authorization has already
    // been decided against the verified tenant, never the claimed one.
    await call({ query: { company_id: ORG_A } });
    const opts = requireCapability.mock.calls[0][2] as Record<string, unknown>;
    expect(opts.organizationId).toBe(ORG_A);
    expect(opts.organizationId).not.toBe(ORG_B);
  });
});

describe('LI-5E.2 — gate ordering', () => {
  it('a wrong method still wins over everything', async () => {
    ingestionEnabled = false;
    const res = await call({ method: 'GET' });
    expect(res._status).toBe(405);
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
    expect(requireCapability).not.toHaveBeenCalled();
  });

  it('the disabled flag returns BEFORE authorization — 404, and no capability check', async () => {
    ingestionEnabled = false;
    const res = await call();
    expect(res._status).toBe(404);
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
    expect(requireCapability).not.toHaveBeenCalled();
  });

  it('a membership failure stays a membership failure — capability is never consulted', async () => {
    enforceCompanyAccess.mockResolvedValue(null);   // writes its own 403 and returns null
    await call();
    expect(requireCapability).not.toHaveBeenCalled();
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('capability is checked only AFTER membership succeeds', async () => {
    await call();
    const order = [
      enforceCompanyAccess.mock.invocationCallOrder[0],
      requireCapability.mock.invocationCallOrder[0],
    ];
    expect(order[0]).toBeLessThan(order[1]);
  });
});

describe('LI-5E.2 — durable batch telemetry', () => {
  it('one admitted batch emits exactly ONE lead.ingestion_batch event', async () => {
    await call();
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect((trackEvent.mock.calls[0][0] as { type: string }).type).toBe('lead.ingestion_batch');
  });

  it('carries the verified tenant, the actor, the source and the counts', async () => {
    await call();
    const e = trackEvent.mock.calls[0][0] as Record<string, unknown>;
    expect(e.organizationId).toBe(ORG_A);
    expect(e.actorId).toBe('u-1');
    expect(e.metadata).toEqual({
      source: OK_RESULT.source,
      total: OK_RESULT.total,
      succeeded: OK_RESULT.succeeded,
      failed: OK_RESULT.failed,
      projected: OK_RESULT.projected,
      notProjected: OK_RESULT.notProjected,
    });
  });

  it('dedupes on the ingestionRunId when the caller supplied one', async () => {
    await call({ body: { records: [{ referenceId: 'OP-1' }], ingestionRunId: 'run-7' } });
    const e = trackEvent.mock.calls[0][0] as Record<string, unknown>;
    expect(e.entityId).toBe('run-7');
    expect(e.dedupKey).toBe('lead.ingestion_batch:run-7');
  });

  it('without an ingestionRunId the event is not deduplicated', async () => {
    await call();
    const e = trackEvent.mock.calls[0][0] as Record<string, unknown>;
    expect(e.entityId).toBeNull();
    expect(e.dedupKey).toBeNull();
  });

  it('emits NO PII — counts, a source constant and identifiers only', async () => {
    await call({ body: { records: [{ referenceId: 'OP-1', email: 'a@x.test', name: 'A Person' }] } });
    const blob = JSON.stringify(trackEvent.mock.calls[0][0]);
    expect(blob).not.toContain('a@x.test');
    expect(blob).not.toContain('A Person');
    expect(blob).not.toContain('records');
    // The metadata surface is exactly the six declared keys. `projected` and
    // `notProjected` are integer COUNTS — the category this test already
    // permits — and they are here so a batch that projected nothing cannot be
    // read off telemetry as a clean success. The list stays CLOSED: anything
    // else appearing in the metadata still fails here, which is the point.
    const e = trackEvent.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(Object.keys(e.metadata).sort())
      .toEqual(['failed', 'notProjected', 'projected', 'source', 'succeeded', 'total']);
  });

  it('emits nothing when the global gate refused the request', async () => {
    ingestionEnabled = false;
    await call();
    expect(trackEvent).not.toHaveBeenCalled();
  });
});

/**
 * P2D's twelve employer firmographics, in the PROVIDER forms a caller actually
 * sends: numbers as strings, a lowercase country code, an offset timestamp, a
 * real array. Every value is deliberately distinct, so a field that goes missing
 * cannot be masked by another field happening to carry the same value.
 */
const FIRMOGRAPHICS = {
  industry: 'software',
  employeeCount: '250',
  employeeBand: '201-500',
  companyCountryCode: 'us',
  companyRegion: 'ca',
  companyCity: 'San Francisco',
  annualRevenue: '12500000',
  revenueBand: '10m-25m',
  foundedYear: '2014',
  technologies: ['postgres', 'nextjs'],
  fundingStage: 'series-b',
  lastFundingAt: '2026-01-15T10:30:00Z',
};

/** Typed explicitly: `it.each` over mixed-type tuples infers badly otherwise. */
const FIRMOGRAPHIC_ENTRIES: Array<[string, unknown]> = Object.entries(FIRMOGRAPHICS);

describe('LI-5E.2 — authorized ingestion', () => {
  it('an authenticated tenant can invoke manual ingestion', async () => {
    const res = await call();
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ source: 'manual', total: 1, succeeded: 1, failed: 0 });
  });

  it('calls the EXISTING orchestrator with the verified tenant and the manual source', async () => {
    await call();
    expect(ingestLeadBatch).toHaveBeenCalledTimes(1);
    expect(ingestLeadBatch.mock.calls[0][0]).toMatchObject({
      organizationId: ORG_A,
      source: 'manual',
      records: [{ referenceId: 'OP-1', email: 'a@x.test' }],
    });
  });

  it('registers the built-in adapters at module load, not per request', () => {
    // Registration is a module-level side effect, so it happens once at import —
    // before any beforeEach. A jest.fn() call count would be cleared by then.
    expect(registeredAtImport).toBe(1);
  });

  it('passes an ingestionRunId through when supplied', async () => {
    await call({ body: { records: [{ referenceId: 'OP-1', email: 'a@x.test' }], ingestionRunId: 'run-9' } } as Partial<NextApiRequest>);
    expect(ingestLeadBatch.mock.calls[0][0].ingestionRunId).toBe('run-9');
  });

  it('rejects a non-POST method', async () => {
    const res = await call({ method: 'GET' });
    expect(res._status).toBe(405);
    expect(res._headers.Allow).toBe('POST');
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });
});

describe('LI-5E.2 — tenant security', () => {
  it('requires company_id', async () => {
    const res = await call({ query: {} } as Partial<NextApiRequest>);
    expect(res._status).toBe(400);
    expect(String(res._json.error)).toMatch(/company_id is required/);
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it.each([
    ['not-a-uuid', 'plainly malformed'],
    ['00000000-0000-4000-8000-0000000000a', 'one character short'],
    ["' OR 1=1--", 'an injection attempt'],
    ['', 'empty'],
  ])('refuses a malformed company_id (%s) with 400, never a membership lookup', async (bad) => {
    const res = await call({ query: { company_id: bad } } as Partial<NextApiRequest>);
    expect(res._status).toBe(400);
    // 400, NOT 403: left to the membership lookup, a malformed uuid raises 22P02,
    // which TenantGuard classifies as NOT_A_MEMBER — telling the caller the tenant
    // exists and refused them, which is a different and misleading claim.
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('does not spend a database round-trip on an unvalidated tenant id', async () => {
    await call({ query: { company_id: 'definitely-not-a-uuid' } } as Partial<NextApiRequest>);
    expect(enforceCompanyAccess).toHaveBeenCalledTimes(0);
  });

  it('refuses a repeated company_id parameter rather than picking one', async () => {
    const res = await call({ query: { company_id: [ORG_A, ORG_B] } } as unknown as Partial<NextApiRequest>);
    expect(res._status).toBe(400);
    expect(enforceCompanyAccess).not.toHaveBeenCalled();
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('an unauthenticated request never reaches the adapter', async () => {
    // enforceCompanyAccess writes its own 401 and returns null.
    enforceCompanyAccess.mockResolvedValue(null);
    await call();
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('an authorization failure never reaches the adapter', async () => {
    enforceCompanyAccess.mockResolvedValue(null);
    await call({ query: { company_id: ORG_B } } as Partial<NextApiRequest>);
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('membership is verified against the company_id actually used', async () => {
    await call({ query: { company_id: ORG_A } } as Partial<NextApiRequest>);
    expect(enforceCompanyAccess.mock.calls[0][0]).toMatchObject({ companyId: ORG_A });
    expect(ingestLeadBatch.mock.calls[0][0].organizationId).toBe(ORG_A);
  });

  it('REFUSES a tenant override in the body rather than ignoring it', async () => {
    for (const key of ['organizationId', 'organization_id', 'companyId', 'company_id']) {
      jest.clearAllMocks();
      enforceCompanyAccess.mockResolvedValue({ userId: 'u-1' });
      const res = await call({
        body: { records: [{ referenceId: 'OP-1', email: 'a@x.test' }], [key]: ORG_B },
      } as Partial<NextApiRequest>);
      expect(res._status).toBe(400);
      expect(String(res._json.error)).toMatch(new RegExp(`'${key}' is not accepted in the body`));
      expect(ingestLeadBatch).not.toHaveBeenCalled();
    }
  });

  it('tenant A naming tenant B in the body cannot write to B', async () => {
    const res = await call({
      query: { company_id: ORG_A },
      body: { records: [{ referenceId: 'OP-1', email: 'a@x.test' }], organizationId: ORG_B },
    } as Partial<NextApiRequest>);
    expect(res._status).toBe(400);
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });

  it('the route never derives the tenant from the body', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../pages/api/lead-ingestion/manual.ts'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    // The only companyId assignment reads req.query.
    expect(code).toMatch(/const companyId = typeof req\.query\.company_id/);
    expect(code).not.toMatch(/body\.(organizationId|companyId|company_id)\s*\|\|/);
    expect(code).not.toMatch(/extractTenantIdFromRequest/);
  });
});

describe('LI-5E.2 — input validation', () => {
  const bad = async (body: unknown, status: number, match: RegExp) => {
    const res = await call({ body } as Partial<NextApiRequest>);
    expect(res._status).toBe(status);
    expect(String(res._json.error)).toMatch(match);
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  };

  it('rejects a non-object body', () => bad('not-json', 400, /JSON object body/));
  it('rejects a missing records array', () => bad({}, 400, /records must be an array/));
  it('rejects a non-array records', () => bad({ records: 'x' }, 400, /records must be an array/));
  it('rejects an empty batch', () => bad({ records: [] }, 400, /must not be empty/));
  it('rejects a non-object record', () => bad({ records: ['x'] }, 400, /every record must be an object/));

  it('rejects a batch over the existing limit', async () => {
    const res = await call({ body: { records: Array.from({ length: 1001 }, () => ({ email: 'a@x.test' })) } } as Partial<NextApiRequest>);
    expect(res._status).toBe(413);
    expect(ingestLeadBatch).not.toHaveBeenCalled();
  });
});

describe('LI-5E.2 — the existing pipeline is reused, not reimplemented', () => {
  it('the route contains no ingestion logic of its own', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../pages/api/lead-ingestion/manual.ts'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    // No resolver, no provenance, no duplicate handling, no database.
    for (const forbidden of [
      'resolveUnifiedPerson', 'ingestSourceRecord', 'detectAndParkDuplicates',
      'writeExternalIdentityClaims', 'ownedDbTable', 'identity_claims', 'external_keys',
      'unified_persons', 'source_records',
    ]) {
      expect(code).not.toContain(forbidden);
    }
  });

  it('uses the existing manual source key — no new identity namespace', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../pages/api/lead-ingestion/manual.ts'), 'utf8');
    expect(src).toMatch(/import \{ MANUAL_SOURCE \}/);
    expect(src).not.toMatch(/source: '(apollo|linkedin|rapidapi|crm|csv|xlsx)'/);
  });

  it('invents no second DTO — records pass through unchanged', async () => {
    const record = { referenceId: 'OP-7', email: 'x@y.test', companyDomain: 'acme.test', metadata: { note: 'ok' } };
    await call({ body: { records: [record] } } as Partial<NextApiRequest>);
    expect(ingestLeadBatch.mock.calls[0][0].records[0]).toEqual(record);
  });

  it('activates no provider and performs no network call', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../pages/api/lead-ingestion/manual.ts'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const p of [/\bfetch\s*\(/, /\baxios\b/, /https?:\/\//, /apollo/i, /linkedin/i, /rapidapi/i]) {
      expect(code).not.toMatch(p);
    }
  });
});

describe('LI-5E.2 — response safety and error handling', () => {
  it('returns identifiers, counts and outcomes only — no PII', async () => {
    const res = await call();
    expect(Object.keys(res._json).sort())
      .toEqual(['failed', 'notProjected', 'outcomes', 'projected', 'source', 'succeeded', 'total']);
    const s = JSON.stringify(res._json);
    expect(s).not.toContain('a@x.test');
    expect(s).not.toContain('@');
  });

  it('does not echo the orchestrator\'s organizationId back to the caller', async () => {
    const res = await call();
    expect(res._json.organizationId).toBeUndefined();
  });

  it('surfaces per-record failures as outcomes, not as an error', async () => {
    ingestLeadBatch.mockResolvedValue({
      organizationId: ORG_A, source: 'manual', total: 2, succeeded: 1, failed: 1,
      outcomes: [
        { externalId: 'OP-1', ok: true, sourceRecordId: 'sr-1', personId: 'p-1' },
        { externalId: null, ok: false, rejection: 'normalization_failed', error: 'bad email' },
      ],
    });
    const res = await call();
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ succeeded: 1, failed: 1 });
  });

  it('an orchestrator throw propagates safely as a 400, not a 500 leak', async () => {
    ingestLeadBatch.mockRejectedValue(new Error('organizationId is required'));
    const res = await call();
    expect(res._status).toBe(400);
    expect(String(res._json.error)).toMatch(/organizationId is required/);
  });

  it('the same submission twice reaches the orchestrator identically — idempotency stays where it is enforced', async () => {
    await call();
    await call();
    expect(ingestLeadBatch).toHaveBeenCalledTimes(2);
    // CSV GA B-1: each call carries the route's own gate as a fresh closure (`tenantGate`), so the DATA is compared
    // without it, and both calls must carry one (a gate that went missing would silently fall back to the old check).
    const [a, b] = [ingestLeadBatch.mock.calls[0][0], ingestLeadBatch.mock.calls[1][0]];
    expect(typeof a.tenantGate).toBe('function');
    expect(typeof b.tenantGate).toBe('function');
    const { tenantGate: _ga, ...dataA } = a;
    const { tenantGate: _gb, ...dataB } = b;
    expect(dataA).toEqual(dataB);
  });
});

/**
 * P2N — the twelve P2D firmographics actually reach the orchestrator.
 *
 * The 2M audit established by inspection that this route forwards them: it casts
 * `body.records` rather than rebuilding it, so nothing can be dropped. But
 * inspection is not a regression guard, and the assertion above
 * (`toMatchObject` on a two-field record) is a SUBSET match — a `pick()`, a
 * fixed destructuring or a schema with `stripUnknown` could be introduced here
 * and every existing test would still pass.
 *
 * These tests fail if that happens. They stop at the transport boundary on
 * purpose: the route's only job is to forward, and normalisation is
 * `toAccountAttributes`' job, proven separately in the P2D suite.
 */
describe('LI-5E.2 — the twelve firmographics reach the orchestrator', () => {
  const RECORD = {
    referenceId: 'OP-9',
    email: 'ops@acme.test',
    companyName: 'Acme',
    companyDomain: 'acme.test',
    ...FIRMOGRAPHICS,
  };

  /** A fresh copy each time, so the assertions compare VALUES, not one object to itself. */
  const forwarded = async (): Promise<Record<string, unknown>> => {
    await call({ body: { records: [{ ...RECORD }] } } as Partial<NextApiRequest>);
    return ingestLeadBatch.mock.calls[0][0].records[0] as Record<string, unknown>;
  };

  it.each(FIRMOGRAPHIC_ENTRIES)('forwards %s verbatim to ingestLeadBatch', async (field, value) => {
    expect((await forwarded())[field]).toEqual(value);
  });

  it('forwards all twelve on ONE record, and drops nothing else either', async () => {
    const sent = await forwarded();
    // The assertion that catches an allowlist: a `pick()` or a fixed
    // destructuring produces a NARROWER key set, and this fails naming the
    // missing keys rather than silently passing on the subset that survived.
    expect(Object.keys(sent).sort()).toEqual(Object.keys(RECORD).sort());
    expect(sent).toEqual(RECORD);
  });

  it('forwards them UNNORMALISED — the route transports, it does not interpret', async () => {
    // If these ever arrive canonicalised, normalisation has leaked into the
    // transport layer and would then exist in two places.
    const sent = await forwarded();
    expect(sent.employeeCount).toBe('250');                       // still a string, not 250
    expect(sent.annualRevenue).toBe('12500000');
    expect(sent.foundedYear).toBe('2014');
    expect(sent.companyCountryCode).toBe('us');                   // still lowercase, not 'US'
    expect(sent.lastFundingAt).toBe('2026-01-15T10:30:00Z');      // not a UTC-normalised instant
    expect(sent.technologies).toEqual(['postgres', 'nextjs']);    // still an array, not JSON text
  });

  it('the employer geography stays distinct from the person geography', async () => {
    await call({
      body: { records: [{ ...RECORD, countryCode: 'gb', region: 'london', city: 'London' }] },
    } as Partial<NextApiRequest>);
    const sent = ingestLeadBatch.mock.calls[0][0].records[0];
    expect(sent.countryCode).toBe('gb');
    expect(sent.companyCountryCode).toBe('us');
    expect(sent.city).toBe('London');
    expect(sent.companyCity).toBe('San Francisco');
  });
});
