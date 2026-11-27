/**
 * TPIG agreement notices (Phase B, Workstream E) - built on the EXISTING email outbox (email_jobs + the
 * /api/cron/email-jobs drain + the send-transactional-email Edge Function). No new notification system.
 *
 * - One email_jobs row per registered Company Admin of the tenant (active user_company_roles rows whose role is
 *   COMPANY_ADMIN or its 'ADMIN' alias, matching the database authority check of tpig_record_acceptance).
 * - Idempotency key `tpig:<consentRecordId>:<event>:<userId>`: a retry never duplicates a notice, and nothing here
 *   writes or replays an acceptance.
 * - Recipient allowlist (emailRecipientAllowlist.ts): outside VERCEL_ENV=production only allowlisted test addresses
 *   are deliverable. A blocked recipient is recorded as a visible SKIPPED row (never silently dropped); the drain
 *   checks again before sending.
 * - Content: a SECURE LINK to the authenticated tenant history page - never a signed storage URL, never an
 *   attachment. Wording: "Third-party platform: <name>" and "Integration provided by: Omnivyra — Drishiq Labs Private
 *   Limited"; no affiliation or endorsement is implied.
 * - Delivery status / attempts / timestamps are the existing email_jobs columns (listNoticeDeliveries).
 */
import { normalizeRole, Role } from '../rbacPrimitives';
import { ownedDbTable } from '../../db/writeOwner';
import { getCanonicalAppUrl } from '../../config/getCanonicalAppUrl';
import {
  enqueueEmailJob, TPIG_AGREEMENT_NOTICE_TEMPLATE, type TpigAgreementNoticePayload,
} from '../emailJobsService';
import { type RecipientBlockReason, tpigRecipientDecision } from './emailRecipientAllowlist';
import { formatInTimezone, platformDisplayName } from './agreementDocumentRenderer';
import type { AgreementDocumentRow } from './integrationAgreementLedger';
import type { PostCommitContext } from './acceptanceService';

export const TPIG_NOTICE_EVENTS = ['accepted', 'withdrawn', 'superseded'] as const;
export type TpigNoticeEvent = (typeof TPIG_NOTICE_EVENTS)[number];
export const TPIG_SUPPORT_EMAIL = 'support@omnivyra.com';
export const TPIG_HISTORY_PATH = '/settings/integration-governance';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TpigNoticeFailed extends Error {
  constructor(readonly reason: 'invalid_input' | 'unreadable' | 'document_not_found' | 'consent_not_found') {
    super(`tpig notice failed: ${reason}`);
    this.name = 'TpigNoticeFailed';
  }
}

export const noticeIdempotencyKey = (consentRecordId: string, event: TpigNoticeEvent, userId: string): string =>
  `tpig:${consentRecordId.toLowerCase()}:${event}:${userId.toLowerCase()}`;

function answeredRows(res: unknown): unknown[] | null {
  const { data, error, status } = (res ?? {}) as { data?: unknown; error?: unknown; status?: number };
  if (error || (status !== 200 && status !== 206) || !Array.isArray(data)) return null;
  return data;
}

export interface TpigAdminRecipient { userId: string; email: string | null; name: string | null; role: string }

/**
 * Every ACTIVE Company Admin of the company, including rows whose role is the 'ADMIN' alias (getCompanyAdmins in
 * companyMatchService.ts matches 'COMPANY_ADMIN' only and is deliberately left unchanged). One entry per user.
 * An unreadable read is 'unreadable', never [].
 */
export async function resolveTpigNoticeRecipients(organizationId: string): Promise<TpigAdminRecipient[] | 'unreadable'> {
  if (!UUID.test(String(organizationId))) return 'unreadable';
  try {
    const rolesRes = await ownedDbTable('user_company_roles').select('user_id, role, status')
      .eq('company_id', organizationId).eq('status', 'active');
    const roles = answeredRows(rolesRes);
    if (!roles) return 'unreadable';
    const byUser = new Map<string, string>();
    for (const r of roles as Array<{ user_id?: unknown; role?: unknown; status?: unknown }>) {
      if (typeof r.user_id !== 'string' || r.status !== 'active') continue;
      // Re-review SF-6: the SAME normalisation as the acceptance authority check (isTenantCompanyAdmin -> normalizeRole),
      // so every admin who may accept also receives the notice (CompanyAdmin, 'company admin', ADMIN, ...).
      const role = typeof r.role === 'string' ? r.role : '';
      if (normalizeRole(role) === Role.COMPANY_ADMIN && !byUser.has(r.user_id)) byUser.set(r.user_id, 'COMPANY_ADMIN');
    }
    if (byUser.size === 0) return [];
    const usersRes = await ownedDbTable('users').select('id, email, name').in('id', [...byUser.keys()]);
    const users = answeredRows(usersRes);
    if (!users) return 'unreadable';
    const info = new Map<string, { email: string | null; name: string | null }>();
    for (const u of users as Array<{ id?: unknown; email?: unknown; name?: unknown }>) {
      if (typeof u.id === 'string') {
        info.set(u.id, { email: typeof u.email === 'string' && u.email.trim() ? u.email.trim() : null, name: typeof u.name === 'string' ? u.name : null });
      }
    }
    return [...byUser.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([userId, role]) => ({ userId, role, email: info.get(userId)?.email ?? null, name: info.get(userId)?.name ?? null }));
  } catch {
    return 'unreadable';
  }
}

async function loadDocumentByConsent(organizationId: string, consentRecordId: string): Promise<AgreementDocumentRow | null | 'unreadable'> {
  try {
    const res = await ownedDbTable('integration_agreement_documents').select('*')
      .eq('organization_id', organizationId).eq('consent_record_id', consentRecordId).limit(1);
    const rows = answeredRows(res);
    if (!rows) return 'unreadable';
    return (rows[0] as AgreementDocumentRow | undefined) ?? null;
  } catch {
    return 'unreadable';
  }
}

async function loadRevokedAt(organizationId: string, consentRecordId: string): Promise<string | null | 'unreadable'> {
  try {
    const res = await ownedDbTable('consent_records').select('id, revoked_at')
      .eq('organization_id', organizationId).eq('id', consentRecordId).limit(1);
    const rows = answeredRows(res);
    if (!rows) return 'unreadable';
    const r = rows[0] as { revoked_at?: unknown } | undefined;
    if (!r) return null;
    return typeof r.revoked_at === 'string' ? r.revoked_at : null;
  } catch {
    return 'unreadable';
  }
}

async function loadCompanyName(organizationId: string, fallback: string): Promise<string> {
  try {
    const res = await ownedDbTable('companies').select('name').eq('id', organizationId).limit(1);
    const rows = answeredRows(res);
    const n = (rows?.[0] as { name?: unknown } | undefined)?.name;
    return typeof n === 'string' && n.trim() ? n.trim() : fallback;
  } catch {
    return fallback;
  }
}

export type NoticeOutcome =
  | { userId: string; outcome: 'queued' | 'replayed' | 'skipped'; jobId: string; skipReason?: string }
  | { userId: string; outcome: 'no_email' }
  | { userId: string; outcome: 'enqueue_failed' };

export interface EnqueueNoticesInput {
  organizationId: string;
  consentRecordId: string;
  event: TpigNoticeEvent;
  /** The instant of the event (withdrawn: the ledger's revoked_at is used when present; superseded: default now). */
  occurredAt?: Date;
}

export interface NoticeDeps {
  appUrl?: () => string;
  now?: () => Date;
  env?: Readonly<Record<string, string | undefined>>;
  enqueue?: typeof enqueueEmailJob;
}

/** Queue one notice per registered Company Admin. Never creates, replays or changes an acceptance. */
export async function enqueueAgreementNotices(input: EnqueueNoticesInput, deps: NoticeDeps = {}): Promise<{
  event: TpigNoticeEvent; recipients: number; outcomes: NoticeOutcome[];
}> {
  if (!UUID.test(String(input.organizationId)) || !UUID.test(String(input.consentRecordId))
    || !(TPIG_NOTICE_EVENTS as readonly string[]).includes(input.event)) {
    throw new TpigNoticeFailed('invalid_input');
  }
  const doc = await loadDocumentByConsent(input.organizationId, input.consentRecordId);
  if (doc === 'unreadable') throw new TpigNoticeFailed('unreadable');
  if (!doc) throw new TpigNoticeFailed('document_not_found');

  let occurredIso: string;
  if (input.event === 'accepted') {
    occurredIso = new Date(doc.accepted_at).toISOString();
  } else if (input.event === 'withdrawn') {
    const revokedAt = await loadRevokedAt(input.organizationId, input.consentRecordId);
    if (revokedAt === 'unreadable') throw new TpigNoticeFailed('unreadable');
    occurredIso = revokedAt ? new Date(revokedAt).toISOString() : (input.occurredAt ?? (deps.now ?? (() => new Date()))()).toISOString();
  } else {
    occurredIso = (input.occurredAt ?? (deps.now ?? (() => new Date()))()).toISOString();
  }

  const admins = await resolveTpigNoticeRecipients(input.organizationId);
  if (admins === 'unreadable') throw new TpigNoticeFailed('unreadable');

  const appUrl = (deps.appUrl ?? getCanonicalAppUrl)().replace(/\/+$/, '');
  const companyName = await loadCompanyName(input.organizationId, doc.legal_company_name);
  const base: Omit<TpigAgreementNoticePayload, 'recipientEmail'> = {
    organizationId: input.organizationId,
    consentRecordId: input.consentRecordId,
    documentId: doc.id,
    event: input.event,
    companyName,
    platformName: doc.provider_display_name ?? platformDisplayName(doc.provider_key),
    integrationName: doc.integration_name ?? 'General third-party integration acknowledgement',
    acceptedByName: doc.accepted_by_name,
    occurredAt: formatInTimezone(occurredIso, doc.accepted_timezone),
    occurredAtIso: occurredIso,
    agreementId: doc.agreement_id,
    agreementVersion: doc.agreement_version,
    fingerprint: doc.text_sha256,
    historyUrl: `${appUrl}${TPIG_HISTORY_PATH}?document=${encodeURIComponent(doc.id)}`,
    supportEmail: TPIG_SUPPORT_EMAIL,
  };

  const enqueue = deps.enqueue ?? enqueueEmailJob;
  const outcomes: NoticeOutcome[] = [];
  for (const admin of admins) {
    if (!admin.email) { outcomes.push({ userId: admin.userId, outcome: 'no_email' }); continue; }
    const decision = tpigRecipientDecision(admin.email, deps.env ?? process.env);
    // Explicit (the repo compiles with strict:false, where the boolean discriminant does not narrow).
    const blockedReason = decision.deliverable === true ? null : (decision as { reason: RecipientBlockReason }).reason;
    const key = noticeIdempotencyKey(input.consentRecordId, input.event, admin.userId);
    try {
      const r = await enqueue({
        templateKey: TPIG_AGREEMENT_NOTICE_TEMPLATE,
        recipientEmail: admin.email,
        payload: { ...base, recipientEmail: admin.email.toLowerCase() },
        invitationId: null,
        correlationId: `tpig:${input.consentRecordId.toLowerCase()}`,
        idempotencyKey: key,
        ...(blockedReason === null ? {} : { skipReason: blockedReason }),
      });
      outcomes.push(r.replayed
        ? { userId: admin.userId, outcome: 'replayed', jobId: r.jobId }
        : r.status === 'skipped'
          ? { userId: admin.userId, outcome: 'skipped', jobId: r.jobId, skipReason: blockedReason ?? undefined }
          : { userId: admin.userId, outcome: 'queued', jobId: r.jobId });
    } catch {
      outcomes.push({ userId: admin.userId, outcome: 'enqueue_failed' });
    }
  }
  if (outcomes.some((o) => o.outcome === 'enqueue_failed')) {
    // Reported to the post-commit runner as a failure (retrying is safe: the keys make it idempotent).
    const err = new Error('tpig notice: one or more notices could not be queued') as Error & { outcomes?: NoticeOutcome[] };
    err.outcomes = outcomes;
    throw err;
  }
  return { event: input.event, recipients: admins.length, outcomes };
}

/** Post-commit hook for acceptIntegrationAgreement. */
export function acceptanceNoticeHook(deps: NoticeDeps = {}) {
  return {
    name: 'queue_acceptance_notices',
    run: (ctx: PostCommitContext) => enqueueAgreementNotices(
      { organizationId: ctx.organizationId, consentRecordId: ctx.result.consentRecordId, event: 'accepted' }, deps),
  };
}

/** Post-commit hook for withdrawIntegrationAgreement (it runs only after a real withdrawal). */
export function withdrawalNoticeHook(deps: NoticeDeps = {}) {
  return {
    name: 'queue_withdrawal_notices',
    run: (ctx: PostCommitContext) => enqueueAgreementNotices(
      { organizationId: ctx.organizationId, consentRecordId: ctx.result.consentRecordId, event: 'withdrawn' }, deps),
  };
}

export interface NoticeDelivery {
  jobId: string;
  event: string;
  recipientEmail: string;
  /** 'skipped' = blocked by the recipient allowlist (recorded, never sent). */
  status: 'pending' | 'processing' | 'sent' | 'failed' | 'dead' | 'skipped';
  attempts: number;
  maxRetries: number;
  lastError: string | null;
  createdAt: string | null;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  sentAt: string | null;
  deadLetteredAt: string | null;
}

/**
 * The delivery history of one acceptance's notices, for the tenant history page. Tenant-scoped: the consent record
 * must have a document of THIS company (a foreign id answers null), and every returned job's payload names this
 * company. An unreadable read is 'unreadable', never [].
 */
export async function listNoticeDeliveries(organizationId: string, consentRecordId: string): Promise<NoticeDelivery[] | null | 'unreadable'> {
  if (!UUID.test(String(organizationId)) || !UUID.test(String(consentRecordId))) return null;
  const doc = await loadDocumentByConsent(organizationId, consentRecordId);
  if (doc === 'unreadable') return 'unreadable';
  if (!doc) return null;
  try {
    const res = await ownedDbTable('email_jobs')
      .select('id, idempotency_key, recipient_email, status, retry_count, max_retries, last_error, created_at, last_attempt_at, next_attempt_at, sent_at, dead_lettered_at, payload')
      .eq('job_type', TPIG_AGREEMENT_NOTICE_TEMPLATE)
      .like('idempotency_key', `tpig:${consentRecordId.toLowerCase()}:%`)
      .order('created_at', { ascending: true })
      .limit(500);
    const rows = answeredRows(res);
    if (!rows) return 'unreadable';
    return (rows as Array<Record<string, unknown>>)
      .filter((r) => String((r.payload as { organizationId?: unknown } | null)?.organizationId ?? '').toLowerCase() === organizationId.toLowerCase())
      .map((r) => {
        const lastError = typeof r.last_error === 'string' ? r.last_error : null;
        const raw = String(r.status);
        const status = (raw === 'dead' && lastError?.startsWith('SKIPPED:') ? 'skipped' : raw) as NoticeDelivery['status'];
        const key = String(r.idempotency_key ?? '');
        return {
          jobId: String(r.id), event: key.split(':')[2] ?? '', recipientEmail: String(r.recipient_email ?? ''),
          status, attempts: Number(r.retry_count ?? 0), maxRetries: Number(r.max_retries ?? 0), lastError,
          createdAt: (r.created_at as string) ?? null, lastAttemptAt: (r.last_attempt_at as string) ?? null,
          nextAttemptAt: (r.next_attempt_at as string) ?? null, sentAt: (r.sent_at as string) ?? null,
          deadLetteredAt: (r.dead_lettered_at as string) ?? null,
        };
      });
  } catch {
    return 'unreadable';
  }
}

