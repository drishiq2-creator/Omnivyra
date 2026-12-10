import { createHash, createHmac } from 'crypto';
import { supabase } from '../db/supabaseClient';
import { getRequestContext } from './requestContext';
import { ownedDbTable } from '../db/writeOwner';
import { enqueueEmailJob } from './emailJobsService';
import { logger } from './logger';
import { config } from '@/config';
import { getCanonicalAppUrl } from '../config/getCanonicalAppUrl';
import { SigningSecretUnavailableError } from '../auth/signingSecrets';

const INVITE_EXPIRY_DAYS = 7;

function getAppUrl(): string {
  return getCanonicalAppUrl();
}

/**
 * The HMAC secret for invitation tokens — shared by createInvitation and the super-admin
 * resend route (which rebuilds the same token), so there is exactly one resolver.
 *
 * SEC91-B1: INVITATION_TOKEN_SECRET only (trimmed, as before). The chain used to fall back
 * to the Supabase service-role API key and then to a literal committed to this repository.
 * Production sets INVITATION_TOKEN_SECRET, so every issued token keeps resolving; an
 * unconfigured deployment now fails closed instead of signing with a known value.
 */
export function getInvitationSigningSecret(): string {
  const secret = config.INVITATION_TOKEN_SECRET?.trim();
  if (!secret) throw new SigningSecretUnavailableError('invitation tokens', ['INVITATION_TOKEN_SECRET']);
  return secret;
}

function getInvitationSecret(): string {
  return getInvitationSigningSecret();
}

export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function buildInvitationToken(email: string, companyId: string, idempotencyKey?: string): string {
  const basis = [email.toLowerCase(), companyId, idempotencyKey ?? createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex')].join(':');
  return createHmac('sha256', getInvitationSecret()).update(basis).digest('hex');
}

/**
 * Revokes the pending invitations that would block a new one under
 * invitations_active_unique (one pending invitation per lower(email), company).
 *
 * Default: only EXPIRED pending invitations are revoked.
 * supersedeActive: every pending invitation is revoked — the new invitation
 * replaces it (a re-invite). The superseded link stops working, and its queued
 * email, if not yet sent, is skipped by the drain (/api/cron/email-jobs).
 */
/**
 * Revoke the invitations a new one replaces: expired ones always, and (supersedeActive) still-pending ones.
 * Returns the revoke stamp and the ids THIS call revoked, so a failed insert can restore exactly those (NB-1).
 */
async function normalizeInvitationState(
  email: string,
  companyId: string,
  supersedeActive = false,
): Promise<{ revokedAt: string; revokedIds: string[] }> {
  const now = new Date().toISOString();

  let revoke = ownedDbTable('invitations')
    .update({ revoked_at: now })
    .eq('company_id', companyId)
    .eq('email', email.toLowerCase())
    .is('accepted_at', null)
    .is('revoked_at', null);
  if (!supersedeActive) revoke = revoke.lt('expires_at', now);

  const { data, error, status } = await revoke.select('id') as {
    data: unknown; error: { message?: string; code?: string } | null; status?: number;
  };

  // A refusal with a database code did not run: proven failed, nothing revoked.
  if (error && typeof error.code === 'string' && error.code !== '') {
    throw new Error(`INVITATION_NORMALIZE_FAILED:${error.message}`);
  }
  // #513 G2 B1: a lost or unproven answer (no code, a non-200, no row list) may have COMMITTED the revoke. Refuse
  // before any insert, and never as 'none': with supersedeActive a live invitation may now be revoked.
  if (error || status !== 200 || !Array.isArray(data)) {
    throw Object.assign(new Error('INVITATION_NORMALIZE_UNCONFIRMED'), {
      previousInvitation: (supersedeActive ? 'unconfirmed' : 'none') as PreviousInvitationOutcome,
    });
  }
  const revokedIds = (data as Array<{ id?: unknown }>)
    .map((r) => r?.id).filter((id): id is string => typeof id === 'string');
  return { revokedAt: now, revokedIds };
}

/**
 * What happened to the invitations a failed re-invite had revoked (#513 CI, 2026-12-10):
 *  - 'none': this call revoked nothing;
 *  - 'restored': every invitation it revoked is live again (proven by the rows the update returned);
 *  - 'not_restored_newer_exists': the database refused or matched fewer rows - an invitation created meanwhile is the
 *    live one (invitations_active_unique), or the revoked one was accepted / revoked again by someone else;
 *  - 'unconfirmed': the restore errored, threw or did not prove its rows - it may or may not have applied, so the
 *    earlier invitation may no longer work.
 */
export type PreviousInvitationOutcome = 'none' | 'restored' | 'not_restored_newer_exists' | 'unconfirmed';
/**
 * #513 G NB-1: the new invitation was not created, so the pending ones this call revoked are made live again. Only
 * those ids, only while they still carry THIS call's stamp and are still unaccepted, so nothing revoked or accepted
 * by anyone else is revived. A restore that collides with an invitation created meanwhile (invitations_active_unique)
 * is refused by the database, which is correct: that newer invitation is the live one.
 * #513 CI: never throws, and the outcome is PROVEN (exact rows), never assumed; anything but 'none' / 'restored' is
 * logged at error level and surfaced to the caller.
 */
async function restoreSupersededInvitations(
  companyId: string,
  revoked: { revokedAt: string; revokedIds: string[] },
  supersedeActive: boolean,
): Promise<PreviousInvitationOutcome> {
  if (revoked.revokedIds.length === 0) return 'none';
  let outcome: PreviousInvitationOutcome;
  let dbCode: string | null = null;
  try {
    const answer = await ownedDbTable('invitations')
      .update({ revoked_at: null })
      .in('id', revoked.revokedIds)
      .eq('company_id', companyId)
      .eq('revoked_at', revoked.revokedAt)
      .is('accepted_at', null)
      .select('id') as { data: unknown; error: { code?: string } | null; status?: number };
    dbCode = answer.error?.code ?? null;
    if (answer.error) {
      // 23505 rolls the whole statement back: proven not applied, and a newer live invitation exists.
      outcome = answer.error.code === '23505' ? 'not_restored_newer_exists' : 'unconfirmed';
    } else if (answer.status !== 200 || !Array.isArray(answer.data)) {
      outcome = 'unconfirmed';
    } else {
      const back = new Set((answer.data as Array<{ id?: unknown }>).map((r) => r?.id));
      outcome = revoked.revokedIds.every((id) => back.has(id)) ? 'restored' : 'not_restored_newer_exists';
    }
  } catch {
    outcome = 'unconfirmed';
  }
  if (outcome !== 'restored') {
    // G2 N2: a supersede revoked LIVE invitations (error); otherwise only expired ones were revoked (warn).
    const detail = { outcome, ids: revoked.revokedIds, companyId, code: dbCode, supersedeActive };
    if (supersedeActive) logger.error('invitation_restore_not_proven', detail);
    else logger.warn('invitation_restore_not_proven', detail);
  }
  return outcome;
}

async function findExistingByIdempotencyKey(idempotencyKey: string): Promise<{ id: string; expires_at: string } | null> {
  const { data, error } = await ownedDbTable('invitations')
    .select('id, expires_at')
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  if (error) {
    throw new Error(`INVITATION_LOOKUP_FAILED:${error.message}`);
  }

  return (data as { id: string; expires_at: string } | null) ?? null;
}

export async function createInvitation(input: {
  email: string;
  companyId: string;
  role: string;
  invitedBy: string | null;
  idempotencyKey?: string;
  /** Replace a still-pending invitation for the same email + company (re-invite). */
  supersedeActive?: boolean;
}): Promise<{ id: string; rawToken: string; inviteLink: string; expiresAt: string; replayed: boolean }> {
  const normalizedEmail = input.email.toLowerCase();
  const ctx = getRequestContext();
  const effectiveIdempotencyKey = input.idempotencyKey ?? ctx.idempotencyKey ?? null;

  if (effectiveIdempotencyKey) {
    const existing = await findExistingByIdempotencyKey(effectiveIdempotencyKey);
    if (existing) {
      const rawToken = buildInvitationToken(normalizedEmail, input.companyId, effectiveIdempotencyKey);
      return {
        id: existing.id,
        rawToken,
        inviteLink: `${getAppUrl()}/auth/accept-invite?token=${rawToken}`,
        expiresAt: existing.expires_at,
        replayed: true,
      };
    }
  }

  const superseded = await normalizeInvitationState(normalizedEmail, input.companyId, input.supersedeActive === true);

  const rawToken = buildInvitationToken(normalizedEmail, input.companyId, effectiveIdempotencyKey ?? undefined);
  const tokenHash = hashInvitationToken(rawToken);
  const expiresAt = new Date(Date.now() + INVITE_EXPIRY_DAYS * 86_400_000).toISOString();

  const { data, error } = await ownedDbTable('invitations')
    .insert({
      email: normalizedEmail,
      company_id: input.companyId,
      role: input.role,
      token_hash: tokenHash,
      invited_by: input.invitedBy,
      expires_at: expiresAt,
      accepted_at: null,
      revoked_at: null,
      token_consumed_at: null,
      idempotency_key: effectiveIdempotencyKey,
    })
    .select('id')
    .single();

  if (error || !data?.id) {
    // #513 G NB-1: no new invitation was created, so the ones this call revoked go live again (also on the replay
    // path below: a replayed re-invite must not leave its own original invitation revoked).
    const previousInvitation = await restoreSupersededInvitations(input.companyId, superseded, input.supersedeActive === true);
    // #513 G2 N3: no error but no row = the insert's answer was lost; the invitation may exist. Never "not created".
    if (!error) {
      throw Object.assign(new Error('INVITATION_CREATE_UNCONFIRMED'), { previousInvitation });
    }
    if (error.code === '23505' && effectiveIdempotencyKey) {
      let existing: { id: string; expires_at: string } | null;
      try {
        existing = await findExistingByIdempotencyKey(effectiveIdempotencyKey);
      } catch (lookupErr) {
        // G2 N4: the earlier invitation's fate rides on this error too.
        throw Object.assign(lookupErr instanceof Error ? lookupErr : new Error(String(lookupErr)), { previousInvitation });
      }
      if (existing) {
        // #513 CI / G2 N2: this request's supersede may have revoked THAT invitation. If it did, the replay is a
        // success only when the restore was proven; never a success with a possibly revoked link.
        if (superseded.revokedIds.includes(existing.id) && previousInvitation !== 'restored') {
          throw Object.assign(new Error('INVITATION_REPLAY_UNCONFIRMED'), { previousInvitation });
        }
        return {
          id: existing.id,
          rawToken,
          inviteLink: `${getAppUrl()}/auth/accept-invite?token=${rawToken}`,
          expiresAt: existing.expires_at,
          replayed: true,
        };
      }
    }
    // The Postgres code is kept on the error so a route can answer a 23505
    // (a concurrent invitation won invitations_active_unique) without echoing
    // the raw constraint text. The message is unchanged for existing callers.
    const createError = new Error(error?.message || 'INVITATION_CREATE_FAILED') as Error & {
      code?: string;
      previousInvitation?: PreviousInvitationOutcome;
    };
    if (error?.code) createError.code = error.code;
    // #513 CI: the caller's answer says what happened to the earlier invitation, never implies it is still valid.
    createError.previousInvitation = previousInvitation;
    throw createError;
  }

  const inviteLink = `${getAppUrl()}/auth/accept-invite?token=${rawToken}`;
  return { id: data.id as string, rawToken, inviteLink, expiresAt, replayed: false };
}

/**
 * Phase 2.A.1 — async delivery.
 *
 * Previously called `sendInvite` synchronously and threw on failure (which
 * the caller would translate to a 500 + invitation revoke). The async
 * pipeline replaces that with an email_jobs enqueue: the row is created
 * atomically alongside the invitation, the cron worker drains it with
 * exponential backoff + dead-lettering, and delivery state is observable
 * via /api/super-admin/invitations.
 *
 * Behavior preserved:
 *   - return shape is unchanged (callers see `{ id, inviteLink, expiresAt,
 *     replayed }` — only the "did the email leave the building" semantic
 *     changed from "yes, synchronously" to "yes, queued").
 *
 * Behavior changed:
 *   - we no longer auto-revoke the invitation on send failure, because
 *     there IS no synchronous send. If the enqueue itself fails (rare —
 *     DB error), we revoke and throw, matching the old contract.
 */
export async function createAndSendInvitation(input: {
  email: string;
  companyId: string;
  role: string;
  invitedBy: string | null;
  idempotencyKey?: string;
  /** See createInvitation. */
  supersedeActive?: boolean;
}): Promise<{ id: string; inviteLink: string; expiresAt: string; replayed: boolean; emailJobId: string; emailJobReplayed: boolean }> {
  const invitation = await createInvitation(input);
  const requestIdempotencyKey = input.idempotencyKey ?? getRequestContext().idempotencyKey ?? null;
  const correlationId = requestIdempotencyKey ?? `invitation:${invitation.id}`;

  // Best-effort lookups for the email body — null is acceptable for both.
  let companyName: string | null = null;
  let recipientName: string | null = null;
  try {
    const { data: companyRow } = await supabase
      .from('companies')
      .select('name')
      .eq('id', input.companyId)
      .maybeSingle();
    companyName = (companyRow as any)?.name ?? null;

    const { data: userRow } = await supabase
      .from('users')
      .select('name')
      .eq('email', input.email.toLowerCase())
      .maybeSingle();
    recipientName = (userRow as any)?.name ?? null;
  } catch (err: any) {
    logger.warn('invitation_metadata_lookup_failed', {
      invitationId: invitation.id,
      message: err?.message ?? String(err),
    });
  }

  let enqueued: { jobId: string; replayed: boolean };
  try {
    enqueued = await enqueueEmailJob({
      templateKey: 'team_invite_magic_link',
      recipientEmail: input.email.toLowerCase(),
      invitationId: invitation.id,
      correlationId,
      idempotencyKey: requestIdempotencyKey
        ? `${requestIdempotencyKey}:email:magic_link`
        : undefined,
      payload: {
        recipientEmail: input.email.toLowerCase(),
        recipientName,
        companyName,
        role: input.role,
        inviteUrl: invitation.inviteLink,
        invitationId: invitation.id,
        correlationId,
      },
    });
  } catch (error: any) {
    // Enqueue failure is rare (DB-level) — match the old contract by
    // revoking a freshly-created invitation and rethrowing. Replayed
    // invitations are left alone (the original enqueue may still drain).
    if (!invitation.replayed) {
      await ownedDbTable('invitations')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', invitation.id);
    }
    throw error;
  }

  return {
    id: invitation.id,
    inviteLink: invitation.inviteLink,
    expiresAt: invitation.expiresAt,
    replayed: invitation.replayed,
    emailJobId: enqueued.jobId,
    emailJobReplayed: enqueued.replayed,
  };
}
