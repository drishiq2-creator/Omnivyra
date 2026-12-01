/**
 * Outreach safeguard - the SHARED per-recipient duplicate / frequency gate for outgoing messages (Agent D,
 * 2026-11-29). One call, `checkOutreachSafeguard`, from every send boundary of a community_ai_actions DM:
 *   - the executor pre-send block (communityAiActionExecutorRuntime.runExecution: every executeAction caller -
 *     engagement reply / DM, bulk, auto rules, scheduler, manual execute route, response orchestrator);
 *   - the extension hand-out (pages/api/extension/commands.ts), the last point before the browser sends.
 * The rules are the pure half (outreachSafeguardPolicy.ts). This half does the I/O, all tenant-scoped, all reused:
 *   - WHO: the canonical person through the contact-governance resolution (resolveEngagementPersons, the same
 *     resolution that answers suppression), plus the conversation identifiers (platform thread, engagement thread,
 *     target). Every identity is a hashed key; the ledger stores no identifier values.
 *   - WHAT WAS SENT: outreach_recipient_sends (20270315000110) - one row per allowed send, any campaign / job /
 *     source - and the CERTAINTY of each through the one classifier (classifyPersistedCertainty) over its
 *     community_ai_actions row: confirmed sent, may have been sent (lost response), queued / in flight, or proven
 *     not sent (released, counts for nothing).
 *   - CONVERSATION: the newest message the person wrote (engagement_messages, self messages excluded by
 *     isAuthorSelf and by "it is the text we sent") - a reply to a new inbound is allowed.
 *   - ATOMICITY: outreach_recipient_send_commit takes a transaction advisory lock per recipient key and refuses
 *     (conflict) when a reservation appeared that this decision did not see - no TOCTOU between the read and the
 *     reservation. Same action id = the same send (idempotent for the executor + the hand-out of one row).
 * FAIL-CLOSED: any read / RPC error or malformed answer is OUTREACH_SAFEGUARD_UNAVAILABLE; nothing is sent.
 * NEVER A RESEND: this gate only allows or refuses a NEW send; it never re-queues anything.
 * OFF unless OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED is exactly 'true' (deploy order: apply 20270315000110 first).
 */
import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
import { logAuditEvent } from '../auditLoggingService';
import { classifyPersistedCertainty } from '../communityAiPersistedStatus';
import {
  PERSON_IDENTITY_KEYS, isPersonProfileUrl, linkedInThreadIdFromUrl, resolveEngagementPersons,
} from '../communityAiContactGovernanceGate';
import { isAuthorSelf, stripSenderColonPrefix } from '../../../lib/engagement/messageRoles';
import {
  OUTREACH_SOURCES, OUTREACH_UNAVAILABLE_CODE, canonicalHandle, canonicalProfileUrl, decideOutreachSend, effectiveOutreachPolicy,
  outreachLookbackSeconds, outreachMessageHash, outreachRefusalMessage, recipientKey,
  type OutreachAllowBasis, type OutreachRefusalCode, type OutreachRuleDecision, type OutreachSource, type PriorSend, type RecipientKeyKind,
} from './outreachSafeguardPolicy';

export const OUTREACH_SAFEGUARD_ENV = 'OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED';
export const isOutreachSafeguardEnforced = (): boolean => process.env[OUTREACH_SAFEGUARD_ENV] === 'true';
/** Ledger rows read per decision; more is refused (an unread row could be the in-flight one). */
export const OUTREACH_HISTORY_CAP = 200;
/**
 * Review R-6: the most identities one recipient may resolve to (outreach_recipient_sends CHECK and the commit
 * function use the same bound, 20270315000110). More is refused, never truncated: a dropped key could be the one an
 * earlier send was recorded under.
 */
export const OUTREACH_MAX_RECIPIENT_KEYS = 64;
const GOVERNED_ACTION_TYPES: ReadonlySet<string> = new Set(['dm']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OutreachActionInput = {
  id?: string | null;
  organization_id?: string | null;
  platform?: string | null;
  action_type?: string | null;
  target_id?: string | null;
  suggested_text?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type OutreachSafeguardDecision =
  | { allowed: true; code: 'ENFORCEMENT_OFF' | 'NOT_GOVERNED' | 'ALLOWED_SAME_ACTION' | 'ALLOWED'; basis?: OutreachAllowBasis }
  | { allowed: false; code: OutreachRefusalCode; message: string; priorActionId: string | null; retryAfter: string | null }
  | { allowed: false; code: typeof OUTREACH_UNAVAILABLE_CODE; reason: string; message: string; deterministic: boolean };

export type OutreachSafeguardDeps = {
  table?: (name: string) => any;
  rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<unknown>;
  audit?: (event: Parameters<typeof logAuditEvent>[0]) => Promise<unknown>;
  now?: () => number;
  enforced?: () => boolean;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const channelOf = (platform: unknown): string | null => {
  const p = str(platform)?.toLowerCase() ?? null;
  if (!p) return null;
  return p === 'x' ? 'twitter' : /^[a-z_]{2,32}$/.test(p) ? p : null;
};
/**
 * Review N-2: every OUTREACH_SAFEGUARD_UNAVAILABLE reason is one of two kinds.
 *   DETERMINISTIC - a property of the action / recipient that a retry of the SAME row cannot change: the row is
 *     settled terminal ('skipped' + code + reason), never re-offered, and stops counting as in flight;
 *   TRANSIENT - a store that could not be read or written right now: the row is left exactly as it was (unclaimed at
 *     the hand-out, provably unsent; a retryable 'failed' in the executor).
 * An unknown reason is TRANSIENT (never terminalize on a guess).
 */
export const OUTREACH_UNAVAILABLE_DETERMINISTIC: ReadonlySet<string> = new Set([
  'invalid_request',              // org / action id not a uuid, or no usable channel: the row itself is malformed
  // review M-3: only when the row has NO lookup input at all (no target_id, no metadata thread id / url): every store
  // lookup in resolveRecipient keys off those inputs, so no later sync can ever give this row an identity
  'recipient_unresolved',
  'too_many_recipient_identities', // > OUTREACH_MAX_RECIPIENT_KEYS identities (R-6): refused, never truncated
]);
export const OUTREACH_UNAVAILABLE_TRANSIENT: ReadonlySet<string> = new Set([
  'ledger_unreadable', 'policy_unreadable', 'recipient_unreadable', 'prior_actions_unreadable', 'commit_failed', 'threw',
  // review M-3: the live-reservation count falls as the lookback window expires - a later retry can pass
  'history_too_large',
  // review M-3: there IS a lookup input but nothing resolved yet - a later metadata / thread sync can resolve it
  // (unreachable today: any target or metadata thread id adds a key itself; kept so the class is never guessed)
  'recipient_unresolved_retryable',
]);
const unavailable = (reason: string): OutreachSafeguardDecision =>
  ({ allowed: false, code: OUTREACH_UNAVAILABLE_CODE, reason, message: outreachRefusalMessage(OUTREACH_UNAVAILABLE_CODE, null),
     deterministic: OUTREACH_UNAVAILABLE_DETERMINISTIC.has(reason) });

type Resolved = { keys: Map<string, RecipientKeyKind>; inbound: Array<{ atMs: number; hash: string }>; lookupInputs: number };

/** Every identity of the person this DM reaches + the person's own recent messages. null = a read failed. */
async function resolveRecipient(org: string, channel: string, action: OutreachActionInput, table: (n: string) => any): Promise<Resolved | null> {
  const keys = new Map<string, RecipientKeyKind>();
  const add = (kind: RecipientKeyKind, value: string | null) => { if (value) keys.set(recipientKey(channel, kind, value), kind); };
  const addPerson = (url: unknown, handle: unknown) => { add('person_url', canonicalProfileUrl(url)); add('person_handle', canonicalHandle(handle)); };
  const md = action.metadata && typeof action.metadata === 'object' ? action.metadata : null;
  const target = str(action.target_id);
  if (target) {
    if (isPersonProfileUrl(target)) add('person_url', canonicalProfileUrl(target));
    else add(linkedInThreadIdFromUrl(target) ? 'platform_thread' : 'target', linkedInThreadIdFromUrl(target) ?? target);
  }
  const mdThreadId = str(md?.dm_thread_id);
  const mdThreadFromUrl = linkedInThreadIdFromUrl(md?.dm_thread_url);
  add('platform_thread', mdThreadId);
  add('platform_thread', mdThreadFromUrl);
  const [urlKey, handleKey] = PERSON_IDENTITY_KEYS.dm;
  if (md) { add('person_url', canonicalProfileUrl(md[urlKey])); add('person_handle', canonicalHandle(md[handleKey])); }

  const threadCandidates = [...new Set([target, mdThreadId, mdThreadFromUrl, linkedInThreadIdFromUrl(target)].filter((v): v is string => !!v))];
  const persons = await resolveEngagementPersons(org, { platformMessageIds: target ? [target] : [], platformThreadIds: threadCandidates });
  if (persons.ok === false) return null;
  for (const p of persons.value) addPerson(p.profile_url, p.handle);

  const threadIds = new Set<string>();
  if (threadCandidates.length) {
    const { data, error } = await table('engagement_threads').select('id').eq('organization_id', org).in('platform_thread_id', threadCandidates).limit(10);
    if (error) return null;
    for (const t of (data as Array<{ id?: string }>) ?? []) if (t.id) threadIds.add(t.id);
  }
  if (target) {
    const { data, error } = await table('engagement_messages').select('thread_id').eq('organization_id', org).in('platform_message_id', [target]).limit(5);
    if (error) return null;
    for (const m of (data as Array<{ thread_id?: string }>) ?? []) if (m.thread_id) threadIds.add(m.thread_id);
  }
  for (const id of threadIds) add('engagement_thread', id);

  const inbound: Resolved['inbound'] = [];
  if (threadIds.size) {
    const { data, error } = await table('engagement_messages')
      .select('platform, platform_message_id, direction, raw_payload, content, platform_created_at, created_at')
      .eq('organization_id', org).in('thread_id', [...threadIds]).order('platform_created_at', { ascending: false }).limit(50);
    if (error) return null;
    for (const m of (data as Array<Record<string, any>>) ?? []) {
      const raw = m.raw_payload && typeof m.raw_payload === 'object' ? m.raw_payload : {};
      const self = isAuthorSelf({
        platform: m.platform ?? null, platform_message_id: m.platform_message_id ?? null, direction: m.direction ?? null,
        author_self: raw.author_self === true, sender_self: raw.sender_self === true,
        sender_username: raw.sender_username ?? null, sender_profile_url: raw.sender_profile_url ?? null, content: m.content ?? null,
      });
      const atMs = Date.parse(String(m.platform_created_at ?? m.created_at ?? ''));
      if (!self && Number.isFinite(atMs)) inbound.push({ atMs, hash: outreachMessageHash(org, stripSenderColonPrefix(m.content)) });
    }
  }
  return { keys, inbound, lookupInputs: threadCandidates.length + (target ? 1 : 0) };
}

/** Certainty of each earlier reserved send (its action row). 'not_sent' = proven unsent: released, counts for nothing. */
function priorState(row: Record<string, unknown> | undefined, nowMs: number): PriorSend['state'] | 'not_sent' {
  // Review R-5: a reservation whose action row cannot be found is NOT proof of non-sending (no code path deletes
  // community_ai_actions rows; a missing one is an anomaly). Fail safe: it may have been delivered.
  if (!row) return 'uncertain';
  const c = classifyPersistedCertainty(row, nowMs);
  if (c === 'confirmed_sent') return 'sent';
  if (c === 'sent_unconfirmed' || c === 'outcome_unknown') return 'uncertain';
  if (c === 'in_flight') return 'in_flight';
  // confirmed_not_sent: a pending / approved row is QUEUED (it will be handed out), anything else is terminal unsent
  return row.status === 'pending' || row.status === 'approved' ? 'in_flight' : 'not_sent';
}

/**
 * May this outgoing message be sent now? Never throws. Allowed answers reserve the send (atomically) unless the
 * gate is off / the action is not governed.
 */
export async function checkOutreachSafeguard(
  input: { action: OutreachActionInput; source: OutreachSource | string; executionMode?: string | null; followUpApproved?: boolean },
  deps: OutreachSafeguardDeps = {},
): Promise<OutreachSafeguardDecision> {
  try {
    if (!(deps.enforced ?? isOutreachSafeguardEnforced)()) return { allowed: true, code: 'ENFORCEMENT_OFF' };
    // an initiator this gate does not know (rpa_retry, a future one) is treated as automated: never as a human
    const source: OutreachSource = OUTREACH_SOURCES.has(String(input.source)) ? (input.source as OutreachSource) : 'unknown';
    const action = input.action ?? {};
    const org = str(action.organization_id)?.toLowerCase() ?? '';
    const mode = str(input.executionMode)?.toLowerCase() ?? null;
    if (!GOVERNED_ACTION_TYPES.has(String(action.action_type ?? '').trim().toLowerCase()) || mode === 'manual') {
      return { allowed: true, code: 'NOT_GOVERNED' };
    }
    const messageHash = outreachMessageHash(org, action.suggested_text);
    if (!messageHash) return { allowed: true, code: 'NOT_GOVERNED' }; // no message (inbox sync rows): nothing reaches a person
    const actionId = str(action.id)?.toLowerCase() ?? '';
    const channel = channelOf(action.platform);
    if (!UUID.test(org) || !UUID.test(actionId) || !channel) return unavailable('invalid_request');
    const table = deps.table ?? ownedDbTable;
    const rpc = deps.rpc ?? ownedDbRpc;
    const nowMs = (deps.now ?? Date.now)();

    // the same action (executor then hand-out, every chain step, a poll after a reservation): the same send
    const self = await table('outreach_recipient_sends').select('id').eq('organization_id', org).eq('action_id', actionId)
      .eq('decision', 'allowed').is('released_at', null).limit(1).maybeSingle();
    if (self?.error) return unavailable('ledger_unreadable');
    if (self?.data) return { allowed: true, code: 'ALLOWED_SAME_ACTION' };

    const pol = await table('outreach_recipient_policies').select('*').eq('organization_id', org).maybeSingle();
    if (pol?.error) return unavailable('policy_unreadable');
    const policy = effectiveOutreachPolicy(pol?.data ?? null);
    const lookbackS = outreachLookbackSeconds(policy);

    const recipient = await resolveRecipient(org, channel, action, table);
    if (!recipient) return unavailable('recipient_unreadable');
    if (recipient.keys.size === 0) return unavailable(recipient.lookupInputs === 0 ? 'recipient_unresolved' : 'recipient_unresolved_retryable');
    if (recipient.keys.size > OUTREACH_MAX_RECIPIENT_KEYS) return unavailable('too_many_recipient_identities');
    const keys = [...recipient.keys.keys()].sort();

    const ledger = await table('outreach_recipient_sends').select('action_id, message_hash, created_at')
      .eq('organization_id', org).eq('channel', channel).eq('decision', 'allowed').is('released_at', null)
      .overlaps('recipient_keys', keys).gt('created_at', new Date(nowMs - lookbackS * 1000).toISOString())
      .order('created_at', { ascending: false }).limit(OUTREACH_HISTORY_CAP + 1);
    if (ledger?.error) return unavailable('ledger_unreadable');
    const ledgerRows = ((ledger?.data as Array<Record<string, unknown>>) ?? []).filter((r) => String(r.action_id).toLowerCase() !== actionId);
    if (ledgerRows.length > OUTREACH_HISTORY_CAP) return unavailable('history_too_large');
    const seen = [...new Set(ledgerRows.map((r) => String(r.action_id).toLowerCase()))];

    const rowsById = new Map<string, Record<string, unknown>>();
    if (seen.length) {
      const actions = await table('community_ai_actions')
        .select('id, status, skip_reason, execution_result, dispatch_lease_id, dispatch_lease_expires_at')
        .eq('organization_id', org).in('id', seen);
      if (actions?.error) return unavailable('prior_actions_unreadable');
      for (const r of (actions?.data as Array<Record<string, unknown>>) ?? []) rowsById.set(String(r.id).toLowerCase(), r);
    }
    const priors: PriorSend[] = [];
    const released: string[] = [];
    for (const r of ledgerRows) {
      const id = String(r.action_id).toLowerCase();
      const state = priorState(rowsById.get(id), nowMs);
      if (state === 'not_sent') { released.push(id); continue; }
      priors.push({ actionId: id, createdAtMs: Date.parse(String(r.created_at)), messageHash: String(r.message_hash), state });
    }
    const ours = new Set([messageHash, ...priors.map((p) => p.messageHash)]);
    const lastInbound = recipient.inbound.filter((m) => !ours.has(m.hash)).reduce<number | null>((a, m) => (a == null || m.atMs > a ? m.atMs : a), null);

    const decision = decideOutreachSend({
      priors, policy, source: source, messageHash, followUpApproved: input.followUpApproved === true,
      lastInboundAtMs: lastInbound, nowMs,
    });
    // explicit narrowing (the program is not strictNullChecks, so `allowed` alone does not discriminate)
    const refusal = decision.allowed === false ? (decision as Extract<OutreachRuleDecision, { allowed: false }>) : null;
    const basis = decision.allowed === true ? (decision as Extract<OutreachRuleDecision, { allowed: true }>).basis : null;
    const commit = await rpc('outreach_recipient_send_commit', {
      p_organization_id: org, p_channel: channel, p_action_id: actionId, p_recipient_keys: keys, p_message_hash: messageHash,
      p_source: source, p_decision: refusal ? 'refused' : 'allowed',
      p_code: refusal ? refusal.code : `ALLOWED_${String(basis).toUpperCase()}`,
      p_seen_action_ids: [...new Set([...seen, ...released])], p_release_action_ids: [...new Set(released)], p_lookback_seconds: lookbackS,
    });
    const answer = commit as { data?: unknown; error?: unknown } | null;
    const row = answer && answer.error == null ? (Array.isArray(answer.data) ? answer.data[0] : answer.data) as Record<string, unknown> | undefined : undefined;
    const outcome = row ? String(row.outcome ?? '') : '';

    const audit = deps.audit ?? logAuditEvent;
    const refuse = (code: OutreachRefusalCode, priorActionId: string | null, retryAfterMs: number | null): OutreachSafeguardDecision => {
      void Promise.resolve(audit({
        operation: 'INSERT', table: 'outreach_safeguard_refused', companyId: org, userId: 'system', success: false,
        errorMessage: `Outreach safeguard refused a ${channel} message: ${code}`,
        metadata: { code, action_id: actionId, prior_action_id: priorActionId, source: source, channel, key_kinds: [...new Set(recipient.keys.values())] },
      })).catch(() => {});
      return { allowed: false, code, message: outreachRefusalMessage(code, retryAfterMs), priorActionId, retryAfter: retryAfterMs != null ? new Date(retryAfterMs).toISOString() : null };
    };
    if (refusal) return refuse(refusal.code, refusal.priorActionId, refusal.retryAfterMs);
    if (outcome === 'reserved') return { allowed: true, code: 'ALLOWED', basis: basis as OutreachAllowBasis };
    if (outcome === 'already_reserved') return { allowed: true, code: 'ALLOWED_SAME_ACTION' };
    if (outcome === 'conflict') return refuse('RECIPIENT_SEND_IN_FLIGHT', row?.conflict_action_id ? String(row.conflict_action_id) : null, null);
    return unavailable('commit_failed');
  } catch {
    return unavailable('threw');
  }
}

/** The executor's answer for a refusal (persisted: refusal -> terminal 'skipped' + skip_reason code; unavailable -> 'failed'). */
export function outreachRefusalExecutionResult(d: Extract<OutreachSafeguardDecision, { allowed: false }>) {
  if (d.code === OUTREACH_UNAVAILABLE_CODE) {
    // review N-2: a deterministic reason is terminal (a retry of this row cannot change it); a transient one stays retryable
    return d.deterministic
      ? { ok: false as const, status: 'skipped' as const, reason: d.code, error: { code: d.code, message: d.message, reason: d.reason, deterministic: true } }
      : { ok: false as const, status: 'failed' as const, error: { code: d.code, message: d.message, reason: d.reason, deterministic: false } };
  }
  return {
    ok: false as const, status: 'skipped' as const, reason: d.code,
    error: { code: d.code, message: d.message, prior_action_id: d.priorActionId, retry_after: d.retryAfter },
  };
}

/**
 * Extension hand-out: a REFUSAL or a DETERMINISTIC unavailable reason terminalizes the pending row as 'skipped' + skip_reason
 * (auditable, never re-offered); a TRANSIENT unavailable reason leaves it unclaimed (provably unsent, offered again).
 * Never throws.
 */
export async function settleHandoutOutreachRefusal(
  row: { id: string; target_id?: string | null; execution_correlation_id?: string | null },
  organizationId: string,
  d: Extract<OutreachSafeguardDecision, { allowed: false }>,
): Promise<void> {
  if (d.code === OUTREACH_UNAVAILABLE_CODE && !d.deterministic) return; // transient: unclaimed, provably unsent, offered again
  try {
    const { persistExecutionResult } = await import('../communityAiExecutionResultService');
    const { randomUUID } = await import('crypto');
    await persistExecutionResult({
      actionId: row.id, organizationId, correlationId: row.execution_correlation_id ?? randomUUID(), expectedFromStatuses: ['pending'],
      result: {
        ...outreachRefusalExecutionResult(d),
        response: { source: 'extension_commands', gate: 'outreach_safeguard' },
        execution_mode: 'browser',
      } as any,
    });
  } catch (err: any) {
    console.warn('[outreachSafeguard] hand-out refusal persist failed:', err?.message || err);
  }
}
