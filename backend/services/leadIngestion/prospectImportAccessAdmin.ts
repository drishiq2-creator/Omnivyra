/**
 * GAP-CSV-01 / A2 (owner 2026-12-09, Option A): the Super Admin grants, suspends and clears CSV import for ONE
 * company. In pilot mode (production today) the company's own `feature_flags` row with key `prospect_import` IS the
 * decision (prospectImportGate.ts): enabled = may import, disabled = suspended, no row = not enabled. In `general`
 * mode a row still beats the plan (gate steps 5-6), so Clear hands the decision back to the plan model.
 *
 * Callers are Super-Admin-only (/api/super-admin/prospect-import-access: GET requireSuperAdminUser; POST
 * requireCapability(BILLING_PLAN_MANAGE) with platform authority and step-up). This module touches ONLY that
 * company's `prospect_import` row and adds no schema: the suspend reason is stored in the row's existing `rationale`
 * column. Every change writes a super_admin_audit_logs entry (who, what, when, reason, previous state).
 *
 * FAIL CLOSED: a read that is not a proven answer (error, non-200, non-array, two rows for the key) is UNREADABLE,
 * never "not set"; no change is offered or made while the state is unknown.
 *
 * A2 G (2026-12-10):
 *  - B1 an answer never claims "not made" for a change that may have been made. Only a failure of the read BEFORE
 *    the change is UNREADABLE ("nothing was changed"). A write that errors, throws or cannot be read back is
 *    CHANGE_UNCONFIRMED, and it is audited (new_state 'unknown') BEFORE the error is raised.
 *  - N1 an enabled row with a rollout cohort or a percent below 100 is 'restricted': the CSV gate evaluates it
 *    with no cohort key and refuses it (featureFlagService.decideFeatureFlag), so it is never shown as 'enabled'.
 *  - N4 the write is conditional on the row as read (id + updated_at, or the unique key for an insert) and proves
 *    exactly one row; a row changed by someone else in between is STALE and nothing of ours is written.
 *  - N5 clear's delete returns its rows; the count goes into the audit.
 *  - N7 grant / suspend never touch created_by; "changed by" is the last actor field (activated_by for an enabled
 *    row, reverted_by for a suspended one), never the creator.
 */
import { ownedDbTable } from '../../db/writeOwner';
import { recordAdminAudit } from '../adminAuditService';
import { PROSPECT_IMPORT_RESOURCE_KEY } from './prospectImportEntitlement';

export const PROSPECT_IMPORT_FLAG_KEY = PROSPECT_IMPORT_RESOURCE_KEY; // 'prospect_import'
export const SUSPEND_REASON_MAX = 500;

export type ProspectImportAccessState =
  | { state: 'enabled'; note: string | null; changedBy: string | null; changedAt: string | null }
  | {
    state: 'restricted';
    rolloutCohort: string | null;
    rolloutPercent: number | null;
    changedBy: string | null;
    changedAt: string | null;
  }
  | { state: 'suspended'; reason: string | null; changedBy: string | null; changedAt: string | null }
  | { state: 'not_set' };

export type ProspectImportAccessErrorCode = 'UNREADABLE' | 'COMPANY_NOT_FOUND' | 'STALE' | 'CHANGE_UNCONFIRMED';

export class ProspectImportAccessError extends Error {
  constructor(
    readonly code: ProspectImportAccessErrorCode,
    detail?: string,
    /** CHANGE_UNCONFIRMED only: whether its audit entry was written. */
    readonly audit?: 'recorded' | 'failed',
  ) {
    super(detail ? `${code}:${detail}` : code);
  }
}

type ListAnswer = { data?: unknown; error?: unknown; status?: unknown };

/** Rows of a list read, or undefined when the answer is not proven (postgrest can answer a blank 404 as 204/null). */
function rowsOf(r: ListAnswer): Array<Record<string, unknown>> | undefined {
  if (!r || r.error != null || r.status !== 200 || !Array.isArray(r.data)) return undefined;
  return r.data as Array<Record<string, unknown>>;
}

/**
 * Rows a write returned via .select(). PostgREST answers an insert 201 and an update/delete 200 (A2 G2 item 6): the
 * status must be the one THIS operation answers, so any other status is not a proven write.
 */
function writtenRowsOf(r: ListAnswer, expectedStatus: 200 | 201): Array<Record<string, unknown>> | undefined {
  if (!r || r.error != null || r.status !== expectedStatus || !Array.isArray(r.data)) return undefined;
  return r.data as Array<Record<string, unknown>>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The company's id and display name, or null when no company has this id. Throws UNREADABLE. */
export async function readCompany(companyId: string): Promise<{ id: string; name: string | null } | null> {
  const rows = rowsOf(await ownedDbTable('companies').select('id, name').eq('id', companyId).limit(1) as ListAnswer);
  if (!rows) throw new ProspectImportAccessError('UNREADABLE', 'company');
  return rows.length === 1 ? { id: companyId, name: str(rows[0].name) } : null;
}

export async function companyExists(companyId: string): Promise<boolean> {
  return (await readCompany(companyId)) !== null;
}

const FLAG_COLUMNS =
  'id, enabled, rationale, rollout_cohort, rollout_percent, activated_by, activated_at, reverted_by, reverted_at, created_by, updated_at';

type FlagRow = Record<string, unknown> & { id: string; updated_at: string };

/** The company's prospect_import row (null = proven absent). Throws UNREADABLE. */
async function readFlagRow(companyId: string): Promise<FlagRow | null> {
  const rows = rowsOf(await ownedDbTable('feature_flags')
    .select(FLAG_COLUMNS)
    .eq('organization_id', companyId)
    .eq('flag_key', PROSPECT_IMPORT_FLAG_KEY)
    .limit(2) as ListAnswer);
  if (!rows) throw new ProspectImportAccessError('UNREADABLE', 'flag');
  if (rows.length > 1) throw new ProspectImportAccessError('UNREADABLE', 'duplicate_rows');
  if (rows.length === 0) return null;
  const r = rows[0];
  if (typeof r.enabled !== 'boolean') throw new ProspectImportAccessError('UNREADABLE', 'enabled');
  if (typeof r.id !== 'string' || typeof r.updated_at !== 'string') throw new ProspectImportAccessError('UNREADABLE', 'row_version');
  return r as FlagRow;
}

function stateOf(r: FlagRow | null): ProspectImportAccessState {
  if (!r) return { state: 'not_set' };
  if (r.enabled !== true) {
    return { state: 'suspended', reason: str(r.rationale), changedBy: str(r.reverted_by), changedAt: str(r.reverted_at) };
  }
  const changedBy = str(r.activated_by);
  const changedAt = str(r.activated_at);
  const rolloutCohort = str(r.rollout_cohort);
  const rolloutPercent = typeof r.rollout_percent === 'number' ? r.rollout_percent : null;
  if (rolloutCohort !== null || (rolloutPercent !== null && rolloutPercent < 100)) {
    return { state: 'restricted', rolloutCohort, rolloutPercent, changedBy, changedAt };
  }
  return { state: 'enabled', note: str(r.rationale), changedBy, changedAt };
}

export async function readProspectImportAccess(companyId: string): Promise<ProspectImportAccessState> {
  return stateOf(await readFlagRow(companyId));
}

export type AccessAction = 'grant' | 'suspend' | 'clear';

/**
 * The answer to a change. `state` is the state READ BACK after the write; `intendedState` is what this change set.
 * They differ when someone else changed the row between our proven write and the read-back (A2 G2 item 2).
 * `changed: false` is a no-op (clear with no row): nothing was written and nothing was audited (A2 G2 item 5).
 */
export type AccessChangeResult =
  | {
    changed: true;
    state: ProspectImportAccessState;
    intendedState: ProspectImportAccessState['state'];
    writeProven: true;
    audit: 'recorded' | 'failed';
  }
  | { changed: false; outcome: 'NOTHING_TO_CLEAR'; state: ProspectImportAccessState };

const INTENDED: Record<AccessAction, ProspectImportAccessState['state']> = { grant: 'enabled', suspend: 'suspended', clear: 'not_set' };

async function audit(input: { actorUserId: string; action: AccessAction; companyId: string }, metadata: Record<string, unknown>) {
  try {
    await recordAdminAudit({
      actorUserId: input.actorUserId,
      action: `PROSPECT_IMPORT_ACCESS_${input.action.toUpperCase()}`,
      targetType: 'company',
      targetId: input.companyId,
      metadata: { flag_key: PROSPECT_IMPORT_FLAG_KEY, ...metadata },
    });
    return 'recorded' as const;
  } catch {
    return 'failed' as const;
  }
}

/**
 * Apply one change. The caller has already proven the actor's authority and validated the input (suspend: a
 * non-empty reason; clear: an explicit confirmation). The current row is read FIRST: an unreadable state refuses the
 * change (UNREADABLE, nothing written). The write is conditional on that row; the answer reports the state READ BACK.
 */
export async function changeProspectImportAccess(input: {
  companyId: string;
  actorUserId: string;
  action: AccessAction;
  reason?: string | null;
}): Promise<AccessChangeResult> {
  const row = await readFlagRow(input.companyId); // throws UNREADABLE: nothing was changed
  const before = stateOf(row);
  // A2 G2 item 5: clearing a row that does not exist is a no-op. Nothing is written and nothing is audited.
  if (input.action === 'clear' && !row) return { changed: false, outcome: 'NOTHING_TO_CLEAR', state: before };
  const reason = input.action === 'suspend' ? (input.reason ?? null) : null;
  const now = new Date().toISOString();

  // ── the conditional write: exactly one row, or STALE; anything unproven is CHANGE_UNCONFIRMED ──
  let affected: number;
  let stale = false;
  let unconfirmed: string | null = null;
  try {
    let answer: ListAnswer & { error?: { code?: string } | null };
    if (input.action === 'clear') {
      if (!row) throw new Error('unreachable: clear with no row returned above');
      answer = await ownedDbTable('feature_flags').delete()
        .eq('id', row.id).eq('organization_id', input.companyId).eq('flag_key', PROSPECT_IMPORT_FLAG_KEY)
        .eq('updated_at', row.updated_at)
        .select('id') as typeof answer;
    } else {
      const change = input.action === 'grant'
        ? {
          enabled: true, rollout_cohort: null, rollout_percent: null, rationale: null,
          activated_by: input.actorUserId, activated_at: now, reverted_by: null, reverted_at: null,
        }
        : { enabled: false, rationale: reason, reverted_by: input.actorUserId, reverted_at: now };
      answer = row
        ? await ownedDbTable('feature_flags').update(change)
          .eq('id', row.id).eq('organization_id', input.companyId).eq('flag_key', PROSPECT_IMPORT_FLAG_KEY)
          .eq('updated_at', row.updated_at)
          .select('id') as typeof answer
        : await ownedDbTable('feature_flags')
          .insert({ organization_id: input.companyId, flag_key: PROSPECT_IMPORT_FLAG_KEY, created_by: input.actorUserId, ...change })
          .select('id') as typeof answer;
    }
    const rows = writtenRowsOf(answer, row ? 200 : 201); // update / delete answer 200, an insert 201
    if (answer?.error && (answer.error as { code?: string }).code === '23505' && !row) {
      stale = true; // someone else created the row first: our insert did not happen
      affected = 0;
    } else if (!rows) {
      unconfirmed = 'write_answer_unproven';
      affected = -1;
    } else {
      affected = rows.length;
      if (row && affected === 0) stale = true; // the row is no longer the one we read: nothing of ours was written
      else if (affected !== 1) unconfirmed = `write_rows_${affected}`;
    }
  } catch {
    unconfirmed = 'write_threw';
    affected = -1;
  }
  if (stale) throw new ProspectImportAccessError('STALE');

  const intendedState = INTENDED[input.action];
  const base = {
    previous_state: before.state, intended_state: intendedState, reason,
    ...(input.action === 'clear' ? { deleted_rows: affected < 0 ? null : affected } : {}),
  };
  if (unconfirmed) {
    const a = await audit(input, { ...base, new_state: 'unknown', write_proven: false, outcome: unconfirmed });
    throw new ProspectImportAccessError('CHANGE_UNCONFIRMED', unconfirmed, a);
  }

  // The answer reports the state as READ BACK, never as assumed from the action. The write is proven, so the intended
  // state is reported beside it: a read-back that differs shows a later change by someone else (A2 G2 item 2).
  let after: ProspectImportAccessState;
  try {
    after = await readProspectImportAccess(input.companyId);
  } catch {
    const a = await audit(input, { ...base, new_state: 'unknown', write_proven: true, outcome: 'read_back_failed' });
    throw new ProspectImportAccessError('CHANGE_UNCONFIRMED', 'read_back_failed', a);
  }

  const a = await audit(input, { ...base, new_state: after.state, write_proven: true });
  return { changed: true, state: after, intendedState, writeProven: true, audit: a };
}
