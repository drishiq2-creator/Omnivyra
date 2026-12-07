import fs from 'fs/promises';
import path from 'path';
import { ownedDbTable } from '../../db/writeOwner';
import {
  decryptWithKeyRingDetailed,
  encryptWithKeyRing,
  loadEncryptionKeyRing,
  type EncryptionKeyRing,
} from '../../auth/encryptionKeyRing';
import { ENCRYPTED_CREDENTIAL_PATTERN } from '../../security/credentialSafety';
import { recordAuditEvent } from '../auditEventService';
import { checkRpaSessionBinding } from './rpaSessionBinding';

/**
 * RPA tenant session store (owner decision D2, 2026-11-28). Playwright's `storageState`
 * is a JSON blob holding cookies + localStorage — live platform session credentials.
 *
 * ONE store, ONE table: `rpa_sessions`, keyed by
 *   (organization_id, platform, provider_account_id)       — migration 20270315000010.
 * A tenant may hold several provider accounts; no account's session can stand in for
 * another's, and no tenant's for another tenant's.
 *
 * At rest the blob is ENCRYPTED with the shared ENCRYPTION_KEY key ring
 * (backend/auth/encryptionKeyRing — the same ring credentialEncryption and tokenStore
 * use). rpa_sessions.storage_state holds only an envelope:
 *
 *   { format: 'omnivyra.rpa_session.v1', alg: 'aes-256-gcm',
 *     ciphertext: '<iv>:<tag>:<data>' (or 'k1:<keyId>:<iv>:<tag>:<data>'),
 *     account_tier_verified: false }
 *
 * and rpa_sessions.encryption_key_id records the ring key id that sealed it (rotation).
 * The plaintext inside the ciphertext is { organization_id, platform,
 * provider_account_id, state } and is checked on restore, so a ciphertext copied onto
 * another tenant's / account's row is refused. The database refuses anything that is not
 * an envelope or a content-free marker (CHECK rpa_sessions_at_rest_chk).
 *
 * Lifecycle (rpa_sessions.session_state):
 *   active           a usable envelope;
 *   reauth_required  marker { format: 'omnivyra.rpa_session.invalidated', reason, invalidated_at }
 *                    — expired, login wall, legacy plaintext, unbound … ; new login needed;
 *   revoked          marker { format: 'omnivyra.rpa_session.revoked', reason, revoked_at }
 *                    — disconnected. A new login (saveRpaSession) replaces either marker.
 * Moving to a marker WIPES the ciphertext, PROVES it by reading the updated row back and
 * AUDITS one audit_events row (the tenantCredentialDisconnect pattern). Never the secret.
 *
 * Fail-closed rules:
 *   - No filesystem copy is written and none is read. Legacy plaintext files under
 *     $RPA_SESSION_DIR || tmp/rpa-sessions are deleted (best effort) on save / wipe.
 *   - Key ring misconfigured → save THROWS before any write; nothing is stored in clear.
 *   - DB write error → save THROWS; there is no fallback store.
 *   - Restore refuses (no state is returned) for: non-active state, marker, plaintext,
 *     expired, undecryptable, key-id mismatch, org / platform / account binding mismatch.
 */

export type PlaywrightStorageState = {
  cookies?: Array<Record<string, unknown>>;
  origins?: Array<Record<string, unknown>>;
};

export type RpaSessionMetadata = {
  account_tier?: string | null;
  last_login_at?: string | null;
  expires_at?: string | null;
  last_verified_at?: string | null;
};

/**
 * C1 (SALESNAV-PLAYWRIGHT-READINESS 6): what a stored session may be USED for. The purpose is sealed INSIDE the
 * ciphertext (no column, no migration), so it cannot be changed without the key ring, and a restore must name it:
 *   salesnav_read        a Sales Navigator read session (captured by the server-browser sign-in, C5);
 *   rpa_linkedin_action  a LinkedIn engagement-action session (like / reply via rpaPlaywrightRunner).
 * A Sales Navigator session can therefore never drive LinkedIn like / reply / DM actions.
 */
export type RpaSessionPurpose = 'salesnav_read' | 'rpa_linkedin_action';
export const RPA_SESSION_PURPOSES: ReadonlySet<RpaSessionPurpose> = new Set<RpaSessionPurpose>(['salesnav_read', 'rpa_linkedin_action']);
/** Status-only checks (checkRpaSessionRow for "is something connected"): any sealed purpose. Never restores state. */
export const RPA_SESSION_ANY_PURPOSE = 'any' as const;

/**
 * Identity of one stored session. Every read and write takes all three; the row is keyed by them.
 * `purpose` is not part of the row key: it is sealed in the envelope plaintext and must match EXACTLY on restore
 * (absent = an unscoped legacy session, restorable only by an unscoped caller; every production caller names one).
 */
export type RpaSessionKey = {
  organizationId: string;
  platform: string;
  providerAccountId: string;
  purpose?: RpaSessionPurpose | typeof RPA_SESSION_ANY_PURPOSE;
};

/** Who caused a lifecycle change (audited; never a secret). */
export type RpaSessionActor = {
  actorUserId?: string | null;
  source: string;
  /** Review2 S3-4: the caller holds the org admin role (only for the saveRpaSession binding rule). */
  actorIsAdmin?: boolean;
};

export const RPA_SESSION_ENVELOPE_FORMAT = 'omnivyra.rpa_session.v1';
/** storage_state of a row that needs a new login (no session material). */
export const RPA_SESSION_INVALIDATED_FORMAT = 'omnivyra.rpa_session.invalidated';
/** storage_state of a revoked (disconnected) row (no session material). */
export const RPA_SESSION_REVOKED_FORMAT = 'omnivyra.rpa_session.revoked';

/** Why a stored session cannot be used; the organization must log in again. */
export type RpaSessionReauthReason =
  | 'expired'
  | 'invalidated'
  | 'revoked'
  | 'legacy_plaintext'
  | 'undecryptable'
  | 'binding_mismatch'
  | 'key_id_mismatch'
  | 'login_wall'
  | 'account_unspecified'
  /** Workstream B: the restored session is logged in as a DIFFERENT account than the one it is bound to. */
  | 'account_mismatch'
  /** C1: the sealed purpose is not the purpose the caller restores for (never wiped: the session may be valid). */
  | 'purpose_mismatch';

export type RpaSessionRowStatus =
  | { status: 'connected' }
  | { status: 'reauth_required'; reason: RpaSessionReauthReason };

type SessionEnvelope = {
  format: typeof RPA_SESSION_ENVELOPE_FORMAT;
  alg: 'aes-256-gcm';
  ciphertext: string;
  /** Set only by a server-side verifier; a client-declared tier never sets it. */
  account_tier_verified: boolean;
};

// The shared encrypted-credential shape: legacy iv:tag:data, and (once the ENCRYPTION_KEY
// key ring is in) the keyed k1:<keyId>:iv:tag:data that encryptCredential writes. A local
// copy of the legacy-only pattern would refuse every keyed envelope this module seals.
const CIPHERTEXT_SHAPE = ENCRYPTED_CREDENTIAL_PATTERN;
const KEY_ID_RE = /^[0-9a-f]{8}$/;
const MAX_ACCOUNT_ID_LENGTH = 256;

export function isEncryptedSessionEnvelope(value: unknown): value is SessionEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v.format === RPA_SESSION_ENVELOPE_FORMAT
    && v.alg === 'aes-256-gcm'
    && typeof v.ciphertext === 'string'
    && CIPHERTEXT_SHAPE.test(v.ciphertext);
}

/** A marker written over a session (invalidated or revoked; no cookie material). */
export function isInvalidatedSessionMarker(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const format = (value as Record<string, unknown>).format;
  return format === RPA_SESSION_INVALIDATED_FORMAT || format === RPA_SESSION_REVOKED_FORMAT;
}

/**
 * Structural classification only (no decryption): why a non-envelope value is
 * unusable. Never inspects or returns any field other than `format`.
 */
export function structuralReauthReason(value: unknown): RpaSessionReauthReason | null {
  if (isEncryptedSessionEnvelope(value)) return null;
  if (!isInvalidatedSessionMarker(value)) return 'legacy_plaintext';
  return (value as Record<string, unknown>).format === RPA_SESSION_REVOKED_FORMAT ? 'revoked' : 'invalidated';
}

/** Validate + normalise a key. Throws a fixed code (never echoes the values). */
export function normaliseRpaSessionKey(key: RpaSessionKey): RpaSessionKey {
  const organizationId = typeof key?.organizationId === 'string' ? key.organizationId.trim() : '';
  const platform = typeof key?.platform === 'string' ? key.platform.trim().toLowerCase() : '';
  const providerAccountId = typeof key?.providerAccountId === 'string' ? key.providerAccountId.trim() : '';
  if (!organizationId || !platform || !providerAccountId || providerAccountId.length > MAX_ACCOUNT_ID_LENGTH) {
    throw new Error('RPA_SESSION_KEY_INVALID');
  }
  const purpose = key?.purpose;
  if (purpose === undefined) return { organizationId, platform, providerAccountId };
  if (purpose !== RPA_SESSION_ANY_PURPOSE && !RPA_SESSION_PURPOSES.has(purpose)) throw new Error('RPA_SESSION_KEY_INVALID');
  return { organizationId, platform, providerAccountId, purpose };
}

/** The purpose sealed for a key: null = unscoped. 'any' can never be sealed. */
function sealedPurposeOf(k: RpaSessionKey): RpaSessionPurpose | null {
  if (k.purpose === RPA_SESSION_ANY_PURPOSE) throw new Error('RPA_SESSION_PURPOSE_INVALID');
  return k.purpose ?? null;
}

/** Directory of the legacy plaintext copies this module used to write. */
export function legacyRpaSessionDir(): string {
  return process.env.RPA_SESSION_DIR || path.join(process.cwd(), 'tmp', 'rpa-sessions');
}

/** Legacy location of the plaintext copies this module used to write. */
function legacySessionPath(organizationId: string, platform: string): string {
  const dir = legacyRpaSessionDir();
  const safeOrg = organizationId.replace(/[^a-zA-Z0-9-]/g, '_');
  const safePlatform = platform.replace(/[^a-zA-Z0-9-]/g, '_');
  return path.join(dir, `${safeOrg}__${safePlatform}.json`);
}

async function removeLegacyPlaintextCopy(organizationId: string, platformLc: string): Promise<void> {
  try {
    await fs.unlink(legacySessionPath(organizationId, platformLc));
  } catch { /* missing file is the expected case */ }
}

export type SealedRpaSession = { envelope: SessionEnvelope; keyId: string };

/**
 * Review2 S3-6: audit_events.company_id REFERENCES companies(id) (ON DELETE SET NULL),
 * and an rpa_sessions organization is not necessarily a companies row, so an audit with
 * company_id = organization_id could be refused by the FK (recordAuditEvent then only
 * logs a warning: the audit row is LOST). Mirror migration 20270315000010's scrub
 * audit: company_id only when the organization exists in companies, else null. The
 * organization id is always in the audit metadata. A read error is "unknown" -> null.
 */
export async function rpaAuditCompanyId(organizationId: string): Promise<string | null> {
  try {
    const { data, error } = await ownedDbTable('companies').select('id').eq('id', organizationId).maybeSingle();
    return !error && data && (data as { id?: unknown }).id === organizationId ? organizationId : null;
  } catch {
    return null;
  }
}

/**
 * Encrypt a storageState for exactly one (organization, platform, provider account).
 * Throws RPA_SESSION_ENCRYPTION_FAILED (key ring missing / invalid, or an unexpected
 * ciphertext) — the caller must not store anything then.
 */
export function sealRpaSession(
  key: RpaSessionKey,
  state: PlaywrightStorageState,
  ring?: EncryptionKeyRing,
): SealedRpaSession {
  const k = normaliseRpaSessionKey(key);
  const purpose = sealedPurposeOf(k);
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('RPA_SESSION_STATE_INVALID');
  let ciphertext: string;
  let keyId: string;
  try {
    const r = ring ?? loadEncryptionKeyRing();
    ciphertext = encryptWithKeyRing(
      JSON.stringify({
        organization_id: k.organizationId,
        platform: k.platform,
        provider_account_id: k.providerAccountId,
        // C1: only a scoped seal carries the field (an unscoped seal stays byte-compatible with the legacy shape)
        ...(purpose ? { purpose } : {}),
        state,
      }),
      r,
    );
    keyId = r.current.id;
  } catch {
    throw new Error('RPA_SESSION_ENCRYPTION_FAILED');
  }
  if (!CIPHERTEXT_SHAPE.test(ciphertext) || !KEY_ID_RE.test(keyId)) {
    throw new Error('RPA_SESSION_ENCRYPTION_FAILED');
  }
  return {
    envelope: { format: RPA_SESSION_ENVELOPE_FORMAT, alg: 'aes-256-gcm', ciphertext, account_tier_verified: false },
    keyId,
  };
}

type OpenResult =
  | { ok: true; state: PlaywrightStorageState; keyId: string; purpose: RpaSessionPurpose | null }
  | { ok: false; reason: RpaSessionReauthReason };

/**
 * Decrypt + identity check. Never logs; the caller decides what (non-secret) reason to
 * report. The decrypted state is returned only on success. `expectedKeyId` (the row's
 * encryption_key_id) must name the key that actually opened the ciphertext.
 */
function openRpaSessionDetailed(
  envelope: unknown,
  key: RpaSessionKey,
  expectedKeyId?: string | null,
): OpenResult {
  const structural = structuralReauthReason(envelope);
  if (structural) return { ok: false, reason: structural };
  let k: RpaSessionKey;
  try { k = normaliseRpaSessionKey(key); } catch { return { ok: false, reason: 'account_unspecified' }; }
  let parsed: { organization_id?: unknown; platform?: unknown; provider_account_id?: unknown; purpose?: unknown; state?: unknown };
  let keyId: string;
  try {
    const opened = decryptWithKeyRingDetailed((envelope as SessionEnvelope).ciphertext);
    keyId = opened.keyId;
    parsed = JSON.parse(opened.plaintext);
  } catch {
    return { ok: false, reason: 'undecryptable' };
  }
  if (
    parsed?.organization_id !== k.organizationId
    || parsed?.platform !== k.platform
    || parsed?.provider_account_id !== k.providerAccountId
  ) {
    return { ok: false, reason: 'binding_mismatch' };
  }
  // C1: the sealed purpose must be EXACTLY the caller's (absent on both sides = unscoped). 'any' is status-only.
  if (k.purpose !== RPA_SESSION_ANY_PURPOSE) {
    const sealed = parsed?.purpose === undefined ? null : parsed.purpose;
    if (sealed !== (k.purpose ?? null)) return { ok: false, reason: 'purpose_mismatch' };
  }
  if (expectedKeyId !== undefined && expectedKeyId !== keyId) return { ok: false, reason: 'key_id_mismatch' };
  const state = parsed.state as PlaywrightStorageState | null | undefined;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return { ok: false, reason: 'undecryptable' };
  const sealedPurpose = parsed?.purpose === 'salesnav_read' || parsed?.purpose === 'rpa_linkedin_action' ? parsed.purpose : null;
  return { ok: true, state, keyId, purpose: sealedPurpose };
}

const REFUSAL_CODE: Record<RpaSessionReauthReason, string> = {
  expired: 'RPA_SESSION_EXPIRED',
  invalidated: 'RPA_SESSION_INVALIDATED_REFUSED',
  revoked: 'RPA_SESSION_REVOKED_REFUSED',
  legacy_plaintext: 'RPA_SESSION_PLAINTEXT_REFUSED',
  undecryptable: 'RPA_SESSION_DECRYPT_FAILED',
  binding_mismatch: 'RPA_SESSION_BINDING_MISMATCH',
  key_id_mismatch: 'RPA_SESSION_KEY_ID_MISMATCH',
  login_wall: 'RPA_SESSION_LOGIN_WALL',
  account_unspecified: 'RPA_SESSION_ACCOUNT_UNSPECIFIED',
  account_mismatch: 'RPA_SESSION_ACCOUNT_MISMATCH',
  purpose_mismatch: 'RPA_SESSION_PURPOSE_MISMATCH',
};

export function rpaSessionRefusalCode(reason: RpaSessionReauthReason): string {
  return REFUSAL_CODE[reason];
}

/** Decrypt an envelope for `key`, or null (a fixed code is logged, never the value). */
export function openRpaSession(envelope: unknown, key: RpaSessionKey): PlaywrightStorageState | null {
  const r = openRpaSessionDetailed(envelope, key);
  if (r.ok === false) {
    console.warn(`[rpaSessionStore] ${REFUSAL_CODE[r.reason]}: re-authentication required`, {
      organizationId: key?.organizationId, platform: key?.platform,
    });
    return null;
  }
  return r.state;
}

/**
 * Disconnect support: the purpose SEALED in a stored envelope for `key` (org / platform / account must match), without
 * returning any state. 'unscoped' = a legacy seal without a purpose; 'not_envelope' = a marker / plaintext (nothing to
 * destroy, purpose unknowable); 'unreadable' = does not open under the ring or is bound elsewhere. Never logs.
 */
export function storedEnvelopePurpose(
  envelope: unknown, key: RpaSessionKey,
): RpaSessionPurpose | 'unscoped' | 'not_envelope' | 'unreadable' {
  if (!isEncryptedSessionEnvelope(envelope)) return 'not_envelope';
  const r = openRpaSessionDetailed(envelope, { ...key, purpose: RPA_SESSION_ANY_PURPOSE });
  if (r.ok === false) return 'unreadable';
  return r.purpose ?? 'unscoped';
}

/** Row shape the classifier needs. Only format/alg/ciphertext of storage_state are read. */
export type RpaSessionRowInput = {
  storage_state?: unknown;
  expires_at?: string | null;
  session_state?: string | null;
  encryption_key_id?: string | null;
  organization_id?: string | null;
  platform?: string | null;
  provider_account_id?: string | null;
};

/**
 * Is this stored row a usable session for `key`? `connected` only for an active,
 * unexpired, valid envelope that decrypts under the key it names AND is bound to this
 * organization + platform + provider account (the same test the worker applies before
 * launching a browser). Never logs; the decrypted state is discarded before returning.
 */
export function checkRpaSessionRow(
  row: RpaSessionRowInput,
  key: RpaSessionKey,
  nowMs: number = Date.now(),
): RpaSessionRowStatus {
  const r = classifyRow(row, key, nowMs);
  return r.ok === false ? { status: 'reauth_required', reason: r.reason } : { status: 'connected' };
}

function classifyRow(row: RpaSessionRowInput, key: RpaSessionKey, nowMs: number): OpenResult {
  const structural = structuralReauthReason(row.storage_state);
  if (structural) return { ok: false, reason: structural };
  if (row.session_state !== undefined && row.session_state !== 'active') {
    return { ok: false, reason: row.session_state === 'revoked' ? 'revoked' : 'invalidated' };
  }
  let k: RpaSessionKey;
  try { k = normaliseRpaSessionKey(key); } catch { return { ok: false, reason: 'account_unspecified' }; }
  // The row's own columns must name the same identity the caller asked for.
  if (
    (row.organization_id != null && row.organization_id !== k.organizationId)
    || (row.platform != null && row.platform.toLowerCase() !== k.platform)
    || (row.provider_account_id !== undefined && row.provider_account_id !== k.providerAccountId)
  ) {
    return { ok: false, reason: 'binding_mismatch' };
  }
  if (row.expires_at) {
    const exp = new Date(row.expires_at).getTime();
    if (!Number.isFinite(exp) || exp <= nowMs) return { ok: false, reason: 'expired' };
  }
  return openRpaSessionDetailed(row.storage_state, k, row.encryption_key_id === undefined ? undefined : row.encryption_key_id);
}

const ROW_COLUMNS =
  'organization_id, platform, provider_account_id, session_state, encryption_key_id, expires_at, storage_state, updated_at, bound_by_user_id';

/**
 * Review2 S3-5: the version of the session row a caller acted on (its updated_at,
 * which every save / wipe rewrites). A wipe fenced on it changes nothing once the row
 * moved on (e.g. a fresh login after this worker restored the old session).
 */
export type RpaSessionObservedVersion = { updatedAt: string | null };

export type RpaSessionRestore =
  | { ok: true; state: PlaywrightStorageState; keyId: string; version: RpaSessionObservedVersion;
      /** P0-5: the Omnivyra user who bound this stored login (null = unknown binder). Callers that act for a run's
       *  user compare it to that user AT RESTORE TIME (the row read here is the one whose state is used). */
      boundByUserId: string | null }
  | { ok: false; reason: RpaSessionReauthReason | 'not_found' | 'read_failed' };

/**
 * Restore the session for exactly `key`. The row is selected by all three key columns,
 * and its decrypted content must name the same three values; only then is the state
 * returned (to be handed to Playwright). A read failure is `read_failed`, never "absent".
 */
export async function restoreRpaSession(key: RpaSessionKey, nowMs: number = Date.now()): Promise<RpaSessionRestore> {
  let k: RpaSessionKey;
  try { k = normaliseRpaSessionKey(key); } catch { return { ok: false, reason: 'account_unspecified' }; }
  // C1: a restore hands out session material, so it must name ONE purpose ('any' is for status checks only)
  if (k.purpose === RPA_SESSION_ANY_PURPOSE) return { ok: false, reason: 'purpose_mismatch' };
  try {
    const { data, error } = await ownedDbTable('rpa_sessions')
      .select(ROW_COLUMNS)
      .eq('organization_id', k.organizationId)
      .eq('platform', k.platform)
      .eq('provider_account_id', k.providerAccountId)
      .maybeSingle();
    if (error) return { ok: false, reason: 'read_failed' };
    if (!data) return { ok: false, reason: 'not_found' };
    const r = classifyRow(data as RpaSessionRowInput, k, nowMs);
    if (r.ok === false) {
      console.warn(`[rpaSessionStore] ${REFUSAL_CODE[r.reason]}: re-authentication required`, {
        organizationId: k.organizationId, platform: k.platform,
      });
      return { ok: false, reason: r.reason };
    }
    const updatedAt = (data as { updated_at?: unknown }).updated_at;
    const binder = (data as { bound_by_user_id?: unknown }).bound_by_user_id;
    return { ok: true, state: r.state, keyId: r.keyId, version: { updatedAt: typeof updatedAt === 'string' ? updatedAt : null },
      boundByUserId: typeof binder === 'string' && binder ? binder : null };
  } catch {
    return { ok: false, reason: 'read_failed' };
  }
}

/** The worker's entry point: the decrypted state for `key`, or null (fail closed). */
export async function loadRpaSession(key: RpaSessionKey): Promise<PlaywrightStorageState | null> {
  const r = await restoreRpaSession(key);
  return r.ok ? r.state : null;
}

/**
 * Persist a storageState, encrypted, for exactly `key`. Upserts on
 * (organization_id, platform, provider_account_id). Throws when encryption or the write
 * fails — there is no plaintext fallback and no filesystem copy. A client-declared
 * account tier is never stored (`account_tier` is always written as null here).
 */
export async function saveRpaSession(
  key: RpaSessionKey,
  state: PlaywrightStorageState,
  metadata?: RpaSessionMetadata,
  actor: RpaSessionActor = { source: 'rpa_session_store' },
): Promise<{ keyId: string }> {
  const k = normaliseRpaSessionKey(key);
  const now = new Date().toISOString();
  // Review2 S3-4: never bind an account another organization holds, or overwrite
  // another user's binding without the admin role (rpaSessionBinding). Fail closed.
  const binding = await checkRpaSessionBinding(k, actor);
  if (binding.ok === false) throw new Error(binding.code);
  const { envelope, keyId } = sealRpaSession(k, state);

  const { error } = await ownedDbTable('rpa_sessions').upsert(
    {
      organization_id: k.organizationId,
      platform: k.platform,
      provider_account_id: k.providerAccountId,
      storage_state: envelope,
      encryption_key_id: keyId,
      session_state: 'active',
      reauth_reason: null,
      revoked_at: null,
      account_tier: null,
      last_login_at: metadata?.last_login_at ?? now,
      expires_at: metadata?.expires_at ?? null,
      // Saving verifies nothing: only a real verifier may stamp this.
      last_verified_at: metadata?.last_verified_at ?? null,
      bound_by_user_id: actor.actorUserId ?? null,
      updated_at: now,
    },
    { onConflict: 'organization_id,platform,provider_account_id' },
  );
  if (error && (error as { code?: string }).code === '23505') {
    // uq_rpa_sessions_bound_account: another organization bound it concurrently.
    throw new Error('RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG');
  }
  if (error) {
    // The PostgREST message never carries row values for a write; keep it short anyway.
    throw new Error(`RPA_SESSION_PERSIST_FAILED:${String((error as { message?: string }).message ?? 'unknown').slice(0, 120)}`);
  }

  await removeLegacyPlaintextCopy(k.organizationId, k.platform);
  await recordAuditEvent({
    companyId: await rpaAuditCompanyId(k.organizationId),
    actorUserId: actor.actorUserId ?? null,
    actorType: actor.actorUserId ? 'user' : 'system',
    action: 'rpa_session.saved',
    resourceType: 'rpa_session',
    resourceId: `${k.platform}:${k.providerAccountId}`,
    severity: 'info',
    metadata: {
      source: actor.source,
      organization_id: k.organizationId,
      platform: k.platform,
      provider_account_id: k.providerAccountId,
      encryption_key_id: keyId,
      purpose: k.purpose ?? null,
      cookie_count: Array.isArray(state.cookies) ? state.cookies.length : 0,
      origin_count: Array.isArray(state.origins) ? state.origins.length : 0,
    },
  });
  return { keyId };
}

/** Outcome of a wipe. `credentials_deleted` is true ONLY when the read-back proves it. */
export type RpaSessionWipeOutcome = {
  credentials_deleted: boolean;
  /** Why credentials_deleted is false (never a secret). */
  credentials_reason?: string;
  session_state: 'reauth_required' | 'revoked';
};

const WIPE_VERIFY_COLUMNS =
  'organization_id, platform, provider_account_id, session_state, encryption_key_id, storage_state';

/** Proven only when the updated row reads back as the expected content-free marker. */
export function rpaSessionProvenWiped(
  row: Record<string, unknown> | null | undefined,
  target: 'reauth_required' | 'revoked',
): { ok: boolean; reason?: string } {
  if (!row) return { ok: false, reason: 'row_not_updated' };
  const ss = row.storage_state;
  if (!ss || typeof ss !== 'object' || Array.isArray(ss)) return { ok: false, reason: 'storage_state_not_marker' };
  const keys = Object.keys(ss as Record<string, unknown>);
  const allowed = new Set(['format', 'reason', 'invalidated_at', 'revoked_at']);
  if (keys.some((x) => !allowed.has(x))) return { ok: false, reason: 'storage_state_holds_material' };
  const expectedFormat = target === 'revoked' ? RPA_SESSION_REVOKED_FORMAT : RPA_SESSION_INVALIDATED_FORMAT;
  if ((ss as Record<string, unknown>).format !== expectedFormat) return { ok: false, reason: 'storage_state_not_marker' };
  if (row.encryption_key_id != null) return { ok: false, reason: 'key_id_not_cleared' };
  if (row.session_state !== target) return { ok: false, reason: 'state_not_updated' };
  return { ok: true };
}

async function wipeRpaSession(
  key: RpaSessionKey,
  target: 'reauth_required' | 'revoked',
  reason: RpaSessionReauthReason | string,
  actor: RpaSessionActor,
  observed?: RpaSessionObservedVersion,
): Promise<RpaSessionWipeOutcome> {
  const k = normaliseRpaSessionKey(key);
  const now = new Date().toISOString();
  const marker = target === 'revoked'
    ? { format: RPA_SESSION_REVOKED_FORMAT, reason, revoked_at: now }
    : { format: RPA_SESSION_INVALIDATED_FORMAT, reason, invalidated_at: now };
  let credentialsDeleted = false;
  let credentialsReason: string | undefined;
  let staleObservation = false;
  if (observed && !observed.updatedAt) {
    // Fenced, but the caller never saw a version: nothing it saw can be proven current.
    staleObservation = true;
    credentialsReason = 'stale_observation';
  }
  if (!staleObservation) try {
    let wipe = ownedDbTable('rpa_sessions')
      .update({
        storage_state: marker,
        session_state: target,
        reauth_reason: reason,
        encryption_key_id: null,
        account_tier: null,
        expires_at: now,
        revoked_at: target === 'revoked' ? now : null,
        updated_at: now,
      })
      .eq('organization_id', k.organizationId)
      .eq('platform', k.platform)
      .eq('provider_account_id', k.providerAccountId);
    // Review2 S3-5: only the row version this caller observed (a fresh login is never wiped by a stale worker).
    if (observed) wipe = wipe.eq('updated_at', observed.updatedAt);
    const { data, error } = await wipe.select(WIPE_VERIFY_COLUMNS).maybeSingle();
    if (observed && !error && !data) {
      staleObservation = true;
      credentialsReason = 'stale_observation';
    } else if (error) {
      credentialsReason = `update_failed:${String((error as { message?: string }).message ?? 'error').slice(0, 120)}`;
    } else {
      const proof = rpaSessionProvenWiped(data as Record<string, unknown> | null, target);
      credentialsDeleted = proof.ok;
      credentialsReason = proof.reason;
    }
  } catch (err) {
    credentialsReason = `update_threw:${err instanceof Error ? err.message.slice(0, 120) : 'error'}`;
  }
  if (staleObservation) {
    // Not a failed wipe: the row is no longer the session this caller saw. Left alone.
    console.warn('[rpaSessionStore] wipe skipped: the session row changed since it was observed', {
      organizationId: k.organizationId, platform: k.platform, reason,
    });
    await recordAuditEvent({
      companyId: await rpaAuditCompanyId(k.organizationId),
      actorUserId: actor.actorUserId ?? null,
      actorType: actor.actorUserId ? 'user' : 'system',
      action: 'rpa_session.wipe_skipped_stale',
      resourceType: 'rpa_session',
      resourceId: `${k.platform}:${k.providerAccountId}`,
      severity: 'info',
      metadata: { source: actor.source, organization_id: k.organizationId, platform: k.platform, provider_account_id: k.providerAccountId, reason, target },
    });
    return { credentials_deleted: false, credentials_reason: 'stale_observation', session_state: target };
  }
  await removeLegacyPlaintextCopy(k.organizationId, k.platform);

  if (!credentialsDeleted) {
    console.error('[rpaSessionStore] session material NOT proven wiped', {
      organizationId: k.organizationId, platform: k.platform, reason: credentialsReason,
    });
  }
  await recordAuditEvent({
    companyId: await rpaAuditCompanyId(k.organizationId),
    actorUserId: actor.actorUserId ?? null,
    actorType: actor.actorUserId ? 'user' : 'system',
    action: target === 'revoked' ? 'rpa_session.revoked' : 'rpa_session.reauth_required',
    resourceType: 'rpa_session',
    resourceId: `${k.platform}:${k.providerAccountId}`,
    severity: !credentialsDeleted ? 'critical' : target === 'revoked' ? 'info' : 'warning',
    metadata: {
      source: actor.source,
      organization_id: k.organizationId,
      platform: k.platform,
      provider_account_id: k.providerAccountId,
      reason,
      credentials_deleted: credentialsDeleted,
      credentials_reason: credentialsReason ?? null,
    },
  });
  return {
    credentials_deleted: credentialsDeleted,
    ...(credentialsReason ? { credentials_reason: credentialsReason } : {}),
    session_state: target,
  };
}

/**
 * Revoke (disconnect) one provider account's session: wipe → prove → audit. The caller
 * must not report "disconnected" unless `credentials_deleted` is true. There is no
 * provider-side revoke for a browser session; the platform session itself stays valid at
 * the provider until it expires or the user logs out there (stated in the audit source).
 */
export function revokeRpaSession(
  key: RpaSessionKey,
  actor: RpaSessionActor,
  observed?: RpaSessionObservedVersion,
): Promise<RpaSessionWipeOutcome> {
  return wipeRpaSession(key, 'revoked', 'revoked', actor, observed);
}

/**
 * Expiry / login wall / logged out: wipe the now-useless session and require a new login.
 * Review2 S3-5: a worker passes the version it restored (restoreRpaSession().version);
 * the wipe then lands only on that exact row version, so a worker that observed an old
 * session cannot wipe a fresh login made meanwhile (credentials_reason 'stale_observation').
 */
export function markRpaSessionReauthRequired(
  key: RpaSessionKey,
  reason: RpaSessionReauthReason,
  actor: RpaSessionActor,
  observed?: RpaSessionObservedVersion,
): Promise<RpaSessionWipeOutcome> {
  return wipeRpaSession(key, 'reauth_required', reason, actor, observed);
}

/**
 * Account-tier lookup used by the dispatch layer (Instagram business-only check).
 * Returns a tier ONLY when a server-side verifier marked it verified
 * (envelope.account_tier_verified === true) on an ACTIVE row. With several provider
 * accounts for one (organization, platform) every active verified row must agree;
 * otherwise null ("unknown"), which the Instagram DM guard refuses.
 */
export async function getRpaAccountTier(
  organizationId: string,
  platform: string,
): Promise<string | null> {
  try {
    const { data, error } = await ownedDbTable('rpa_sessions')
      .select('account_tier, session_state, tier_verified:storage_state->>account_tier_verified, ss_format:storage_state->>format')
      .eq('organization_id', organizationId)
      .eq('platform', platform.toLowerCase());
    if (error || !Array.isArray(data)) return null;
    const tiers = new Set<string>();
    for (const row of data as Array<Record<string, unknown>>) {
      if (row.session_state !== 'active' || row.ss_format !== RPA_SESSION_ENVELOPE_FORMAT) continue;
      if (row.tier_verified !== 'true' || typeof row.account_tier !== 'string' || !row.account_tier) return null;
      tiers.add(row.account_tier);
    }
    return tiers.size === 1 ? Array.from(tiers)[0] : null;
  } catch {
    return null;
  }
}
