import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
/**
 * POST /api/super-admin/community-ai/resolve-outcome
 *
 * Review F-3(a): the operator resolution path for a community-AI action whose
 * send outcome is UNKNOWN - an extension claim that expired unreported, an
 * 'approved' row left under an expired scheduler / manual-execute claim, or a
 * quarantined skipped/OUTCOME_UNKNOWN row (all listed, with their lease_id, by
 * GET /api/admin/engagement-claimed-unknown). Body:
 *   { organization_id, action_id, lease_id (required for a claimed row),
 *     resolution: 'executed' | 'not_sent' | 'skipped', note, platform_id? }
 * The operator checks the platform first. Nothing is sent here, ever: the row
 * only moves to a terminal status (executed / failed / skipped), only from the
 * exact state inspected (CAS on organization + status + the exact lease id,
 * and only after that lease expired; review2 S1-2: not_sent / skipped on an
 * EXTENSION claim only 24 h after it expired). 'executed' requires the
 * platform_id seen on the platform (review2 S1-5, as publish reconcile).
 * Same authority as publish recovery (PUBLISH_RECOVERY_MANAGE with step-up +
 * platform write authority), rate limited.
 *
 * Audit, FAIL-CLOSED (review2 S1-5): the strict audit_logs row naming the
 * operator, the prior state and the note is written BEFORE the row is changed;
 * if it cannot be written, nothing is resolved (503 AUDIT_UNAVAILABLE). If the
 * resolution then does not land (concurrent change / write error), a second
 * ..._NOT_APPLIED audit row says so. A malformed JSON body is a 400.
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { logger } from '../../../../backend/services/logger';
import { requireAdminRateLimit } from '../../../../backend/services/requestAccessService';
import { requireCapability } from '../../../../backend/security/requireCapability';
import { enforcePlatformWriteAuthority } from '../../../../backend/security/platformWriteAuthority';
import { PUBLISH_RECOVERY_MANAGE } from '../../../../shared/contracts/security/SecurityCapabilities';
import { insertAuditLogStrict } from '../../../../backend/services/auditActorService';
import { resolveOutcomeUnknownAction } from '../../../../backend/services/communityAiOutcomeResolution';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!(await requireAdminRateLimit(req, res, 'rl:super-admin:community-ai:resolve-outcome', 20, 60, { sensitive: true }))) return;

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
    organization_id?: string;
    action_id?: string;
    lease_id?: string;
    resolution?: string;
    note?: string;
    platform_id?: string;
  };
  const organizationId = String(body.organization_id ?? '').trim();
  const actionId = String(body.action_id ?? '').trim();
  if (!organizationId || !actionId) {
    return res.status(400).json({ error: 'MISSING_ORGANIZATION_OR_ACTION_ID' });
  }

  const guard = await requireCapability(req, res, {
    capability: PUBLISH_RECOVERY_MANAGE,
    reason: `operator resolves outcome-unknown community action ${actionId}`,
    resourceId: actionId,
  });
  if (guard.ok !== true) return;
  // A WRITE across tenants: the capability alone is not platform authority.
  if (!(await enforcePlatformWriteAuthority(req, res, guard.principal, PUBLISH_RECOVERY_MANAGE, 'community_ai.resolve_outcome'))) return;
  // Workstream D review: the decision must name its operator. A principal without a user id is refused - never
  // attributed to the system user (the strict audit row and the record would otherwise name no human).
  const actorUserId = typeof guard.principal.userId === 'string' ? guard.principal.userId.trim() : '';
  if (!actorUserId) return res.status(403).json({ error: 'OPERATOR_UNRESOLVED' });

  const note = String(body.note ?? '').trim().slice(0, 500);
  let auditWritten = false;
  const auditNotApplied = async (reason: string) => {
    if (!auditWritten) return;
    const r = await insertAuditLogStrict({
      actorUserId, action: 'SUPER_ADMIN_COMMUNITY_AI_OUTCOME_RESOLVE_NOT_APPLIED', targetUserId: null, companyId: organizationId,
      metadata: { capability: PUBLISH_RECOVERY_MANAGE, action_id: actionId, reason },
    });
    if (!r.ok) logger.error('super_admin_community_ai_resolve_not_applied_audit_failed', { actionId, reason, error: r.error });
  };

  let result;
  try {
    result = await resolveOutcomeUnknownAction({
      organizationId,
      actionId,
      leaseId: body.lease_id ?? null,
      resolution: String(body.resolution ?? ''),
      note: String(body.note ?? ''),
      platformId: body.platform_id ?? null,
      actorUserId,
      beforeWrite: async (ctx) => {
        const audit = await insertAuditLogStrict({
          actorUserId,
          action: 'SUPER_ADMIN_COMMUNITY_AI_OUTCOME_RESOLVE',
          targetUserId: null,
          companyId: organizationId,
          metadata: {
            capability: PUBLISH_RECOVERY_MANAGE,
            action_id: actionId,
            resolution: ctx.resolution,
            new_status: ctx.status,
            previous_status: ctx.previous.status ?? null,
            previous_skip_reason: ctx.previous.skip_reason ?? null,
            previous_lease_id: ctx.previous.lease_id ?? null,
            previous_lease_holder: ctx.previous.lease_holder ?? null,
            platform_id: ctx.platformId,
            note,
            written: 'before_row_update',
          },
        });
        if (!audit.ok) logger.error('super_admin_community_ai_resolve_audit_failed', { actionId, error: audit.error });
        auditWritten = audit.ok;
        return audit.ok;
      },
    });
  } catch (err) {
    logger.error('super_admin_community_ai_resolve_failed', { actionId, message: (err as Error).message });
    await auditNotApplied('write_error');
    return res.status(500).json({ error: 'RESOLVE_FAILED' });
  }

  switch (result.status) {
    case 'invalid':
      return res.status(400).json({ error: 'INVALID_RESOLUTION', details: result.reason });
    case 'not_found':
      return res.status(404).json({ error: 'ACTION_NOT_FOUND' });
    case 'not_unknown':
      return res.status(409).json({ error: 'OUTCOME_NOT_UNKNOWN', send_certainty: result.send_certainty });
    case 'changed':
      await auditNotApplied('changed');
      return res.status(409).json({ error: 'ACTION_CHANGED_OR_LEASE_MISMATCH' });
    case 'too_early':
      return res.status(409).json({ error: 'NOT_SENT_TOO_EARLY_FOR_EXTENSION_CLAIM', not_before: result.not_before });
    case 'audit_failed':
      // Fail closed: nothing was written.
      return res.status(503).json({ error: 'AUDIT_UNAVAILABLE', resolved: false });
    default:
      break;
  }

  return res.status(200).json({ ...result, audit_recorded: true });
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/super-admin/community-ai/resolve-outcome' });
