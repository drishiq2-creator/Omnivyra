/**
 * GAP-CSV-01 / A2 (owner 2026-12-09, Option A): the Super Admin grants, suspends and clears CSV import for ONE
 * company. In pilot mode (production today) the company's own `feature_flags` row with key `prospect_import` IS the
 * decision (prospectImportGate.ts): enabled = may import, disabled = suspended, no row = not enabled. In `general`
 * mode a row still beats the plan (gate steps 5-6), so Clear hands the decision back to the plan model.
 *
 * Callers are Super-Admin-only (/api/super-admin/prospect-import-access, requireSuperAdminUser). This module touches
 * ONLY that company's `prospect_import` row and adds no schema: the suspend reason is stored in the row's existing
 * `rationale` column. Every change writes a super_admin_audit_logs entry (who, what, when, reason, previous state).
 *
 * FAIL CLOSED: a read that is not a proven answer (error, non-200, non-array, two rows for the key) is UNREADABLE,
 * never "not set"; no change is offered or made while the state is unknown.
 */
import { ownedDbTable } from '../../db/writeOwner';
import { upsertFeatureFlag } from '../featureFlagService';
import { recordAdminAudit } from '../adminAuditService';
import { PROSPECT_IMPORT_RESOURCE_KEY } from './prospectImportEntitlement';

export const PROSPECT_IMPORT_FLAG_KEY = PROSPECT_IMPORT_RESOURCE_KEY; // 'prospect_import'
export const SUSPEND_REASON_MAX = 500;

export type ProspectImportAccessState =
  | { state: 'enabled'; note: string | null; changedBy: string | null; changedAt: string | null }
  | { state: 'suspended'; reason: string | null; changedBy: string | null; changedAt: string | null }
  | { state: 'not_set' };

export class ProspectImportAccessError extends Error {
  constructor(readonly code: 'UNREADABLE' | 'COMPANY_NOT_FOUND' | 'WRITE_FAILED', detail?: string) {
    super(detail ? `${code}:${detail}` : code);
  }
}

type ListAnswer = { data?: unknown; error?: unknown; status?: unknown };

/** Rows of a list read, or undefined when the answer is not proven (postgrest can answer a blank 404 as 204/null). */
function rowsOf(r: ListAnswer): Array<Record<string, unknown>> | undefined {
  if (!r || r.error != null || r.status !== 200 || !Array.isArray(r.data)) return undefined;
  return r.data as Array<Record<string, unknown>>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export async function companyExists(companyId: string): Promise<boolean> {
  const rows = rowsOf(await ownedDbTable('companies').select('id').eq('id', companyId).limit(1) as ListAnswer);
  if (!rows) throw new ProspectImportAccessError('UNREADABLE', 'company');
  return rows.length === 1;
}

export async function readProspectImportAccess(companyId: string): Promise<ProspectImportAccessState> {
  const rows = rowsOf(await ownedDbTable('feature_flags')
    .select('id, enabled, rationale, activated_by, activated_at, created_by, updated_at')
    .eq('organization_id', companyId)
    .eq('flag_key', PROSPECT_IMPORT_FLAG_KEY)
    .limit(2) as ListAnswer);
  if (!rows) throw new ProspectImportAccessError('UNREADABLE', 'flag');
  if (rows.length > 1) throw new ProspectImportAccessError('UNREADABLE', 'duplicate_rows');
  if (rows.length === 0) return { state: 'not_set' };
  const r = rows[0];
  if (typeof r.enabled !== 'boolean') throw new ProspectImportAccessError('UNREADABLE', 'enabled');
  const changedBy = str(r.activated_by) ?? str(r.created_by);
  const changedAt = str(r.updated_at) ?? str(r.activated_at);
  return r.enabled
    ? { state: 'enabled', note: str(r.rationale), changedBy, changedAt }
    : { state: 'suspended', reason: str(r.rationale), changedBy, changedAt };
}

export type AccessAction = 'grant' | 'suspend' | 'clear';

export type AccessChangeResult = { state: ProspectImportAccessState; audit: 'recorded' | 'failed' };

/**
 * Apply one change. The caller has already proven the actor is a platform Super Admin and validated the input
 * (suspend: a non-empty reason; clear: an explicit confirmation). The current state is read FIRST: an unreadable
 * state refuses the change. The audit entry is written after the change; if it cannot be written the change still
 * stands and `audit: 'failed'` says so (never reported as a clean success).
 */
export async function changeProspectImportAccess(input: {
  companyId: string;
  actorUserId: string;
  action: AccessAction;
  reason?: string | null;
}): Promise<AccessChangeResult> {
  const before = await readProspectImportAccess(input.companyId); // throws UNREADABLE

  if (input.action === 'clear') {
    const del = await ownedDbTable('feature_flags')
      .delete()
      .eq('organization_id', input.companyId)
      .eq('flag_key', PROSPECT_IMPORT_FLAG_KEY) as ListAnswer;
    if (del?.error != null) throw new ProspectImportAccessError('WRITE_FAILED', 'delete');
  } else {
    try {
      await upsertFeatureFlag({
        organizationId: input.companyId,
        flagKey: PROSPECT_IMPORT_FLAG_KEY,
        enabled: input.action === 'grant',
        rationale: input.action === 'suspend' ? (input.reason ?? null) : null,
        createdBy: input.actorUserId,
      });
    } catch {
      throw new ProspectImportAccessError('WRITE_FAILED', 'upsert');
    }
  }

  // The answer reports the state as READ BACK, never as assumed from the action.
  let after: ProspectImportAccessState;
  try {
    after = await readProspectImportAccess(input.companyId);
  } catch {
    throw new ProspectImportAccessError('UNREADABLE', 'after_change');
  }

  let audit: 'recorded' | 'failed' = 'recorded';
  try {
    await recordAdminAudit({
      actorUserId: input.actorUserId,
      action: `PROSPECT_IMPORT_ACCESS_${input.action.toUpperCase()}`,
      targetType: 'company',
      targetId: input.companyId,
      metadata: {
        flag_key: PROSPECT_IMPORT_FLAG_KEY,
        previous_state: before.state,
        new_state: after.state,
        reason: input.action === 'suspend' ? (input.reason ?? null) : null,
      },
    });
  } catch {
    audit = 'failed';
  }
  return { state: after, audit };
}
