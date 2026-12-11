import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { enforceCompanyAccess } from '../../../../backend/services/userContextService';
import { supabase } from '../../../../backend/db/supabaseClient';
import { jobQueue } from '../../../../backend/queue/jobQueue';
import {
  leadQueueHardenedDefaults,
  buildLeadJobIdempotencyKey,
} from '../../../../backend/queue/leadQueueHardening';
import { recordLeadQueueEnqueue } from '../../../../backend/queue/leadQueueObservability';
import { isListeningPlatformImplemented, LISTENING_CONNECTOR_NOT_IMPLEMENTED } from '../../../../backend/services/postDiscoveryConnectors';
import { safeEnqueue } from '../../../../backend/middleware/queueBackpressure';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const {
      companyId,
      platforms,
      regions,
      keywords,
      mode: modeInput,
      context_mode,
      focused_modules,
      additional_direction,
      external_api_connection_ids,
      communities,
    } = req.body || {};

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const access = await enforceCompanyAccess({
      req,
      res,
      companyId,
      requireCampaignId: false,
    });
    if (!access) return;

    const mode = modeInput === 'PREDICTIVE' ? 'PREDICTIVE' : 'REACTIVE';

    const platformList = Array.isArray(platforms)
      ? platforms.filter((p: unknown) => typeof p === 'string').map((p: string) => p.toLowerCase())
      : [];
    const regionList = Array.isArray(regions)
      ? regions.filter((r: unknown) => typeof r === 'string')
      : [];

    if (regionList.length > 15) {
      return res.status(400).json({ error: 'Maximum 15 regions allowed per execution.' });
    }

    if (platformList.length > 5) {
      return res.status(400).json({ error: 'Maximum 5 platforms allowed per execution.' });
    }

    const regionListTrimmed = regionList.slice(0, 15);

    if (platformList.length === 0) {
      return res.status(400).json({ error: 'At least one platform is required' });
    }
    if (regionListTrimmed.length === 0) {
      return res.status(400).json({ error: 'At least one region is required' });
    }
    // PL-212 NB-2 (NB-e: after the request-shape checks): refuse BEFORE any insert or queueing when a requested platform has no implemented listening
    // connector. The job would only end FAILED (LISTENING_CONNECTOR_NOT_IMPLEMENTED); no row, no queue, a typed 4xx.
    const notImplemented = platformList.filter((p: string) => !isListeningPlatformImplemented(p));
    if (notImplemented.length > 0) {
      return res.status(422).json({
        error: `Lead listening is not available for: ${notImplemented.join(', ')}.`,
        code: LISTENING_CONNECTOR_NOT_IMPLEMENTED,
        platforms: notImplemented,
      });
    }

    const keywordList = Array.isArray(keywords)
      ? keywords.filter((k: unknown) => typeof k === 'string')
      : [];

    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count: dailyCount } = await supabase
      .from('lead_jobs_v1')
      .select('*', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .gt('created_at', twentyFourHoursAgo);

    if ((dailyCount ?? 0) > 20) {
      return res.status(429).json({
        error: 'Daily listening limit reached. Try again tomorrow.',
      });
    }

    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const { data: existing } = await supabase
      .from('lead_jobs_v1')
      .select('id, status')
      .eq('company_id', companyId)
      .in('status', ['PENDING', 'RUNNING'])
      .gt('created_at', twoMinutesAgo)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existing) {
      return res.status(200).json({
        jobId: existing.id,
        status: existing.status,
        reused: true,
      });
    }

    const contextPayload =
      context_mode != null || focused_modules != null || additional_direction != null
        ? {
            context_mode: context_mode ?? 'FULL',
            focused_modules: Array.isArray(focused_modules) ? focused_modules : undefined,
            additional_direction: typeof additional_direction === 'string' ? additional_direction : undefined,
            external_api_connection_ids: Array.isArray(external_api_connection_ids)
              ? external_api_connection_ids.filter((item: unknown) => typeof item === 'string')
              : undefined,
            communities: Array.isArray(communities)
              ? communities.filter((item: unknown) => typeof item === 'string')
              : undefined,
          }
        : null;

    const { data: job, error: insertError } = await supabase
      .from('lead_jobs_v1')
      .insert({
        company_id: companyId,
        platforms: platformList,
        regions: regionListTrimmed,
        keywords: keywordList.length > 0 ? keywordList : null,
        mode,
        status: 'PENDING',
        total_found: 0,
        total_qualified: 0,
        context_payload: contextPayload,
      })
      .select('id, status')
      .single();

    if (insertError || !job) {
      return res.status(500).json({ error: 'Failed to create lead job' });
    }

    // Phase 0 — per-job hardening: retries, exponential backoff, retry-safe
    // idempotency key. Applied at the enqueue site (not as queue defaults) so
    // Market Pulse jobs on the same engine-jobs queue are unaffected.
    const enqueueStartedAt = Date.now();
    const enqueued = await safeEnqueue(
      jobQueue,
      'engine-jobs',
      'lead-job',
      { type: 'LEAD', jobId: job.id },
      {
        ...leadQueueHardenedDefaults,
        jobId: buildLeadJobIdempotencyKey({
          organizationId: companyId,
          leadJobId: job.id,
          mode,
        }),
      },
    );
    recordLeadQueueEnqueue(Date.now() - enqueueStartedAt);
    if (!enqueued) {
      // Backpressure shed the job. The lead_jobs row already exists and stays
      // PENDING, so the caller can retry; nothing is silently lost.
      return res.status(429).json({
        error: 'Queue is at capacity. Retry shortly.',
        jobId: job.id,
        status: 'PENDING',
      });
    }

    return res.status(201).json({
      jobId: job.id,
      status: 'PENDING',
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message || 'Internal server error' });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/leads/job/create' });
