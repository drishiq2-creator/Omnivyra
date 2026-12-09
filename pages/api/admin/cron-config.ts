import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';

/**
 * GET  /api/admin/cron-config  — read current cron overrides
 * POST /api/admin/cron-config  — save new overrides
 *
 * Auth: super_admin_session cookie
 *
 * POST body:
 * {
 *   jobs: {
 *     "engagementPolling":   { enabled: true,  intervalMultiplier: 2 },
 *     "signalClustering":    { enabled: true,  intervalMultiplier: 1 },
 *     "narrativeEngine":     { enabled: false, intervalMultiplier: 1 },
 *   }
 * }
 *
 * Job keys match the cron.ts snapshot keys (camelCase):
 *   opportunitySlots, governanceAudit, autoOptimization, engagementPolling,
 *   intelligencePolling, signalClustering, signalIntelligence, strategicTheme,
 *   campaignOpportunity, contentOpportunity, narrativeEngine, communityPost,
 *   threadEngine, engagementCapture, feedbackIntelligence, companyTrendRelevance,
 *   performanceIngestion, performanceAggregation, campaignHealthEvaluation,
 *   dailyIntelligence, intelligenceEventCleanup, engagementDigest,
 *   engagementSignalScheduler, engagementSignalArchive, engagementOpportunityScanner,
 *   socialAccountTokenRefresh, leadThreadQueueCleanup, confidenceCalibration,
 *   csvMappingFirstAnswerPurge
 *
 * Safe ranges:
 *   enabled:            boolean
 *   intervalMultiplier: 0.1–20  (1=normal, 2=half-freq, 0.5=double-freq)
 *
 * Changes apply at the next cron cycle (within 15 minutes).
 * No restart required — cron.ts reads config from Redis on each cycle.
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import {
  getCronAdminConfig,
  saveCronAdminConfig,
  validateCronConfig,
  type CronAdminConfig,
} from '../../../backend/services/adminRuntimeConfig';
import { requireAdminRateLimit } from '../../../backend/services/requestAccessService';
import { recordAdminAudit } from '../../../backend/services/adminAuditService';
import { withIdempotency } from '../../../backend/middleware/withIdempotency';
import { requireCapability } from '../../../backend/security/requireCapability';
import { mayAttemptCapability } from '../../../backend/security/preAuthorization';
import { CRON_CONFIG_MANAGE } from '../../../shared/contracts/security';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!(await requireAdminRateLimit(req, res, 'rl:admin:cron-config', 20, 60))) return;
  const guard = await requireCapability(req, res, {
    capability: CRON_CONFIG_MANAGE,
    reason: 'cron config admin',
    // Closure-014 (C): the GET is a read (polled every 60s by the Redis panel) —
    // only the write requires the registered passkey step-up.
    requireStepUp: req.method !== 'GET',
  });
  if (guard.ok !== true) return;
  const admin = { id: guard.principal.userId };

  if (req.method === 'GET') {
    const cfg = await getCronAdminConfig();
    return res.status(200).json(cfg);
  }

  if (req.method === 'POST') {
    const body = req.body as unknown;
    const { valid, error, config } = validateCronConfig(body);
    if (!valid || !config) return res.status(400).json({ error });

    const updated: CronAdminConfig = {
      ...config,
      v:         1,
      updatedAt: new Date().toISOString(),
      updatedBy: admin.id,
    };

    await saveCronAdminConfig(updated);
    await recordAdminAudit({
      actorUserId: admin.id,
      action: 'ADMIN_CRON_CONFIG_UPDATE',
      targetType: 'cron_config',
      metadata: { config: updated },
      idempotencyKey: String(req.headers['idempotency-key'] ?? ''),
    });
    return res.status(200).json({ ok: true, config: updated });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

export default __createApiRoute(withIdempotency(handler, { scope: 'admin-cron-config', methods: ['POST'], authorize: mayAttemptCapability(CRON_CONFIG_MANAGE) }), { route: '/api/admin/cron-config' });
