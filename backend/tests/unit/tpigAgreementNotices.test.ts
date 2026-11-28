/**
 * TPIG Phase B, Workstream E - Company Admin agreement notices on the EXISTING email outbox.
 * The database is doubled at the ownedDbTable / supabase seam by an in-memory store that HONOURS filters and the
 * email_jobs unique idempotency_key index; the Edge Function is never invoked for real (functions.invoke is a spy).
 * No email is sent. Every "passes" assertion is paired with a failing/closed control in the same test.
 */
export {};

type Row = Record<string, unknown>;
type Res = { data: unknown; error: unknown; status: number };

const mockTables: Record<string, Row[]> = {};
const mockRpcCalls: Array<{ fn: string; args: Row }> = [];
const mockInvocations: Array<{ fn: string; body: Row }> = [];
let mockClaimed: Row[] = [];
let mockSeq = 0;

function mockMatch(r: Row, filters: Array<[string, unknown[]]>): boolean {
  return filters.every(([m, a]) => {
    const v = r[a[0] as string];
    if (m === 'eq') return v === a[1];
    if (m === 'is') return (v ?? null) === a[1];
    if (m === 'in') return (a[1] as unknown[]).includes(v);
    if (m === 'like') {
      const p = String(a[1]);
      return p.endsWith('%') ? String(v ?? '').startsWith(p.slice(0, -1)) : v === p;
    }
    return true;
  });
}

function mockBuilder(table: string) {
  const filters: Array<[string, unknown[]]> = [];
  let op: 'select' | 'update' | 'insert' = 'select';
  let payload: Row | null = null;
  let lim = Infinity;
  let single = false;
  const b: Record<string, unknown> = {};
  for (const m of ['eq', 'is', 'in', 'like']) b[m] = (...a: unknown[]) => { filters.push([m, a]); return b; };
  b.select = () => b;
  b.order = () => b;
  b.limit = (n: number) => { lim = n; return b; };
  b.maybeSingle = () => { single = true; return b; };
  b.single = () => { single = true; return b; };
  b.update = (p: Row) => { op = 'update'; payload = p; return b; };
  b.insert = (p: Row) => { op = 'insert'; payload = p; return b; };
  b.then = (res: (v: Res) => unknown, rej: (e: unknown) => unknown) => {
    const rows = (mockTables[table] ??= []);
    let out: Res;
    if (op === 'insert') {
      const p = { ...(payload as Row) };
      if (table === 'email_jobs' && p.idempotency_key && rows.some((r) => r.idempotency_key === p.idempotency_key)) {
        out = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "email_jobs_idempotency_key_unique"' }, status: 409 };
      } else {
        p.id = p.id ?? `job-${++mockSeq}`;
        rows.push(p);
        out = { data: single ? { id: p.id } : [p], error: null, status: 201 };
      }
    } else if (op === 'update') {
      const hit = rows.filter((r) => mockMatch(r, filters));
      for (const r of hit) Object.assign(r, payload);
      out = { data: hit, error: null, status: 200 };
    } else {
      const hit = rows.filter((r) => mockMatch(r, filters)).slice(0, lim).map((r) => ({ ...r }));
      out = { data: single ? (hit[0] ?? null) : hit, error: null, status: 200 };
    }
    return Promise.resolve(out).then(res, rej);
  };
  return b;
}

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockBuilder(t), ownedDbRpc: jest.fn() }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (t: string) => mockBuilder(t),
    rpc: async (fn: string, args: Row) => {
      mockRpcCalls.push({ fn, args });
      if (fn === 'claim_email_jobs') return { data: mockClaimed, error: null };
      if (fn === 'finalize_email_job') {
        const r = (mockTables.email_jobs ?? []).find((x) => x.id === args.p_job_id);
        if (r) {
          const st = args.p_status as string;
          Object.assign(r, st === 'sent' ? { status: 'sent', sent_at: '2027-03-15T12:10:00.000Z' }
            : st === 'failed' ? { status: 'failed', retry_count: Number(r.retry_count) + 1, last_error: args.p_error, next_attempt_at: args.p_next_attempt_at, last_attempt_at: '2027-03-15T12:10:00.000Z' }
              : { status: 'dead', retry_count: Number(r.retry_count) + 1, last_error: args.p_error, dead_lettered_at: '2027-03-15T12:10:00.000Z' });
        }
      }
      return { data: null, error: null };
    },
    functions: {
      invoke: async (fn: string, opts: { body: Row }) => {
        mockInvocations.push({ fn, body: opts.body });
        return { data: { ok: true, messageId: 'synthetic-msg' }, error: null };
      },
    },
  },
}));
jest.mock('../../config/getCanonicalAppUrl', () => ({ getCanonicalAppUrl: () => 'https://app.example.test' }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { renderAgreementText, sha256Hex } from '../../services/tpig/agreementCatalogue';
import {
  isProductionEnvironment, parseAllowlist, tpigRecipientDecision,
} from '../../services/tpig/emailRecipientAllowlist';
import {
  acceptanceNoticeHook, enqueueAgreementNotices, listNoticeDeliveries, noticeIdempotencyKey,
  resolveTpigNoticeRecipients, withdrawalNoticeHook,
} from '../../services/tpig/agreementNotificationService';
import { buildSendEnvelopeFromClaim, enqueueEmailJob } from '../../services/emailJobsService';
import { getCompanyAdmins } from '../../services/companyMatchService';
import { withdrawIntegrationAgreement } from '../../services/tpig/acceptanceService';
import emailJobsHandler from '../../../pages/api/cron/email-jobs';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const DOC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONSENT = '44444444-4444-4444-8444-444444444444';
const U_CA = '55555555-5555-4555-8555-555555555551'; // COMPANY_ADMIN
const U_AD = '55555555-5555-4555-8555-555555555552'; // 'ADMIN' alias
const U_ad = '55555555-5555-4555-8555-555555555553'; // 'admin' (lower-case alias)
const U_IN = '55555555-5555-4555-8555-555555555554'; // inactive ADMIN
const U_CC = '55555555-5555-4555-8555-555555555555'; // CONTENT_CREATOR
const U_OB = '55555555-5555-4555-8555-555555555556'; // admin of ANOTHER company

const TEXT = renderAgreementText({ agreementId: 'provider-social-linkedin', version: 'v1', title: 'Synthetic', sections: [{ heading: 'S', body: 'Synthetic.' }] });

function seed(emails: Partial<Record<string, string | null>> = {}) {
  for (const k of Object.keys(mockTables)) delete mockTables[k];
  mockTables.user_company_roles = [
    { user_id: U_CA, company_id: ORG_A, role: 'COMPANY_ADMIN', status: 'active' },
    { user_id: U_AD, company_id: ORG_A, role: 'ADMIN', status: 'active' },
    { user_id: U_ad, company_id: ORG_A, role: 'admin', status: 'active' },
    { user_id: U_IN, company_id: ORG_A, role: 'ADMIN', status: 'inactive' },
    { user_id: U_CC, company_id: ORG_A, role: 'CONTENT_CREATOR', status: 'active' },
    { user_id: U_OB, company_id: ORG_B, role: 'COMPANY_ADMIN', status: 'active' },
  ];
  const e = { [U_CA]: 'ca@example.test', [U_AD]: 'ad@example.test', [U_ad]: 'owner@realcustomer.com', [U_IN]: 'in@example.test', [U_CC]: 'cc@example.test', [U_OB]: 'ob@example.test', ...emails };
  mockTables.users = Object.entries(e).map(([id, email]) => ({ id, email, name: `Name ${id.slice(-1)}` }));
  mockTables.companies = [{ id: ORG_A, name: 'Example Test Co' }];
  mockTables.consent_records = [{ id: CONSENT, organization_id: ORG_A, revoked_at: null }];
  mockTables.integration_agreement_documents = [{
    id: DOC_A, organization_id: ORG_A, consent_record_id: CONSENT, agreement_kind: 'provider', provider_key: 'social:linkedin',
    integration_name: 'LinkedIn publishing', agreement_id: 'provider-social-linkedin', agreement_version: 'v1',
    agreement_status: 'approved', accepted_text: TEXT, text_sha256: sha256Hex(TEXT), accepted_scopes: [], declarations: null,
    accepted_by: U_CA, accepted_by_name: 'Synthetic Admin', accepted_by_role: 'COMPANY_ADMIN', legal_company_name: 'Example Test Pvt Ltd',
    authority_declaration: 'x', accepted_at: '2027-03-15T12:00:00.000Z', accepted_timezone: 'Asia/Kolkata',
    storage_bucket: null, storage_path: null, document_sha256: null, rendered_at: null, created_at: '2027-03-15T12:00:00.000Z',
  }];
  mockTables.email_jobs = [];
}

const savedEnv = { v: process.env.VERCEL_ENV, a: process.env.TPIG_TEST_EMAIL_ALLOWLIST, c: process.env.CRON_SECRET };
const setEnv = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
beforeEach(() => {
  seed();
  mockRpcCalls.length = 0; mockInvocations.length = 0; mockClaimed = []; mockSeq = 0;
  setEnv('VERCEL_ENV', undefined);
  setEnv('TPIG_TEST_EMAIL_ALLOWLIST', undefined);
});
afterAll(() => { setEnv('VERCEL_ENV', savedEnv.v); setEnv('TPIG_TEST_EMAIL_ALLOWLIST', savedEnv.a); setEnv('CRON_SECRET', savedEnv.c); });

const tpigJobs = () => (mockTables.email_jobs ?? []).filter((r) => r.job_type === 'tpig_agreement_notice');

describe('recipient allowlist (TPIG type only)', () => {
  it('outside production with the variable UNSET or empty, NOTHING is deliverable; production delivers', () => {
    expect(tpigRecipientDecision('ca@example.test', {})).toEqual({ deliverable: false, reason: 'allowlist_unset' });
    expect(tpigRecipientDecision('ca@example.test', { TPIG_TEST_EMAIL_ALLOWLIST: '  , ;' })).toEqual({ deliverable: false, reason: 'allowlist_unset' });
    expect(tpigRecipientDecision('ca@example.test', { VERCEL_ENV: 'preview' })).toEqual({ deliverable: false, reason: 'allowlist_unset' });
    // Control: production (exact token) delivers to the same address.
    expect(tpigRecipientDecision('ca@example.test', { VERCEL_ENV: 'production' })).toEqual({ deliverable: true });
  });

  it('only the exact token "production" is production', () => {
    for (const v of ['Production', 'PRODUCTION', ' production', 'prod', 'development', 'preview', '']) {
      expect(isProductionEnvironment({ VERCEL_ENV: v })).toBe(false);
    }
    expect(isProductionEnvironment({ VERCEL_ENV: 'production' })).toBe(true);
  });

  it('non-production: an allowlisted address/domain is deliverable, a real recipient is blocked', () => {
    const env = { VERCEL_ENV: 'preview', TPIG_TEST_EMAIL_ALLOWLIST: '@example.test, qa@partner.test' };
    expect(tpigRecipientDecision('Anyone@Example.Test', env)).toEqual({ deliverable: true });
    expect(tpigRecipientDecision('qa@partner.test', env)).toEqual({ deliverable: true });
    expect(tpigRecipientDecision('owner@realcustomer.com', env)).toEqual({ deliverable: false, reason: 'not_allowlisted' });
    expect(tpigRecipientDecision('other@partner.test', env)).toEqual({ deliverable: false, reason: 'not_allowlisted' });
    // A domain entry is exact: no subdomain, no suffix trick.
    expect(tpigRecipientDecision('x@sub.example.test', env)).toEqual({ deliverable: false, reason: 'not_allowlisted' });
    expect(tpigRecipientDecision('x@evilexample.test', env)).toEqual({ deliverable: false, reason: 'not_allowlisted' });
    expect(tpigRecipientDecision('x@example.test.evil.com', env)).toEqual({ deliverable: false, reason: 'not_allowlisted' });
  });

  it('a malformed address is never deliverable, even in production; malformed allowlist entries are ignored', () => {
    for (const a of ['', 'no-at', 'a@b', 'a b@example.test', 'a@example.test, b@evil.com', '<a@example.test>', null, 42]) {
      expect(tpigRecipientDecision(a, { VERCEL_ENV: 'production' }).deliverable).toBe(false);
    }
    const p = parseAllowlist('@, @@x, not-an-address, @example.test');
    expect([...p.addresses]).toEqual([]);
    expect([...p.domains]).toEqual(['example.test']);
  });
});

describe('recipients = every active Company Admin (COMPANY_ADMIN and the ADMIN alias)', () => {
  it('includes COMPANY_ADMIN, ADMIN and admin; excludes inactive, non-admin and other-company rows', async () => {
    const r = await resolveTpigNoticeRecipients(ORG_A);
    expect(Array.isArray(r) && r.map((x) => x.userId)).toEqual([U_CA, U_AD, U_ad]);
    // Control: the pre-existing getCompanyAdmins (left unchanged) MISSES the alias rows on the same data.
    const legacy = await getCompanyAdmins(ORG_A);
    expect(legacy.map((x) => x.user_id)).toEqual([U_CA]);
  });

  it('re-review SF-6: every spelling normalizeRole treats as Company Admin is a recipient (same rule as acceptance)', async () => {
    const U_X = '55555555-5555-4555-8555-555555555557';
    const U_Y = '55555555-5555-4555-8555-555555555558';
    mockTables.user_company_roles.push(
      { user_id: U_X, company_id: ORG_A, role: 'CompanyAdmin', status: 'active' },
      { user_id: U_Y, company_id: ORG_A, role: ' company admin ', status: 'active' },
    );
    mockTables.users.push({ id: U_X, email: 'x@example.test', name: null }, { id: U_Y, email: 'y@example.test', name: null });
    const r = await resolveTpigNoticeRecipients(ORG_A);
    expect(Array.isArray(r) && r.map((x) => x.userId)).toEqual([U_CA, U_AD, U_ad, U_X, U_Y]);
  });

  it('an unreadable roles read is "unreadable", never an empty list', async () => {
    const r = await resolveTpigNoticeRecipients('not-a-uuid');
    expect(r).toBe('unreadable');
  });
});

describe('enqueueAgreementNotices (real enqueueEmailJob over the in-memory outbox)', () => {
  it('allowlist UNSET (non-production): every recipient is recorded as a visible SKIPPED row, none is pending', async () => {
    const out = await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    expect(out.recipients).toBe(3);
    expect(out.outcomes.map((o) => o.outcome)).toEqual(['skipped', 'skipped', 'skipped']);
    const jobs = tpigJobs();
    expect(jobs).toHaveLength(3);
    for (const j of jobs) {
      expect(j.status).toBe('dead');
      expect(j.last_error).toBe('SKIPPED:allowlist_unset');
      expect(j.dead_lettered_at).toBeTruthy();
    }
    // The skip is also written to the delivery audit.
    expect(mockRpcCalls.filter((c) => c.fn === 'record_email_event').map((c) => c.args.p_event_type)).toEqual(['dead_lettered', 'dead_lettered', 'dead_lettered']);
    // Control: in production the same call queues them as pending.
    seed(); setEnv('VERCEL_ENV', 'production');
    await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    expect(tpigJobs().map((j) => j.status)).toEqual(['pending', 'pending', 'pending']);
  });

  it('allowlist set (non-production): test addresses queue; the real-looking recipient is skipped', async () => {
    setEnv('VERCEL_ENV', 'preview');
    setEnv('TPIG_TEST_EMAIL_ALLOWLIST', '@example.test');
    const out = await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    expect(out.outcomes).toEqual([
      { userId: U_CA, outcome: 'queued', jobId: expect.any(String) },
      { userId: U_AD, outcome: 'queued', jobId: expect.any(String) },
      { userId: U_ad, outcome: 'skipped', jobId: expect.any(String), skipReason: 'not_allowlisted' },
    ]);
    const byEmail = Object.fromEntries(tpigJobs().map((j) => [j.recipient_email, j.status]));
    expect(byEmail).toEqual({ 'ca@example.test': 'pending', 'ad@example.test': 'pending', 'owner@realcustomer.com': 'dead' });
  });

  it('one row per admin, keyed tpig:<consent>:<event>:<user>; a RETRY duplicates nothing; another event is new', async () => {
    setEnv('VERCEL_ENV', 'production');
    await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    const keys = tpigJobs().map((j) => j.idempotency_key).sort();
    expect(keys).toEqual([U_CA, U_AD, U_ad].map((u) => `tpig:${CONSENT}:accepted:${u}`).sort());
    expect(noticeIdempotencyKey(CONSENT, 'accepted', U_CA)).toBe(`tpig:${CONSENT}:accepted:${U_CA}`);

    const retry = await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    expect(retry.outcomes.map((o) => o.outcome)).toEqual(['replayed', 'replayed', 'replayed']);
    expect(tpigJobs()).toHaveLength(3);
    expect(tpigJobs().map((j) => j.idempotency_key).sort()).toEqual(keys);
    // Nothing here touches the acceptance ledger.
    expect(mockTables.consent_records).toEqual([{ id: CONSENT, organization_id: ORG_A, revoked_at: null }]);
    expect(mockTables.integration_agreement_documents).toHaveLength(1);

    // Control: a different event for the same acceptance is a different notice.
    await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'superseded' });
    expect(tpigJobs()).toHaveLength(6);
  });

  it('two different notices to the same admin while pending do not collide on the pending-payload hash', async () => {
    setEnv('VERCEL_ENV', 'production');
    await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'withdrawn' });
    const forCa = tpigJobs().filter((j) => j.recipient_email === 'ca@example.test');
    expect(forCa).toHaveLength(2);
    expect(forCa[0].payload_hash).not.toBe(forCa[1].payload_hash);
  });

  it('payload: wording fields, timezone, fingerprint, and a link to the AUTHENTICATED history page only', async () => {
    setEnv('VERCEL_ENV', 'production');
    await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    const p = tpigJobs()[0].payload as Row;
    expect(p).toMatchObject({
      organizationId: ORG_A, consentRecordId: CONSENT, documentId: DOC_A, event: 'accepted', companyName: 'Example Test Co',
      platformName: 'LinkedIn', integrationName: 'LinkedIn publishing', acceptedByName: 'Synthetic Admin',
      occurredAt: '2027-03-15 17:30:00 (Asia/Kolkata, GMT+05:30)', occurredAtIso: '2027-03-15T12:00:00.000Z',
      agreementId: 'provider-social-linkedin', agreementVersion: 'v1', fingerprint: sha256Hex(TEXT),
      historyUrl: `https://app.example.test/settings/integration-governance?document=${DOC_A}`,
      supportEmail: 'support@omnivyra.com',
    });
    const all = JSON.stringify(tpigJobs());
    expect(all).not.toMatch(/storage|sign|token|integration-agreements/i);
    // Control: the same scan does flag a storage URL.
    expect(JSON.stringify({ u: 'https://x.supabase.co/storage/v1/object/sign/integration-agreements/a.pdf?token=t' })).toMatch(/storage|sign|token|integration-agreements/i);
  });

  it('an admin with no email is reported, not silently dropped; a foreign consent id finds no document', async () => {
    seed({ [U_AD]: null });
    setEnv('VERCEL_ENV', 'production');
    const out = await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    expect(out.outcomes.find((o) => o.userId === U_AD)).toEqual({ userId: U_AD, outcome: 'no_email' });
    await expect(enqueueAgreementNotices({ organizationId: ORG_B, consentRecordId: CONSENT, event: 'accepted' }))
      .rejects.toMatchObject({ reason: 'document_not_found' });
  });

  it('hooks: accept -> "accepted"; a real withdrawal -> "withdrawn"; a no-op withdrawal queues nothing', async () => {
    setEnv('VERCEL_ENV', 'production');
    await acceptanceNoticeHook().run({ organizationId: ORG_A, kind: 'provider', providerKey: 'social:linkedin', result: { replayed: false, consentRecordId: CONSENT, documentId: DOC_A } });
    expect(new Set(tpigJobs().map((j) => (j.payload as Row).event))).toEqual(new Set(['accepted']));

    const noop = await withdrawIntegrationAgreement({ organizationId: ORG_A, userId: U_CA, consentRecordId: CONSENT },
      { isAdmin: async () => true, withdraw: async () => 'not_found_or_already_withdrawn', afterCommit: [withdrawalNoticeHook()] });
    expect(noop.postCommit).toEqual({});
    expect(tpigJobs()).toHaveLength(3);

    mockTables.consent_records[0].revoked_at = '2027-03-16T08:00:00.000Z';
    const done = await withdrawIntegrationAgreement({ organizationId: ORG_A, userId: U_CA, consentRecordId: CONSENT },
      { isAdmin: async () => true, withdraw: async () => 'withdrawn', afterCommit: [withdrawalNoticeHook()] });
    expect(done.postCommit).toEqual({ queue_withdrawal_notices: 'ok' });
    const w = tpigJobs().filter((j) => (j.payload as Row).event === 'withdrawn');
    expect(w).toHaveLength(3);
    expect((w[0].payload as Row).occurredAt).toBe('2027-03-16 13:30:00 (Asia/Kolkata, GMT+05:30)');
  });
});

describe('the drain enforces the allowlist AGAIN before sending (TPIG type only)', () => {
  const tpigJob = (email: string): Row => ({
    id: `claimed-${email}`, job_type: 'tpig_agreement_notice', template_key: 'tpig_agreement_notice', recipient_email: email,
    payload: {
      event: 'accepted', companyName: 'Example Test Co', platformName: 'LinkedIn', integrationName: 'LinkedIn publishing',
      acceptedByName: 'Synthetic Admin', occurredAt: '2027-03-15 17:30:00 (Asia/Kolkata, GMT+05:30)', agreementId: 'provider-social-linkedin',
      agreementVersion: 'v1', fingerprint: 'a'.repeat(64), historyUrl: `https://app.example.test/settings/integration-governance?document=${DOC_A}`,
      supportEmail: 'support@omnivyra.com',
    },
    payload_encrypted: false, retry_count: 0, max_retries: 5, subject: null, html: null,
  });
  const inviteJob: Row = {
    id: 'claimed-invite', job_type: 'team_invite_magic_link', template_key: 'team_invite_magic_link', recipient_email: 'person@realcustomer.com',
    payload: { inviteUrl: 'https://app.example.test/invite/x' }, payload_encrypted: false, retry_count: 0, max_retries: 5, subject: null, html: null,
  };
  const run = async () => {
    process.env.CRON_SECRET = 'synthetic-cron-secret';
    let status = 0; let body: unknown = null;
    const res = { status: (s: number) => { status = s; return res; }, json: (b: unknown) => { body = b; return res; } };
    await (emailJobsHandler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(
      { method: 'POST', headers: { authorization: 'Bearer synthetic-cron-secret' } }, res);
    return { status, body: body as Row };
  };

  it('non-production, allowlist unset: a claimed TPIG job is dead-lettered SKIPPED and never invoked; an invite still sends', async () => {
    mockClaimed = [tpigJob('ca@example.test'), inviteJob];
    const { status, body } = await run();
    expect(status).toBe(200);
    expect(body).toMatchObject({ claimed: 2, sent: 1, skipped: 1 });
    expect(mockInvocations.map((i) => i.body.type)).toEqual(['team_invite']);
    const fin = mockRpcCalls.filter((c) => c.fn === 'finalize_email_job').map((c) => [c.args.p_job_id, c.args.p_status, c.args.p_error]);
    expect(fin).toEqual([['claimed-ca@example.test', 'dead', 'SKIPPED:allowlist_unset'], ['claimed-invite', 'sent', null]]);
  });

  it('control: allowlisted in non-production (or production) the same TPIG job IS sent with the notice body', async () => {
    setEnv('VERCEL_ENV', 'preview');
    setEnv('TPIG_TEST_EMAIL_ALLOWLIST', '@example.test');
    mockClaimed = [tpigJob('ca@example.test'), tpigJob('owner@realcustomer.com')];
    const { body } = await run();
    expect(body).toMatchObject({ claimed: 2, sent: 1, skipped: 1 });
    expect(mockInvocations).toHaveLength(1);
    expect(mockInvocations[0].body).toMatchObject({ type: 'tpig_agreement_notice', recipientEmail: 'ca@example.test', platformName: 'LinkedIn' });
  });
});

describe('delivery history (existing email_jobs columns)', () => {
  it('a FAILED delivery stays visible with attempts, error and next attempt; a skipped one reads "skipped"', async () => {
    setEnv('VERCEL_ENV', 'preview');
    setEnv('TPIG_TEST_EMAIL_ALLOWLIST', '@example.test');
    await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    const ca = tpigJobs().find((j) => j.recipient_email === 'ca@example.test')!;
    Object.assign(ca, { status: 'failed', retry_count: 2, last_error: 'SES throttled', next_attempt_at: '2027-03-15T13:00:00.000Z', last_attempt_at: '2027-03-15T12:30:00.000Z' });
    const list = await listNoticeDeliveries(ORG_A, CONSENT);
    expect(Array.isArray(list)).toBe(true);
    const rows = list as unknown as Array<Row>;
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.recipientEmail === 'ca@example.test')).toMatchObject({
      status: 'failed', attempts: 2, lastError: 'SES throttled', nextAttemptAt: '2027-03-15T13:00:00.000Z', event: 'accepted',
    });
    expect(rows.find((r) => r.recipientEmail === 'owner@realcustomer.com')).toMatchObject({ status: 'skipped', lastError: 'SKIPPED:not_allowlisted' });
    // Control: another tenant asking for the same consent id sees nothing (null = not theirs).
    await expect(listNoticeDeliveries(ORG_B, CONSENT)).resolves.toBeNull();
  });
});

describe('invite behaviour is unchanged', () => {
  const hash = (t: string, e: string, i: string | null) => createHash('sha256').update([t, e.toLowerCase(), i ?? ''].join(':')).digest('hex');

  it('a magic-link invite enqueues exactly the pre-TPIG row shape and a "queued" event', async () => {
    const r = await enqueueEmailJob({
      templateKey: 'team_invite_magic_link', recipientEmail: 'Person@RealCustomer.com', invitationId: 'inv-1', correlationId: 'c-1',
      idempotencyKey: 'k-1', payload: { recipientEmail: 'person@realcustomer.com', recipientName: null, companyName: null, role: 'VIEWER', inviteUrl: 'https://app.example.test/i', invitationId: 'inv-1', correlationId: 'c-1' },
    });
    expect(r).toEqual({ jobId: 'job-1', status: 'queued', replayed: false });
    const row = mockTables.email_jobs[0];
    expect(Object.keys(row).sort()).toEqual(['correlation_id', 'created_at', 'id', 'idempotency_key', 'invitation_id', 'job_type', 'max_retries',
      'next_attempt_at', 'payload', 'payload_encrypted', 'payload_hash', 'recipient_email', 'retry_count', 'status', 'template_key', 'updated_at'].sort());
    expect(row).toMatchObject({ job_type: 'team_invite_magic_link', status: 'pending', recipient_email: 'person@realcustomer.com', payload_hash: hash('team_invite_magic_link', 'person@realcustomer.com', 'inv-1') });
    // NOT gated by the TPIG allowlist (allowlist unset, non-production, real-looking address -> still pending).
    expect(mockRpcCalls.map((c) => c.args.p_event_type)).toEqual(['queued']);
    // Control: the TPIG template on the same recipient is NOT pending without the allowlist (proves the gate is type-scoped).
    await enqueueAgreementNotices({ organizationId: ORG_A, consentRecordId: CONSENT, event: 'accepted' });
    expect(tpigJobs().every((j) => j.status === 'dead')).toBe(true);
  });

  it('invite envelopes are byte-identical; skipReason is refused on an invite', async () => {
    expect(buildSendEnvelopeFromClaim({ template_key: 'team_invite_magic_link', payload: { inviteUrl: 'https://a/i' }, payload_encrypted: false, recipient_email: 'p@x.test' }))
      .toEqual({ ok: true, body: { type: 'team_invite', recipientEmail: 'p@x.test', inviteUrl: 'https://a/i' } });
    expect(buildSendEnvelopeFromClaim({ template_key: 'team_invite_credentials', payload: { recipientName: 'N', companyName: 'C', role: 'R', loginUrl: 'https://a/l', temporaryPassword: 'synthetic-pw' }, payload_encrypted: false, recipient_email: 'p@x.test' }))
      .toEqual({ ok: true, body: { type: 'team_invite_credentials', recipientEmail: 'p@x.test', fullName: 'N', companyName: 'C', role: 'R', loginUrl: 'https://a/l', temporaryPassword: 'synthetic-pw' } });
    await expect(enqueueEmailJob({
      templateKey: 'team_invite_magic_link', recipientEmail: 'p@x.test', invitationId: null, correlationId: 'c', skipReason: 'x',
      payload: { recipientEmail: 'p@x.test', recipientName: null, companyName: null, role: 'R', inviteUrl: 'u', invitationId: 'i', correlationId: 'c' },
    })).rejects.toThrow(/SKIP_REASON_IS_TPIG_ONLY/);
    expect(mockTables.email_jobs).toHaveLength(0);
  });

  it('a TPIG envelope with a missing field is refused (dead-lettered), a complete one is built', () => {
    const full = { event: 'accepted', companyName: 'C', platformName: 'P', integrationName: 'I', acceptedByName: 'A', occurredAt: 'T',
      agreementId: 'a', agreementVersion: 'v', fingerprint: 'f', historyUrl: 'https://app.example.test/settings/integration-governance', supportEmail: 's' };
    expect(buildSendEnvelopeFromClaim({ template_key: 'tpig_agreement_notice', payload: full, payload_encrypted: false, recipient_email: 'r@example.test' }))
      .toEqual({ ok: true, body: { type: 'tpig_agreement_notice', recipientEmail: 'r@example.test', ...full } });
    expect(buildSendEnvelopeFromClaim({ template_key: 'tpig_agreement_notice', payload: { ...full, fingerprint: '' }, payload_encrypted: false, recipient_email: 'r@example.test' }))
      .toEqual({ ok: false, error: 'TPIG_NOTICE_FIELD_MISSING:fingerprint' });
  });

  it('a TPIG notice without an idempotency key is refused', async () => {
    await expect(enqueueEmailJob({ templateKey: 'tpig_agreement_notice', recipientEmail: 'r@example.test', invitationId: null, correlationId: 'c', payload: {} as never }))
      .rejects.toThrow(/REQUIRES_IDEMPOTENCY_KEY/);
    expect(mockTables.email_jobs).toHaveLength(0);
  });
});

describe('Edge Function template (source contract; Deno cannot load under jest)', () => {
  const src = readFileSync(join(process.cwd(), 'supabase/functions/send-transactional-email/index.ts'), 'utf8');
  const branch = src.slice(src.indexOf('case "tpig_agreement_notice":'), src.indexOf('function sendViaSES') > 0 ? src.indexOf('async function sendViaSES') : undefined);

  it('is in KNOWN_TYPES and validated BEFORE render', () => {
    const known = src.slice(src.indexOf('const KNOWN_TYPES'), src.indexOf('const requestedType'));
    expect(known).toContain('"tpig_agreement_notice"');
    const v = src.indexOf('invalidTpigNotice(body');
    expect(v).toBeGreaterThan(-1);
    expect(src.indexOf('render(body)')).toBeGreaterThan(v);
    // Control: a type that does not exist is not in the allowlist.
    expect(known).not.toContain('"tpig_agreement_pdf"');
  });

  it('carries the required wording, an HTML and a TEXT part, one link and no attachment', () => {
    expect(branch).toContain('"Third-party platform"');
    expect(branch).toContain('"Integration provided by", "Omnivyra — Drishiq Labs Private Limited"');
    expect(branch).toContain('not affiliated with, endorsed by or sponsored by');
    expect(branch).toMatch(/\n\s+text,\n/);
    expect((branch.match(/<a href=/g) ?? [])).toHaveLength(1);
    expect(branch).toContain('safeHref(t.historyUrl)');
    expect(branch).not.toMatch(/attachment|Attachments|RawMessage|createSignedUrl/i);
    expect(src).toMatch(/url\.pathname !== "\/settings\/integration-governance"/);
    // Control: the wording a reader could take as endorsement is absent.
    expect(branch).not.toMatch(/official|partner of|in partnership with|endorsed by LinkedIn/i);
  });
});
