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
let mockFailInvitationInsert = false;
let mockInvokeMode: 'ok' | 'error' | 'throw' = 'ok';
let mockFinalizeFails = false;
let mockSeq = 0;
/** #513 CI shape C (2026-12-10): how the NB-1 restore (an invitations update setting revoked_at = null) fails. */
let mockRestoreFault: null | 'error' | 'throw' | 'unique' | 'status204' = null;
/** Runs just before the restore applies (simulates another request accepting / replacing the invitation). */
let mockBeforeRestore: (() => void) | null = null;
/** Runs once just after an idempotency-key lookup on invitations (simulates a concurrent same-key request). */
let mockAfterKeyLookup: (() => void) | null = null;
/** #513 G2 B1: how the supersede UPDATE (revoked_at = <stamp>) answers. It still APPLIES (the answer is what is lost). */
let mockNormalizeAnswer: null | 'status204' | 'noCodeError' | 'pgError' = null;
/** #513 G2 N3: the invitation insert APPLIES but its answer is blank (204, no data, no error). */
let mockInsertBlank = false;

function mockMatch(r: Row, filters: Array<[string, unknown[]]>): boolean {
  return filters.every(([m, a]) => {
    const v = r[a[0] as string];
    if (m === 'eq') return v === a[1];
    if (m === 'is') return (v ?? null) === a[1];
    if (m === 'lt') return typeof v === 'string' && v < String(a[1]);
    if (m === 'in') return (a[1] as unknown[]).includes(v);
    return true;
  });
}

function mockBuilder(table: string) {
  const filters: Array<[string, unknown[]]> = [];
  let op: 'select' | 'update' | 'insert' = 'select';
  let payload: Row | null = null;
  let single = false;
  const b: Record<string, unknown> = {};
  for (const m of ['eq', 'is', 'lt', 'in']) b[m] = (...a: unknown[]) => { filters.push([m, a]); return b; };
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
    const isRestore = table === 'invitations' && op === 'update' && (payload as Row | null)?.revoked_at === null;
    if (isRestore && mockBeforeRestore) { const f = mockBeforeRestore; mockBeforeRestore = null; f(); }
    if (isRestore && mockRestoreFault) {
      const fault = mockRestoreFault;
      mockRestoreFault = null;
      if (fault === 'throw') return Promise.reject(new Error('synthetic socket hang up (restore answer lost)')).then(res, rej);
      if (fault === 'unique') {
        return Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "invitations_active_unique"' }, status: 409 } as Res).then(res, rej);
      }
      if (fault === 'status204') return Promise.resolve({ data: null, error: null, status: 204 } as Res).then(res, rej);
      return Promise.resolve({ data: null, error: { code: '08006', message: 'synthetic connection failure' }, status: 503 } as Res).then(res, rej);
    }
    if (table === 'invitations' && op === 'update' && mockNormalizeAnswer === 'pgError'
      && typeof (payload as Row | null)?.revoked_at === 'string') {
      // a refused statement (42501): it did NOT run
      mockNormalizeAnswer = null;
      return Promise.resolve({ data: null, error: { code: '42501', message: 'permission denied for table invitations' }, status: 403 } as Res).then(res, rej);
    }
    if (table === 'invitations' && op === 'select' && mockFailInvitationRead) {
      out = { data: null, error: { message: 'synthetic read failure' }, status: 500 };
    } else if (op === 'insert' && table === 'invitations' && mockFailInvitationInsert) {
      out = { data: null, error: { code: '08006', message: 'synthetic connection failure' }, status: 503 };
    } else if (op === 'insert') {
      const p = { ...(payload as Row) };
      // invitations_active_unique: one pending invitation per (lower(email), company_id).
      const activeClash = table === 'invitations' && rows.some((r) =>
        String(r.email).toLowerCase() === String(p.email).toLowerCase()
        && r.company_id === p.company_id
        && (r.accepted_at ?? null) === null
        && (r.revoked_at ?? null) === null);
      const keyClash = table === 'invitations' && p.idempotency_key != null
        && rows.some((r) => r.idempotency_key === p.idempotency_key);
      if (activeClash) {
        out = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "invitations_active_unique"' }, status: 409 };
      } else if (keyClash) {
        out = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "invitations_idempotency_key"' }, status: 409 };
      } else {
        p.id = p.id ?? `${table}-${++mockSeq}`;
        rows.push(p);
        out = { data: single ? { id: p.id } : [p], error: null, status: 201 };
        if (table === 'invitations' && mockInsertBlank) { mockInsertBlank = false; out = { data: null, error: null, status: 204 }; }
      }
    } else if (op === 'update') {
      const hit = rows.filter((r) => mockMatch(r, filters));
      for (const r of hit) Object.assign(r, payload);
      const data = hit.map((r) => ({ ...r }));
      out = { data: single ? (data[0] ?? null) : data, error: null, status: 200 };
      const isNormalize = table === 'invitations' && typeof (payload as Row | null)?.revoked_at === 'string';
      if (isNormalize && mockNormalizeAnswer) {
        const a = mockNormalizeAnswer;
        mockNormalizeAnswer = null;
        out = a === 'status204'
          ? { data: null, error: null, status: 204 }
          : { data: null, error: { message: 'TypeError: fetch failed' }, status: 0 };
      }
    } else {
      const hit = rows.filter((r) => mockMatch(r, filters)).map((r) => ({ ...r }));
      out = { data: single ? (hit[0] ?? null) : hit, error: null, status: 200 };
      if (table === 'invitations' && mockAfterKeyLookup && filters.some(([m, a]) => m === 'eq' && a[0] === 'idempotency_key')) {
        const f = mockAfterKeyLookup; mockAfterKeyLookup = null; f();
      }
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
        if (mockFinalizeFails) return { data: null, error: { message: 'synthetic finalize failure' } };
        const r = (mockTables.email_jobs ?? []).find((x) => x.id === args.p_job_id);
        if (r) Object.assign(r, { status: args.p_status, last_error: args.p_error, locked_at: null });
      }
      return { data: null, error: null };
    },
    functions: {
      invoke: async (fn: string, opts: { body: Row }) => {
        mockInvocations.push({ fn, body: opts.body });
        if (mockInvokeMode === 'throw') throw new Error('synthetic socket hang up');
        if (mockInvokeMode === 'error') return { data: null, error: { message: 'synthetic edge function error' } };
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
  mockFailInvitationInsert = false;
  mockInvokeMode = 'ok';
  mockFinalizeFails = false;
  mockRestoreFault = null;
  mockBeforeRestore = null;
  mockAfterKeyLookup = null;
  mockNormalizeAnswer = null;
  mockInsertBlank = false;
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

  // #513 G B-1 (2026-12-09): the inline outcome must say what really happened, because the route turns it into the
  // message the admin reads. Four answers: sent / not_sent (dead-lettered before any provider call: it will never go
  // out) / retry_queued (failed BEFORE the provider call and the cron will retry) / unconfirmed (the provider call was
  // made or may have been, or this request cannot tell the row's fate).
  it('a job the cron already holds (processing) is NOT touched, and its fate is unconfirmed here', async () => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1', { status: 'processing', locked_at: '2026-12-03T00:00:00.000Z' });
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('unconfirmed');
    expect(mockInvocations).toHaveLength(0);
    expect(finalizeFor('job-1')).toHaveLength(0);
  });

  // NB-2: mutant M5 (dropping .eq('status','pending') from the inline claim) must go red. A FAILED row with no lock
  // belongs to the cron's backoff schedule; the inline path must never claim (and resend) it.
  it('a FAILED row with a null lock is NOT claimed inline (only a pending row is)', async () => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1', { status: 'failed', locked_at: null, retry_count: 1 });
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('unconfirmed');
    expect(mockInvocations).toHaveLength(0);
    expect((mockTables.email_jobs ?? [])[0]).toMatchObject({ status: 'failed', locked_at: null });
  });

  // #513 G B-NB2: an invitation that is no longer pending is its own answer, not not_sent: "Use Reinvite" would prompt a
  // redundant invitation. The job is still dead-lettered with the same SKIPPED reason, and nothing is sent.
  it.each([
    ['superseded (revoked)', { revoked_at: '2026-12-03T00:00:00.000Z' }],
    ['accepted', { accepted_at: '2026-12-03T00:00:00.000Z' }],
  ])('a pending job whose invitation was %s is NOT sent and reports no_longer_pending', async (_l, extra) => {
    seedPendingInvitation('inv-1', extra);
    inviteJob('job-1', 'inv-1');
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('no_longer_pending');
    expect(mockInvocations).toHaveLength(0);
    expect(finalizeFor('job-1')[0].args).toMatchObject({ p_status: 'dead', p_error: 'SKIPPED:INVITATION_NOT_PENDING' });
  });

  it('a job that cannot be built (legacy pre-rendered row) is dead-lettered: not_sent, no provider call', async () => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1', { template_key: null, subject: 's', html: '<p>h</p>' });
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('not_sent');
    expect(mockInvocations).toHaveLength(0);
  });

  it('a failure BEFORE the provider call that the cron will retry is retry_queued (no provider call)', async () => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1');
    mockFailInvitationRead = true;
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('retry_queued');
    expect(mockInvocations).toHaveLength(0);
    expect(finalizeFor('job-1')[0]?.args).toMatchObject({ p_status: 'failed' });
  });

  it('a pre-send failure whose retry could not be RECORDED is unconfirmed, never retry_queued', async () => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1');
    mockFailInvitationRead = true;
    mockFinalizeFails = true;
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('unconfirmed');
    expect(mockInvocations).toHaveLength(0);
  });

  it.each([
    ['the provider answered an error', 'error' as const],
    ['the provider call threw (a lost response)', 'throw' as const],
  ])('%s AFTER the request went out: unconfirmed, never retry_queued or not_sent', async (_l, mode) => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1');
    mockInvokeMode = mode;
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('unconfirmed');
    expect(mockInvocations).toHaveLength(1);
  });

  it('the same provider error on the LAST attempt (dead-lettered) is still unconfirmed, never not_sent', async () => {
    seedPendingInvitation('inv-1');
    inviteJob('job-1', 'inv-1', { retry_count: 4, max_retries: 5 });
    mockInvokeMode = 'error';
    await expect(dispatchEmailJobNow('job-1')).resolves.toBe('unconfirmed');
    expect(mockInvocations).toHaveLength(1);
  });
});

// #513 G NB-1 (2026-12-09): supersede revokes the pending invitation BEFORE inserting the new one. If the insert then
// fails, the revoked invitation is restored, so a failed Reinvite never leaves the person with no live invitation.
describe('4. createInvitation — a failed re-invite restores the invitation it revoked', () => {
  it('insert fails after the supersede: the previous invitation is live again, and the error still surfaces', async () => {
    seedPendingInvitation('inv-old');
    mockFailInvitationInsert = true;
    await expect(createInvitation({
      email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'admin-1', supersedeActive: true,
    })).rejects.toBeTruthy();
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')).toMatchObject({ revoked_at: null, accepted_at: null });
  });

  it('CONTROL: a successful re-invite leaves the old invitation revoked and exactly one live invitation', async () => {
    seedPendingInvitation('inv-old');
    await createInvitation({ email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'admin-1', supersedeActive: true });
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')?.revoked_at).toBeTruthy();
    expect(mockTables.invitations.filter((r) => r.revoked_at == null && r.accepted_at == null)).toHaveLength(1);
  });

  it('restoring never revives an invitation that another request revoked or accepted meanwhile (only the rows this call revoked)', async () => {
    seedPendingInvitation('inv-old');
    (mockTables.invitations ??= []).push({ id: 'inv-other-co', email: EMAIL, company_id: 'company-2', accepted_at: null, revoked_at: '2026-01-01T00:00:00.000Z', expires_at: FUTURE });
    mockFailInvitationInsert = true;
    await expect(createInvitation({
      email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'admin-1', supersedeActive: true,
    })).rejects.toBeTruthy();
    expect(mockTables.invitations.find((r) => r.id === 'inv-other-co')?.revoked_at).toBe('2026-01-01T00:00:00.000Z');
  });
});

// #513 CI (2026-12-10, check-dropped-supabase-error shape C): the NB-1 restore only console.warned its error, so a
// failed restore was invisible: the route said "Nothing was sent" while the earlier invitation stayed revoked, and the
// replay path could answer SUCCESS with a revoked invitation's link. The restore now has a PROVEN outcome, carried on
// the error (previousInvitation), logged at error level, and a replay succeeds only when that outcome is safe.
describe('5. the restore outcome is proven and surfaced, never swallowed', () => {
  const reinvite = (extra: Row = {}) => createInvitation({
    email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'admin-1', supersedeActive: true, ...extra,
  });
  let errorLog: jest.SpyInstance;
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    errorLog = jest.spyOn(require('../../services/logger').logger, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errorLog.mockRestore());

  it.each([
    ['answers an error', 'error'],
    ['throws (its answer was lost)', 'throw'],
    ['answers without proving its rows (204)', 'status204'],
  ] as const)('the restore %s: previousInvitation "unconfirmed" on the error, logged at error level', async (_l, fault) => {
    seedPendingInvitation('inv-old');
    mockFailInvitationInsert = true;
    mockRestoreFault = fault;
    const err = await reinvite().then(() => null, (e: unknown) => e as Record<string, unknown>);
    expect(err).not.toBeNull();
    expect(err!.previousInvitation).toBe('unconfirmed');
    expect(errorLog).toHaveBeenCalledWith('invitation_restore_not_proven', expect.objectContaining({ outcome: 'unconfirmed', ids: ['inv-old'] }));
  });

  it('the restore collides with a newer live invitation (23505): "not_restored_newer_exists", the newer one stands', async () => {
    seedPendingInvitation('inv-old');
    mockFailInvitationInsert = true;
    mockRestoreFault = 'unique';
    const err = await reinvite().then(() => null, (e: unknown) => e as Record<string, unknown>);
    expect(err!.previousInvitation).toBe('not_restored_newer_exists');
  });

  it('the revoked invitation was accepted meanwhile (0 rows restored): "not_restored_newer_exists", nothing revived', async () => {
    seedPendingInvitation('inv-old');
    mockFailInvitationInsert = true;
    mockBeforeRestore = () => { Object.assign(mockTables.invitations.find((r) => r.id === 'inv-old')!, { accepted_at: '2026-12-10T00:00:00.000Z' }); };
    const err = await reinvite().then(() => null, (e: unknown) => e as Record<string, unknown>);
    expect(err!.previousInvitation).toBe('not_restored_newer_exists');
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')?.revoked_at).toBeTruthy();
  });

  it('CONTROL: a restore that worked is "restored" (the old invitation is live) and nothing is logged as an error', async () => {
    seedPendingInvitation('inv-old');
    mockFailInvitationInsert = true;
    const err = await reinvite().then(() => null, (e: unknown) => e as Record<string, unknown>);
    expect(err!.previousInvitation).toBe('restored');
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')).toMatchObject({ revoked_at: null });
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('CONTROL: nothing was revoked: "none"', async () => {
    mockFailInvitationInsert = true;
    const err = await reinvite().then(() => null, (e: unknown) => e as Record<string, unknown>);
    expect(err!.previousInvitation).toBe('none');
  });

  // A same-key request created the invitation between this request's key lookup and its supersede, so the supersede
  // revoked it, the insert hit the key (23505), and the replay would hand back that invitation's link.
  const sameKeyRace = () => {
    mockAfterKeyLookup = () => seedPendingInvitation('inv-same-key', { idempotency_key: 'idem-race' });
  };

  it('REPLAY: the same-key invitation could not be restored: never a success, INVITATION_REPLAY_UNCONFIRMED', async () => {
    sameKeyRace();
    mockRestoreFault = 'error';
    const err = await reinvite({ idempotencyKey: 'idem-race' }).then(() => null, (e: unknown) => e as Record<string, unknown>);
    expect(err).not.toBeNull();
    expect(String(err!.message)).toMatch(/^INVITATION_REPLAY_UNCONFIRMED/);
    expect(err!.previousInvitation).toBe('unconfirmed');
    expect(mockTables.invitations.find((r) => r.id === 'inv-same-key')?.revoked_at).toBeTruthy(); // the scenario: it IS revoked
  });

  it('REPLAY CONTROL: the same-key invitation was restored: the replay succeeds with that live invitation', async () => {
    sameKeyRace();
    const out = await reinvite({ idempotencyKey: 'idem-race' });
    expect(out).toMatchObject({ id: 'inv-same-key', replayed: true });
    expect(mockTables.invitations.find((r) => r.id === 'inv-same-key')).toMatchObject({ revoked_at: null });
  });
});

// #513 G2 (CT 2026-12-10): G NO on 713ba581c (B1) plus N2-N5.
describe('6. #513 G2 — every lost answer is "unconfirmed", never "none" / "not created" / a replay success', () => {
  const reinvite = (extra: Row = {}) => createInvitation({
    email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'admin-1', supersedeActive: true, ...extra,
  });
  const caught = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Record<string, unknown>);
  let errorLog: jest.SpyInstance;
  let warnLog: jest.SpyInstance;
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { logger } = require('../../services/logger');
    errorLog = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    warnLog = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { errorLog.mockRestore(); warnLog.mockRestore(); });

  it.each([
    ['answers 204 with no rows', 'status204'],
    ['answers an error with no database code (fetch failed)', 'noCodeError'],
  ] as const)('B1: the supersede %s (it may have committed): INVITATION_NORMALIZE_UNCONFIRMED before any insert, previousInvitation "unconfirmed"', async (_l, a) => {
    seedPendingInvitation('inv-old');
    mockNormalizeAnswer = a;
    const err = await caught(reinvite());
    expect(err).not.toBeNull();
    expect(String(err!.message)).toMatch(/^INVITATION_NORMALIZE_UNCONFIRMED/);
    expect(err!.previousInvitation).toBe('unconfirmed');
    expect(mockTables.invitations.filter((r) => r.id !== 'inv-old')).toHaveLength(0); // no insert was attempted
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')?.revoked_at).toBeTruthy(); // the scenario: it DID commit
  });

  it('B1 (non-supersede caller): a lost normalize answer is still refused before the insert, without claiming a live invitation was lost', async () => {
    mockNormalizeAnswer = 'status204';
    const err = await caught(createInvitation({ email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'a' }));
    expect(String(err!.message)).toMatch(/^INVITATION_NORMALIZE_UNCONFIRMED/);
    expect(err!.previousInvitation).toBe('none');
  });

  it('B1 CONTROL: a supersede refused with a database error code (did not run) stays INVITATION_NORMALIZE_FAILED, nothing revoked', async () => {
    seedPendingInvitation('inv-old');
    mockNormalizeAnswer = 'pgError';
    const err = await caught(reinvite());
    expect(String(err!.message)).toMatch(/^INVITATION_NORMALIZE_FAILED/);
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')?.revoked_at).toBeNull();
  });

  it('N3: an insert answered blank (no error, no row) is INVITATION_CREATE_UNCONFIRMED, never "not created"', async () => {
    seedPendingInvitation('inv-old');
    mockInsertBlank = true;
    const err = await caught(reinvite());
    expect(String(err!.message)).toMatch(/^INVITATION_CREATE_UNCONFIRMED/);
    expect(err!.previousInvitation).toBeDefined();
  });

  it('N4: the key lookup throws after a failed restore: the error still carries previousInvitation', async () => {
    mockAfterKeyLookup = () => seedPendingInvitation('inv-same-key', { idempotency_key: 'idem-race' });
    mockRestoreFault = 'error';
    mockBeforeRestore = () => { mockFailInvitationRead = true; };
    const err = await caught(reinvite({ idempotencyKey: 'idem-race' }));
    expect(String(err!.message)).toMatch(/INVITATION_LOOKUP_FAILED/);
    expect(err!.previousInvitation).toBe('unconfirmed');
  });

  it('N5: a replay whose same-key invitation lost to a newer one (not_restored_newer_exists): never a success', async () => {
    mockAfterKeyLookup = () => seedPendingInvitation('inv-same-key', { idempotency_key: 'idem-race' });
    mockRestoreFault = 'unique';
    const err = await caught(reinvite({ idempotencyKey: 'idem-race' }));
    expect(String(err!.message)).toMatch(/^INVITATION_REPLAY_UNCONFIRMED/);
    expect(err!.previousInvitation).toBe('not_restored_newer_exists');
  });

  it('N2: the replay guard tests membership: a same-key invitation this call did NOT revoke is replayed even when another restore failed', async () => {
    // inv-old (same email) IS revoked by this call's supersede and its restore fails ('unconfirmed'). The same-key
    // invitation has another email, so the supersede never touched it: its link is live and the replay is honest.
    seedPendingInvitation('inv-old');
    mockAfterKeyLookup = () => seedPendingInvitation('inv-same-key', { idempotency_key: 'idem-race', email: 'other@example.test' });
    mockRestoreFault = 'error';
    const out = await reinvite({ idempotencyKey: 'idem-race' }).then((v) => v, (e) => e);
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')?.revoked_at).toBeTruthy(); // the scenario: a failed restore
    expect(mockTables.invitations.find((r) => r.id === 'inv-same-key')?.revoked_at).toBeNull(); // ...of a DIFFERENT row
    expect(out).toMatchObject({ id: 'inv-same-key', replayed: true });
  });

  it('N5: a row revoked again with a DIFFERENT stamp (someone else) is not revived; outcome not_restored_newer_exists', async () => {
    seedPendingInvitation('inv-old');
    mockFailInvitationInsert = true;
    mockBeforeRestore = () => { Object.assign(mockTables.invitations.find((r) => r.id === 'inv-old')!, { revoked_at: '2026-12-10T23:59:59.000Z' }); };
    const err = await caught(reinvite());
    expect(err!.previousInvitation).toBe('not_restored_newer_exists');
    expect(mockTables.invitations.find((r) => r.id === 'inv-old')?.revoked_at).toBe('2026-12-10T23:59:59.000Z');
  });

  it('N2: an expired-row restore failure in a NON-supersede call logs at warn, not error', async () => {
    seedPendingInvitation('inv-expired', { expires_at: '2000-01-01T00:00:00.000Z' });
    mockFailInvitationInsert = true;
    mockRestoreFault = 'error';
    await caught(createInvitation({ email: EMAIL, companyId: COMPANY, role: 'CONTENT_CREATOR', invitedBy: 'a' }));
    expect(warnLog).toHaveBeenCalledWith('invitation_restore_not_proven', expect.objectContaining({ outcome: 'unconfirmed' }));
    expect(errorLog).not.toHaveBeenCalledWith('invitation_restore_not_proven', expect.anything());
  });

  it('N2 CONTROL: the same failure in a supersede call logs at error', async () => {
    seedPendingInvitation('inv-old');
    mockFailInvitationInsert = true;
    mockRestoreFault = 'error';
    await caught(reinvite());
    expect(errorLog).toHaveBeenCalledWith('invitation_restore_not_proven', expect.objectContaining({ outcome: 'unconfirmed' }));
  });
});
