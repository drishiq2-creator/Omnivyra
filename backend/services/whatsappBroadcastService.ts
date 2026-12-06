import { enqueueOrThrow } from '../middleware/queueBackpressure';
import { ownedDbTable } from '../db/writeOwner';
import { integrationUseDecision } from './tpig/integrationGate';
/**
 * WhatsApp Broadcast Service
 *
 * Manages 1-to-many WhatsApp message sends:
 *  - Create broadcast + expand recipients
 *  - Enqueue chunked jobs per tier limits
 *  - Track per-recipient delivery
 *  - Retry failed recipients
 *
 * Incorporates:
 *  - Refinement 4: ON CONFLICT DO NOTHING on recipient insert
 *  - Improvement 4: tier-aware batch chunking
 *  - Improvement 5 / Refinement 7: template safety check before enqueue
 */

import crypto from 'crypto';
import { supabase } from '../db/supabaseClient';

import { getActiveTemplate } from './whatsappTemplateService';
import { checkAndConsume, getBroadcastChunkStrategy } from './whatsappRateLimiter';
import { getValidAccessToken } from '../auth/metaAuthService';
import { requireEncryptionKey } from '../auth/credentialEncryption';
import { assertWhatsAppEnabled } from './whatsappAvailability';

// W0-C — the canonical contact-governance evaluator. `mayContact` is pure; the
// tenant-scoped read is the only I/O this adds, and it happens once per batch.
import { mayContact } from './prospectIdentity/contactGovernance';
import { resolveRecipientOwner } from './prospectIdentity/recipientOwner';
import {
  loadTenantGovernanceRecords,
  normalizeGovernanceTarget,
} from './prospectIdentity/contactGovernanceRepository';
// G review item 1: the LEGACY store too (suppression_entries: __global__ rows, rows older than the dual write).
import { loadLegacyPhoneSuppressions, legacyPhoneRefusal } from './execution/suppressionService';
import { recordGovernanceFailClosed } from './prospectIdentity/telemetry';
import { logger } from './logger';
import { sendAlert, AlertSeverity, AlertType } from '../../lib/observability/alerts';

/**
 * OWNER DECISION 2026-12-06 - a LEGACY suppression read failure means "RETRY LATER", not a terminal refusal.
 *
 *   - HELD recipient: stays status 'pending' (non-terminal; the next run of the job selects it again and re-evaluates
 *     it against BOTH stores, so a canonical opt-out recorded meanwhile wins). It is marked
 *     error_message 'governance_held: legacy suppression unreadable (<code>)' and next_retry_at, with a CAS on
 *     status = 'pending' so a row another worker already moved is never touched.
 *   - BROADCAST: status set to WHATSAPP_GOVERNANCE_HELD_STATUS ('governance_held'), an ERROR log
 *     'whatsapp_broadcast_governance_held' and a CRITICAL alert, and the governance fail-closed counter
 *     (prospectIdentity telemetry, stage 'legacy_read') is incremented once per held run.
 *   - RETRY + CAP: the batch then THROWS WhatsAppGovernanceHeldError, so BullMQ retries the job with its own bound:
 *     attempts 3 (enqueueBroadcast; exponential backoff from 5 s) or 2 (retryFailed; from 10 s). After the last
 *     attempt nothing retries on its own: the recipients stay 'pending' + held marker and the broadcast stays
 *     'governance_held' until an operator re-enqueues it (enqueueBroadcast picks up every 'pending' recipient).
 *     A later run that reads the legacy store successfully returns the broadcast to 'running'.
 */
export const WHATSAPP_GOVERNANCE_HELD_STATUS = 'governance_held';
export const GOVERNANCE_HELD_PREFIX = 'governance_held:';
const GOVERNANCE_HELD_RETRY_MS = 15 * 60 * 1000;
export class WhatsAppGovernanceHeldError extends Error {
  readonly code = 'WHATSAPP_GOVERNANCE_HELD';
  readonly retryable = true;
  constructor(readonly broadcastId: string, readonly held: number, readonly cause_: string) {
    super(`WhatsApp broadcast ${broadcastId}: ${held} recipient(s) held - legacy suppression unreadable (${cause_}); retry later`);
  }
}

const META_GRAPH = 'https://graph.facebook.com/v22.0';

const PHONE_SALT = process.env.PHONE_HASH_SALT ?? '';

const RECIPIENT_ID_PAGE = 1000;

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ContactInput {
  phone_e164:   string;   // E.164 format, e.g. "+15551234567"
  contact_name?: string;
}

export interface CreateBroadcastInput {
  company_id:        string;
  social_account_id: string;
  name:              string;
  message_type:      'template' | 'text' | 'image';
  template_name?:    string;
  template_params?:  Record<string, unknown>;
  body?:             string;
  media_id?:         string;
  media_caption?:    string;
  scheduled_for?:    string;
  created_by?:       string;
}

export interface RecipientDeliveryUpdate {
  wa_message_id: string;
  status:        'sent' | 'delivered' | 'read' | 'failed';
  error_code?:   number;
  error_message?: string;
}

// ── Phone privacy helpers ─────────────────────────────────────────────────────

function hashPhone(e164: string): string {
  if (!PHONE_SALT) throw new Error('PHONE_HASH_SALT env var not set');
  return crypto.createHmac('sha256', PHONE_SALT).update(e164.replace(/\s/g, '')).digest('hex');
}

function encryptPhone(e164: string): string {
  // Reuse AES-256-GCM from tokenStore encryption pattern.
  // SEC91-B12: the shared strict key parser — a missing/malformed ENCRYPTION_KEY fails with
  // a clear error instead of `ENCRYPTION_KEY ?? ''` silently producing a short key buffer.
  const key = requireEncryptionKey();
  const iv   = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let enc = cipher.update(e164, 'utf8', 'hex') + cipher.final('hex');
  const tag = cipher.getAuthTag();
  return iv.toString('hex') + ':' + tag.toString('hex') + ':' + enc;
}

export function decryptPhone(encrypted: string): string {
  const key = requireEncryptionKey();
  const [ivHex, tagHex, enc] = encrypted.split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return decipher.update(enc, 'hex', 'utf8') + decipher.final('utf8');
}

// ── Sender-account ownership ──────────────────────────────────────────────────

/**
 * A broadcast is sent with the Meta token and phone number of
 * `social_account_id`. That id arrives in the request body, so it must belong to
 * the broadcast's company; otherwise an admin of company A could send through
 * company B's WhatsApp number and token.
 *
 * Refusal reasons: `not_found` covers both "no such account" and "another
 * company's account" (the caller must not learn which); `unreadable` is a failed
 * lookup and also refuses (fail closed).
 */
export type SenderAccountRefusal = 'not_found' | 'unreadable';

export class WhatsAppSenderAccountError extends Error {
  constructor(public readonly reason: SenderAccountRefusal) {
    super(reason === 'unreadable'
      ? 'WhatsApp sender account could not be verified'
      : 'WhatsApp sender account not found');
    this.name = 'WhatsAppSenderAccountError';
  }
}

export async function loadOwnedSenderAccount(
  companyId: unknown,
  socialAccountId: unknown,
): Promise<
  | { ok: true; account: { id: string; company_id: string; phone_number_id: string | null } }
  | { ok: false; reason: SenderAccountRefusal }
> {
  if (typeof companyId !== 'string' || !companyId || typeof socialAccountId !== 'string' || !socialAccountId) {
    return { ok: false, reason: 'not_found' };
  }
  let res: { data?: any; error?: unknown };
  try {
    res = await ownedDbTable('social_accounts')
      .select('id, company_id, phone_number_id')
      .eq('id', socialAccountId)
      .eq('company_id', companyId)
      .maybeSingle();
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (res.error) return { ok: false, reason: 'unreadable' };
  // The predicate already scopes by company; the comparison is defence in depth.
  if (!res.data || res.data.company_id !== companyId) return { ok: false, reason: 'not_found' };
  return { ok: true, account: res.data };
}

/**
 * HTTP mapping for routes, matching `pages/api/social/comments.ts`: an unknown
 * and a foreign account both get 404, a failed lookup 503. Null for any other error.
 */
export function senderAccountRefusalResponse(err: unknown): { status: 404 | 503; error: string } | null {
  if (!(err instanceof WhatsAppSenderAccountError)) return null;
  return err.reason === 'unreadable'
    ? { status: 503, error: 'Social account lookup failed. Please try again.' }
    : { status: 404, error: 'Social account not found' };
}

async function assertOwnedSenderAccount(companyId: unknown, socialAccountId: unknown) {
  const check = await loadOwnedSenderAccount(companyId, socialAccountId);
  if (check.ok === false) throw new WhatsAppSenderAccountError(check.reason);
  return check.account;
}

// ── Create broadcast ──────────────────────────────────────────────────────────

export async function createBroadcast(input: CreateBroadcastInput): Promise<string> {
  await assertOwnedSenderAccount(input.company_id, input.social_account_id);

  const { data, error } = await ownedDbTable('whatsapp_broadcasts')
    .insert({
      ...input,
      status:     'draft',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .select('id')
    .single();

  if (error || !data) throw new Error(`Failed to create broadcast: ${error?.message}`);
  return data.id;
}

// ── Expand recipients ─────────────────────────────────────────────────────────

/**
 * Bulk insert contacts as broadcast recipients.
 * Refinement 4: ON CONFLICT DO NOTHING — safe for re-runs and retries.
 * Constraint: UNIQUE (broadcast_id, hashed_phone)
 */
export async function expandRecipients(
  broadcastId: string,
  contacts:    ContactInput[],
): Promise<{ inserted: number; skipped: number }> {
  const rows = contacts.map((c) => ({
    broadcast_id:    broadcastId,
    hashed_phone:    hashPhone(c.phone_e164),
    encrypted_phone: encryptPhone(c.phone_e164),
    contact_name:    c.contact_name ?? null,
    status:          'pending',
    retry_count:     0,
    created_at:      new Date().toISOString(),
  }));

  // Batch insert in chunks of 500 to avoid Supabase payload limits
  let inserted = 0;
  let skipped  = 0;
  const CHUNK  = 500;

  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const { data, error } = await ownedDbTable('whatsapp_broadcast_recipients')
      .upsert(chunk, { onConflict: 'broadcast_id,hashed_phone', ignoreDuplicates: true })
      .select('id');

    if (error) throw new Error(`expandRecipients batch ${i} failed: ${error.message}`);
    inserted += data?.length ?? 0;
    skipped  += chunk.length - (data?.length ?? 0);
  }

  // Update total_recipients count on broadcast
  await ownedDbTable('whatsapp_broadcasts')
    .update({ total_recipients: inserted, updated_at: new Date().toISOString() })
    .eq('id', broadcastId);

  return { inserted, skipped };
}

// ── Enqueue broadcast ─────────────────────────────────────────────────────────

/**
 * Validate template, check rate limits, chunk recipients, enqueue jobs.
 * Improvement 5 / Refinement 7: template check happens here — before any job creation.
 */
export async function enqueueBroadcast(
  broadcastId: string,
  plan:        string,
): Promise<void> {
  assertWhatsAppEnabled();   // launch gate (b3, 11-18), under the routes: nothing is queued while disabled
  const { data: broadcast, error } = await ownedDbTable('whatsapp_broadcasts')
    .select('*')
    .eq('id', broadcastId)
    .single();

  if (error || !broadcast) throw new Error(`Broadcast not found: ${broadcastId}`);

  // A draft created before the ownership check existed may name another
  // company's account; refuse before its rate limit or queue is touched.
  await assertOwnedSenderAccount(broadcast.company_id, broadcast.social_account_id);

  // Improvement 5 + Refinement 7: validate template before touching queue
  if (broadcast.message_type === 'template') {
    if (!broadcast.template_name) {
      throw new Error('template_name is required for template broadcasts');
    }
    // Throws if template is missing, not approved, or not active
    await getActiveTemplate(broadcast.company_id, broadcast.template_name);
  }

  // Count pending recipients
  const { count } = await ownedDbTable('whatsapp_broadcast_recipients')
    .select('*', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId)
    .eq('status', 'pending');

  const totalCount = count ?? 0;
  if (totalCount === 0) throw new Error('No pending recipients for broadcast');

  // Check rate limit for total recipient count
  const rateCheck = await checkAndConsume({
    social_account_id: broadcast.social_account_id,
    phone_number_id:   broadcast.social_account_id, // resolved to phone_number_id in service
    company_id:        broadcast.company_id,
    plan,
    count:             totalCount,
  });

  if (!rateCheck.allowed) {
    await ownedDbTable('whatsapp_broadcasts')
      .update({ status: 'paused', updated_at: new Date().toISOString() })
      .eq('id', broadcastId);
    throw new Error(
      `Rate limit exceeded (tier ${rateCheck.tier}). ` +
      `Remaining today: ${rateCheck.remaining}. Broadcast paused.`
    );
  }

  // Improvement 4: tier-aware chunking
  const { batch_size, delay_ms } = getBroadcastChunkStrategy(rateCheck.tier);

  // Fetch recipient IDs in pages and add to queue
  const { getContentQueue } = await import('../queue/contentGenerationQueues');
  const queue = getContentQueue('whatsapp-broadcast');

  // Every id is read BEFORE the first job is queued, and paged by key. Batch 0 has no
  // delay, so a worker moves rows out of `pending` while this runs: an offset over that
  // shrinking set skips recipients, and they are never queued.
  const pendingIds: string[] = [];
  for (;;) {
    let page = ownedDbTable('whatsapp_broadcast_recipients')
      .select('id')
      .eq('broadcast_id', broadcastId)
      .eq('status', 'pending');
    if (pendingIds.length > 0) page = page.gt('id', pendingIds[pendingIds.length - 1]);

    const { data: recipients, error: readError } = await page
      .order('id', { ascending: true })
      .limit(RECIPIENT_ID_PAGE);
    if (readError) throw new Error(`Broadcast recipients unreadable: ${readError.message}`);
    // Until an empty page: the server's row cap may be lower than the page asked for.
    if (!recipients?.length) break;
    pendingIds.push(...recipients.map((r) => r.id as string));
  }

  let batchIndex = 0;

  for (let i = 0; i < pendingIds.length; i += batch_size) {
    const recipientIds = pendingIds.slice(i, i + batch_size);

    await enqueueOrThrow(
      queue,
      'whatsapp-broadcast',
      'wa-broadcast-batch',
      { broadcast_id: broadcastId, recipient_ids: recipientIds },
      {
        jobId:    `wa-batch-${broadcastId}-${batchIndex}`,
        delay:    batchIndex * delay_ms,
        priority: 6,
        attempts: 3,
        backoff:  { type: 'exponential', delay: 5000 },
      },
    );

    batchIndex += 1;
  }

  await ownedDbTable('whatsapp_broadcasts')
    .update({ status: 'running', started_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', broadcastId);
}

// ── Process a single batch (called by queue processor) ───────────────────────

export async function processBatch(
  broadcastId:  string,
  recipientIds: string[],
): Promise<void> {
  // Launch gate (b3, 11-18) at the ONLY Meta send seam: a job queued before the flag went off sends
  // nothing; its recipients stay `pending` (the read below never runs) and the job fails loudly.
  assertWhatsAppEnabled();
  const { data: broadcast } = await ownedDbTable('whatsapp_broadcasts')
    .select('*')
    .eq('id', broadcastId)
    .single();

  if (!broadcast) throw new Error(`Broadcast not found: ${broadcastId}`);

  // Re-checked here, before the token is read, because a job may have been
  // queued (or a draft created) before the route checked ownership, and the
  // retry path reaches this function without the route. On refusal nothing is
  // sent, recipients stay `pending`, and the job fails visibly.
  const account = await assertOwnedSenderAccount(broadcast.company_id, broadcast.social_account_id);

  if (!account.phone_number_id) throw new Error('phone_number_id not set on social account');

  // TPIG (Phase B, WS-C): USE of the WhatsApp account needs a current provider agreement for the broadcast's
  // (ownership-checked) company - THE central gate, before the token is read. In 'enforce' a closed decision stops the
  // batch exactly like the ownership refusal above: nothing is sent, recipients stay `pending`, nothing is deleted,
  // and the job fails visibly with the reason. Mode 'off' (default) returns before any read.
  const tpigUse = await integrationUseDecision({ organizationId: account.company_id, providerKey: 'social:whatsapp' });
  if (tpigUse.use === false) throw new Error(`WhatsApp broadcast blocked: ${tpigUse.reason}`);

  const accessToken = await getValidAccessToken(broadcast.social_account_id);

  // ONLY `pending` recipients. A batch job is retried (attempts: 3, and 2 on the
  // retryFailed path) with the SAME recipient_ids, so without this filter a job
  // that threw after some sends re-sent every recipient already marked `sent`
  // (or `blocked_governance`). processBatch must be idempotent however it is
  // re-entered. retryFailed resets failed rows to `pending` before it enqueues,
  // so that path still reaches them.
  const { data: recipients } = await ownedDbTable('whatsapp_broadcast_recipients')
    .select('id, encrypted_phone, contact_name')
    .in('id', recipientIds)
    .eq('status', 'pending');

  if (!recipients?.length) return;

  // ── W0-C. CONTACT GOVERNANCE, before any external send ───────────────────
  // This path reaches Meta Graph without ever passing the outreach dispatch
  // gate, so the same canonical rules are applied here. `whatsapp` is already a
  // KNOWN_CHANNEL, so restrictions for it can exist and were simply not read.
  //
  // One tenant-scoped read per batch, then the PURE evaluator per recipient.
  // FAIL CLOSED: if the store cannot be read, NOTHING in this batch is sent.
  const governance = await loadTenantGovernanceRecords(broadcast.company_id, ['whatsapp']);
  // ONE batched, bounded legacy read for the whole batch (tenant + __global__, governingChannels('whatsapp'),
  // "opt-outs only" for a phone row). A failed read refuses every recipient below - never "not suppressed".
  const legacy = await loadLegacyPhoneSuppressions(broadcast.company_id, 'whatsapp');
  const governanceNow = new Date().toISOString();

  let sentCount = 0;
  let failedCount = 0;
  let heldCount = 0;

  for (const recipient of recipients) {
    const phone = decryptPhone(recipient.encrypted_phone);

    // Evaluated BEFORE the message body is built and before `fetch`, so a
    // refusal cannot reach the provider.
    //
    // DNC S1 / G6-1 - the PERSON behind the number, in THIS tenant, through the
    // shared resolver Path A uses (`resolveRecipientOwner`, identity_claims).
    // `personId: null` used to be passed unconditionally, so a restriction
    // anchored to the person only (e.g. an "unsubscribe from all" recorded
    // against the person) never matched a broadcast to that person's number.
    //   resolved            -> person AND target are evaluated;
    //   ok, no person       -> the claims table ANSWERED and nobody claims the
    //                          number: target-only, exactly as before;
    //   ok: false           -> the read failed, or two persons claim the number:
    //                          whose restriction applies is unknown, so FAIL
    //                          CLOSED - not sent, reason recorded.
    // Resolved only when the store was readable: an unreadable store already
    // refuses every recipient.
    const targetNormalized = normalizeGovernanceTarget('whatsapp', phone);
    // G-DNC A-2 - a number that does not normalise has NO anchor: the resolver
    // answers "nothing to resolve" and `mayContact` with neither a person nor a
    // target matches no record and answers ALLOWED. That is a fail-open, so it
    // is refused here, before any lookup and before `fetch`.
    if (!targetNormalized) {
      await ownedDbTable('whatsapp_broadcast_recipients')
        .update({ status: 'blocked_governance', error_code: null, error_message: 'contact_governance: recipient number not normalisable' })
        .eq('id', recipient.id);
      failedCount++;
      continue;
    }
    const owner = governance.ok
      ? await resolveRecipientOwner(broadcast.company_id, 'whatsapp', targetNormalized)
      : null;
    const verdict = governance.ok && owner?.ok === true
      ? mayContact({
        organizationId: broadcast.company_id,
        personId: owner.personId,
        targetNormalized,
        channel: 'whatsapp',
        now: governanceNow,
        records: governance.records,
      })
      : null;

    // OWNER DECISION: the canonical store ALLOWED but the legacy store could not be read -> HELD, not refused.
    // Still 'pending' (CAS: only a row that is still pending is marked), never claimed, never sent this run.
    if (verdict?.decision === 'allowed' && legacy.ok === false) {
      await ownedDbTable('whatsapp_broadcast_recipients')
        .update({
          error_code: null,
          error_message: `${GOVERNANCE_HELD_PREFIX} legacy suppression unreadable (${legacy.error})`,
          next_retry_at: new Date(Date.now() + GOVERNANCE_HELD_RETRY_MS).toISOString(),
        })
        .eq('id', recipient.id)
        .eq('status', 'pending');
      heldCount++;
      continue;
    }

    // Consulted only when the canonical store allowed: a canonical refusal already names its own cause.
    const legacyRefusal = verdict?.decision === 'allowed' ? legacyPhoneRefusal(legacy, phone) : null;

    if (!verdict || verdict.decision !== 'allowed' || legacyRefusal) {
      const reason = legacyRefusal
        ? legacyRefusal
        : verdict
        ? `${verdict.governanceType ?? verdict.decision}: ${verdict.reason}`
        : !governance.ok
          ? `governance unreadable: ${governance.error ?? 'unknown'}`
          : `recipient person unresolved: ${owner?.reason ?? 'unknown'}`;
      // `error_code` is an INTEGER column (Meta's numeric code); the governance
      // cause is text and goes in `error_message`. Writing the text code into the
      // integer column failed the whole update, leaving the recipient `pending`.
      await ownedDbTable('whatsapp_broadcast_recipients')
        .update({ status: 'blocked_governance', error_code: null, error_message: `contact_governance: ${reason}` })
        .eq('id', recipient.id);
      failedCount++;
      continue;
    }

    // NO DOUBLE SEND (CT condition 2): CLAIM the recipient with a compare-and-set pending -> 'sending' that returns
    // the rows it moved. Exactly one worker can win it; a recipient another worker is sending, or has already sent
    // (or blocked, or held and then claimed by a retry), matches zero rows here and is skipped, never re-sent. A
    // claim whose result cannot be read is treated as LOST (not sent): the row stays wherever it is.
    let claimed = false;
    try {
      const claim = await ownedDbTable('whatsapp_broadcast_recipients')
        .update({ status: 'sending', error_message: null, next_retry_at: null })
        .eq('id', recipient.id)
        .eq('status', 'pending')
        .select('id');
      claimed = !claim?.error && Array.isArray(claim?.data) && claim.data.length === 1;
    } catch {
      claimed = false;
    }
    if (!claimed) continue;

    try {
      const messageBody = buildMessageBody(broadcast, phone);

      const res = await fetch(`${META_GRAPH}/${account.phone_number_id}/messages`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify(messageBody),
      });

      const result = await res.json().catch(() => ({}));

      if (res.ok && result?.messages?.[0]?.id) {
        await ownedDbTable('whatsapp_broadcast_recipients')
          .update({ status: 'sent', wa_message_id: result.messages[0].id, sent_at: new Date().toISOString() })
          .eq('id', recipient.id);
        sentCount++;
      } else {
        const errCode    = result?.error?.code ?? res.status;
        const errMessage = result?.error?.message ?? 'Unknown error';
        // Fetch current retry_count then increment (supabase.rpc can't be used inline as a value)
        const { data: cur } = await ownedDbTable('whatsapp_broadcast_recipients')
          .select('retry_count')
          .eq('id', recipient.id)
          .single();
        await ownedDbTable('whatsapp_broadcast_recipients')
          .update({ status: 'failed', error_code: errCode, error_message: errMessage, retry_count: (cur?.retry_count ?? 0) + 1 })
          .eq('id', recipient.id);
        failedCount++;
      }
    } catch (err) {
      await ownedDbTable('whatsapp_broadcast_recipients')
        .update({ status: 'failed', error_message: err instanceof Error ? err.message : 'Exception', retry_count: 1 })
        .eq('id', recipient.id);
      failedCount++;
    }
  }

  // Increment broadcast counters
  if (sentCount > 0 || failedCount > 0) {
    await supabase.rpc('increment_broadcast_counts', {
      p_broadcast_id: broadcastId,
      p_sent:         sentCount,
      p_failed:       failedCount,
    });
  }

  if (heldCount > 0) {
    const cause = legacy.ok === false ? legacy.error : 'unknown';
    await ownedDbTable('whatsapp_broadcasts')
      .update({ status: WHATSAPP_GOVERNANCE_HELD_STATUS, updated_at: new Date().toISOString() })
      .eq('id', broadcastId);
    try { recordGovernanceFailClosed('legacy_read'); } catch { /* observation never breaks the send path */ }
    logger.error('whatsapp_broadcast_governance_held', { broadcastId, companyId: broadcast.company_id, held: heldCount, cause });
    try {
      void sendAlert(
        AlertType.CUSTOM,
        AlertSeverity.CRITICAL,
        'WhatsApp broadcast held: legacy suppression unreadable',
        `${heldCount} recipient(s) of broadcast ${broadcastId} were held (not sent) because suppression_entries could not be read; the job retries, then waits for an operator.`,
        { code: 'whatsapp_broadcast_governance_held', broadcastId, companyId: broadcast.company_id, held: heldCount, cause },
      ).catch(() => undefined);
    } catch { /* an alert never breaks the send path */ }
    // Retryable: BullMQ re-runs this job (its attempts are the cap) and the held recipients are re-evaluated.
    throw new WhatsAppGovernanceHeldError(broadcastId, heldCount, cause);
  }

  // A run that could read every store releases a broadcast an earlier run held (CAS: only from 'governance_held').
  if (broadcast.status === WHATSAPP_GOVERNANCE_HELD_STATUS) {
    await ownedDbTable('whatsapp_broadcasts')
      .update({ status: 'running', updated_at: new Date().toISOString() })
      .eq('id', broadcastId)
      .eq('status', WHATSAPP_GOVERNANCE_HELD_STATUS);
  }
}

// ── Build message body ────────────────────────────────────────────────────────

function buildMessageBody(broadcast: any, toPhone: string): Record<string, unknown> {
  const base = {
    messaging_product: 'whatsapp',
    recipient_type:    'individual',
    to:                toPhone,
  };

  if (broadcast.message_type === 'template' && broadcast.template_name) {
    return { ...base, type: 'template', template: { name: broadcast.template_name, language: { code: 'en_US' }, ...(broadcast.template_params ?? {}) } };
  }

  if (broadcast.message_type === 'image' && broadcast.media_id) {
    return { ...base, type: 'image', image: { id: broadcast.media_id, caption: broadcast.media_caption ?? '' } };
  }

  return { ...base, type: 'text', text: { body: broadcast.body ?? '' } };
}

// ── Retry failed recipients ───────────────────────────────────────────────────

export async function retryFailed(broadcastId: string): Promise<void> {
  assertWhatsAppEnabled();   // launch gate (b3, 11-18): no row is reset to `pending` while disabled
  const { data: failed } = await ownedDbTable('whatsapp_broadcast_recipients')
    .select('id')
    .eq('broadcast_id', broadcastId)
    .eq('status', 'failed')
    .lt('retry_count', 3);

  if (!failed?.length) return;

  // Reset to pending for re-enqueue
  await ownedDbTable('whatsapp_broadcast_recipients')
    .update({ status: 'pending', next_retry_at: null })
    .in('id', failed.map((r) => r.id));

  // Re-enqueue as a single batch
  const { getContentQueue } = await import('../queue/contentGenerationQueues');
  const queue = getContentQueue('whatsapp-broadcast');
  await enqueueOrThrow(queue, 'whatsapp-broadcast', 'wa-broadcast-batch', {
    broadcast_id:  broadcastId,
    recipient_ids: failed.map((r) => r.id),
  }, {
    jobId:    `wa-retry-${broadcastId}-${Date.now()}`,
    priority: 7,
    attempts: 2,
    backoff:  { type: 'exponential', delay: 10000 },
  });
}

// ── Update delivery status (called by deliveryTracker) ───────────────────────

export async function updateRecipientDelivery(update: RecipientDeliveryUpdate): Promise<void> {
  const updateData: Record<string, unknown> = {
    status:    update.status,
    status_at: new Date().toISOString(),
  };

  if (update.status === 'delivered') updateData.delivered_at = new Date().toISOString();
  if (update.status === 'read')      updateData.read_at      = new Date().toISOString();
  if (update.error_code)             updateData.error_code   = update.error_code;
  if (update.error_message)          updateData.error_message = update.error_message;

  const { data: recipient } = await ownedDbTable('whatsapp_broadcast_recipients')
    .update(updateData)
    .eq('wa_message_id', update.wa_message_id)
    .select('broadcast_id')
    .single();

  if (!recipient) return;

  // Increment broadcast aggregate counter
  if (update.status === 'delivered' || update.status === 'read') {
    const col = update.status === 'read' ? 'read_count' : 'delivered_count';
    await supabase.rpc('increment_broadcast_stat', {
      p_broadcast_id: recipient.broadcast_id,
      p_column:       col,
    });
  }
}
