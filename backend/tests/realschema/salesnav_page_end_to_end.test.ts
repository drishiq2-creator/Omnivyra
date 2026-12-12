/**
 * END TO END on the REAL schema (b3: the biggest unknown, first): one Sales Navigator page through the WHOLE server
 * chain the extension and Playwright use - no fakes between the loop and the database.
 *   the real gate (legal switch + both company flags + an acknowledgement row in consent_records)
 *   -> bindSalesNavMember (073 owner + binding) -> startSalesNavRun
 *   -> decideNextPage (074 consume, FOR SHARE, the pending mark)
 *   -> submitPage (fromWire -> the R3 screen -> ingestLeadBatch -> canonical leads + source records -> the record)
 *   -> a REPEATED page is refused before anything is ingested.
 *
 * The suite installs the shared pgRestTranslator for every PostgREST call, wrapped to add what PostgREST itself
 * returns and the store deliberately requires: a status code, `count: 'exact'` on update, and a set-returning RPC
 * answered as an ARRAY of rows (074's RETURNS TABLE). Other suites' translator behaviour is untouched.
 */
jest.mock('../../db/supabaseClient', () =>
  require('./pgRestTranslator').makeSupabaseModule(() => require('./setup').db, 'snE2E'));
jest.mock('../../db/writeOwner', () => {
  const sb = () => require('../../db/supabaseClient').supabase;
  const statusFor = (op: string, selected: boolean, error: unknown) =>
    (error ? 400 : op === 'insert' || op === 'upsert' ? 201 : op === 'select' ? 200 : selected ? 200 : 204);
  return {
    __esModule: true,
    ownedDbTable: (table: string) => {
      const inner = sb().from(table);
      let op = 'select'; let selected = false; let wantCount = false;
      const wrap: any = new Proxy(inner, {
        get(target: any, prop: string | symbol) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => target.then((r: any) => {
              const out: any = { ...r, status: statusFor(op, selected, r.error) };
              if (wantCount) { out.count = r.error ? null : (Array.isArray(r.data) ? r.data.length : 0); if (!selected) out.data = null; }
              return out;
            }).then(res, rej);
          }
          const v = target[prop];
          if (typeof v !== 'function') return v;
          return (...args: any[]) => {
            if (prop === 'update' || prop === 'delete') {
              op = String(prop);
              const opts = prop === 'update' ? args[1] : args[0];
              const r = target[prop](...(prop === 'update' ? [args[0]] : []));
              if (opts && opts.count === 'exact') { wantCount = true; r.select('id'); }
              return wrap;
            }
            if (prop === 'insert' || prop === 'upsert') op = String(prop);
            if (prop === 'select' && op !== 'select') selected = true;
            target[prop](...args);
            return wrap;
          };
        },
      });
      return wrap;
    },
    ownedDbRpc: async (fn: string, args: Record<string, unknown>) => {
      // 074's consume AND the 20270315000020 lease functions: every salesnav_* function runs on the real schema
      // ... and the real TPIG acceptance writer (P2: the gate reads the company's SN agreement acceptance)
      // tpig_record_acceptance(p jsonb) RETURNS jsonb (20270316000100): PostgREST answers a scalar function with the VALUE
      // itself, which recordTpigAcceptance reads as data.consent_record_id / document_id / replayed - never a rows array
      if (fn === 'tpig_record_acceptance') {
        const { db } = require('./setup');
        await db.query('SAVEPOINT snE2E_rpc');
        try {
          const r = await db.query('SELECT public.tpig_record_acceptance($1::jsonb) AS v', [JSON.stringify(args.p)]);
          await db.query('RELEASE SAVEPOINT snE2E_rpc');
          return { data: r.rows[0]?.v ?? null, error: null, status: 200 };
        } catch (e: any) {
          await db.query('ROLLBACK TO SAVEPOINT snE2E_rpc');
          return { data: null, error: { code: e?.code, message: e?.message }, status: 400 };
        }
      }
      if (/^salesnav_[a-z_]+$/.test(fn)) {
        const { db } = require('./setup');
        const keys = Object.keys(args);
        await db.query('SAVEPOINT snE2E_rpc');
        try {
          const r = await db.query(`SELECT * FROM public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, keys.map((k) => args[k]));
          await db.query('RELEASE SAVEPOINT snE2E_rpc');
          return { data: r.rows, error: null, status: 200 };
        } catch (e: any) {
          await db.query('ROLLBACK TO SAVEPOINT snE2E_rpc');
          return { data: null, error: { code: e?.code, message: e?.message }, status: 400 };
        }
      }
      const r = await sb().rpc(fn, args);
      return { ...r, status: r.error ? 400 : 200 };
    },
  };
});
jest.mock('../../services/telemetry/telemetryDispatcher', () => ({ trackEvent: jest.fn() }));
// CT ruling (2026-12-04, SAFETY): the server gate refuses a notice whose wording STATUS is not final/approved - and the
// repository's notice is still a counsel PLACEHOLDER, so no real-schema run can pass the gate with it. TEST ONLY: the
// notice in force is the repository's text and VERSION with its status switchable here (default 'final'); the control
// below switches it back to the repository's 'placeholder' and proves the gate refuses notice_not_final.
const mockNoticeStatus = { v: 'final' };
// SN switch-on P2 (9ce16a541; this suite drifted - real-schema CI did not run on #531/#533/#534): the route gate's steps
// 3-4 are the SN AGREEMENT - its catalogue STATUS (approved, not a placeholder) and the company's ACCEPTANCE - and the
// retired restriction acknowledgement above is no longer read by the gate. The repository's SN agreement is a DRAFT
// fixture (config/integration-agreements/agreements/provider-salesnav-linkedin_sales_navigator.json), so no real-schema
// run can pass step 3 with it. TEST ONLY, exactly as the synthetic acceptance does: an APPROVED SN agreement version
// registered in THIS process's catalogue (never the repository), its status switchable here (default 'approved'); the
// control switches it back to 'draft' and proves notice_not_final, and an approved-but-NOT-accepted company is refused
// at step 4 (tpig_agreement:required) - the acceptance is real (acceptIntegrationAgreement -> tpig_record_acceptance).
const mockAgreementStatus = { v: 'approved' };
jest.mock('../../services/tpig/agreementCatalogue', () => {
  const actual = jest.requireActual('../../services/tpig/agreementCatalogue');
  const catalogueJson = jest.requireActual('../../../config/integration-agreements/catalogue.json');
  const general = { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g-e2e-1', status: 'approved',
    publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'General (TEST ONLY)', sections: [{ heading: 'S', body: 'Synthetic.' }], scopes: [] };
  const sn = () => ({ agreementId: 'provider-salesnav-linkedin_sales_navigator', kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator',
    version: 'sn-e2e-1', status: mockAgreementStatus.v, publishedAt: '2026-12-01T00:00:00.000Z', material: true,
    title: 'Sales Navigator agreement (TEST ONLY, real-schema e2e)',
    sections: [{ heading: 'Synthetic section', body: 'Synthetic real-schema e2e terms. Not agreement wording.' }], scopes: ['page_transfer'] });
  return { ...actual, getAgreementCatalogue: () => actual.loadAgreementCatalogue(catalogueJson, [general, sn()]) };
});
jest.mock('../../services/salesNav/restrictionAck', () => {
  const actual = jest.requireActual('../../services/salesNav/restrictionAck');
  const notice = { ...actual.SALESNAV_RESTRICTION_ACK };
  Object.defineProperty(notice, 'status', { get: () => mockNoticeStatus.v, enumerable: true });
  return { ...actual, SALESNAV_RESTRICTION_ACK: notice };
});
// Fifth review finding 1 (Agent B): /next and /pages now also evaluate TPIG (closed while TPIG is 'off'). This suite
// proves the page pipeline on the real schema, not TPIG (controlPlaneGovernanceTpig.test.ts does): pass the REAL
// gate's answer through, exactly as the unit suites do (backend/tests/helpers/tpigPassThrough.ts).
jest.mock('../../services/automationControlPlane/governanceTpig', () => ({
  tpigSalesNavGovernance: () => async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g,
}));
jest.mock('../../../lib/security/safeFetch', () => ({
  safeFetch: jest.fn(async (url: string) => { throw new Error(`unexpected egress from Sales Navigator ingestion: ${url}`); }),
}));

import { db, inRollback } from './setup';
import { configureSalesNavCompany, recordFixtureSeatEvidence } from './salesNavAllowanceFixture';

/* eslint-disable @typescript-eslint/no-var-requires */
const { registerBuiltInLeadSources } = require('../../services/leadIngestion');
const { LEAD_INGESTION_FLAG_KEY } = require('../../services/leadIngestion/orchestrator');
const { upsertFeatureFlag } = require('../../services/featureFlagService');
const { bindSalesNavMember, startSalesNavRun, loadRun } = require('../../services/salesNav/store');
const { decideNextPage, submitPage } = require('../../services/salesNav/loop');
const { claimRunLease, handoffRunLease } = require('../../services/salesNav/runLease');
const { ingestLeadBatch } = require('../../services/leadIngestion/orchestrator');
const { toBatchRecord, registerSalesNavLeadSource } = require('../../services/salesNav/ingestAdapter');
const { salesNavRouteGate } = require('../../services/salesNav/gate');
const { recordSalesNavAck, SALESNAV_RESTRICTION_ACK } = require('../../services/salesNav/restrictionAck');
const { acceptIntegrationAgreement } = require('../../services/tpig/acceptanceService');
const { getAgreementCatalogue, resolveAgreement } = require('../../services/tpig/agreementCatalogue');
const { SALESNAV_EXTRACTION_FLAG, salesNavTransportFlag } = require('../../services/salesNav/gate');
/* eslint-enable @typescript-eslint/no-var-requires */

const DB_URL = process.env.W6_DB_URL ?? '';
if (!/@(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(DB_URL)) {
  throw new Error(`salesnav_page_end_to_end refuses a non-loopback W6_DB_URL: ${DB_URL.replace(/:[^:@]+@/, ':***@')}`);
}

const ORG = '5a1e5a1e-0000-4000-8000-0000000000e1';
const USER = '5a1e5a1e-0000-4000-8000-0000000000e2';
const MEMBER = 'ACoAAAsnE2Etest00001';
const URN = `urn:li:fsd_profile:${MEMBER}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/987654';
const ctx = { organizationId: ORG, initiatedBy: USER };
const EXT_OWNER = 'ext:e2e0000000000000000000000000000000000001';
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const LEADS = [
  { lead_key: 'ACwAAAe2eLead001', full_name: 'Ada Lovelace', title: 'Head of Analytics', company_name: 'Engine Co',
    account_external_id: 'urn:li:fs_salesCompany:4242', public_profile_url: 'https://www.linkedin.com/in/ada-e2e/',
    // CT gap B-1: an unambiguous LinkedIn "City, Region, Country" -> GB / England / London
    location: 'London, England, United Kingdom' },
  { lead_key: 'ACwAAAe2eLead002', full_name: 'Charles Babbage', title: 'Founder', company_name: 'Engine Co',
    account_external_id: 'urn:li:fs_salesCompany:4242',
    // CT gap B-1: a US state code is never a country (G-1): no country / region / city, the text kept verbatim
    location: 'Pittsburgh, PA' },
  { lead_key: 'ACwAAAe2eLead003', full_name: 'Mary Somerville', title: 'Researcher',
    public_profile_url: 'https://www.linkedin.com/sales/lead/X,NAME_SEARCH,secretAuthToken' },
];

const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ['ENABLE_LEAD_INGESTION', 'SALESNAV_EXTENSION_LEGAL_CLEARED']) saved[k] = process.env[k];
  process.env.ENABLE_LEAD_INGESTION = 'true';            // THIS PROCESS ONLY
  process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = 'true'; // THIS PROCESS ONLY
  registerBuiltInLeadSources();
  // the Sales Navigator lead source is registered by submitPage in production (loop.ts); the DUPLICATE-batch test calls
  // ingestLeadBatch directly, so the suite registers it itself instead of inheriting it from another test's submitPage
  registerSalesNavLeadSource();
});
beforeEach(() => { mockNoticeStatus.v = 'final'; mockAgreementStatus.v = 'approved'; });

/** P2: the company's Company Admin accepts the TEST-ONLY SN agreement - the accept route's service, the REAL ledger write. */
async function acceptSalesNavAgreement() {
  const catalogue = getAgreementCatalogue();
  const a = resolveAgreement(catalogue, 'provider-salesnav-linkedin_sales_navigator');
  const r = await acceptIntegrationAgreement({
    organizationId: ORG, userId: USER, kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator',
    shownVersion: a.version, shownTextSha256: a.textSha256, legalCompanyName: 'SalesNav E2E Ltd', authorityConfirmed: true,
    acceptedByName: 'SalesNav E2E Admin', timezone: 'Europe/London', requestedScopes: ['page_transfer'], idempotencyKey: 'sn-e2e-accept-0001',
  }, { catalogue, afterCommit: [] });
  if (!r || typeof r.consentRecordId !== 'string') throw new Error(`fixture: the SN agreement acceptance did not record: ${JSON.stringify(r)}`);
}
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

async function enableEverything() {
  await q(`INSERT INTO public.companies (id, name) VALUES ($1, 'SalesNav E2E') ON CONFLICT (id) DO NOTHING`, [ORG]);
  // consent_records.granted_by REFERENCES users(id): the acknowledging user must exist (found by this suite's first run)
  await q(`INSERT INTO public.users (id, email) VALUES ($1, 'salesnav-e2e@example.test') ON CONFLICT (id) DO NOTHING`, [USER]);
  for (const flagKey of [LEAD_INGESTION_FLAG_KEY, SALESNAV_EXTRACTION_FLAG, salesNavTransportFlag('extension')]) {
    await upsertFeatureFlag({ organizationId: ORG, flagKey, enabled: true, rationale: 'salesnav e2e throwaway DB', createdBy: null });
  }
  // Round 32 account gate (execution governance at /next and /pages): the acting user must be an ACTIVE member of the
  // company NOW (TenantGuard: user_company_roles status 'active'); without it every page is refused member_departed
  await q(`INSERT INTO public.user_company_roles (user_id, company_id, role, status) VALUES ($1, $2, 'COMPANY_ADMIN', 'active')`, [USER, ORG]);
  // 20270316000050 (applied, fail closed): what a Super Admin configures in production - central policy + entitlement
  await configureSalesNavCompany(ORG);
  await recordSalesNavAck(ctx, {
    transport: 'extension', shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256,
  }, { notice: SALESNAV_RESTRICTION_ACK });   // SN B1 (retired by P2: written, no longer read by the gate)
  // P2: the gate's steps 3-4 - the company accepts the TEST-ONLY approved SN agreement (the opt-in its routes need)
  const tpigEnv = process.env.TPIG_ACCEPTANCE_ENABLED;
  process.env.TPIG_ACCEPTANCE_ENABLED = 'true';   // THIS PROCESS ONLY, around the accept call
  try { await acceptSalesNavAgreement(); } finally { if (tpigEnv === undefined) delete process.env.TPIG_ACCEPTANCE_ENABLED; else process.env.TPIG_ACCEPTANCE_ENABLED = tpigEnv; }
}

describe('Sales Navigator, one page end to end on the real schema', () => {
  it('bind -> start -> next (real 074 consume) -> submit -> canonical leads; a repeated page ingests nothing', () => inRollback(async () => {
    await enableEverything();
    expect(await bindSalesNavMember(ctx, 'extension', URN)).toEqual({ bound: true });
    await recordFixtureSeatEvidence(ORG, MEMBER);
    const started = await startSalesNavRun(ctx, { transport: 'extension', url: LIST });
    expect(started).toMatchObject({ kind: 'lead_list', canonicalUrl: LIST });
    const runId = started.runId as string;
    // Workstream 4: the engine works under THE run lease (the real 20270315000020 functions)
    const claimed = await claimRunLease(ctx, runId, { engine: 'extension', owner: EXT_OWNER });
    expect(claimed).toMatchObject({ outcome: 'claimed', generation: 1 });
    const lease = { owner: EXT_OWNER, generation: 1 };
    // a STALE generation is fenced on the real schema before anything is consumed
    expect(await decideNextPage(ctx, runId, { route: 'extension', attestedMemberId: URN, lease: { owner: EXT_OWNER, generation: 2 } }))
      .toMatchObject({ kind: 'refusal', error: 'LEASE_FENCED' });
    expect((await q(`SELECT count(*)::int n FROM public.salesnav_daily_quota WHERE member_id = $1`, [MEMBER])).rows[0].n).toBe(0);

    // page 0: the server decides, reserving cap through the REAL 074 function
    const d0 = await decideNextPage(ctx, runId, { route: 'extension', attestedMemberId: URN, lease });
    expect(d0).toMatchObject({ kind: 'read', pageIndex: 0, pageUrl: LIST, maxLeads: 25 });
    expect((await q(`SELECT consumed FROM public.salesnav_daily_quota WHERE member_id = $1`, [MEMBER])).rows[0].consumed).toBe(25);

    const t0 = Date.now();
    const s0 = await submitPage(ctx, runId, {
      route: 'extension', pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 3,
      leads: LEADS, readerVersion: 'snr-1', attestedMemberId: URN, lease,
    });
    const t1 = Date.now();
    expect(s0).toMatchObject({ kind: 'ok', body: { accepted: 3, quotaRefused: 0 } });
    const body = (s0 as { body: Record<string, number> }).body;
    // every accepted lead is accounted for - and on a failure the WHOLE body is printed, so the cause is named
    const accounted = body.created + body.updated + body.skippedDuplicates + body.heldForReview + body.probeUnknown + body.rejected;
    if (accounted !== 3) throw new Error(`page 0 leads not all accounted for: ${JSON.stringify(body)}`);
    // three new people -> three CREATED (an object match, so a failure prints the whole page result)
    expect({ created: body.created, updated: body.updated, skippedDuplicates: body.skippedDuplicates,
      heldForReview: body.heldForReview, probeUnknown: body.probeUnknown, rejected: body.rejected })
      .toEqual({ created: 3, updated: 0, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0, rejected: 0 });

    // the database: canonical leads under the Sales Navigator namespace, evidence linked to THIS run
    const persons = await q(
      `SELECT count(*)::int n FROM public.unified_persons WHERE company_id = $1 AND external_keys ? 'linkedin_sales_navigator'`, [ORG]);
    expect(persons.rows[0].n).toBeGreaterThanOrEqual(1);
    const evidence = await q(`SELECT count(*)::int n FROM public.source_records WHERE organization_id = $1 AND ingestion_run_id = $2`, [ORG, runId]);
    expect(evidence.rows[0].n).toBeGreaterThanOrEqual(1);
    const stored = await q(`SELECT raw_payload::text AS t FROM public.source_records WHERE organization_id = $1`, [ORG]);
    for (const r of stored.rows) expect(r.t).not.toContain('secretAuthToken');   // review NEW 1, on the real store

    // CT gap B-1 (2026-12-05): EXACT values on the real tables, not "at least one". Every value below comes from the
    // LEADS fixture through fromWire -> the adapter -> ingestLeadBatch; a wrong source, a lost run id, a fabricated
    // or shifted field, an invented location or a stored /sales/ URL each fails one line.
    const KEYS = ['ACwAAAe2eLead001', 'ACwAAAe2eLead002', 'ACwAAAe2eLead003'];
    const people = await q(
      `SELECT external_keys->'linkedin_sales_navigator'->>'external_id' AS key, full_name, job_title, country_code, region, city
         FROM public.unified_persons WHERE company_id = $1 AND external_keys ? 'linkedin_sales_navigator'
        ORDER BY 1`, [ORG]);
    expect(people.rows).toEqual([
      { key: KEYS[0], full_name: 'Ada Lovelace', job_title: 'Head of Analytics', country_code: 'GB', region: 'England', city: 'London' },
      { key: KEYS[1], full_name: 'Charles Babbage', job_title: 'Founder', country_code: null, region: null, city: null },
      { key: KEYS[2], full_name: 'Mary Somerville', job_title: 'Researcher', country_code: null, region: null, city: null },
    ]);
    const records = await q(
      `SELECT source_record_id, provider, ingestion_run_id::text AS run, (person_id IS NOT NULL) AS linked, observed_at,
              raw_payload->>'lead_key' AS lead_key, raw_payload->>'capture_transport' AS transport,
              raw_payload->>'full_name' AS full_name, raw_payload->>'title' AS title, raw_payload->>'company_name' AS company,
              raw_payload->>'public_profile_url' AS profile_url, raw_payload->>'location' AS location,
              raw_payload ? 'captured_at' AS has_captured_at, raw_payload ? '__observed_at' AS has_observed_key
         FROM public.source_records
        WHERE organization_id = $1 AND source_entity_type = 'person' ORDER BY source_record_id`, [ORG]);
    expect(records.rows.map(({ observed_at: _o, ...r }: Record<string, unknown>) => r)).toEqual([
      { source_record_id: `salesnav:${KEYS[0]}`, provider: 'linkedin_sales_navigator', run: runId, linked: true, lead_key: KEYS[0],
        transport: 'extension', full_name: 'Ada Lovelace', title: 'Head of Analytics', company: 'Engine Co',
        profile_url: 'https://www.linkedin.com/in/ada-e2e/', location: 'London, England, United Kingdom',
        has_captured_at: false, has_observed_key: false },
      { source_record_id: `salesnav:${KEYS[1]}`, provider: 'linkedin_sales_navigator', run: runId, linked: true, lead_key: KEYS[1],
        transport: 'extension', full_name: 'Charles Babbage', title: 'Founder', company: 'Engine Co',
        profile_url: null, location: 'Pittsburgh, PA', has_captured_at: false, has_observed_key: false },
      // the /sales/ URL can carry an auth token: never stored (review NEW 1); no location shown -> none stored
      { source_record_id: `salesnav:${KEYS[2]}`, provider: 'linkedin_sales_navigator', run: runId, linked: true, lead_key: KEYS[2],
        transport: 'extension', full_name: 'Mary Somerville', title: 'Researcher', company: null,
        profile_url: null, location: null, has_captured_at: false, has_observed_key: false },
    ]);
    // acquisition time = the SERVER clock at submission (the client sends none), within this call's window
    for (const r of records.rows) {
      const at = new Date(r.observed_at).getTime();
      expect(at).toBeGreaterThanOrEqual(t0 - 1000);
      expect(at).toBeLessThanOrEqual(t1 + 1000);
    }

    const run = await loadRun(ORG, runId);
    expect(run).toMatchObject({ status: 'running', next_page_index: 1, pending_page_index: null, pending_granted: null, pages_read: 1 });

    // page 1: the SAME three leads again -> refused as a repeat BEFORE ingestion; the run ends unknown/page_repeated
    const before = (await q(`SELECT count(*)::int n FROM public.source_records WHERE organization_id = $1`, [ORG])).rows[0].n;
    const d1 = await decideNextPage(ctx, runId, { route: 'extension', attestedMemberId: URN, lease });
    expect(d1).toMatchObject({ kind: 'read', pageIndex: 1 });
    const s1 = await submitPage(ctx, runId, {
      route: 'extension', pageIndex: 1, finalUrl: `${LIST}?page=2`, outcome: 'ok', hasNextPage: true, listTotal: 3,
      leads: LEADS, readerVersion: 'snr-1', attestedMemberId: URN, lease,
    });
    expect(s1).toMatchObject({ kind: 'refusal', error: 'PAGE_REPEATED', extra: { closed: true } });
    expect((await q(`SELECT count(*)::int n FROM public.source_records WHERE organization_id = $1`, [ORG])).rows[0].n).toBe(before);
    expect(await loadRun(ORG, runId)).toMatchObject({ status: 'unknown', status_code: 'page_repeated' });
  }));

  it('control: with the company flag OFF the gate stops the run at the first page and nothing is consumed', () => inRollback(async () => {
    await enableEverything();
    await upsertFeatureFlag({ organizationId: ORG, flagKey: salesNavTransportFlag('extension'), enabled: false, rationale: 'off', createdBy: null });
    await bindSalesNavMember(ctx, 'extension', URN);
    const started = await startSalesNavRun(ctx, { transport: 'extension', url: LIST });
    const d = await decideNextPage(ctx, started.runId, { route: 'extension', attestedMemberId: URN, lease: { owner: EXT_OWNER, generation: 1 } });
    expect(d).toEqual({ kind: 'stop', status: 'refused', code: 'gate_closed' });
    expect((await q(`SELECT count(*)::int n FROM public.salesnav_daily_quota WHERE member_id = $1`, [MEMBER])).rows[0].n).toBe(0);
  }));
  it('CONTROL (P2 step 4): an APPROVED SN agreement the company has NOT accepted -> refused tpig_agreement:required; nothing consumed', () => inRollback(async () => {
    await q(`INSERT INTO public.companies (id, name) VALUES ($1, 'SalesNav E2E') ON CONFLICT (id) DO NOTHING`, [ORG]);
    await q(`INSERT INTO public.users (id, email) VALUES ($1, 'salesnav-e2e@example.test') ON CONFLICT (id) DO NOTHING`, [USER]);
    for (const flagKey of [LEAD_INGESTION_FLAG_KEY, SALESNAV_EXTRACTION_FLAG, salesNavTransportFlag('extension')]) {
      await upsertFeatureFlag({ organizationId: ORG, flagKey, enabled: true, rationale: 'salesnav e2e throwaway DB', createdBy: null });
    }
    // everything EXCEPT the acceptance
    expect(await salesNavRouteGate(ctx, 'extension')).toEqual({ allowed: false, reason: 'tpig_agreement:required' });
    // CONTROL: once the Company Admin accepts, the same gate clears
    await q(`INSERT INTO public.user_company_roles (user_id, company_id, role, status) VALUES ($1, $2, 'COMPANY_ADMIN', 'active')`, [USER, ORG]);
    const tpigEnv = process.env.TPIG_ACCEPTANCE_ENABLED;
    process.env.TPIG_ACCEPTANCE_ENABLED = 'true';
    try { await acceptSalesNavAgreement(); } finally { if (tpigEnv === undefined) delete process.env.TPIG_ACCEPTANCE_ENABLED; else process.env.TPIG_ACCEPTANCE_ENABLED = tpigEnv; }
    expect(await salesNavRouteGate(ctx, 'extension')).toEqual({ allowed: true, reason: 'cleared' });
  }));

  it('CONTROL (unconfigured): the placeholder notice -> notice_not_final; no seat evidence -> the account gate; no entitlement -> allowance_company_not_entitled - nothing consumed', () => inRollback(async () => {
    await enableEverything();
    await bindSalesNavMember(ctx, 'extension', URN);
    const quota = async () => (await q(`SELECT coalesce(sum(consumed),0)::int n FROM public.salesnav_daily_quota WHERE member_id = $1`, [MEMBER])).rows[0].n;
    const next = async () => {
      const runId = (await startSalesNavRun(ctx, { transport: 'extension', url: LIST })).runId as string;
      await claimRunLease(ctx, runId, { engine: 'extension', owner: EXT_OWNER });
      return decideNextPage(ctx, runId, { route: 'extension', attestedMemberId: URN, lease: { owner: EXT_OWNER, generation: 1 } });
    };
    // 1. P2: the SN agreement as the REPOSITORY has it (a DRAFT) is refused by the REAL gate at step 3, accepted or not
    mockAgreementStatus.v = 'draft';
    expect(await salesNavRouteGate(ctx, 'extension')).toEqual({ allowed: false, reason: 'notice_not_final' });
    expect(await next()).toEqual({ kind: 'stop', status: 'refused', code: 'gate_closed' });
    mockAgreementStatus.v = 'approved';
    expect(await salesNavRouteGate(ctx, 'extension')).toEqual({ allowed: true, reason: 'cleared' });
    // 2. final notice, no Super Admin seat evidence: the account gate (execution governance) refuses - the exact reason
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { evaluateExecutionGovernance } = require('../../services/automationControlPlane/executionGovernance');
    expect(await evaluateExecutionGovernance({ ...ctx, runMemberId: MEMBER }, 'extension', {}))
      .toMatchObject({ decision: 'closed', reason: expect.stringMatching(/^account_eligibility:subscription_/) });
    expect(await next()).toEqual({ kind: 'stop', status: 'refused', code: 'gate_closed' });
    // 3. seat evidence, but the company entitlement REVOKED: 050's reserve refuses company_not_entitled
    await recordFixtureSeatEvidence(ORG, MEMBER);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { revokeCompanyEntitlement } = require('../../services/salesNav/allowancePolicy');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { superAdminActor } = require('./salesNavAllowanceFixture');
    expect(await revokeCompanyEntitlement(await superAdminActor(ORG), { organizationId: ORG })).toEqual({ ok: true });
    expect(await next()).toEqual({ kind: 'stop', status: 'refused', code: 'gate_closed', reason: 'allowance_company_not_entitled' });
    expect(await quota()).toBe(0);
  }));
  it('Workstream 4: a page reserved under the extension, then a handoff after the lease lapsed -> unknown/response_lost; the late page ingests NOTHING', () => inRollback(async () => {
    await enableEverything();
    await bindSalesNavMember(ctx, 'extension', URN);
    await recordFixtureSeatEvidence(ORG, MEMBER);
    const runId = (await startSalesNavRun(ctx, { transport: 'extension', url: LIST })).runId as string;
    await claimRunLease(ctx, runId, { engine: 'extension', owner: EXT_OWNER });
    const lease = { owner: EXT_OWNER, generation: 1 };
    expect(await decideNextPage(ctx, runId, { route: 'extension', attestedMemberId: URN, lease })).toMatchObject({ kind: 'read' });
    await q(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [runId]);
    expect(await handoffRunLease(ctx, runId, { expectedGeneration: 1, fromOwner: null, toEngine: 'rpa', toOwner: 'wkr:e2e-worker.boot0001' }))
      .toMatchObject({ outcome: 'reconciliation_required' });
    const before = (await q(`SELECT count(*)::int n FROM public.source_records WHERE organization_id = $1`, [ORG])).rows[0].n;
    const late = await submitPage(ctx, runId, {
      route: 'extension', pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 3,
      leads: LEADS, readerVersion: 'snr-1', attestedMemberId: URN, lease,
    });
    expect(late).toMatchObject({ kind: 'refusal', error: 'RUN_NOT_RUNNING' });
    expect((await q(`SELECT count(*)::int n FROM public.source_records WHERE organization_id = $1`, [ORG])).rows[0].n).toBe(before);
    expect(await loadRun(ORG, runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
  }));

  it('Workstream 4: a DUPLICATE batch reaching PI ingestion is a no-op (the idempotency a concurrent duplicate /pages relies on)', () => inRollback(async () => {
    await enableEverything();
    await bindSalesNavMember(ctx, 'extension', URN);
    await recordFixtureSeatEvidence(ORG, MEMBER);
    const runId = (await startSalesNavRun(ctx, { transport: 'extension', url: LIST })).runId as string;
    const records = LEADS.slice(0, 2).map((l) => toBatchRecord({ ...l, captured_at: '2026-11-28T12:00:00.000Z' }, 'extension'));
    const batch = () => ingestLeadBatch({ organizationId: ORG, source: 'linkedin_sales_navigator', records, ingestionRunId: runId, now: '2026-11-28T12:00:00.000Z' });
    const first = await batch();
    expect(first.outcomes.filter((o: any) => o.prospectOutcome === 'created')).toHaveLength(2);
    const counts = async () => ({
      persons: (await q(`SELECT count(*)::int n FROM public.unified_persons WHERE company_id = $1`, [ORG])).rows[0].n,
      evidence: (await q(`SELECT count(*)::int n FROM public.source_records WHERE organization_id = $1`, [ORG])).rows[0].n,
    });
    const after1 = await counts();
    const second = await batch();
    expect(second.outcomes.filter((o: any) => o.prospectOutcome === 'created')).toHaveLength(0);
    expect(await counts()).toEqual(after1);
  }));

  it('R3-2 (W2): ingest succeeded, the page RECORD failed -> /next answers resubmit; the resubmitted page creates no person and no evidence row, and is recorded once', () => inRollback(async () => {
    await enableEverything();
    await bindSalesNavMember(ctx, 'extension', URN);
    await recordFixtureSeatEvidence(ORG, MEMBER);
    const runId = (await startSalesNavRun(ctx, { transport: 'extension', url: LIST })).runId as string;
    await claimRunLease(ctx, runId, { engine: 'extension', owner: EXT_OWNER });
    const lease = { owner: EXT_OWNER, generation: 1 };
    expect(await decideNextPage(ctx, runId, { route: 'extension', attestedMemberId: URN, lease })).toMatchObject({ kind: 'read', pageIndex: 0 });
    // the store the loop uses: the real tables, except that the page record (the update advancing the position) fails ONCE
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ownedDbTable } = require('../../db/writeOwner');
    let failRecord = true;
    const table = (name: string) => {
      const t = ownedDbTable(name);
      if (name !== 'salesnav_extraction_runs') return t;
      return new Proxy(t, { get(target: any, prop: string) {
        if (prop === 'update') {
          return (patch: Record<string, unknown>, opts?: unknown) => {
            if (failRecord && 'pages_read' in patch) {
              failRecord = false;
              const f: any = { eq: () => f, in: () => f, is: () => f, gt: () => f, lt: () => f,
                then: (ok: any, ko: any) => Promise.resolve({ data: null, error: { message: 'injected' }, status: 500, count: null }).then(ok, ko) };
              return f;
            }
            return target.update(patch, opts);
          };
        }
        return target[prop];
      } });
    };
    const deps = { store: { table } };
    const page = () => submitPage(ctx, runId, {
      route: 'extension', pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 3,
      leads: LEADS, readerVersion: 'snr-1', attestedMemberId: URN, lease,
    }, deps);
    const counts = async () => ({
      persons: (await q(`SELECT count(*)::int n FROM public.unified_persons WHERE company_id = $1`, [ORG])).rows[0].n,
      evidence: (await q(`SELECT count(*)::int n FROM public.source_records WHERE organization_id = $1`, [ORG])).rows[0].n,
    });
    const s0 = await page();
    expect(s0).toMatchObject({ kind: 'refusal', error: 'PAGE_NOT_RECORDED' });
    const afterIngest = await counts();
    expect(afterIngest.persons).toBeGreaterThanOrEqual(1);            // the scenario: the ingest DID land
    expect(await loadRun(ORG, runId)).toMatchObject({ pending_page_index: 0, next_page_index: 0, pages_read: 0 });

    expect(await decideNextPage(ctx, runId, { route: 'extension', attestedMemberId: URN, lease }, deps))
      .toEqual({ kind: 'resubmit', runId, pageIndex: 0 });
    const s1 = await page();
    expect(s1).toMatchObject({ kind: 'ok', body: { created: 0 } });
    expect(await counts()).toEqual(afterIngest);                       // no second person, no second evidence row
    expect(await loadRun(ORG, runId)).toMatchObject({ status: 'running', next_page_index: 1, pending_page_index: null, pages_read: 1 });
    const s2 = await page();
    expect(s2).toMatchObject({ kind: 'ok', body: { recorded: false, reason: 'page_already_recorded' } });
    expect(await counts()).toEqual(afterIngest);
    expect(await loadRun(ORG, runId)).toMatchObject({ pages_read: 1 });
  }));
});
