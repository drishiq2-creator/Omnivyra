/**
 * X (Twitter) webhooks — X Activity API / Account Activity deliveries (X closure, 2026-12-08).
 *
 * CRC (GET ?crc_token=…): X expects {"response_token":"sha256=<base64 HMAC-SHA256(crc_token)>"}
 * keyed with the app's OAuth 2.0 CLIENT SECRET ("Use your app's OAuth 2.0 client secret
 * as the key (recommended)", docs.x.com webhooks; raw-X-DOCS-20261208.md). That secret is
 * already held (Super Admin x row via the OAuth credential resolver): no new secret.
 *
 * Deliveries (POST): header X-Twitter-Webhooks-Signature-OAuth2 = "sha256=" + base64
 * HMAC-SHA256(raw body) with the same client secret. The legacy header
 * (X-Twitter-Webhooks-Signature, keyed with the OAuth 1.0a consumer secret) is NOT
 * accepted: that secret is not held, and a second key is not added.
 *
 * The delivery payload shape is not fully documented, so an event is used ONLY as a
 * TRIGGER: which connected X user it concerns and whether it is a DM or a mention.
 * The content is then read through the authorised API (xEngagementIngestion), with
 * the same tenant binding, dedup and since_id cursors as polling.
 */
import { createHash, createHmac } from 'crypto';
import { supabase } from '../db/supabaseClient';
import { constantTimeEqual } from '../security/constantTimeEqual';

export const X_CRC_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{1,512}$/;
const X_SIGNATURE_RE = /^sha256=[A-Za-z0-9+/]{43}=$/;

export function xCrcResponseToken(crcToken: string, clientSecret: string): string {
  return 'sha256=' + createHmac('sha256', clientSecret).update(crcToken).digest('base64');
}

/** Shape check, done before the body is read. */
export function isWellFormedXSignature(header: unknown): header is string {
  return typeof header === 'string' && X_SIGNATURE_RE.test(header.trim());
}

export function verifyXWebhookSignature(rawBody: Buffer, header: unknown, clientSecret: string | undefined | null): boolean {
  if (typeof clientSecret !== 'string' || clientSecret === '') return false;
  if (!isWellFormedXSignature(header)) return false;
  const expected = 'sha256=' + createHmac('sha256', clientSecret).update(rawBody).digest('base64');
  return constantTimeEqual(header.trim(), expected);
}

export type XTriggerKind = 'dm' | 'mention';
export type XTrigger = { xUserId: string; kind: XTriggerKind };

const ID_RE = /^[0-9]{1,32}$/;

function kindOfEventType(eventType: unknown): XTriggerKind | null {
  const t = String(eventType ?? '').toLowerCase();
  // G (c) N-1: only RECEIVED DMs trigger a (billed) read. Our own sent DMs (dm.sent / chat.sent) are not new
  // engagement; they are picked up by the next received-DM read or the poll.
  if (t === 'dm.received' || t === 'chat.received') return 'dm';
  if (t === 'post.mention.create') return 'mention';
  return null;
}

/**
 * Read the triggers from a verified delivery. Tolerant of the documented shapes:
 *   X Activity API: { data: { event_type, filter: { user_id }, ... } } (also an array);
 *   Account Activity: { for_user_id, direct_message_events: [...], tweet_create_events: [...] }.
 * Anything else yields no trigger (acknowledged, nothing read). Pure; never throws.
 */
export function extractXWebhookTriggers(payload: unknown): { triggers: XTrigger[]; ignored: number } {
  const out = new Map<string, XTrigger>();
  let ignored = 0;
  const add = (userId: unknown, kind: XTriggerKind | null) => {
    const id = typeof userId === 'number' ? String(userId) : userId;
    if (!kind || typeof id !== 'string' || !ID_RE.test(id)) { ignored += 1; return; }
    out.set(`${id}|${kind}`, { xUserId: id, kind });
  };
  const p = (payload ?? {}) as Record<string, any>;
  const items: any[] = Array.isArray(p.data) ? p.data : p.data && typeof p.data === 'object' ? [p.data] : [];
  for (const item of items) add(item?.filter?.user_id ?? item?.for_user_id, kindOfEventType(item?.event_type));
  if (p.for_user_id !== undefined) {
    // N-1: a batch made only of DMs the account itself SENT (message_create.sender_id = for_user_id) triggers no
    // read; an event without a readable sender still triggers (never lose a received DM).
    const forUser = String(p.for_user_id);
    const received = Array.isArray(p.direct_message_events)
      && p.direct_message_events.some((e: any) => String(e?.message_create?.sender_id ?? '') !== forUser);
    if (received) add(p.for_user_id, 'dm');
    if (Array.isArray(p.tweet_create_events) && p.tweet_create_events.length) add(p.for_user_id, 'mention');
  }
  if (out.size === 0 && items.length === 0 && p.for_user_id === undefined) ignored += 1;
  return { triggers: [...out.values()], ignored };
}

export type XTriggeredAccount = { socialAccountId: string; kinds: XTriggerKind[] };

export class XWebhookLookupError extends Error {
  constructor() { super('social_accounts lookup failed'); this.name = 'XWebhookLookupError'; }
}

/** Connected, company-bound X accounts for the triggered X users. Throws on a read failure. */
export async function resolveXTriggeredAccounts(triggers: XTrigger[]): Promise<XTriggeredAccount[]> {
  if (triggers.length === 0) return [];
  const ids = [...new Set(triggers.map((t) => t.xUserId))];
  const { data, error } = await supabase
    .from('social_accounts')
    .select('id, platform_user_id, company_id')
    .in('platform', ['x', 'twitter'])
    .in('platform_user_id', ids)
    .eq('is_active', true)
    .not('company_id', 'is', null);
  if (error) throw new XWebhookLookupError();
  const out: XTriggeredAccount[] = [];
  for (const row of (data ?? []) as Array<{ id?: unknown; platform_user_id?: unknown }>) {
    if (typeof row?.id !== 'string' || typeof row.platform_user_id !== 'string') continue;
    const kinds = [...new Set(triggers.filter((t) => t.xUserId === row.platform_user_id).map((t) => t.kind))].sort() as XTriggerKind[];
    if (kinds.length) out.push({ socialAccountId: row.id, kinds });
  }
  return out;
}

export const X_WEBHOOK_INGEST_JOB = 'x-webhook-ingest';
export const X_WEBHOOK_COALESCE_WINDOW_MS = 60_000;
export type XWebhookIngestJobData = { source: 'x-webhook'; socialAccountId: string; kinds: XTriggerKind[] };

/** One job per (account, kinds, 60 s window), delayed to the window end (same pattern as the IG webhook). */
export function xWebhookJobId(a: XTriggeredAccount, now: number): string {
  const w = Math.floor(now / X_WEBHOOK_COALESCE_WINDOW_MS);
  return `xwh-${createHash('sha256').update(`${a.socialAccountId}|${a.kinds.join(',')}|${w}`).digest('hex').slice(0, 40)}`;
}
export function xWebhookJobDelayMs(now: number): number {
  return (Math.floor(now / X_WEBHOOK_COALESCE_WINDOW_MS) + 1) * X_WEBHOOK_COALESCE_WINDOW_MS - now + 2_000;
}
