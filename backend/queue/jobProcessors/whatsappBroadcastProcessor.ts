/**
 * WhatsApp Broadcast Job Processor
 *
 * Handles `wa-broadcast-batch` jobs from the `whatsapp-broadcast` queue.
 * Each job contains a broadcast_id + array of recipient_ids to send to.
 * Delegates to processBatch() in whatsappBroadcastService.
 */

import type { Job } from 'bullmq';
import { processBatch, validHeldChain } from '../../services/whatsappBroadcastService';

export interface WaBroadcastBatchJob {
  broadcast_id:  string;
  recipient_ids: string[];
  /** G-S BLOCKING 2: set on a delayed governance re-check job (1..GOVERNANCE_HELD_MAX_RECHECKS). */
  held_recheck?: number;
  /** G-S 2 (fix4): the re-check chain (the enqueue run that started it); keys the held-alert dedupe. */
  held_chain?: string;
}

export async function processWhatsAppBroadcastJob(job: Job<WaBroadcastBatchJob>): Promise<void> {
  const { broadcast_id, recipient_ids } = job.data;

  if (!broadcast_id || !Array.isArray(recipient_ids) || recipient_ids.length === 0) {
    throw new Error(`[wa-broadcast-processor] Invalid job data: ${JSON.stringify(job.data)}`);
  }

  console.info('[wa-broadcast-processor][start]', {
    jobId:         job.id,
    broadcast_id,
    recipient_count: recipient_ids.length,
  });

  const heldRecheck = Number.isInteger(job.data.held_recheck) && (job.data.held_recheck as number) > 0
    ? (job.data.held_recheck as number)
    : 0;
  await processBatch(broadcast_id, recipient_ids, { heldRecheck, heldChain: validHeldChain(job.data.held_chain) });

  console.info('[wa-broadcast-processor][done]', {
    jobId:         job.id,
    broadcast_id,
    recipient_count: recipient_ids.length,
  });
}
