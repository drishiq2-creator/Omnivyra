/**
 * SN switch-on decision F (CT 2026-12-11): when a company WITHDRAWS its Sales Navigator provider agreement
 * (provider-salesnav-linkedin_sales_navigator), revoke its stored Sales Navigator read sessions and close its open runs.
 *
 * Registered as the TPIG post-commit hook 'withdrawal_revoke_salesnav' (tpigWiring.ts). withdrawIntegrationAgreement
 * runs it ONLY after a REAL withdrawal (outcome 'withdrawn'), AFTER the ledger commit; a throw here is reported as
 * postCommit 'failed' and never undoes the withdrawal.
 *
 * Defence in depth: TPIG is already evaluated at EVERY Sales Navigator execution step (salesNavTpigCondition.ts), so a
 * withdrawn agreement already closes execution at the next step. This hook makes it prompt and visible: sessions at
 * rest are wiped, paused / queued runs (which meet the gate only on resume) are closed now, and a live sign-in is told
 * to stop.
 *
 *   1. IDENTITY (read, never guessed - the post-commit context carries kind 'unknown'): the agreement document of this
 *      consent record must be a PROVIDER agreement for salesnav:linkedin_sales_navigator, and the consent row a
 *      provider acceptance that IS withdrawn. Any other agreement: a pinned no-op ('not_salesnav'). A row that is not
 *      withdrawn: a no-op ('not_withdrawn'). Unreadable: INCOMPLETE (recorded, thrown) - never a no-op.
 *   2. STILL COVERED: if the company still holds another acceptance that keeps Sales Navigator open (e.g. it withdrew a
 *      superseded version), nothing is done ('still_covered'). Decided by THE governance decision
 *      (decideIntegrationAgreement), never a copied query. Unreadable: INCOMPLETE.
 *      still_covered on a REAL SN withdrawal writes an INFO row (G F-4); not_salesnav / not_withdrawn stay silent; a
 *      consent id this company does not hold is 'consent_not_found' (G F-5). Then a 'started' row (G F-2a).
 *   3. LIVE SIGN-IN: one 'salesnav_login.revoke_requested' signal per user bound to a Sales Navigator member in this
 *      company AND per active Company Admin (G F-3: the server sign-in is admin-only, so a FIRST sign-in has no binding
 *      yet); a binding with an invalid user id is incomplete (G F-5)
 *      (the shape remoteLoginWiring.revokeRequestedSince reads: action, resource_id = user, company_id by
 *      resolveAuditCompany, metadata.organization_id). Written BEFORE the session scan, like the disconnect route. A
 *      sign-in that saves AFTER the scan holds a session TPIG still refuses at every execution step.
 *   4. SESSIONS: every ACTIVE rpa_sessions row of the company on the LinkedIn RPA platform, keyset-paged; each row
 *      SEALED for 'salesnav_read' is revoked through revokeRpaSession (wipe -> prove -> audit). Counted 'revoked' ONLY
 *      when credentials_deleted === true; anything else is 'revoke_unconfirmed' (with its reason), never "revoked".
 *      Rows sealed for any other purpose are not touched. A seal that does not OPEN ('unreadable': another ring,
 *      bound elsewhere) is never taken as "not Sales Navigator": it is revoke_unconfirmed / purpose_unreadable (G F-1).
 *   5. RUNS: every OPEN run of the company is closed refused / gate_closed through closeSalesNavRun WITHOUT a fence (the
 *      user-Cancel path: a guarded update from any open status). That is the state the gate itself writes when a
 *      withdrawn agreement closes a step - never 'failed', never "try again". Mid-extraction: a page already reserved at
 *      /next stays charged; its /pages submit meets a closed run and imports NOTHING; the engine's next fenced write
 *      (lease renew, /next) matches no row, so it stops. A run that had already ended answers not_in_expected_state.
 *   6. RECORD: one checked audit_events row 'salesnav.agreement_withdrawal_revoke' with the counts. Anything
 *      incomplete makes it severity 'critical', carrying what a re-run needs (organization, consent record, what was
 *      incomplete), and the hook THROWS so postCommit shows 'failed'. A re-run (runSalesNavWithdrawalRevoke) is
 *      idempotent: a revoked row is no longer active, an ended run cannot close twice.
 */
import { ownedDbTable } from '../../db/writeOwner';
import { revokeRpaSession, storedEnvelopePurpose, type RpaSessionKey } from '../rpaWorker/rpaSessionStore';
import { RPA_LINKEDIN_PLATFORM } from '../rpaWorker/rpaProviderAccountResolver';
import { decideIntegrationAgreement } from '../tpig/governanceService';
import { TPIG_PROVIDER_CAPABILITY } from '../tpig/integrationAgreementLedger';
import { SALESNAV_TPIG_PROVIDER_KEY } from '../tpig/salesNavTpigCondition';
import type { PostCommitContext } from '../tpig/acceptanceService';
import { listActiveCompanyAdminIds } from '../tpig/adminRequestNotifier';
import { SALESNAV_OPEN_STATUSES } from './contract';
import { closeSalesNavRun } from './store';
import { resolveAuditCompany } from './memberCooldown';

export const SALESNAV_WITHDRAWAL_REVOKE_SLOT = 'withdrawal_revoke_salesnav' as const;
export const SALESNAV_WITHDRAWAL_AUDIT_ACTION = 'salesnav.agreement_withdrawal_revoke' as const;
/** G F-2(a): written when the work STARTS, so a hook cut off mid-way (a timeout, a crash) still leaves a trace. */
export const SALESNAV_WITHDRAWAL_STARTED_ACTION = 'salesnav.agreement_withdrawal_revoke_started' as const;
const SOURCE = 'tpig_withdrawal';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Page sizes and caps (injectable only so the over-cap paths can be tested with small numbers). */
export const WITHDRAWAL_REVOKE_LIMITS = { sessionPage: 100, sessionMaxPages: 50, runPage: 200, runMaxPages: 25, bindingCap: 1000 } as const;

type Table = (name: string) => any;

export interface WithdrawalRevokeDeps {
  readonly table?: Table;
  readonly revoke?: typeof revokeRpaSession;
  readonly closeRun?: typeof closeSalesNavRun;
  readonly decide?: typeof decideIntegrationAgreement;
  readonly purposeOf?: typeof storedEnvelopePurpose;
  /** G F-3: the company's active Company Admins (default: the TPIG notifier's read; throws when unreadable). */
  readonly listAdmins?: typeof listActiveCompanyAdminIds;
  readonly limits?: Partial<{ -readonly [K in keyof typeof WITHDRAWAL_REVOKE_LIMITS]: number }>;
}

export type WithdrawalRevokeOutcome =
  | { readonly kind: 'not_salesnav' }
  | { readonly kind: 'not_withdrawn' }
  /** G F-5: no consent row of this company with this id (a manual re-run with a wrong id) - distinct, never a no-op. */
  | { readonly kind: 'consent_not_found' }
  | { readonly kind: 'still_covered' }
  | {
    readonly kind: 'revoked_and_closed';
    readonly complete: boolean;
    readonly incomplete: readonly string[];
    readonly signals: { readonly users: number; readonly recorded: number };
    readonly sessions: { readonly revoked: number; readonly unconfirmed: ReadonlyArray<{ member: string; reason: string }> };
    readonly runs: { readonly closed: number; readonly alreadyEnded: number };
  };

export class SalesNavWithdrawalRevokeIncomplete extends Error {
  constructor(readonly organizationId: string, readonly consentRecordId: string, readonly incomplete: readonly string[]) {
    super(`salesnav withdrawal revoke incomplete: ${incomplete.join(', ')}`);
    this.name = 'SalesNavWithdrawalRevokeIncomplete';
  }
}

/** A PostgREST answer: an array of rows, or null for an error / a non-array (a blank 204 is NOT an empty answer). */
function rowsOf(r: unknown): Record<string, unknown>[] | null {
  const res = r as { data?: unknown; error?: unknown } | null | undefined;
  if (!res || res.error || !Array.isArray(res.data)) return null;
  return res.data as Record<string, unknown>[];
}

async function read(q: PromiseLike<unknown>): Promise<Record<string, unknown>[] | null> {
  try { return rowsOf(await q); } catch { return null; }
}

/**
 * The hook body, also the idempotent re-run entry point (the critical audit row names exactly these two ids).
 * Never throws: an incomplete run is returned with complete:false (the post-commit hook turns that into a throw).
 */
export async function runSalesNavWithdrawalRevoke(
  organizationId: string, consentRecordId: string, deps: WithdrawalRevokeDeps = {},
): Promise<WithdrawalRevokeOutcome> {
  const table = deps.table ?? ownedDbTable;
  const L = { ...WITHDRAWAL_REVOKE_LIMITS, ...(deps.limits ?? {}) };
  const incomplete: string[] = [];
  if (!UUID.test(String(organizationId)) || !UUID.test(String(consentRecordId))) {
    return finish(table, organizationId, consentRecordId, ['identity_invalid'], { users: 0, recorded: 0 }, { revoked: 0, unconfirmed: [] }, { closed: 0, alreadyEnded: 0 });
  }

  // 1. identity: the consent row and its agreement document (both tenant-scoped)
  const consent = await read(table('consent_records').select('id, capability, revoked_at')
    .eq('organization_id', organizationId).eq('id', consentRecordId).limit(1));
  const doc = await read(table('integration_agreement_documents').select('agreement_kind, provider_key')
    .eq('organization_id', organizationId).eq('consent_record_id', consentRecordId).limit(1));
  if (consent === null || doc === null) {
    return finish(table, organizationId, consentRecordId, ['identity_unreadable'], { users: 0, recorded: 0 }, { revoked: 0, unconfirmed: [] }, { closed: 0, alreadyEnded: 0 });
  }
  const c = consent[0];
  const d = doc[0];
  if (!c) return { kind: 'consent_not_found' };                 // G F-5: distinct, never "not Sales Navigator"
  if (c.capability !== TPIG_PROVIDER_CAPABILITY) return { kind: 'not_salesnav' };
  if (!d) {
    // a provider acceptance with no document: which provider it was cannot be read - never assumed either way
    return finish(table, organizationId, consentRecordId, ['identity_document_missing'], { users: 0, recorded: 0 }, { revoked: 0, unconfirmed: [] }, { closed: 0, alreadyEnded: 0 });
  }
  if (d.agreement_kind !== 'provider' || d.provider_key !== SALESNAV_TPIG_PROVIDER_KEY) return { kind: 'not_salesnav' };
  if (c.revoked_at === null || c.revoked_at === undefined || c.revoked_at === '') return { kind: 'not_withdrawn' };

  // 2. still covered by another acceptance? THE governance decision (never throws; 'unreadable' is a state)
  const decision = await (deps.decide ?? decideIntegrationAgreement)({ organizationId, providerKey: SALESNAV_TPIG_PROVIDER_KEY });
  if (decision.state === 'unreadable') {
    return finish(table, organizationId, consentRecordId, ['coverage_unreadable'], { users: 0, recorded: 0 }, { revoked: 0, unconfirmed: [] }, { closed: 0, alreadyEnded: 0 });
  }
  const company = await resolveAuditCompany(organizationId, table);
  const companyForAudit = company === 'unreadable' ? null : company;
  if (decision.allowed === true) {
    // G F-4 (CT): a REAL Sales Navigator withdrawal that changes nothing still leaves an INFO trace (state + consent
    // record). not_salesnav / not_withdrawn stay silent. A lost info row is logged, never turned into an error.
    const wrote = await insertChecked(table, {
      company_id: companyForAudit, actor_user_id: null, actor_type: 'system', action: SALESNAV_WITHDRAWAL_AUDIT_ACTION,
      resource_type: 'tpig_agreement', resource_id: consentRecordId, severity: 'info',
      // G L-4: complete:true - the PL-259 reconcile treats outcome 'still_covered' as done
      metadata: { organization_id: organizationId, consent_record_id: consentRecordId, outcome: 'still_covered', state: decision.state, complete: true },
    });
    if (!wrote) console.warn('[salesnav] withdrawal still_covered info row NOT written', { organizationId, consentRecordId });
    return { kind: 'still_covered' };
  }

  // G F-2(a): the work starts - a trace FIRST, so a hook cut off below (a timeout, a crash) is visible; the automated
  // reconcile of PL-259 finds a withdrawn SN consent row with no 'complete' record either way
  const started = await insertChecked(table, {
    company_id: companyForAudit, actor_user_id: null, actor_type: 'system', action: SALESNAV_WITHDRAWAL_STARTED_ACTION,
    resource_type: 'tpig_agreement', resource_id: consentRecordId, severity: 'info',
    metadata: { organization_id: organizationId, consent_record_id: consentRecordId },
  });
  if (!started) incomplete.push('started_record_not_written');

  // 3. live sign-in: one revoke signal per user bound to a Sales Navigator member HERE, AND (G F-3) per ACTIVE Company
  //    Admin - the server sign-in is admin-only, so an admin mid-way through a FIRST sign-in (no binding yet) is told
  //    to stop too. Before the session scan.
  const signals = { users: 0, recorded: 0 };
  const bindings = await read(table('salesnav_member_bindings').select('user_id')
    .eq('organization_id', organizationId).limit(L.bindingCap));
  let admins: string[] | null = null;
  try { admins = await (deps.listAdmins ?? listActiveCompanyAdminIds)(organizationId); } catch { admins = null; }
  if (company === 'unreadable') incomplete.push('signal_company_unreadable');
  if (bindings === null) incomplete.push('signal_bindings_unreadable');
  else if (bindings.length >= L.bindingCap) incomplete.push('signal_bindings_over_cap');
  // G F-5: a binding whose user id is null / not a UUID is NOT silently dropped
  else if (bindings.some((b) => typeof b.user_id !== 'string' || !UUID.test(b.user_id))) incomplete.push('signal_binding_user_invalid');
  if (admins === null) incomplete.push('signal_admins_unreadable');
  // G L-3: an admin id that is not a UUID is NOT silently dropped (same rule as the bindings)
  else if (admins.some((u) => typeof u !== 'string' || !UUID.test(u))) incomplete.push('signal_admin_user_invalid');
  if (company !== 'unreadable' && (bindings !== null || admins !== null)) {
    const fromBindings = (bindings ?? []).map((b) => b.user_id).filter((u): u is string => typeof u === 'string' && UUID.test(u));
    const fromAdmins = (admins ?? []).filter((u) => typeof u === 'string' && UUID.test(u));
    const users = [...new Set([...fromBindings, ...fromAdmins])];
    signals.users = users.length;
    for (const user of users) {
      let ok = false;
      try {
        const { error } = await table('audit_events').insert({
          company_id: company, actor_user_id: null, actor_type: 'system', action: 'salesnav_login.revoke_requested',
          resource_type: 'salesnav_login', resource_id: user, severity: 'warning',
          metadata: { organization_id: organizationId, target_user_id: user, source: SOURCE, consent_record_id: consentRecordId },
        });
        ok = !error;
      } catch { ok = false; }
      if (ok) signals.recorded += 1;
    }
    if (signals.recorded < signals.users) incomplete.push('signal_not_recorded');
  }

  // 4. stored sessions: every ACTIVE LinkedIn RPA row of the company, keyset-paged; only 'salesnav_read' seals revoked
  const sessions = { revoked: 0, unconfirmed: [] as Array<{ member: string; reason: string }> };
  const seen = new Set<string>();
  let cursor: string | null = null;
  let sessionsDone = false;
  for (let page = 0; page < L.sessionMaxPages; page++) {
    let q = table('rpa_sessions').select('provider_account_id, session_state, storage_state, updated_at')
      .eq('organization_id', organizationId).eq('platform', RPA_LINKEDIN_PLATFORM).eq('session_state', 'active')
      .order('provider_account_id', { ascending: true }).limit(L.sessionPage);
    if (cursor !== null) q = q.gt('provider_account_id', cursor);
    const rows = await read(q);
    if (rows === null) { incomplete.push('sessions_unreadable'); sessionsDone = true; break; }
    if (rows.length === 0) { sessionsDone = true; break; }
    for (const r of rows) {
      const member = typeof r.provider_account_id === 'string' ? r.provider_account_id : null;
      if (!member) { incomplete.push('session_row_without_member'); continue; }
      if (seen.has(member)) continue;
      seen.add(member);
      const key: RpaSessionKey = { organizationId, platform: RPA_LINKEDIN_PLATFORM, providerAccountId: member };
      const purpose = (deps.purposeOf ?? storedEnvelopePurpose)(r.storage_state, key);
      // G F-1 (BLOCKING): 'unreadable' (does not open under this ring, or bound elsewhere - e.g. the web ring behind the
      // worker's after a rotation) is a READ FAILURE, not "not a Sales Navigator session": it may be one. Never skipped
      // as absent - recorded unconfirmed, so the run is incomplete / critical / thrown.
      if (purpose === 'unreadable') { sessions.unconfirmed.push({ member, reason: 'purpose_unreadable' }); continue; }
      // a known other purpose, an unscoped legacy seal or a non-envelope marker is not a Sales Navigator read session
      if (purpose !== 'salesnav_read') continue;
      let out: Awaited<ReturnType<typeof revokeRpaSession>> | null = null;
      try {
        out = await (deps.revoke ?? revokeRpaSession)(
          { ...key, purpose: 'salesnav_read' }, { actorUserId: null, source: SOURCE },
          { updatedAt: typeof r.updated_at === 'string' ? r.updated_at : null },
        );
      } catch { out = null; }
      if (out && out.credentials_deleted === true) sessions.revoked += 1;
      else sessions.unconfirmed.push({ member, reason: out?.credentials_reason ?? 'revoke_threw' });
    }
    const last = rows[rows.length - 1]?.provider_account_id;
    if (typeof last !== 'string') { incomplete.push('session_cursor_unreadable'); sessionsDone = true; break; }
    cursor = last;
  }
  if (!sessionsDone) incomplete.push('sessions_over_cap');
  if (sessions.unconfirmed.length > 0) incomplete.push('revoke_unconfirmed');

  // 5. open runs: closed refused / gate_closed (no fence: the user-Cancel path)
  const runs = { closed: 0, alreadyEnded: 0 };
  let runCursor: string | null = null;
  let runsDone = false;
  const seenRuns = new Set<string>();
  for (let page = 0; page < L.runMaxPages; page++) {
    let q = table('salesnav_extraction_runs').select('id, status')
      .eq('organization_id', organizationId).in('status', [...SALESNAV_OPEN_STATUSES])
      .order('id', { ascending: true }).limit(L.runPage);
    if (runCursor !== null) q = q.gt('id', runCursor);
    const rows = await read(q);
    if (rows === null) { incomplete.push('runs_unreadable'); runsDone = true; break; }
    if (rows.length === 0) { runsDone = true; break; }
    for (const r of rows) {
      const runId = typeof r.id === 'string' ? r.id : null;
      if (!runId) { incomplete.push('run_row_without_id'); continue; }
      if (seenRuns.has(runId)) continue;
      seenRuns.add(runId);
      let res: string;
      try {
        res = await (deps.closeRun ?? closeSalesNavRun)(
          { organizationId, initiatedBy: null }, { runId, status: 'refused', code: 'gate_closed' }, { table },
        );
      } catch { res = 'unreadable'; }
      if (res === 'ok') runs.closed += 1;
      else if (res === 'not_in_expected_state') runs.alreadyEnded += 1;
      else incomplete.push(`run_close_${res}`);
    }
    const last = rows[rows.length - 1]?.id;
    if (typeof last !== 'string') { incomplete.push('run_cursor_unreadable'); runsDone = true; break; }
    runCursor = last;
  }
  if (!runsDone) incomplete.push('runs_over_cap');

  return finish(table, organizationId, consentRecordId, incomplete, signals, sessions, runs);
}

/** One audit_events insert whose error IS checked (recordAuditEvent only warns, so it cannot carry these records). */
async function insertChecked(table: Table, row: Record<string, unknown>): Promise<boolean> {
  try {
    const { error } = await table('audit_events').insert(row);
    return !error;
  } catch {
    return false;
  }
}

async function finish(
  table: Table, organizationId: string, consentRecordId: string, incompleteIn: string[],
  signals: { users: number; recorded: number },
  sessions: { revoked: number; unconfirmed: Array<{ member: string; reason: string }> },
  runs: { closed: number; alreadyEnded: number },
): Promise<WithdrawalRevokeOutcome> {
  const incomplete = [...new Set(incompleteIn)];
  const complete = incomplete.length === 0;
  let company: string | null = null;
  if (UUID.test(String(organizationId))) {
    const c = await resolveAuditCompany(organizationId, table);
    company = c === 'unreadable' ? null : c;
  }
  const recorded = await insertChecked(table, {
    company_id: company, actor_user_id: null, actor_type: 'system', action: SALESNAV_WITHDRAWAL_AUDIT_ACTION,
    resource_type: 'tpig_agreement', resource_id: consentRecordId, severity: complete ? 'warning' : 'critical',
    metadata: {
      organization_id: organizationId, consent_record_id: consentRecordId, complete, incomplete,
      signals_users: signals.users, signals_recorded: signals.recorded,
      sessions_revoked: sessions.revoked, sessions_unconfirmed: sessions.unconfirmed,
      runs_closed: runs.closed, runs_already_ended: runs.alreadyEnded,
      rerun: complete ? null : 'runSalesNavWithdrawalRevoke(organization_id, consent_record_id)',
    },
  });
  if (!recorded) {
    // the record itself is lost: still loud (the throw makes postCommit 'failed'), never silent
    console.error('[salesnav] withdrawal revoke record NOT written', { organizationId, consentRecordId, incomplete });
    incomplete.push('record_not_written');
  }
  return {
    kind: 'revoked_and_closed', complete: incomplete.length === 0, incomplete,
    signals: { ...signals }, sessions: { revoked: sessions.revoked, unconfirmed: [...sessions.unconfirmed] }, runs: { ...runs },
  };
}

/** The TPIG post-commit hook: a no-op outcome or a complete run resolves; anything incomplete THROWS (postCommit 'failed'). */
export function salesNavWithdrawalRevokeHook(deps: WithdrawalRevokeDeps = {}) {
  return {
    name: SALESNAV_WITHDRAWAL_REVOKE_SLOT,
    run: async (ctx: PostCommitContext): Promise<WithdrawalRevokeOutcome> => {
      const out = await runSalesNavWithdrawalRevoke(ctx.organizationId, ctx.result.consentRecordId, deps);
      // the hook runs right after THIS consent row was withdrawn: not finding it is a read inconsistency, not a no-op.
      // G L-1: record it FIRST (a critical row with the re-run hint), then throw. A manual wrong-id re-run of
      // runSalesNavWithdrawalRevoke itself stays silent (it only returns consent_not_found).
      if (out.kind === 'consent_not_found') {
        const recorded = await finish(deps.table ?? ownedDbTable, ctx.organizationId, ctx.result.consentRecordId, ['consent_not_found'],
          { users: 0, recorded: 0 }, { revoked: 0, unconfirmed: [] }, { closed: 0, alreadyEnded: 0 });
        throw new SalesNavWithdrawalRevokeIncomplete(ctx.organizationId, ctx.result.consentRecordId,
          recorded.kind === 'revoked_and_closed' ? recorded.incomplete : ['consent_not_found']);
      }
      if (out.kind === 'revoked_and_closed' && !out.complete) {
        throw new SalesNavWithdrawalRevokeIncomplete(ctx.organizationId, ctx.result.consentRecordId, out.incomplete);
      }
      return out;
    },
  };
}
