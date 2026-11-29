/**
 * Outreach safeguard - the PURE half (Agent D, 2026-11-29): message equivalence, canonical recipient keys, the
 * tenant policy (safe defaults + clamping) and the per-recipient decision. No I/O. The I/O half (recipient
 * resolution through the contact-governance person resolution, the conversation history in engagement_messages,
 * the prior-send certainty classifier and the atomic DB commit) is outreachSafeguard.ts.
 *
 * WHAT IT DECIDES. Whether ONE outgoing message to ONE person may be sent now, given every earlier send to that
 * person (any campaign, any source, any job) that the ledger (outreach_recipient_sends, 20270315000110) holds and
 * the certainty of each (classifyPersistedCertainty over the action row). It is not a second suppression model
 * (contact governance stays the only "may this person be contacted at all" answer) and not a second policy engine
 * (the platform kill switch / approval of record stays in communityAiPlatformPolicyService).
 *
 * RULES, in order (first match refuses):
 *   1. RECIPIENT_SEND_IN_FLIGHT     an earlier message to this person is queued / being delivered (one at a time);
 *   2. PRIOR_SEND_OUTCOME_UNKNOWN   an earlier message with the SAME text may have been delivered (lost response):
 *                                   never re-sent, whatever the source, for uncertainHoldSeconds;
 *   3. DUPLICATE_MESSAGE            the same text was already delivered (or may have been) within
 *                                   duplicateWindowSeconds and the person has not written since;
 *   4. FREQUENCY_LIMIT              maxSendsPerWindow messages within frequencyWindowSeconds (every source);
 *   5. FOLLOW_UP_REQUIRES_APPROVAL  an AUTOMATED send (bulk / auto / scheduler / unknown) within minGapSeconds of the
 *                                   last message the person has not answered, without an explicit approved follow-up.
 * A reply to a NEW inbound message (the person wrote after our last send) lifts rules 3 and 5 for that earlier send;
 * an explicitly approved, distinct follow-up lifts rule 5. Every window ends: a confirmed send never prohibits future
 * communication permanently.
 */
import { createHash } from 'crypto';

export type OutreachSource = 'manual' | 'bulk' | 'auto' | 'scheduler' | 'extension_handout' | 'unknown';
export const OUTREACH_SOURCES: ReadonlySet<string> = new Set(['manual', 'bulk', 'auto', 'scheduler', 'extension_handout', 'unknown']);
/** Sources whose text was not composed for this person by a human in this request: the follow-up gap applies. */
const AUTOMATED_SOURCES: ReadonlySet<OutreachSource> = new Set(['bulk', 'auto', 'scheduler', 'unknown']);

export type OutreachRefusalCode =
  | 'RECIPIENT_SEND_IN_FLIGHT'
  | 'PRIOR_SEND_OUTCOME_UNKNOWN'
  | 'DUPLICATE_MESSAGE'
  | 'FREQUENCY_LIMIT'
  | 'FOLLOW_UP_REQUIRES_APPROVAL';
export const OUTREACH_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'RECIPIENT_SEND_IN_FLIGHT', 'PRIOR_SEND_OUTCOME_UNKNOWN', 'DUPLICATE_MESSAGE', 'FREQUENCY_LIMIT', 'FOLLOW_UP_REQUIRES_APPROVAL',
]);
export const OUTREACH_UNAVAILABLE_CODE = 'OUTREACH_SAFEGUARD_UNAVAILABLE' as const;

export type OutreachAllowBasis = 'first_contact' | 'reply_to_new_inbound' | 'approved_follow_up' | 'outside_windows' | 'human_message';

/** Tenant policy (outreach_recipient_policies). Seconds. */
export type OutreachPolicy = {
  duplicateWindowSeconds: number;
  frequencyWindowSeconds: number;
  maxSendsPerWindow: number;
  minGapSeconds: number;
  uncertainHoldSeconds: number;
};

/** SAFE DEFAULTS (owner decision pending - see the Agent D report). Used when a tenant has no policy row. */
export const DEFAULT_OUTREACH_POLICY: Readonly<OutreachPolicy> = Object.freeze({
  duplicateWindowSeconds: 7 * 86_400,
  frequencyWindowSeconds: 86_400,
  maxSendsPerWindow: 10,
  minGapSeconds: 86_400,
  uncertainHoldSeconds: 30 * 86_400,
});

/** Bounds a tenant row may not leave (the DB CHECKs in 20270315000110 are the same). */
export const OUTREACH_POLICY_BOUNDS: Readonly<Record<keyof OutreachPolicy, readonly [number, number]>> = Object.freeze({
  duplicateWindowSeconds: [3_600, 90 * 86_400],
  frequencyWindowSeconds: [3_600, 30 * 86_400],
  maxSendsPerWindow: [1, 100],
  minGapSeconds: [0, 30 * 86_400],
  uncertainHoldSeconds: [86_400, 90 * 86_400],
});

/** A tenant row -> an effective policy. A missing / malformed value keeps the default; a value is clamped into bounds. */
export function effectiveOutreachPolicy(row: Partial<Record<string, unknown>> | null | undefined): OutreachPolicy {
  const pick = (key: keyof OutreachPolicy, column: string): number => {
    const raw = row?.[column];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(n)) return DEFAULT_OUTREACH_POLICY[key];
    const [lo, hi] = OUTREACH_POLICY_BOUNDS[key];
    return Math.min(hi, Math.max(lo, Math.trunc(n)));
  };
  return {
    duplicateWindowSeconds: pick('duplicateWindowSeconds', 'duplicate_window_seconds'),
    frequencyWindowSeconds: pick('frequencyWindowSeconds', 'frequency_window_seconds'),
    maxSendsPerWindow: pick('maxSendsPerWindow', 'max_sends_per_window'),
    minGapSeconds: pick('minGapSeconds', 'min_gap_seconds'),
    uncertainHoldSeconds: pick('uncertainHoldSeconds', 'uncertain_hold_seconds'),
  };
}

/** How far back the ledger must be read for this policy to decide. */
export const outreachLookbackSeconds = (p: OutreachPolicy): number =>
  Math.max(p.duplicateWindowSeconds, p.frequencyWindowSeconds, p.minGapSeconds, p.uncertainHoldSeconds);

// ── message equivalence ─────────────────────────────────────────────────────
/** Invisible characters that make two identical-looking texts differ (soft hyphen, zero-width, BOM, word joiner). */
const INVISIBLE = /[­᠎​-‏‪-‮⁠-⁤﻿]/g;

/** The equivalence form of a message: NFKC, invisibles removed, case-folded, whitespace collapsed. */
export function normalizeOutreachText(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text.normalize('NFKC').replace(INVISIBLE, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Tenant-salted sha256 of the equivalence form: the ledger stores this, never the text. '' for an empty message. */
export function outreachMessageHash(organizationId: string, text: unknown): string {
  const norm = normalizeOutreachText(text);
  if (!norm) return '';
  return createHash('sha256').update(`outreach-message|${String(organizationId).toLowerCase()}|${norm}`).digest('hex');
}

// ── canonical recipient keys ────────────────────────────────────────────────
export type RecipientKeyKind = 'person_url' | 'person_handle' | 'platform_thread' | 'engagement_thread' | 'target';

/** A profile URL in one canonical form (scheme, www, query, fragment, trailing slash, case dropped). null = not a URL. */
export function canonicalProfileUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return null;
  let u: URL;
  try { u = new URL(value.trim()); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^[a-z]{2}\.linkedin\.com$/, 'linkedin.com');
  let path = u.pathname.replace(/\/+$/, '');
  try { path = decodeURIComponent(path); } catch { /* keep the raw path */ }
  return `${host}${path.toLowerCase()}`;
}

export const canonicalHandle = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const h = value.trim().replace(/^@+/, '').toLowerCase();
  return h ? h : null;
};

/** sha256 key of one identity of the person: hashed so the ledger holds no identifier values. */
export function recipientKey(channel: string, kind: RecipientKeyKind, value: string): string {
  return createHash('sha256').update(`outreach-recipient|${channel}|${kind}|${value}`).digest('hex');
}

// ── the decision ────────────────────────────────────────────────────────────
export type PriorSendState = 'sent' | 'uncertain' | 'in_flight';
export type PriorSend = { actionId: string; createdAtMs: number; messageHash: string; state: PriorSendState };

export type OutreachDecisionInput = {
  priors: PriorSend[];
  policy: OutreachPolicy;
  source: OutreachSource;
  messageHash: string;
  /** An explicitly approved, distinct follow-up (never inferred from approved_at, which every human send stamps). */
  followUpApproved: boolean;
  /** The newest message the PERSON wrote in this conversation (engagement_messages), ms. null = none known. */
  lastInboundAtMs: number | null;
  nowMs: number;
};

export type OutreachRuleDecision =
  | { allowed: true; basis: OutreachAllowBasis }
  | { allowed: false; code: OutreachRefusalCode; priorActionId: string | null; retryAfterMs: number | null };

export function decideOutreachSend(input: OutreachDecisionInput): OutreachRuleDecision {
  const { policy, nowMs } = input;
  const ageS = (p: PriorSend) => (nowMs - p.createdAtMs) / 1000;
  const answered = (p: PriorSend) => input.lastInboundAtMs != null && input.lastInboundAtMs > p.createdAtMs;
  const priors = [...input.priors].sort((a, b) => b.createdAtMs - a.createdAtMs);
  const refuse = (code: OutreachRefusalCode, p: PriorSend | null, retryAfterMs: number | null): OutreachRuleDecision =>
    ({ allowed: false, code, priorActionId: p?.actionId ?? null, retryAfterMs });

  const inFlight = priors.find((p) => p.state === 'in_flight');
  if (inFlight) return refuse('RECIPIENT_SEND_IN_FLIGHT', inFlight, null);

  const sameUncertain = priors.find((p) => p.state === 'uncertain' && p.messageHash === input.messageHash
    && ageS(p) <= policy.uncertainHoldSeconds);
  if (sameUncertain) return refuse('PRIOR_SEND_OUTCOME_UNKNOWN', sameUncertain, null);

  const duplicate = priors.find((p) => p.messageHash === input.messageHash && ageS(p) <= policy.duplicateWindowSeconds && !answered(p));
  if (duplicate) return refuse('DUPLICATE_MESSAGE', duplicate, duplicate.createdAtMs + policy.duplicateWindowSeconds * 1000);

  const inWindow = priors.filter((p) => ageS(p) <= policy.frequencyWindowSeconds);
  if (inWindow.length >= policy.maxSendsPerWindow) {
    const oldest = inWindow[inWindow.length - 1];
    return refuse('FREQUENCY_LIMIT', inWindow[0], oldest.createdAtMs + policy.frequencyWindowSeconds * 1000);
  }

  const latest = priors[0] ?? null;
  const latestUnanswered = latest && !answered(latest) && ageS(latest) <= policy.minGapSeconds;
  if (latestUnanswered && AUTOMATED_SOURCES.has(input.source) && !input.followUpApproved) {
    return refuse('FOLLOW_UP_REQUIRES_APPROVAL', latest, latest.createdAtMs + policy.minGapSeconds * 1000);
  }

  if (!latest) return { allowed: true, basis: 'first_contact' };
  if (answered(latest)) return { allowed: true, basis: 'reply_to_new_inbound' };
  if (latestUnanswered && input.followUpApproved) return { allowed: true, basis: 'approved_follow_up' };
  if (latestUnanswered) return { allowed: true, basis: 'human_message' };
  return { allowed: true, basis: 'outside_windows' };
}

/** The customer-facing explanation of each code (no recipient data, no message content). */
export function outreachRefusalMessage(code: OutreachRefusalCode | typeof OUTREACH_UNAVAILABLE_CODE, retryAfterMs: number | null): string {
  const after = retryAfterMs != null ? ` You can send again after ${new Date(retryAfterMs).toISOString()}.` : '';
  switch (code) {
    case 'RECIPIENT_SEND_IN_FLIGHT':
      return 'A message to this person is already queued or being delivered, so nothing new was sent. Wait for it to finish (or cancel it) first.';
    case 'PRIOR_SEND_OUTCOME_UNKNOWN':
      return 'An earlier message with the same text to this person may already have been delivered (its outcome is unknown), so it was not sent again. Check the conversation on the platform first.';
    case 'DUPLICATE_MESSAGE':
      return `This person already received this exact message and has not replied since, so it was not sent again.${after}`;
    case 'FREQUENCY_LIMIT':
      return `This person has already received the maximum number of messages your workspace allows in this period, so nothing was sent.${after}`;
    case 'FOLLOW_UP_REQUIRES_APPROVAL':
      return `This person has not replied to your last message yet. An automated follow-up needs explicit approval, so nothing was sent.${after}`;
    default:
      return 'Earlier messages to this person could not be verified, so nothing was sent. Please try again shortly.';
  }
}
