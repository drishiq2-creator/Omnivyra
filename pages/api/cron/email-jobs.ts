import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
/**
 * GET|POST /api/cron/email-jobs
 *
 * Phase 2.A.1 — async email delivery worker.
 *
 * Cron-triggered: scheduled every 10 minutes (the email-jobs entry in vercel.json),
 * so a queued email (e.g. a Super Admin invite) normally gets its first
 * delivery attempt within ~10 minutes (up to BATCH_SIZE jobs per tick). This
 * route is the ONLY drain of email_jobs. Each invocation:
 *   1. Authenticates the caller via CRON_SECRET bearer (same pattern as
 *      pages/api/cron/process-scheduled-posts.ts).
 *   2. Claims up to BATCH_SIZE jobs atomically via claim_email_jobs RPC
 *      (5-min visibility timeout, FOR UPDATE SKIP LOCKED, retry_count <
 *      max_retries, dead_lettered_at IS NULL).
 *   3. For each claimed job:
 *      a. Writes 'claimed' event (and 'retried' if retry_count > 0).
 *      b. Writes 'sending' event.
 *      c. Decrypts sensitive fields, builds Edge Function envelope.
 *      d. Invokes send-transactional-email Edge Function.
 *      e. On success → finalize_email_job(status='sent').
 *         On failure with retries remaining → finalize_email_job(status='failed',
 *           next_attempt_at = exponential backoff).
 *         On failure with no retries remaining → finalize_email_job(status='dead').
 *   4. Returns a summary { claimed, sent, failed, dead_lettered, decode_failed }.
 *
 * IMPORTANT — security:
 *   - Plaintext temporary passwords ONLY exist in worker memory for the
 *     duration of the Edge Function invoke. They are never logged.
 *   - Decryption errors are logged with the field name, not the value.
 *   - Job claim is bounded (BATCH_SIZE = 20) so a runaway loop cannot
 *     blast all queued mail in a single tick.
 *   - If decryption fails, the job is dead-lettered immediately (no
 *     point in retrying — the key or payload is broken).
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { randomBytes } from 'crypto';

import { supabase } from '../../../backend/db/supabaseClient';
import { logger } from '../../../backend/services/logger';
import {
  buildSendEnvelopeFromClaim,
  computeNextAttemptAt,
  TPIG_AGREEMENT_NOTICE_TEMPLATE,
} from '../../../backend/services/emailJobsService';
import { tpigRecipientDecision } from '../../../backend/services/tpig/emailRecipientAllowlist';
import { bearerTokenMatches } from '../../../backend/security/constantTimeEqual';

const BATCH_SIZE = 20;

interface ClaimedJob {
  id: string;
  job_type: string;
  template_key: string | null;
  payload: Record<string, unknown> | null;
  payload_encrypted: boolean;
  recipient_email: string;
  subject: string | null;
  html: string | null;
  retry_count: number;
  max_retries: number;
  invitation_id: string | null;
  correlation_id: string | null;
  idempotency_key: string | null;
  payload_hash: string | null;
  request_id: string | null;
}

function workerId(): string {
  return `cron-${process.env.VERCEL_REGION ?? 'local'}-${randomBytes(4).toString('hex')}`;
}

/**
 * Fire-and-forget event helpers — never block the worker loop.
 */
async function emitEvent(jobId: string, eventType: string, failureReason: string | null = null, metadata: Record<string, unknown> | null = null): Promise<void> {
  const { error } = await supabase.rpc('record_email_event', {
    p_job_id: jobId,
    p_event_type: eventType,
    p_metadata: metadata,
    p_failure_reason: failureReason,
  });
  if (error) {
    logger.warn('email_jobs_worker_event_emit_failed', {
      jobId,
      eventType,
      message: error.message,
    });
  }
}

async function finalize(
  jobId: string,
  status: 'sent' | 'failed' | 'dead',
  opts: {
    error?: string | null;
    providerMessageId?: string | null;
    nextAttemptAt?: Date | null;
  } = {},
): Promise<boolean> {
  const { error } = await supabase.rpc('finalize_email_job', {
    p_job_id: jobId,
    p_status: status,
    p_error: opts.error ?? null,
    p_provider_message_id: opts.providerMessageId ?? null,
    p_next_attempt_at: opts.nextAttemptAt ? opts.nextAttemptAt.toISOString() : null,
  });
  if (error) {
    logger.error('email_jobs_worker_finalize_failed', {
      jobId,
      status,
      message: error.message,
    });
    return false;
  }
  return true;
}

/**
 * An invitation email is only worth sending while its invitation is still
 * pending. A re-invite revokes the earlier invitation; its queued email would
 * otherwise still go out carrying a link that no longer works.
 *
 *   'inactive' — the row was read and is revoked or accepted: skip the send.
 *   'unknown'  — the read failed: do not send now, retry later.
 *   'send'     — pending, or no row returned (unchanged behaviour; a missing
 *                row is not proof of revocation).
 */
async function invitationSendDecision(invitationId: string): Promise<'send' | 'inactive' | 'unknown'> {
  const { data, error } = await supabase
    .from('invitations')
    .select('id, accepted_at, revoked_at')
    .eq('id', invitationId)
    .maybeSingle();
  if (error) return 'unknown';
  const row = data as { accepted_at: string | null; revoked_at: string | null } | null;
  if (row && (row.revoked_at !== null || row.accepted_at !== null)) return 'inactive';
  return 'send';
}

/**
 * What the inline caller needs to know beyond the outcome (#513 G B-1): whether the provider call was attempted, and
 * whether any outcome could not be recorded. The cron passes nothing and is unaffected.
 */
type ProcessProbe = { invoked: boolean; finalizeFailed: boolean; notPending: boolean };

async function processOne(
  job: ClaimedJob,
  probe?: ProcessProbe,
): Promise<'sent' | 'failed' | 'dead' | 'decode_failed' | 'skipped'> {
  const record: typeof finalize = async (...args) => {
    const ok = await finalize(...args);
    if (!ok && probe) probe.finalizeFailed = true;
    return ok;
  };
  await emitEvent(job.id, 'claimed', null, { worker_retry_count: job.retry_count });
  if (job.retry_count > 0) {
    await emitEvent(job.id, 'retried', null, { attempt: job.retry_count + 1 });
  }

  if (job.template_key === 'team_invite_magic_link' && job.invitation_id) {
    const decision = await invitationSendDecision(job.invitation_id);
    if (decision === 'inactive') {
      if (probe) probe.notPending = true; // #513 G B-NB2: accepted or replaced, not a failed send
      await record(job.id, 'dead', { error: 'SKIPPED:INVITATION_NOT_PENDING' });
      return 'skipped';
    }
    if (decision === 'unknown') {
      const message = 'INVITATION_STATE_READ_FAILED';
      if (job.retry_count + 1 < job.max_retries) {
        await record(job.id, 'failed', { error: message, nextAttemptAt: computeNextAttemptAt(job.retry_count) });
        return 'failed';
      }
      await record(job.id, 'dead', { error: message });
      return 'dead';
    }
  }

  // TPIG Phase B: the test-recipient allowlist is enforced AGAIN here, immediately before any send, for the TPIG
  // notice type ONLY (invites are untouched). Outside VERCEL_ENV=production only allowlisted addresses are
  // deliverable; a blocked job is dead-lettered with a visible SKIPPED reason and never reaches the Edge Function.
  if (job.job_type === TPIG_AGREEMENT_NOTICE_TEMPLATE || job.template_key === TPIG_AGREEMENT_NOTICE_TEMPLATE) {
    const decision = tpigRecipientDecision(job.recipient_email);
    if (decision.deliverable !== true) {
      await record(job.id, 'dead', { error: `SKIPPED:${decision.reason}` });
      return 'skipped';
    }
  }

  // Backwards-compat: legacy rows pre-rendered subject+html and lack a template_key.
  // For those, send the literal subject+html via SES with a degraded code path.
  // Phase 2.A.1 rows always have template_key — both paths are supported below.
  let body: Record<string, unknown> | null = null;
  if (job.template_key) {
    const envelope = buildSendEnvelopeFromClaim({
      template_key: job.template_key,
      payload: job.payload,
      payload_encrypted: job.payload_encrypted,
      recipient_email: job.recipient_email,
    });
    if (envelope.ok !== true) {
      logger.error('email_jobs_worker_envelope_failed', {
        jobId: job.id,
        template: job.template_key,
        error: envelope.error,
      });
      await record(job.id, 'dead', { error: `ENVELOPE_FAILED:${envelope.error}` });
      return 'decode_failed';
    }
    body = envelope.body;
  } else if (job.subject && job.html) {
    // Legacy pre-rendered row. Existing callers used company_referral and
    // inbound_signup_notice via direct Edge Function — but a few code paths
    // may have written subject+html only. We have no clean way to send via
    // the typed Edge Function without a template type, so we dead-letter
    // and log loudly. This codepath is NOT used by Phase 2.A.1 enqueues.
    logger.warn('email_jobs_worker_legacy_row_dead_lettered', { jobId: job.id });
    await record(job.id, 'dead', { error: 'LEGACY_PRE_RENDERED_ROW_UNSUPPORTED' });
    return 'decode_failed';
  } else {
    await record(job.id, 'dead', { error: 'MISSING_TEMPLATE_AND_PRE_RENDERED' });
    return 'decode_failed';
  }

  await emitEvent(job.id, 'sending');

  try {
    // From here on the request may reach the provider: a failure is no longer proof that nothing was sent.
    if (probe) probe.invoked = true;
    const { data, error } = await supabase.functions.invoke('send-transactional-email', {
      body,
    });
    if (error) {
      throw new Error(error.message || 'EDGE_FUNCTION_ERROR');
    }
    // The function responds `{ ok, messageId }`, with `messageId: null` when SES
    // returned none — so only a real string is recorded, never the text "null".
    const rawMessageId = data && typeof data === 'object'
      ? (data as Record<string, unknown>).messageId
      : undefined;
    const providerMessageId = typeof rawMessageId === 'string' ? rawMessageId : null;
    await record(job.id, 'sent', { providerMessageId });
    return 'sent';
  } catch (err: any) {
    const message = err?.message ?? String(err);
    const willRetry = job.retry_count + 1 < job.max_retries;
    if (willRetry) {
      const next = computeNextAttemptAt(job.retry_count);
      await record(job.id, 'failed', { error: message, nextAttemptAt: next });
      return 'failed';
    }
    await record(job.id, 'dead', { error: message });
    return 'dead';
  }
}

const CLAIM_COLUMNS =
  'id, job_type, template_key, payload, payload_encrypted, recipient_email, subject, html, retry_count, max_retries, invitation_id, correlation_id, idempotency_key, payload_hash, request_id';

/**
 * What the inline send can truthfully tell the person who just sent an invitation (#513 G B-1):
 *   'sent'         - the provider accepted it.
 *   'not_sent'     - dead-lettered BEFORE any provider call (unbuildable job): it will never go out by itself. Sending
 *                    again is a deliberate user action (Reinvite).
 *   'no_longer_pending' - its invitation was accepted or replaced before the email left (#513 G B-NB2): dead-lettered
 *                    before any provider call, and NOT a failed send, so Reinvite is not suggested.
 *   'retry_queued' - failed BEFORE any provider call AND the retry was recorded: the cron will send it.
 *   'unconfirmed'  - anything this request cannot vouch for: the provider was called and answered an error or never
 *                    answered (a lost response: it may have been delivered, and the cron may retry it), an outcome
 *                    could not be recorded, the job was not claimed here (the cron holds it, or it is not pending), or
 *                    the claim itself failed. Never promised, never "try again".
 */
export type InlineDispatchOutcome = 'sent' | 'not_sent' | 'no_longer_pending' | 'retry_queued' | 'unconfirmed';

/**
 * Attempt ONE just-enqueued job now, inside the request that queued it, so an
 * invitation email leaves in seconds instead of waiting for the next cron tick
 * (up to 10 minutes). Never throws.
 *
 * The claim is a compare-and-set on the row (pending, unlocked, not dead) -
 * the same state claim_email_jobs requires - so the cron and this path can
 * never both hold the job, and a FAILED row (the cron's backoff) is never taken
 * here. A claimed job is processed by the SAME processOne the cron uses.
 */
export async function dispatchEmailJobNow(jobId: string): Promise<InlineDispatchOutcome> {
  const probe: ProcessProbe = { invoked: false, finalizeFailed: false, notPending: false };
  try {
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('email_jobs')
      .update({ status: 'processing', locked_at: now, locked_by: `inline-${randomBytes(4).toString('hex')}`, updated_at: now })
      .eq('id', jobId)
      .eq('status', 'pending')
      .is('locked_at', null)
      .is('dead_lettered_at', null)
      .select(CLAIM_COLUMNS)
      .maybeSingle();
    if (error) {
      // The claim may have applied with its answer lost: the row's state is unknown here.
      logger.warn('email_jobs_inline_claim_failed', { jobId, message: error.message });
      return 'unconfirmed';
    }
    if (!data) return 'unconfirmed';
    const result = await processOne(data as unknown as ClaimedJob, probe);
    if (result === 'sent') return 'sent';
    if (probe.invoked || probe.finalizeFailed) return 'unconfirmed';
    if (result === 'failed') return 'retry_queued';
    if (probe.notPending) return 'no_longer_pending';
    return 'not_sent'; // dead / decode_failed / skipped, all before any provider call, all recorded
  } catch (err: any) {
    logger.warn('email_jobs_inline_dispatch_failed', { jobId, invoked: probe.invoked, message: err?.message ?? String(err) });
    return 'unconfirmed';
  }
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Cron auth — same pattern as other cron endpoints. Fail closed on missing
  // secret so a misconfigured deploy cannot leak an unauthenticated worker.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    logger.warn('email_jobs_worker_cron_secret_missing');
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!bearerTokenMatches(req.headers['authorization'], cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const id = workerId();
  const summary = {
    worker_id: id,
    claimed: 0,
    sent: 0,
    failed: 0,
    dead_lettered: 0,
    decode_failed: 0,
    skipped: 0,
  };

  try {
    const { data: claimed, error: claimErr } = await supabase.rpc('claim_email_jobs', {
      p_worker_id: id,
      p_limit: BATCH_SIZE,
    });
    if (claimErr) {
      logger.error('email_jobs_worker_claim_failed', { workerId: id, message: claimErr.message });
      return res.status(500).json({ error: 'CLAIM_FAILED', details: claimErr.message });
    }

    const jobs: ClaimedJob[] = Array.isArray(claimed) ? (claimed as ClaimedJob[]) : [];
    summary.claimed = jobs.length;

    for (const job of jobs) {
      const result = await processOne(job);
      if (result === 'sent') summary.sent += 1;
      else if (result === 'failed') summary.failed += 1;
      else if (result === 'dead') summary.dead_lettered += 1;
      else if (result === 'skipped') summary.skipped += 1;
      else summary.decode_failed += 1;
    }

    return res.status(200).json(summary);
  } catch (err: any) {
    logger.error('email_jobs_worker_unhandled_exception', {
      workerId: id,
      message: err?.message ?? String(err),
    });
    return res.status(500).json({
      error: 'WORKER_FAILED',
      details: err?.message ?? String(err),
      summary,
    });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/cron/email-jobs' });
