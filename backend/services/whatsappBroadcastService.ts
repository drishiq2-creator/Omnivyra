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
/**
 * G-S NO on b0fbc4dae (BLOCKING 2) - the held state, made real. What changed against the note above:
 *
 *   - WHAT IS HELD: a recipient whose governance could not be READ - the legacy store (as before), the CANONICAL store
 *     (loadTenantGovernanceRecords failed; it used to be a terminal blocked_governance), or the recipient's identity
 *     claims (contact_point_read_failed). A store that ANSWERED and refused still blocks terminally. Nothing whose
 *     governance was not read is ever sent: a held recipient is not claimed, so it cannot reach fetch.
 *   - THE RE-CHECK: a held run schedules ONE delayed job (GOVERNANCE_HELD_RETRY_MS, 15 min) for exactly its held
 *     recipients, with a FRESH jobId (wa-held-<broadcast>-<n>-<unique>), so BullMQ cannot dedup it into a no-op against
 *     a kept failed job. next_retry_at on each held row is that job's due time. Up to GOVERNANCE_HELD_MAX_RECHECKS
 *     re-checks (2 h); then the job FAILS visibly with a CRITICAL alert and the recipients wait for the operator action.
 *     If the re-check cannot be scheduled, the run throws (BullMQ attempts/backoff retry the run, as before).
 *   - STATUS: the broadcast leaves 'governance_held' only when NO recipient of it is still held (a sibling batch's
 *     successful read no longer releases it while batch 0 is held); enqueueBroadcast never overwrites it.
 *   - OPERATOR ACTION: retryFailed (POST /api/whatsapp/broadcasts/<id>?action=retry) re-enqueues held 'pending'
 *     recipients as well as failed ones, with fresh jobIds, and THROWS WhatsAppNothingToRetryError when nothing was
 *     enqueued (the route answers 400 with that message) - never a silent "retried".
 */
export const WHATSAPP_GOVERNANCE_HELD_STATUS = 'governance_held';
export const GOVERNANCE_HELD_PREFIX = 'governance_held:';
export const GOVERNANCE_HELD_RETRY_MS = 15 * 60 * 1000;
export const GOVERNANCE_HELD_MAX_RECHECKS = 8;
/** Recipients per re-enqueued job on the operator path (keeps the `in (...)` read of processBatch small). */
export const RETRY_JOB_BATCH = 100;
/** Item 8: a row still 'sending' this long after its claim is surfaced (never re-sent: it may have been sent). */
export const STUCK_SENDING_ALERT_LIMIT = 1000;

/**
 * G-C fix3 item 2 - held-alert dedupe. Keyed per broadcast, per re-check CHAIN, per round and outcome (and, for an
 * identity ambiguity, per chain and conflict set); the first run to raise a key alerts, the rest only log. The window
 * is one re-check interval. IN-PROCESS: the WhatsApp broadcast worker is one process (concurrency 2); a second worker
 * replica would raise at most one more alert per key - a duplicate page, never a missed one.
 *
 * G-S 2 (fix4):
 *   (a) the key is recorded only AFTER sendAlert resolves. A throw/rejection records nothing, so the next attempt
 *       alerts. (lib/observability/alerts swallows a failing HANDLER inside sendAlert and resolves; that failure is
 *       not observable from here.) A key whose alert is IN FLIGHT is skipped by concurrent runs.
 *   (b) the CHAIN is the enqueue run that started the jobs (enqueueBroadcast's run token, retryFailed's token),
 *       carried in the job payload as held_chain and on every re-check job. K batches of one enqueue share it (one
 *       alert per round); an operator retry starts a NEW chain, so its round 1 alerts again.
 */
const heldAlertSentAt = new Map<string, number>();
const heldAlertInFlight = new Set<string>();
/**
 * PL-199 hardening (G 1ce2a0adb): a held/ambiguous alert send is abandoned after this long, so a hung alert
 * handler can never hold a worker slot. An abandoned send counts as NOT delivered (not recorded).
 */
export const HELD_ALERT_SEND_TIMEOUT_MS = 5000;

export async function sendHeldAlertOnce(
  key: string,
  send: () => Promise<unknown>,
  now = Date.now(),
  timeoutMs = HELD_ALERT_SEND_TIMEOUT_MS,
): Promise<boolean> {
  for (const [k, at] of heldAlertSentAt) if (now - at >= GOVERNANCE_HELD_RETRY_MS) heldAlertSentAt.delete(k);
  if (heldAlertSentAt.has(key) || heldAlertInFlight.has(key)) return false;
  heldAlertInFlight.add(key);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      send(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('held alert send timed out')), timeoutMs);
      }),
    ]);
    heldAlertSentAt.set(key, now);
    return true;
  } catch {
    return false;   // not recorded (failed or timed out): the next attempt alerts
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    heldAlertInFlight.delete(key);
  }
}
/** A job's held_chain, if it is a well-formed token (anything else starts a new chain). */
export function validHeldChain(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v) ? v : null;
}
/** Tests only: forget every dedupe key (module state otherwise survives between test cases). */
export function resetHeldAlertDedupe(): void {
  heldAlertSentAt.clear();
  heldAlertInFlight.clear();
}

/** A unique suffix for a jobId: never reused, so BullMQ never dedups a re-enqueue into a no-op. */
const freshJobSuffix = (): string => `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

export class WhatsAppNothingToRetryError extends Error {
  readonly code = 'WHATSAPP_NOTHING_TO_RETRY';
  constructor(readonly broadcastId: string, readonly stuckSending: number) {
    super(`WhatsApp broadcast ${broadcastId}: nothing was enqueued - no failed (retry_count < 3) or governance-held recipients`
      + (stuckSending > 0 ? `; ${stuckSending} recipient(s) are stuck in 'sending' and are NOT retried (they may have been sent)` : ''));
  }
}
export class WhatsAppGovernanceHeldError extends Error {
  readonly code = 'WHATSAPP_GOVERNANCE_HELD';
  readonly retryable = true;
  constructor(readonly broadcastId: string, readonly held: number, readonly cause_: string) {
    super(`WhatsApp broadcast ${broadcastId}: ${held} recipient(s) held - governance unreadable (${cause_}); retry later`);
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
  // G-S BLOCKING 2(a): one token per enqueue RUN. A re-enqueue of the same broadcast used to reuse
  // wa-batch-<id>-<n>; BullMQ keeps failed jobs 7 days and dedups an add with a known jobId into a no-op that still
  // reports 'enqueued'. A double run is harmless: the pending -> sending claim lets exactly one job send a recipient.
  const runToken = freshJobSuffix();

  for (let i = 0; i < pendingIds.length; i += batch_size) {
    const recipientIds = pendingIds.slice(i, i + batch_size);

    await enqueueOrThrow(
      queue,
      'whatsapp-broadcast',
      'wa-broadcast-batch',
      { broadcast_id: broadcastId, recipient_ids: recipientIds, held_chain: runToken },
      {
        jobId:    `wa-batch-${broadcastId}-${runToken}-${batchIndex}`,
        delay:    batchIndex * delay_ms,
        priority: 6,
        attempts: 3,
        backoff:  { type: 'exponential', delay: 5000 },
      },
    );

    batchIndex += 1;
  }

  // G-S BLOCKING 2(b): never over a held broadcast - only processBatch releases it, once no recipient is held.
  await ownedDbTable('whatsapp_broadcasts')
    .update({ status: 'running', started_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', broadcastId)
    .neq('status', WHATSAPP_GOVERNANCE_HELD_STATUS);
}

// ── Process a single batch (called by queue processor) ───────────────────────

export async function processBatch(
  broadcastId:  string,
  recipientIds: string[],
  opts: { heldRecheck?: number; heldChain?: string | null } = {},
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
  // G-S item 8: a recipient of THIS job still 'sending' was claimed by an earlier run that never recorded the
  // outcome (a crash, a lost update). It may have been sent, so it is NEVER re-sent; it is surfaced instead.
  await surfaceStuckSending(broadcastId, broadcast.company_id, recipientIds);

  const { data: recipients } = await ownedDbTable('whatsapp_broadcast_recipients')
    .select('id, encrypted_phone, contact_name')
    .in('id', recipientIds)
    .eq('status', 'pending');

  if (!recipients?.length) {
    await releaseHeldBroadcastIfClear(broadcastId, broadcast.status);
    return;
  }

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
  const heldIds: string[] = [];
  const heldStages = new Set<'legacy_read' | 'canonical_read' | 'person_resolution'>();
  const heldCauses = new Set<string>();
  // The due time of the re-check this run will schedule (null when the re-check cap is already reached).
  const recheckNumber = (opts.heldRecheck ?? 0) + 1;
  const recheckAt = recheckNumber <= GOVERNANCE_HELD_MAX_RECHECKS
    ? new Date(Date.now() + GOVERNANCE_HELD_RETRY_MS).toISOString()
    : null;
  // G-C fix3 item 1: recipients held for an IDENTITY AMBIGUITY (two persons behind the number, or too many claims to
  // read) - not re-checked automatically (nothing changes until a human merges or erases the duplicate).
  const manualHeldIds: string[] = [];
  const ambiguityConflicts = new Map<string, string[]>();   // sorted person-id list key -> person ids
  let truncatedClaims = 0;
  /**
   * HOLD one recipient: still 'pending' (CAS), never claimed, never sent this run. `autoRecheck: false` -> no delayed
   * re-check is scheduled for it and next_retry_at stays null; only the operator retry re-evaluates it.
   */
  const hold = async (
    recipientId: string,
    stage: 'legacy_read' | 'canonical_read' | 'person_resolution',
    cause: string,
    autoRecheck = true,
  ) => {
    await ownedDbTable('whatsapp_broadcast_recipients')
      .update({ error_code: null, error_message: `${GOVERNANCE_HELD_PREFIX} ${cause}`, next_retry_at: autoRecheck ? recheckAt : null })
      .eq('id', recipientId)
      .eq('status', 'pending');
    (autoRecheck ? heldIds : manualHeldIds).push(recipientId);
    heldStages.add(stage);
    heldCauses.add(cause);
    heldCount++;
  };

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
    // G-S item 8 decision: a CANONICAL read failure is HELD like the legacy one (it used to be a terminal
    // blocked_governance): governance that could not be read is "retry later", never "refused for ever" and never
    // "sent". Same for an identity-claims read failure. An AMBIGUOUS or TRUNCATED claim set: see below (held for an
    // operator, no automatic re-check, unless an attributable restriction already blocks).
    if (!governance.ok) {
      await hold(recipient.id, 'canonical_read', `canonical governance unreadable (${governance.error ?? 'unknown'})`);
      continue;
    }
    const owner = governance.ok
      ? await resolveRecipientOwner(broadcast.company_id, 'whatsapp', targetNormalized)
      : null;
    if (owner?.ok === false && owner.reason === 'contact_point_read_failed') {
      await hold(recipient.id, 'person_resolution', 'recipient identity unreadable (contact_point_read_failed)');
      continue;
    }
    // G-C fix3 item 1 - an AMBIGUOUS identity (two persons claim the number, e.g. through the shared 9-digit match)
    // or a TRUNCATED claim set is no longer a terminal block with no recovery. It is still never SENT:
    //   - first, every restriction we CAN attribute is applied: the number's own target records and each candidate
    //     person's records. Any one that blocks -> terminal blocked_governance, exactly as a real opt-out would;
    //   - otherwise the recipient is HELD (pending + governance_held marker, cause names the ambiguity), with an
    //     operator alert naming the conflicting person ids, and NO automatic re-check: only the retry route
    //     re-evaluates it, after a human has merged or erased the duplicate.
    if (owner?.ok === false && (owner.reason === 'ambiguous_contact_point' || owner.reason === 'contact_point_read_truncated')) {
      const candidates: Array<string | null> = [null, ...(owner.conflictingPersonIds ?? [])];
      const blocking = candidates
        .map((personId) => mayContact({
          organizationId: broadcast.company_id,
          personId,
          targetNormalized,
          channel: 'whatsapp',
          now: governanceNow,
          records: governance.records,
        }))
        .find((v) => v.decision !== 'allowed') ?? null;
      if (blocking) {
        await ownedDbTable('whatsapp_broadcast_recipients')
          .update({ status: 'blocked_governance', error_code: null, error_message: `contact_governance: ${blocking.governanceType ?? blocking.decision}: ${blocking.reason} (identity ${owner.reason})` })
          .eq('id', recipient.id);
        failedCount++;
        continue;
      }
      if (owner.reason === 'ambiguous_contact_point') {
        const ids = owner.conflictingPersonIds ?? [];
        ambiguityConflicts.set(ids.join(','), ids);
        await hold(recipient.id, 'person_resolution', `recipient identity ambiguous (ambiguous_contact_point: ${ids.length} persons)`, false);
      } else {
        truncatedClaims += 1;
        await hold(recipient.id, 'person_resolution', 'recipient identity ambiguous (contact_point_read_truncated)', false);
      }
      continue;
    }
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
      await hold(recipient.id, 'legacy_read', `legacy suppression unreadable (${legacy.error})`);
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
        const recorded = await ownedDbTable('whatsapp_broadcast_recipients')
          .update({ status: 'sent', wa_message_id: result.messages[0].id, sent_at: new Date().toISOString() })
          .eq('id', recipient.id);
        // G-S item 8: the message WAS sent; if its outcome could not be written the row stays 'sending'. It is never
        // re-sent (only 'pending' is claimed); it is surfaced now, and again by any later run of this job.
        if (recorded?.error) alertStuckSending(broadcastId, broadcast.company_id, 1, 'outcome_write_failed');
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
    const cause = [...heldCauses].join('; ');
    await ownedDbTable('whatsapp_broadcasts')
      .update({ status: WHATSAPP_GOVERNANCE_HELD_STATUS, updated_at: new Date().toISOString() })
      .eq('id', broadcastId);
    for (const stage of heldStages) {
      try { recordGovernanceFailClosed(stage); } catch { /* observation never breaks the send path */ }
    }

    // G-S 2 (fix4 b): the chain this run belongs to; a job without one (queued before this change) starts its own.
    const chain = validHeldChain(opts.heldChain) ?? `run-${freshJobSuffix()}`;

    // G-C fix3 item 1: the identity-ambiguity alert - immediate, names the conflicting PERSON IDS only (no name, no
    // number), deduped per broadcast, chain and conflict set (see sendHeldAlertOnce).
    if (manualHeldIds.length > 0) {
      const conflicts = [...ambiguityConflicts.values()];
      logger.error('whatsapp_broadcast_recipient_ambiguous', { broadcastId, companyId: broadcast.company_id, held: manualHeldIds.length, conflicts, truncatedClaims });
      const key = `ambiguous:${broadcastId}:${chain}:${[...ambiguityConflicts.keys()].sort().join('|')}:${truncatedClaims > 0 ? 'T' : ''}`;
      {
        try {
          await sendHeldAlertOnce(key, () => sendAlert(
            AlertType.CUSTOM,
            AlertSeverity.CRITICAL,
            'WhatsApp broadcast recipient held: identity ambiguous, operator action required',
            `${manualHeldIds.length} recipient(s) of broadcast ${broadcastId} were held (not sent): more than one person in this tenant claims the number`
              + (truncatedClaims > 0 ? ' (or too many claims to read)' : '')
              + '. No automatic re-check. Merge or erase the duplicate person, then POST /api/whatsapp/broadcasts/<id>?action=retry.',
            { code: 'whatsapp_broadcast_recipient_ambiguous', broadcastId, companyId: broadcast.company_id, held: manualHeldIds.length, conflictingPersonIds: conflicts, truncatedClaims },
          ));
        } catch { /* an alert never breaks the send path */ }
      }
    }

    if (heldIds.length === 0) {
      // Only identity-ambiguity holds: nothing to re-check automatically, and nothing a BullMQ retry could change.
      // The job completes; the broadcast stays governance_held until the operator retry resolves every recipient.
      return;
    }
    const autoHeld = heldIds.length;

    // G-S BLOCKING 2(a)/(c): the REAL re-check - a delayed job, fresh jobId, exactly the held recipients.
    let recheck: 'scheduled' | 'cap_reached' | 'schedule_failed' = 'cap_reached';
    let recheckJobId: string | null = null;
    if (recheckAt !== null) {
      recheckJobId = `wa-held-${broadcastId}-${recheckNumber}-${freshJobSuffix()}`;
      try {
        const { getContentQueue } = await import('../queue/contentGenerationQueues');
        await enqueueOrThrow(getContentQueue('whatsapp-broadcast'), 'whatsapp-broadcast', 'wa-broadcast-batch',
          { broadcast_id: broadcastId, recipient_ids: heldIds, held_recheck: recheckNumber, held_chain: chain },
          { jobId: recheckJobId, delay: GOVERNANCE_HELD_RETRY_MS, priority: 6, attempts: 3, backoff: { type: 'exponential', delay: 5000 } });
        recheck = 'scheduled';
      } catch {
        recheck = 'schedule_failed';
        recheckJobId = null;
        // next_retry_at must not name a re-check that does not exist.
        try {
          await ownedDbTable('whatsapp_broadcast_recipients')
            .update({ next_retry_at: null })
            .in('id', heldIds)
            .eq('status', 'pending');
        } catch { /* best effort: the throw below is the signal */ }
      }
    }

    logger.error('whatsapp_broadcast_governance_held', { broadcastId, companyId: broadcast.company_id, held: autoHeld, cause, recheck, recheckNumber, recheckJobId });
    const operatorStep = 'operator: POST /api/whatsapp/broadcasts/<id>?action=retry (retryFailed) re-enqueues held recipients';
    // G-C fix3 item 2: K held batches of one broadcast run K re-check chains; the ALERT is sent once per broadcast per
    // re-check round and outcome (the per-batch log line above stays).
    try {
      await sendHeldAlertOnce(`held:${broadcastId}:${chain}:${recheckNumber}:${recheck}`, () => sendAlert(
        AlertType.CUSTOM,
        AlertSeverity.CRITICAL,
        recheck === 'cap_reached'
          ? 'WhatsApp broadcast held: automatic re-checks exhausted, operator action required'
          : 'WhatsApp broadcast held: governance unreadable',
        `${autoHeld} recipient(s) of broadcast ${broadcastId} (this batch; other batches may add more) were held (not sent) because governance could not be read (${cause}). `
          + (recheck === 'scheduled'
            ? `Re-check ${recheckNumber}/${GOVERNANCE_HELD_MAX_RECHECKS} scheduled in ${GOVERNANCE_HELD_RETRY_MS / 60000} min.`
            : recheck === 'schedule_failed'
              ? 'The re-check could not be scheduled; the job retries with its own backoff.'
              : `No further automatic re-check. ${operatorStep}.`),
        { code: recheck === 'cap_reached' ? 'whatsapp_broadcast_governance_held_operator_required' : 'whatsapp_broadcast_governance_held',
          broadcastId, companyId: broadcast.company_id, held: autoHeld, cause, recheck, recheckNumber, chain },
      ));
    } catch { /* an alert never breaks the send path */ }

    // Scheduled: this job is done; the delayed job re-evaluates the held recipients. Otherwise the job FAILS visibly
    // (schedule failure -> BullMQ retries this run; cap reached -> dead letter + the alert above).
    if (recheck !== 'scheduled') throw new WhatsAppGovernanceHeldError(broadcastId, autoHeld, cause);
    return;
  }

  await releaseHeldBroadcastIfClear(broadcastId, broadcast.status);
}

/**
 * G-S BLOCKING 2(b) - a held broadcast returns to 'running' only when NO recipient of it is still held
 * ('pending' with the governance_held marker), whichever batch is asking. An unreadable answer keeps it held.
 */
async function releaseHeldBroadcastIfClear(broadcastId: string, currentStatus: unknown): Promise<void> {
  if (currentStatus !== WHATSAPP_GOVERNANCE_HELD_STATUS) return;
  let stillHeld: boolean;
  try {
    const res = await ownedDbTable('whatsapp_broadcast_recipients')
      .select('id')
      .eq('broadcast_id', broadcastId)
      .eq('status', 'pending')
      .like('error_message', `${GOVERNANCE_HELD_PREFIX}%`)
      .limit(1);
    stillHeld = !!res?.error || !Array.isArray(res?.data) || res.data.length > 0;
  } catch {
    stillHeld = true;
  }
  if (stillHeld) return;
  await ownedDbTable('whatsapp_broadcasts')
    .update({ status: 'running', updated_at: new Date().toISOString() })
    .eq('id', broadcastId)
    .eq('status', WHATSAPP_GOVERNANCE_HELD_STATUS);
}

/** G-S item 8 - tell an operator about rows stuck in 'sending'. Counts only: never a phone number. */
function alertStuckSending(broadcastId: string, companyId: unknown, count: number, cause: string): void {
  try {
    logger.error('whatsapp_broadcast_recipients_stuck_sending', { broadcastId, companyId, count, cause });
    void sendAlert(
      AlertType.CUSTOM,
      AlertSeverity.WARNING,
      'WhatsApp broadcast recipients stuck in sending',
      `${count} recipient(s) of broadcast ${broadcastId} are in 'sending' (${cause}): the send may have happened, so they are NOT retried. Check Meta delivery webhooks / wa_message_id before any manual action.`,
      { code: 'whatsapp_broadcast_recipients_stuck_sending', broadcastId, companyId, count, cause },
    ).catch(() => undefined);
  } catch { /* observation never breaks the send path */ }
}

/** G-S item 8 - surface (never touch) recipients of this job that an earlier run left in 'sending'. */
async function surfaceStuckSending(
  broadcastId: string,
  companyId: unknown,
  recipientIds: string[],
): Promise<number | 'unreadable'> {
  // CI dropped-error gate: a read failure is reported as UNREADABLE (its own ERROR line), never as "0 stuck".
  // The run itself stays safe either way: the next read sends only rows still 'pending'.
  const unreadable = (cause: string): 'unreadable' => {
    logger.error('whatsapp_broadcast_stuck_sending_unreadable', { broadcastId, companyId, cause });
    return 'unreadable';
  };
  let res: { data?: unknown; error?: { message?: string } | null } | null | undefined;
  try {
    res = await ownedDbTable('whatsapp_broadcast_recipients')
      .select('id')
      .in('id', recipientIds)
      .eq('status', 'sending');
  } catch (err) {
    return unreadable(err instanceof Error ? err.message : 'read threw');
  }
  if (res?.error || !Array.isArray(res?.data)) return unreadable(res?.error?.message ?? 'no data');
  const n = res.data.length;
  if (n > 0) alertStuckSending(broadcastId, companyId, n, 'claimed_by_an_earlier_run_outcome_unrecorded');
  return n;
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

export interface RetryFailedResult {
  /** Failed recipients (retry_count < 3) reset to 'pending' and re-enqueued. */
  failedRequeued: number;
  /** Governance-held recipients ('pending' + governance_held marker) re-enqueued (G-S BLOCKING 2). */
  heldRequeued: number;
  /** Jobs actually accepted by the queue, each with a fresh jobId. */
  jobIds: string[];
  /** Recipients in 'sending' for this broadcast: surfaced, NEVER retried (they may have been sent). */
  stuckSending: number;
}

/** Every id matching a recipients query, paged by key (never one silent max_rows page). */
async function readRecipientIds(
  broadcastId: string,
  narrow: (q: any) => any,
): Promise<string[]> {
  const ids: string[] = [];
  for (;;) {
    let page = narrow(ownedDbTable('whatsapp_broadcast_recipients').select('id').eq('broadcast_id', broadcastId));
    if (ids.length > 0) page = page.gt('id', ids[ids.length - 1]);
    const { data, error } = await page.order('id', { ascending: true }).limit(RECIPIENT_ID_PAGE);
    if (error) throw new Error(`Broadcast recipients unreadable: ${error.message}`);
    if (!data?.length) break;
    ids.push(...(data as Array<{ id: string }>).map((r) => r.id));
  }
  return ids;
}

/**
 * THE OPERATOR RECOVERY ACTION (POST /api/whatsapp/broadcasts/<id>?action=retry).
 *
 *   - failed recipients (retry_count < 3) are reset to 'pending' (CAS on 'failed') and re-enqueued, as before;
 *   - G-S BLOCKING 2: governance-HELD recipients ('pending' + governance_held marker) are re-enqueued too - they were
 *     never reachable here, because this used to select only status 'failed';
 *   - every job gets a FRESH jobId (wa-retry-<id>-<unique>-<n>), RETRY_JOB_BATCH recipients each;
 *   - recipients in 'sending' are counted, alerted and NEVER touched (lost-response rule: they may have been sent);
 *   - NOTHING enqueued -> throws WhatsAppNothingToRetryError (the route answers 400 with the message), never a
 *     silent success. Each re-enqueued recipient is re-evaluated against every governance store before any send.
 */
export async function retryFailed(broadcastId: string): Promise<RetryFailedResult> {
  assertWhatsAppEnabled();   // launch gate (b3, 11-18): no row is reset to `pending` while disabled
  const { data: broadcast } = await ownedDbTable('whatsapp_broadcasts')
    .select('id, company_id')
    .eq('id', broadcastId)
    .maybeSingle();
  const companyId = (broadcast as { company_id?: unknown } | null)?.company_id ?? null;

  const failedIds = await readRecipientIds(broadcastId, (q) => q.eq('status', 'failed').lt('retry_count', 3));
  const heldIds = await readRecipientIds(broadcastId, (q) => q.eq('status', 'pending').like('error_message', `${GOVERNANCE_HELD_PREFIX}%`));
  const stuckIds = await readRecipientIds(broadcastId, (q) => q.eq('status', 'sending'));
  if (stuckIds.length > 0) alertStuckSending(broadcastId, companyId, stuckIds.length, 'found_by_operator_retry');

  // Reset failed -> pending (CAS: only a row that is still 'failed'), and re-enqueue only the rows that moved.
  const resetIds: string[] = [];
  for (let i = 0; i < failedIds.length; i += RETRY_JOB_BATCH) {
    const chunk = failedIds.slice(i, i + RETRY_JOB_BATCH);
    const { data, error } = await ownedDbTable('whatsapp_broadcast_recipients')
      .update({ status: 'pending', next_retry_at: null })
      .in('id', chunk)
      .eq('status', 'failed')
      .select('id');
    if (error) throw new Error(`Failed recipients could not be reset: ${error.message}`);
    resetIds.push(...((data ?? []) as Array<{ id: string }>).map((r) => r.id));
  }

  const toEnqueue = [...new Set([...resetIds, ...heldIds])];
  if (toEnqueue.length === 0) throw new WhatsAppNothingToRetryError(broadcastId, stuckIds.length);

  const { getContentQueue } = await import('../queue/contentGenerationQueues');
  const queue = getContentQueue('whatsapp-broadcast');
  const token = freshJobSuffix();
  const jobIds: string[] = [];
  for (let i = 0, n = 0; i < toEnqueue.length; i += RETRY_JOB_BATCH, n += 1) {
    const jobId = `wa-retry-${broadcastId}-${token}-${n}`;
    // enqueueOrThrow throws on anything but a real enqueue (dedup, backpressure, Redis): never a false "retried".
    await enqueueOrThrow(queue, 'whatsapp-broadcast', 'wa-broadcast-batch', {
      broadcast_id:  broadcastId,
      recipient_ids: toEnqueue.slice(i, i + RETRY_JOB_BATCH),
      held_chain:    token,   // G-S 2 (fix4 b): an operator retry is a NEW re-check chain
    }, {
      jobId,
      priority: 7,
      attempts: 2,
      backoff:  { type: 'exponential', delay: 10000 },
    });
    jobIds.push(jobId);
  }
  return { failedRequeued: resetIds.length, heldRequeued: heldIds.length, jobIds, stuckSending: stuckIds.length };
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
