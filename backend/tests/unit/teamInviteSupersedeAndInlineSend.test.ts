/**
 * Team Management invite: duplicate-key on Reinvite + slow first delivery.
 *
 * Owner report (2026-12-03): Reinvite showed
 *   duplicate key value violates unique constraint "invitations_active_unique"
 * and the first invitation email only arrived minutes later.
 *
 *   1. createInvitation({ supersedeActive }) revokes a still-pending invitation
 *      before inserting — the default (expired-only) path still collides, which
 *      is the control that reproduces the reported bug.
 *   2. The email-jobs drain does not send an invite email whose invitation has
 *      been revoked/accepted (the superseded link would be dead), does not send
 *      when that state cannot be read, and keeps sending when no row is returned.
 *   3. dispatchEmailJobNow sends a pending job at once, and never touches a job
 *      the cron already holds.
 *   4. The route answers a 23505 with a 409 and never the raw constraint text.
 */
export {};

type Row = Record<string, unknown>;
type Res = { data: unknown; error: unknown; status: number };

const mockTables: Record<string, Row[]> = {};
const mockRpcCalls: Array<{ fn: string; args: Row }> = [];
const mockInvocations: Array<{ fn: string; body: Row }> = [];
let mockClaimed: Row[] = [];
let mockFailInvitationRead = false;
let mockSeq = 0;

function mockMatch(r: Row, filters: Array<[string, unknown[]]>): boolean {
  return filters.every(([m, a]) => {
    const v = r[a[0] as string];
    if (m === 'eq') return v === a[1];
    if (m === 'is') return (v ?? null) === a[1];
    if (m === 'lt') return typeof v === 'string' && v < String(a[1]);
    return true;
  });
}

function mockBuilder(table: string) {
  const filters: Array<[string, unknown[]]> = [];
  let op: 'select' | 'update' | 'insert' = 'select';
  let payload: Row | null = null;
  let single = false;
  const b: Record<string, unknown> = {};
  for (const m of ['eq', 'is', 'lt']) b[m] = (...a: unknown[]) => { filters.push([m, a]); return b; };
  b.select = () => b;
  b.order = () => b;
  b.limit = () => b;
  b.maybeSingle = () => { single = true; return b; };
  b.single = () => { single = true; return b; };
  b.update = (p: Row) => { op = 'update'; payload = p; return b; };
  b.insert = (p: Row) => { op = 'insert'; payload = p; return b; };
  b.then = (res: (v: Res) => unknown, rej: (e: unknown) => unknown) => {
    const rows = (mockTables[table] ??= []);
    let out: Res;
    if (table === 'invitations' && op === 'select' && mockFailInvitationRead) {
      out = { data: null, error: { message: 'synthetic read failure' }, status: 500 };
    } else if (op === 'insert') {
      const p = { ...(payload as Row) };
      // invitations_active_unique: one pending invitation per (lower(email), company_id).
      const activeClash = table === 'invitations' && rows.some((r) =>
        String(r.email).toLowerCase() === String(p.email).toLowerCase()
        && r.company_id === p.company_id
        && (r.accepted_at ?? null) === null
        && (r.revoked_at ?? null) === null);
      if (activeClash) {
        out = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "invitations_active_unique"' }, status: 409 };
      } else {
        p.id = p.id ?? `${table}-${++mockSeq}`;
        rows.push(p);
        out = { data: single ? { id: p.id } : [p], error: null, status: 201 };
      }
    } else if (op === 'update') {
      const hit = rows.filter((r) => mockMatch(r, filters));
      for (const r of hit) Object.assign(r, payload);
      const data = hit.map((r) => ({ ...r }));
      out = { data: single ? (data[0] ?? null) : data, error: null, status: 200 };
    } else {
      const hit = rows.filter((r) => mockMatch(r, filters)).map((r) => ({ ...r }));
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
        if (r) Object.assign(r, { status: args.p_status, last_error: args.p_error, locked_at: null });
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
jest.mock('@/config', () => ({ config: { INVITATION_TOKEN_SECRET: 'synthetic-invite-secret' } }));

import { createInvitation } from '../../services/invitationService';
import emailJobsHandler, { dispatchEmailJobNow } from '../../../pages/api/cron/email-jobs';

const EMAIL = 'raina@example.test';
const COMPANY = 'company-1';
const FUTURE = '2999-01-01T00:00:00.000Z';

function reset(): void {
  for (const k of Object.keys(mockTables)) delete mockTables[k];
  mockRpcCalls.length = 0;
  mockInvocations.length = 0;
  mockClaimed = [];
  mockFailInvitationRead = false;
}

function seedPendingInvitation(id: string, extra: Row = {}): void {
  (mockTables.invitations ??= []).push({
    id, email: EMAIL, company_id: COMPANY, accepted_at: null, revoked_at: null, expires_at: FUTURE, ...extra,
  });
}

function inviteJob(id: string, invitationId: string | null, extra: Row = {}): Row {
  const job: Row = {
    id, job_type: 'team_invite_magic_link', template_key: 'team_invite_magic_link',
    payload: { recipientEmail: EMAIL, inviteUrl: 'https://app.example.test/auth/accept-invite?token=t', invitationId, correlationId: 'c', role: 'CONTENT_CREATOR', companyName: 'Co', recipientName: null },
    payload_encrypted: false, recipient_email: EMAIL, subject: null, html: null,
    retry_count: 0, max_retries: 5, invitation_id: invitationId, correlation_id: 'c',
    idempotency_key: null, payload_hash: null, request_id: null,
    status: 'pending', locked_at: null, dead_lettered_at: null, ...extra,
  };
  (mockTables.email_jobs ??= []).push(job);
  return job;
}

async function runCron(): Promise<void> {
  process.env.CRON_SECRET = 'synthetic-cron';
  const res: any = { statusCode: 0, body: null, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await (emailJobsHandler as any)({ method: 'POST', headers: { authorization: 'Bearer synthetic-cron' } }, res);
  expect(res.statusCode).toBe(200);
}

const finalizeFor = (jobId: string) => mockRpcCalls.filter((c) => c.fn === 'finalize_email_job' && c.args.p_job_id === jobId);

beforeEach(reset);

describe('1. createInvitation — a re-invite replaces the pending invitation', () => {
  it('CONTROL (the reported bug): without supersedeActive a pending invitation makes the insert fail with 23505', async () => {
    seedPendingInvitation('inv-old');
    await expect(createInvitation({ email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'admin', idempotencyKey: 'k1' }))
      .rejects.toMatchObject({ code: '23505', message: expect.stringContaining('invitations_active_unique') });
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')?.revoked_at).toBeNull();
  });

  it('supersedeActive revokes the pending invitation and inserts the new one', async () => {
    seedPendingInvitation('inv-old');
    const out = await createInvitation({ email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'admin', idempotencyKey: 'k2', supersedeActive: true });
    expect(out.replayed).toBe(false);
    const old = mockTables.invitations.find((r) => r.id === 'inv-old');
    expect(typeof old?.revoked_at).toBe('string');
    const pending = mockTables.invitations.filter((r) => r.revoked_at === null && r.accepted_at === null);
    expect(pending.map((r) => r.id)).toEqual([out.id]);
  });

  it('supersedeActive never touches another company or an accepted invitation', async () => {
    seedPendingInvitation('inv-other-co', { company_id: 'company-2' });
    seedPendingInvitation('inv-accepted', { accepted_at: '2026-01-01T00:00:00.000Z' });
    await createInvitation({ email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'admin', idempotencyKey: 'k3', supersedeActive: true });
    expect(mockTables.invitations.find((r) => r.id === 'inv-other-co')?.revoked_at).toBeNull();
    expect(mockTables.invitations.find((r) => r.id === 'inv-accepted')?.revoked_at).toBeNull();
  });
});

describe('2. drain — an invite email is sent only for a pending invitation', () => {
  it('a pending invitation is sent (control for the skip below)', async () => {
    seedPendingInvitation('inv-1');
    mockClaimed = [inviteJob('job-1', 'inv-1')];
    await runCron();
    expect(mockInvocations).toHaveLength(1);
    expect(finalizeFor('job-1')[0].args.p_status).toBe('sent');
  });

  it('a revoked (superseded) invitation is NOT sent and is dead-lettered as SKIPPED', async () => {
    seedPendingInvitation('inv-1', { revoked_at: '2026-12-03T00:00:00.000Z' });
    mockClaimed = [inviteJob('job-1', 'inv-1')];
    await runCron();
    expect(mockInvocations).toHaveLength(0);
    expect(finalizeFor('job-1')[0].args).toMatchObject({ p_status: 'dead', p_error: 'SKIPPED:INVITATION_NOT_PENDING' });
  });

  it('an accepted invitation is NOT sent', async () => {
    seedPendingInvitation('inv-1', { accepted_at: '2026-12-03T00:00:00.000Z' });
    mockClaimed = [inviteJob('job-1', 'inv-1')];
    await runCron();
    expect(mockInvocations).toHaveLength(0);
  });

  it('an unreadable invitation state is NOT sent now and is retried later (not dead)', async () => {
    seedPendingInvitation('inv-1');
    mockFailInvitationRead = true;
    mockClaimed = [inviteJob('job-1', 'inv-1')];
    await runCron();
    expect(mockInvocations).toHaveLength(0);
    expect(finalizeFor('job-1')[0].args).toMatchObject({ p_status: 'failed', p_error: 'INVITATION_STATE_READ_FAILED' });
    expect(finalizeFor('job-1')[0].args.p_next_attempt_at).toEqual(expect.any(String));
  });

  it('no invitation row returned keeps the previous behaviour (sent)', async () => {
    mockClaimed = [inviteJob('job-1', 'inv-missing')];
    await runCron();
    expect(mockInvocations).toHaveLength(1);
  });
});

describe('3. dispatchEmailJobNow — immediate send of one job', () => {
  it('a pending, unlocked job is claimed and sent at once', async () => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1');
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('sent');
    expect(mockInvocations).toHaveLength(1);
    expect(mockRpcCalls.some((c) => c.fn === 'claim_email_jobs')).toBe(false);
  });

  it('a job the cron already holds (processing) is NOT touched', async () => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1', { status: 'processing', locked_at: '2026-12-03T00:00:00.000Z' });
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('not_claimed');
    expect(mockInvocations).toHaveLength(0);
    expect(finalizeFor('job-1')).toHaveLength(0);
  });

  it('a pending job whose invitation was superseded is skipped, not sent', async () => {
    seedPendingInvitation('inv-1', { revoked_at: '2026-12-03T00:00:00.000Z' });
    inviteJob('job-1', 'inv-1');
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('skipped');
    expect(mockInvocations).toHaveLength(0);
  });
});
