/**
 * SN switch-on decision F (CT 2026-12-11): a REAL withdrawal of the Sales Navigator provider agreement revokes the
 * company's salesnav_read sessions (revokeRpaSession; "revoked" only on credentials_deleted === true), signals every
 * user bound to a Sales Navigator member, and closes the company's OPEN runs refused / gate_closed. Any other agreement,
 * a non-withdrawn row and a company still covered by another acceptance are pinned no-ops; anything unreadable or
 * unconfirmed is INCOMPLETE (a critical audit row naming what a re-run needs, and the hook throws) - never a no-op.
 *
 * SN-82's pins: a run the hook closes while it is RUNNING under a live lease, mid-extraction (a page already reserved
 * at /next), then answers the existing honest refusal on /pages, /next and lease renew - never a 5xx "try again",
 * never a success - and the page posted after the close is not imported.
 *
 * Mocked: an in-memory fake of the tables (salesNavFakeDb) and a faked session revoke / seal-purpose reader (the real
 * ones need the key ring). The run close, the loop and the extension routes are the real code.
 */
import { nextHandler, pagesHandler, leaseHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import {
  runSalesNavWithdrawalRevoke, salesNavWithdrawalRevokeHook, SalesNavWithdrawalRevokeIncomplete,
  SALESNAV_WITHDRAWAL_AUDIT_ACTION, type WithdrawalRevokeDeps, type WithdrawalRevokeOutcome,
} from '../../services/salesNav/agreementWithdrawalRevoke';

/** The incomplete list of a revoke run; a no-op outcome has none (narrowed, never cast). */
const incompleteOf = (o: WithdrawalRevokeOutcome): readonly string[] => (o.kind === 'revoked_and_closed' ? o.incomplete : []);
import { withdrawIntegrationAgreement } from '../../services/tpig/acceptanceService';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const USER2 = '44444444-4444-4444-8444-444444444444';
const STRANGER = '55555555-5555-4555-8555-555555555555';
const CONSENT = '66666666-6666-4666-8666-666666666666';
const M1 = 'ACoAAAwithdrawTest001';
const M2 = 'ACoAAAwithdrawTest002';
const M3 = 'ACoAAAwithdrawTest003';
const SN_KEY = 'salesnav:linkedin_sales_navigator';
const T0 = new Date('2026-12-11T12:00:00Z');
const LIST = 'https://www.linkedin.com/sales/lists/people/777';

type Decision = { allowed: boolean; state: string };
const NOT_COVERED: Decision = { allowed: false, state: 'withdrawn' };

/** A world: one company with a withdrawn SN acceptance, its sessions, bindings and runs (all in the fake). */
function world(over: {
  capability?: string; providerKey?: string | null; kind?: string; revokedAt?: string | null; withDocument?: boolean;
  sessions?: Array<{ member: string; purpose: string; org?: string; state?: string }>;
} = {}) {
  const db = fakeDb();
  db.t.companies.push({ id: ORG }, { id: OTHER_ORG });
  db.t.consent_records = [{ id: CONSENT, organization_id: ORG, capability: over.capability ?? 'tpig_provider_agreement',
    revoked_at: over.revokedAt === undefined ? T0.toISOString() : over.revokedAt }];
  db.t.integration_agreement_documents = over.withDocument === false ? [] : [{ organization_id: ORG, consent_record_id: CONSENT,
    agreement_kind: over.kind ?? 'provider', provider_key: over.providerKey === undefined ? SN_KEY : over.providerKey }];
  db.t.rpa_sessions = (over.sessions ?? [
    { member: M1, purpose: 'salesnav_read' }, { member: M2, purpose: 'rpa_linkedin_action' }, { member: M3, purpose: 'salesnav_read' },
    { member: 'ACoAAAotherCompany01', purpose: 'salesnav_read', org: OTHER_ORG },
  ]).map((s) => ({ organization_id: s.org ?? ORG, platform: 'linkedin', provider_account_id: s.member, session_state: s.state ?? 'active',
    storage_state: { purpose: s.purpose }, updated_at: T0.toISOString() }));
  const revoke = jest.fn(async (_key: any, _actor: any, _obs: any) => ({ credentials_deleted: true, session_state: 'revoked' }));
  const decide = jest.fn(async (_req: any) => NOT_COVERED);
  const deps: WithdrawalRevokeDeps = {
    table: db.table, revoke: revoke as never, decide: decide as never,
    purposeOf: ((env: any) => env?.purpose ?? 'not_envelope') as never,
  };
  const audit = () => db.t.audit_events.filter((e) => e.action === SALESNAV_WITHDRAWAL_AUDIT_ACTION);
  const signals = () => db.t.audit_events.filter((e) => e.action === 'salesnav_login.revoke_requested');
  return { db, revoke, decide, deps, audit, signals };
}

async function seedRuns(w: ReturnType<typeof world>) {
  const ctx = { organizationId: ORG, initiatedBy: USER };
  await bindSalesNavMember(ctx, 'extension', M1, { table: w.db.table });
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER2 }, 'rpa', M3, { table: w.db.table });
  const a = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: w.db.table, now: () => T0 });
  const b = await startSalesNavRun({ organizationId: ORG, initiatedBy: USER2 }, { transport: 'rpa', url: `${LIST}8` }, { table: w.db.table, now: () => T0 });
  if (!('runId' in a) || !('runId' in b)) throw new Error('runs not started');
  // run b is paused (it would only meet the gate on resume)
  const rb = w.db.t.salesnav_extraction_runs.find((r) => r.id === b.runId)!;
  rb.status = 'paused_daily_cap'; rb.status_code = 'daily_cap';
  // an already-ended run and another company's open run: never touched
  w.db.t.salesnav_extraction_runs.push({ id: 'run-ended', organization_id: ORG, member_id: 'ACoAAAended000000001', status: 'completed', status_code: 'no_next_page' });
  w.db.t.salesnav_extraction_runs.push({ id: 'run-other', organization_id: OTHER_ORG, member_id: 'ACoAAAother00000001', status: 'running', status_code: null });
  // a binding in ANOTHER company: never signalled
  w.db.t.salesnav_member_owner.push({ member_id: 'ACoAAAother00000001', organization_id: OTHER_ORG });
  w.db.t.salesnav_member_bindings.push({ organization_id: OTHER_ORG, user_id: STRANGER, transport: 'rpa', member_id: 'ACoAAAother00000001' });
  return { runA: a.runId, runB: b.runId };
}

describe('decision F: the pinned no-ops (nothing revoked, closed, signalled or recorded)', () => {
  it.each([
    ['the GENERAL agreement', { capability: 'tpig_general_agreement' }, 'not_salesnav'],
    ['another provider agreement', { providerKey: 'meta:instagram' }, 'not_salesnav'],
    ['a provider row whose document is not a provider agreement', { kind: 'general' }, 'not_salesnav'],
    ['a Sales Navigator row that is NOT withdrawn', { revokedAt: null }, 'not_withdrawn'],
  ])('%s -> %s', async (_label, over, kind) => {
    const w = world(over as never);
    const { runA } = await seedRuns(w);
    // the scenario is real: an active salesnav_read session and an open run exist
    expect(w.db.t.rpa_sessions.some((s) => s.session_state === 'active' && s.storage_state.purpose === 'salesnav_read')).toBe(true);
    expect(w.db.t.salesnav_extraction_runs.find((r) => r.id === runA)!.status).toBe('running');
    const out = await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    expect(out).toEqual({ kind });
    expect(w.revoke).not.toHaveBeenCalled();
    expect(w.db.t.salesnav_extraction_runs.find((r) => r.id === runA)!.status).toBe('running');
    expect(w.signals()).toHaveLength(0);
    expect(w.audit()).toHaveLength(0);
  });

  it('still covered by another current Sales Navigator acceptance -> still_covered (decided by the governance, for the SN key)', async () => {
    const w = world();
    const { runA } = await seedRuns(w);
    w.decide.mockResolvedValue({ allowed: true, state: 'current' });
    expect(await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps)).toEqual({ kind: 'still_covered' });
    expect(w.decide).toHaveBeenCalledWith({ organizationId: ORG, providerKey: SN_KEY });
    expect(w.revoke).not.toHaveBeenCalled();
    expect(w.db.t.salesnav_extraction_runs.find((r) => r.id === runA)!.status).toBe('running');
    expect(w.signals()).toHaveLength(0);
  });
});

describe('decision F: a real Sales Navigator withdrawal', () => {
  it('revokes every salesnav_read session of the company (only those), closes every OPEN run refused/gate_closed, signals each bound user', async () => {
    const w = world();
    const { runA, runB } = await seedRuns(w);
    const out = await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    expect(out).toMatchObject({ kind: 'revoked_and_closed', complete: true, incomplete: [] });
    // sessions: M1 + M3 (salesnav_read, this company); M2 (engagement purpose) and the other company's row untouched
    expect(w.revoke.mock.calls.map((c) => c[0].providerAccountId).sort()).toEqual([M1, M3].sort());
    for (const c of w.revoke.mock.calls) {
      expect(c[0]).toMatchObject({ organizationId: ORG, platform: 'linkedin', purpose: 'salesnav_read' });
      expect(c[1]).toEqual({ actorUserId: null, source: 'tpig_withdrawal' });
      expect(c[2]).toEqual({ updatedAt: T0.toISOString() });
    }
    expect(out).toMatchObject({ sessions: { revoked: 2, unconfirmed: [] } });
    // runs: the running one AND the paused one closed with the gate's own (status, code); ended + other company untouched
    for (const id of [runA, runB]) {
      expect(w.db.t.salesnav_extraction_runs.find((r) => r.id === id)).toMatchObject({ status: 'refused', status_code: 'gate_closed' });
    }
    expect(w.db.t.salesnav_extraction_runs.find((r) => r.id === 'run-ended')).toMatchObject({ status: 'completed', status_code: 'no_next_page' });
    expect(w.db.t.salesnav_extraction_runs.find((r) => r.id === 'run-other')).toMatchObject({ status: 'running' });
    expect(out).toMatchObject({ runs: { closed: 2, alreadyEnded: 0 } });
    // no ack_* reason anywhere (SN-82 P2 renames the gate reasons)
    expect(JSON.stringify(w.db.t.salesnav_extraction_runs)).not.toMatch(/ack_/);
    // live sign-in: one signal per user bound to an SN member HERE, in the shape revokeRequestedSince reads
    expect(w.signals().map((s) => s.resource_id).sort()).toEqual([USER, USER2].sort());
    for (const s of w.signals()) {
      expect(s).toMatchObject({ company_id: ORG, action: 'salesnav_login.revoke_requested', resource_type: 'salesnav_login',
        metadata: { organization_id: ORG, target_user_id: s.resource_id, source: 'tpig_withdrawal', consent_record_id: CONSENT } });
    }
    expect(w.signals().some((s) => s.resource_id === STRANGER)).toBe(false);
    // one record, not critical
    expect(w.audit()).toHaveLength(1);
    expect(w.audit()[0]).toMatchObject({ severity: 'warning', resource_id: CONSENT,
      metadata: { organization_id: ORG, consent_record_id: CONSENT, complete: true, sessions_revoked: 2, runs_closed: 2 } });
  });

  it('a company member with NO binding gets no signal', async () => {
    const w = world();
    await seedRuns(w);
    const unbound = '77777777-7777-4777-8777-777777777777';
    // the scenario is real: the member exists in the company (a run of theirs, no binding row)
    w.db.t.salesnav_extraction_runs.push({ id: 'run-unbound', organization_id: ORG, member_id: 'ACoAAAunbound000001', status: 'completed', status_code: 'no_next_page', initiated_by: unbound });
    expect(w.db.t.salesnav_member_bindings.some((b) => b.user_id === unbound)).toBe(false);
    await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    expect(w.signals().some((s) => s.resource_id === unbound)).toBe(false);
  });

  it('keyset-pages past one page of sessions (150 rows, page 100): every salesnav_read row revoked exactly once', async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ member: `ACoAAAmany${String(i).padStart(10, '0')}`, purpose: 'salesnav_read' }));
    const w = world({ sessions: many });
    const out = await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    expect(w.revoke).toHaveBeenCalledTimes(150);
    expect(new Set(w.revoke.mock.calls.map((c) => c[0].providerAccountId)).size).toBe(150);
    expect(out).toMatchObject({ complete: true, sessions: { revoked: 150 } });
  });

  it('idempotent re-run: the second run revokes and closes nothing more (rows no longer active / open)', async () => {
    const w = world();
    await seedRuns(w);
    // the faked revoke flips the row like the real one (session_state 'revoked')
    w.revoke.mockImplementation(async (key: any) => {
      const r = w.db.t.rpa_sessions.find((s) => s.organization_id === key.organizationId && s.provider_account_id === key.providerAccountId)!;
      r.session_state = 'revoked';
      return { credentials_deleted: true, session_state: 'revoked' };
    });
    await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    w.revoke.mockClear();
    const again = await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    expect(w.revoke).not.toHaveBeenCalled();
    expect(again).toMatchObject({ complete: true, sessions: { revoked: 0 }, runs: { closed: 0, alreadyEnded: 0 } });
  });
});

describe('decision F: incomplete is recorded (critical, re-runnable) and thrown - never a no-op, never "revoked"', () => {
  it('a revoke that does not PROVE deletion is revoke_unconfirmed, never counted revoked', async () => {
    const w = world();
    await seedRuns(w);
    w.revoke.mockImplementation(async (key: any) => (key.providerAccountId === M3
      ? { credentials_deleted: false, credentials_reason: 'stale_observation', session_state: 'revoked' }
      : { credentials_deleted: true, session_state: 'revoked' }) as never);
    const out = await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    expect(out).toMatchObject({ complete: false, sessions: { revoked: 1, unconfirmed: [{ member: M3, reason: 'stale_observation' }] } });
    expect(incompleteOf(out)).toContain('revoke_unconfirmed');
    expect(w.audit()[0]).toMatchObject({ severity: 'critical', metadata: {
      organization_id: ORG, consent_record_id: CONSENT, complete: false, sessions_revoked: 1,
      rerun: 'runSalesNavWithdrawalRevoke(organization_id, consent_record_id)' } });
    // the runs are still closed (one failure does not stop the rest)
    expect(out).toMatchObject({ runs: { closed: 2 } });
  });

  it.each([
    ['the consent row unreadable', { failTable: 'consent_records' }, 'identity_unreadable'],
    ['the agreement document unreadable', { failTable: 'integration_agreement_documents' }, 'identity_unreadable'],
    ['the sessions unreadable', { failTable: 'rpa_sessions' }, 'sessions_unreadable'],
    ['the runs unreadable', { failTable: 'salesnav_extraction_runs', failOp: 'select' }, 'runs_unreadable'],
    ['the bindings unreadable', { failTable: 'salesnav_member_bindings', failOp: 'select' }, 'signal_bindings_unreadable'],
  ])('%s -> incomplete (%s), critical, never a no-op', async (_label, fail, code) => {
    const w = world();
    await seedRuns(w);
    const failing = (name: string) => {
      if (name === fail.failTable) {
        const b = w.db.table(name);
        const failed = { data: null, error: { message: 'down' }, status: 500 };
        const chain: any = new Proxy(b, { get: (tgt: any, p) => (p === 'then'
          ? (res: (v: unknown) => void) => res((!fail.failOp || fail.failOp === 'select') ? failed : undefined)
          : typeof tgt[p] === 'function' ? (...a: unknown[]) => { tgt[p](...a); return chain; } : tgt[p]) });
        return chain;
      }
      return w.db.table(name);
    };
    const out = await runSalesNavWithdrawalRevoke(ORG, CONSENT, { ...w.deps, table: failing as never });
    expect(out.kind).toBe('revoked_and_closed');
    expect(out).toMatchObject({ complete: false });
    expect(incompleteOf(out)).toContain(code);
    expect(w.audit().at(-1)).toMatchObject({ severity: 'critical', metadata: { consent_record_id: CONSENT, complete: false } });
  });

  it('coverage unreadable (the governance answered unreadable) -> incomplete, nothing revoked on a guess', async () => {
    const w = world();
    await seedRuns(w);
    w.decide.mockResolvedValue({ allowed: false, state: 'unreadable' });
    const out = await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    expect(out).toMatchObject({ complete: false, incomplete: ['coverage_unreadable'] });
    expect(w.revoke).not.toHaveBeenCalled();
  });

  it('a provider acceptance with NO document -> incomplete (identity unknown), never assumed', async () => {
    const w = world({ withDocument: false });
    const out = await runSalesNavWithdrawalRevoke(ORG, CONSENT, w.deps);
    expect(out).toMatchObject({ complete: false, incomplete: ['identity_document_missing'] });
    expect(w.revoke).not.toHaveBeenCalled();
  });

  it('the post-commit hook THROWS on incomplete, and the withdrawal STAYS committed (postCommit failed)', async () => {
    const w = world();
    await seedRuns(w);
    w.revoke.mockResolvedValue({ credentials_deleted: false, credentials_reason: 'not_found', session_state: 'revoked' } as never);
    const hook = salesNavWithdrawalRevokeHook(w.deps);
    const withdraw = jest.fn(async () => 'withdrawn' as const);
    const out = await withdrawIntegrationAgreement(
      { organizationId: ORG, userId: USER, consentRecordId: CONSENT },
      { isAdmin: async () => true, withdraw: withdraw as never, afterCommit: [hook] },
    );
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ outcome: 'withdrawn', postCommit: { withdrawal_revoke_salesnav: 'failed' } });
    await expect(hook.run({ organizationId: ORG, kind: 'unknown', providerKey: null, result: { replayed: false, consentRecordId: CONSENT, documentId: '' } }))
      .rejects.toBeInstanceOf(SalesNavWithdrawalRevokeIncomplete);
  });

  it('CONTROL: a complete run resolves (postCommit ok)', async () => {
    const w = world();
    await seedRuns(w);
    const out = await withdrawIntegrationAgreement(
      { organizationId: ORG, userId: USER, consentRecordId: CONSENT },
      { isAdmin: async () => true, withdraw: (async () => 'withdrawn') as never, afterCommit: [salesNavWithdrawalRevokeHook(w.deps)] },
    );
    expect(out).toEqual({ outcome: 'withdrawn', postCommit: { withdrawal_revoke_salesnav: 'ok' } });
  });

  it('CONTROL: an already-withdrawn row (not_found_or_already_withdrawn) never runs the hook', async () => {
    const w = world();
    const run = jest.fn(async () => undefined);
    const out = await withdrawIntegrationAgreement(
      { organizationId: ORG, userId: USER, consentRecordId: CONSENT },
      { isAdmin: async () => true, withdraw: (async () => 'not_found_or_already_withdrawn') as never, afterCommit: [{ name: 'withdrawal_revoke_salesnav', run }] },
    );
    expect(out.outcome).toBe('not_found_or_already_withdrawn');
    expect(run).not.toHaveBeenCalled();
    expect(w.revoke).not.toHaveBeenCalled();
  });
});

// ---- SN-82's pins: a run closed mid-extraction, under a live lease --------------------------------------------------
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' };
const INSTANCE = 'inst-withdraw-0001';
const URN = `urn:li:fsd_profile:${M1}`;
const leadOf = (k: string) => ({ lead_key: k, full_name: `Lead ${k}`, title: 'Head of Data', company_name: 'Synthetic Co' });
function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query, body } as any, res };
}

describe('decision F x SN-82: a RUNNING, leased run closed mid-extraction answers the honest refusal and imports nothing', () => {
  async function leasedRun() {
    const w = world({ sessions: [] });
    const now = T0;
    const clock = () => now;
    const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
    const rpc = leaseRpc(w.db, quota as never, clock);
    const store = { table: w.db.table, rpc: rpc as never, now: clock };
    const ingest = jest.fn(async ({ records }: any) => ({ organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
      outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })) }));
    const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
    const ctx = { organizationId: ORG, initiatedBy: USER };
    await bindSalesNavMember(ctx, 'extension', M1, { table: w.db.table });
    const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: w.db.table, now: clock });
    if (!('runId' in r)) throw new Error('no run');
    const extDeps: SalesNavExtensionDeps = {
      auth: async () => ({ session: SESSION }), gate: async () => ({ allowed: true, reason: 'cleared' }) as never, governance: TPIG_PASS_THROUGH as never,
      legalCleared: () => true, store, screen: screen as never, ingest: ingest as never, secretFor: () => 'test-only-secret', now: clock,
    };
    const ext = async (h: typeof nextHandler, body: Record<string, unknown>) => {
      const c = call({ leaseInstance: INSTANCE, ...body }, { id: r.runId });
      await h(c.req, c.res, extDeps);
      return c.res;
    };
    return { w, quota, ingest, runId: r.runId, ext };
  }
  const attest = { attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN };

  it('the run really is running + leased with a page reserved (scenario is real), then the hook closes it', async () => {
    const t = await leasedRun();
    expect((await t.ext(leaseHandler, { action: 'claim' }))._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
    const next = await t.ext(nextHandler, { ...attest, leaseGeneration: 1 });
    expect(next._status).toBe(200);
    const run = t.w.db.t.salesnav_extraction_runs.find((x) => x.id === t.runId)!;
    expect(run.status).toBe('running');
    expect(run.lease_generation).toBe(1);
    const reservedCalls = t.quota.mock.calls.length;
    expect(reservedCalls).toBeGreaterThan(0);

    const out = await runSalesNavWithdrawalRevoke(ORG, CONSENT, t.w.deps);
    expect(out).toMatchObject({ complete: true, runs: { closed: 1 } });
    expect(run).toMatchObject({ status: 'refused', status_code: 'gate_closed' });

    // /pages for the page reserved BEFORE the close: an honest refusal, nothing imported
    const pages = await t.ext(pagesHandler, { pageIndex: 0, finalUrl: LIST, outcome: 'ok', hasNextPage: true, listTotal: 60,
      readerVersion: 'snr-1', reader_version: 'snr-1', leads: [leadOf('keyW00001'), leadOf('keyW00002')], ...attest, leaseGeneration: 1 });
    // the existing honest refusal of submitPage (loop.ts: a run that is not running) - not a 5xx, not a success
    expect(pages._status).toBe(409);
    expect(pages._json).toEqual({ error: 'RUN_NOT_RUNNING', status: 'refused' });
    expect(t.ingest).not.toHaveBeenCalled();
    expect(run.pages_read ?? 0).toBe(0);
    // /next: the route's existing STOP command with the gate's own (status, code) - no new reservation
    const next2 = await t.ext(nextHandler, { ...attest, leaseGeneration: 1 });
    expect(next2._status).toBe(200);
    expect(next2._json).toEqual({ command: 'stop', status: 'refused', code: 'gate_closed' });
    expect(t.quota.mock.calls.length).toBe(reservedCalls);
    // lease renew: refused (409 LEASE_REFUSED, never renewed, no generation handed out)
    const renew = await t.ext(leaseHandler, { action: 'renew', leaseGeneration: 1 });
    expect(renew._status).toBe(409);
    expect(renew._json).toMatchObject({ error: 'LEASE_REFUSED' });
    expect(renew._json.leaseGeneration).toBeUndefined();
    for (const r of [pages, next2, renew]) expect(JSON.stringify(r._json)).not.toMatch(/try[_ ]again/i);
    expect(run).toMatchObject({ status: 'refused', status_code: 'gate_closed' });
  });
});
