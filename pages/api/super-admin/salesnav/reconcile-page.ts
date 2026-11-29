import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
/**
 * POST /api/super-admin/salesnav/reconcile-page
 *
 * Review3 R3-3: the operator reconciliation of ONE Sales Navigator page whose outcome is uncertain (a run closed
 * unknown/response_lost, or paused with a page that may have been read - the run view says reconciliationRequired).
 * Before this route salesnav_run_lease_reconcile had no caller and such a run stayed stranded. Body:
 *   { organization_id, run_id, page_index, expected_generation, resolution: 'confirmed_not_sent' | 'outcome_unknown', note }
 * The operator checks first (was the page read / were its leads imported?). Nothing is read from LinkedIn here and no
 * page is re-read: the existing SQL resolutions apply (reopened - PAUSED, never running: QA I-1 / owner rule D3 |
 * kept_unknown | cleared | closed_unknown), tenant-
 * scoped, and only on the exact state inspected - a compare-and-set on the run's generation (expected_generation) and
 * the exact uncertain page index.
 * SAME authority as community-AI resolve-outcome: PUBLISH_RECOVERY_MANAGE (step-up) + platform write authority, rate
 * limited. Audit FAIL-CLOSED: the strict audit_logs row naming the operator, the prior state and the note is written
 * BEFORE the run changes; if it cannot be written nothing is reconciled (503 AUDIT_UNAVAILABLE). If the decision then
 * does not land, a second ..._NOT_APPLIED row says so. A malformed JSON body is a 400.
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { logger } from '../../../../backend/services/logger';
import { requireAdminRateLimit } from '../../../../backend/services/requestAccessService';
import { requireCapability } from '../../../../backend/security/requireCapability';
import { enforcePlatformWriteAuthority } from '../../../../backend/security/platformWriteAuthority';
import { PUBLISH_RECOVERY_MANAGE } from '../../../../shared/contracts/security/SecurityCapabilities';
import { insertAuditLogStrict } from '../../../../backend/services/auditActorService';
import { reconcileUncertainRunPage } from '../../../../backend/services/salesNav/pageReconciliation';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!(await requireAdminRateLimit(req, res, 'rl:super-admin:salesnav:reconcile-page', 20, 60, { sensitive: true }))) return;

  let parsed: unknown;
  try {
    parsed = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  } catch {
    return res.status(400).json({ error: 'INVALID_JSON_BODY' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return res.status(400).json({ error: 'INVALID_JSON_BODY' });
  }
  const body = parsed as {
    organization_id?: string; run_id?: string; page_index?: unknown; expected_generation?: unknown;
    resolution?: string; note?: string;
  };
  const organizationId = String(body.organization_id ?? '').trim();
  const runId = String(body.run_id ?? '').trim();
  if (!organizationId || !runId) {
    return res.status(400).json({ error: 'MISSING_ORGANIZATION_OR_RUN_ID' });
  }

  const guard = await requireCapability(req, res, {
    capability: PUBLISH_RECOVERY_MANAGE,
    reason: `operator reconciles uncertain Sales Navigator page of run ${runId}`,
    resourceId: runId,
  });
  if (guard.ok !== true) return;
  // A WRITE across tenants: the capability alone is not platform authority.
  if (!(await enforcePlatformWriteAuthority(req, res, guard.principal, PUBLISH_RECOVERY_MANAGE, 'salesnav.reconcile_page'))) return;
  // Workstream D review: the decision must name its operator. A principal without a user id is refused - never
  // attributed to the system user (the strict audit row and the record would otherwise name no human).
  const actorUserId = typeof guard.principal.userId === 'string' ? guard.principal.userId.trim() : '';
  if (!actorUserId) return res.status(403).json({ error: 'OPERATOR_UNRESOLVED' });

  const note = String(body.note ?? '').trim().slice(0, 500);
  let auditWritten = false;
  const auditNotApplied = async (reason: string) => {
    if (!auditWritten) return;
    const r = await insertAuditLogStrict({
      actorUserId, action: 'SUPER_ADMIN_SALESNAV_PAGE_RECONCILE_NOT_APPLIED', targetUserId: null, companyId: organizationId,
      metadata: { capability: PUBLISH_RECOVERY_MANAGE, run_id: runId, reason },
    });
    if (!r.ok) logger.error('super_admin_salesnav_reconcile_not_applied_audit_failed', { runId, reason, error: r.error });
  };

  let result;
  try {
    result = await reconcileUncertainRunPage({
      organizationId,
      runId,
      pageIndex: body.page_index,
      expectedGeneration: body.expected_generation,
      resolution: body.resolution,
      note: body.note,
      actorUserId,
      beforeWrite: async (ctx) => {
        const audit = await insertAuditLogStrict({
          actorUserId,
          action: 'SUPER_ADMIN_SALESNAV_PAGE_RECONCILE',
          targetUserId: null,
          companyId: organizationId,
          metadata: {
            capability: PUBLISH_RECOVERY_MANAGE,
            run_id: runId,
            resolution: ctx.resolution,
            previous_status: ctx.previous.status ?? null,
            previous_status_code: ctx.previous.status_code ?? null,
            uncertain_page_index: ctx.previous.uncertain_page_index ?? null,
            expected_generation: ctx.previous.lease_generation ?? null,
            note,
            written: 'before_run_update',
          },
        });
        if (!audit.ok) logger.error('super_admin_salesnav_reconcile_audit_failed', { runId, error: audit.error });
        auditWritten = audit.ok;
        return audit.ok;
      },
    });
  } catch (err) {
    logger.error('super_admin_salesnav_reconcile_failed', { runId, message: (err as Error).message });
    await auditNotApplied('write_error');
    return res.status(500).json({ error: 'RECONCILE_FAILED' });
  }

  switch (result.status) {
    case 'invalid':
      await auditNotApplied(`invalid:${result.reason}`);
      return res.status(400).json({ error: 'INVALID_RECONCILIATION', details: result.reason });
    case 'not_found':
      await auditNotApplied('not_found');
      return res.status(404).json({ error: 'RUN_NOT_FOUND' });
    case 'unreadable':
      await auditNotApplied('unreadable');
      return res.status(503).json({ error: 'STORE_UNREADABLE', reconciled: false });
    case 'not_reconcilable':
      await auditNotApplied('not_reconcilable');
      return res.status(409).json({ error: 'PAGE_NOT_RECONCILABLE', run_status: result.run_status });
    case 'page_mismatch':
      await auditNotApplied('page_mismatch');
      return res.status(409).json({ error: 'PAGE_MISMATCH', uncertain_page_index: result.uncertain_page_index });
    case 'generation_mismatch':
      await auditNotApplied('generation_mismatch');
      return res.status(409).json({ error: 'RUN_CHANGED', current_generation: result.current_generation });
    case 'member_has_open_run':
      await auditNotApplied('member_has_open_run');
      return res.status(409).json({ error: 'MEMBER_HAS_OPEN_RUN' });
    case 'audit_failed':
      // Fail closed: nothing was written.
      return res.status(503).json({ error: 'AUDIT_UNAVAILABLE', reconciled: false });
    default:
      break;
  }

  return res.status(200).json({ ...result, audit_recorded: true });
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/super-admin/salesnav/reconcile-page' });
