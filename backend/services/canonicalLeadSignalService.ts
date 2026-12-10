import { supabase } from '../db/supabaseClient';
import { logLeadSignalEvent } from '../utils/leadSignalLogger';
import { ownedDbTable } from '../db/writeOwner';
import { adoptLeadAsync } from './leadIntelligence/leadIntelligenceRuntime';
import { admitEngagementSignal } from './prospectProvenance/communityBridge';
import { resolveSocialContactIdentity } from './prospectIdentity/socialContactResolution';
import { logger } from './logger';

/**
 * Enforcement rule:
 * No direct writes to `lead_signals` are allowed outside this module.
 * Canonical-only mode is the only supported mode.
 */

export type CanonicalLeadSignalSourceType = 'engagement' | 'listening';
export type LeadSignalWriteMode = 'canonical_only';

export type CanonicalLeadSignalInput = {
  organization_id: string;
  source_type: CanonicalLeadSignalSourceType;
  source_id: string;
  thread_id?: string | null;
  platform: string;
  platform_user_id?: string | null;
  content_text?: string | null;
  intent_score?: number | null;
  urgency_score?: number | null;
  icp_score?: number | null;
  confidence_score?: number | null;
  total_score?: number | null;
  detected_at?: string | null;
  crm_lead_id?: string | null;
  migration_source: string;
  metadata?: Record<string, unknown>;
  contact_id?: string | null;
};

export type LeadSignalWriteInput = {
  canonical: CanonicalLeadSignalInput;
  debugContext?: string;
};

export type LeadSignalWriteResult = {
  mode: LeadSignalWriteMode;
  canonical: {
    id: string | null;
    inserted: boolean;
  };
};

function parseBooleanFlag(value: string | undefined, fallback: boolean): boolean {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

export function isCanonicalSignalWriteEnabled(): boolean {
  return parseBooleanFlag(process.env.USE_CANONICAL_SIGNAL_WRITE, true);
}

export function resolveLeadSignalWriteMode(): LeadSignalWriteMode {
  const canonicalEnabled = isCanonicalSignalWriteEnabled();
  if (canonicalEnabled) return 'canonical_only';

  void logLeadSignalEvent({
    level: 'error',
    event: 'invalid_flag_state',
    mode: null,
    error: 'USE_CANONICAL_SIGNAL_WRITE=false is not supported in canonical-only operation',
    retry: false,
    details: {
      useCanonical: canonicalEnabled,
    },
  });
  throw new Error('[leadSignals] Invalid flag state: USE_CANONICAL_SIGNAL_WRITE must remain true');
}

const leadSignalWriteMode = resolveLeadSignalWriteMode();

console.info('[leadSignals] writer mode initialized', {
  useCanonical: isCanonicalSignalWriteEnabled(),
  mode: leadSignalWriteMode,
});
void logLeadSignalEvent({
  level: 'info',
  event: 'writer_mode_initialized',
  mode: leadSignalWriteMode,
  retry: false,
  details: {
    useCanonical: isCanonicalSignalWriteEnabled(),
  },
});

export function buildContactKey(
  platform: string | null | undefined,
  platformUserId: string | null | undefined
): string | null {
  const normalizedPlatform = (platform ?? '').trim().toLowerCase();
  const normalizedUser = (platformUserId ?? '').trim();
  if (!normalizedPlatform || !normalizedUser) return null;
  return `${normalizedPlatform}:${normalizedUser}`;
}

function normalizeNumeric(value: number | null | undefined): number | null {
  if (value == null || Number.isNaN(Number(value))) return null;
  return Number(value);
}

function isMissingRelation(error: { message?: string; code?: string } | null | undefined, relation: string): boolean {
  const message = String(error?.message ?? '').toLowerCase();
  return (
    error?.code === '42P01' ||
    message.includes(`relation "${relation}" does not exist`) ||
    message.includes(`could not find the table 'public.${relation.toLowerCase()}'`)
  );
}

function isMissingColumn(error: { message?: string; code?: string } | null | undefined, column: string): boolean {
  const message = String(error?.message ?? '').toLowerCase();
  return (
    message.includes(`could not find the '${column.toLowerCase()}' column`) ||
    message.includes(`column "${column.toLowerCase()}" does not exist`)
  );
}

async function retryCanonicalLeadSignalWrite(
  input: CanonicalLeadSignalInput,
  attemptContext: string
): Promise<CanonicalLeadSignalWriteDetail> {
  try {
    return await upsertCanonicalLeadSignalDetailed(input);
  } catch (error) {
    console.error('[leadSignals] canonical write failed', {
      context: attemptContext,
      attempt: 1,
      error: error instanceof Error ? error.message : String(error),
      sourceType: input.source_type,
      sourceId: input.source_id,
    });
    void logLeadSignalEvent({
      level: 'error',
      event: 'canonical_write_failure',
      mode: 'canonical_only',
      signal_id: input.source_id,
      source_type: input.source_type,
      context: attemptContext,
      error: error instanceof Error ? error.message : String(error),
      retry: true,
      attempt: 1,
    });
  }

  try {
    return await upsertCanonicalLeadSignalDetailed(input);
  } catch (error) {
    console.error('[leadSignals] canonical write failed', {
      context: attemptContext,
      attempt: 2,
      error: error instanceof Error ? error.message : String(error),
      sourceType: input.source_type,
      sourceId: input.source_id,
    });
    void logLeadSignalEvent({
      level: 'error',
      event: 'canonical_retry_failure',
      mode: 'canonical_only',
      signal_id: input.source_id,
      source_type: input.source_type,
      context: attemptContext,
      error: error instanceof Error ? error.message : String(error),
      retry: true,
      attempt: 2,
    });
    throw error;
  }
}

export async function writeLeadSignal(input: LeadSignalWriteInput): Promise<LeadSignalWriteResult> {
  const mode = resolveLeadSignalWriteMode();
  const context = input.debugContext ?? 'lead_signal_write';

  console.debug?.('[leadSignals] write decision', {
    context,
    mode,
    sourceType: input.canonical.source_type,
    sourceId: input.canonical.source_id,
  });
  void logLeadSignalEvent({
    level: 'debug',
    event: 'write_decision',
    mode,
    signal_id: input.canonical.source_id,
    source_type: input.canonical.source_type,
    context,
    retry: false,
    details: {},
  });

  const detail = await retryCanonicalLeadSignalWrite(input.canonical, context);
  const canonical = { id: detail.id, inserted: detail.inserted };
  // Phase 3 — engagement signals route through the canonical facade (listening
  // signals reach it via the community opportunity feed). Additive, fail-open.
  //
  // D-1 FIX. The previous guard read `source_type` off `{ id, inserted }`, which
  // never has one, so engagement adoption never ran. The decision is now taken
  // from the INPUT, and the adopted row is the persisted signal row itself
  // (tenant, platform, platform_user_id, contact_id, thread, metadata), not the
  // write receipt. Since 2026-10-30 it is GATED by the PI ingestion gate and the
  // engagement qualification rule (see adoptAndBridgeEngagementSignal).
  if (input.canonical.source_type === 'engagement' && detail.id && detail.row) {
    await adoptAndBridgeEngagementSignal(detail.row, detail.written);
  }
  return { mode, canonical };
}

/**
 * Engagement signal → canonical PI prospect (bridge), then → Lead Intelligence.
 *
 * GATED (owner decision 3, 2026-10-30): BOTH steps run only when the existing PI
 * ingestion gate allows the tenant — `resolveLeadIngestionGate` =
 * `ENABLE_LEAD_INGESTION` AND the tenant `lead_ingestion` flag — evaluated ONCE
 * by `admitEngagementSignal`. Gate closed ⇒ no adoption, no canonical write.
 *
 * Gate open: the bridge ENRICHES an existing prospect and nothing else. Owner decision 2026-12-09 (REVIEW
 * FOR ALL): an engagement signal NEVER creates a canonical prospect and is NEVER adopted into Lead
 * Intelligence, whether the comment was on an Omnivyra-published or a native post; becoming a lead takes a
 * deliberate review through the canonical ingestion path. admitEngagementSignal therefore always answers
 * adopt:false (reason 'engagement_requires_review'), so adoptLeadAsync below is never reached for engagement.
 *
 * Neither step creates a person from the author's handle (owner decision 2).
 *
 * Adoption runs only when this call WROTE the row (insert, or the higher-score
 * update): an unchanged re-detection must not append another timeline event.
 * The bridge runs whenever the signal exists — it is idempotent, so a retry can
 * heal a contribution an earlier attempt failed to record.
 *
 * Awaited: keeps the work alive in request-scoped callers
 * (`/api/engagement/detect-leads`). Neither step throws (the bridge returns an
 * observed outcome; adoptLeadAsync is fail-open). The guard keeps the signal
 * write — already durable — from ever being reported as failed because of them.
 */
async function adoptAndBridgeEngagementSignal(row: Record<string, unknown>, written: boolean): Promise<void> {
  try {
    const admission = await admitEngagementSignal(row);
    if (written && admission.adopt) await adoptLeadAsync('engagement', row);
  } catch (error) {
    console.warn('[leadSignals] engagement adoption/bridge guard tripped', {
      signalId: row?.id ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function resolveContactId(input: CanonicalLeadSignalInput): Promise<string | null> {
  const platform = input.platform.trim().toLowerCase();
  const platformUserId = (input.platform_user_id ?? '').trim();
  const contactKey = buildContactKey(platform, platformUserId);
  if (!platform || !platformUserId || !contactKey) return null;

  const metadata = input.metadata ?? {};
  const displayName =
    typeof metadata.display_name === 'string'
      ? metadata.display_name
      : typeof metadata.author_handle === 'string'
        ? metadata.author_handle
        : null;
  const profileUrl = typeof metadata.profile_url === 'string' ? metadata.profile_url : null;

  const row = {
    organization_id: input.organization_id,
    platform,
    platform_user_id: platformUserId,
    contact_key: contactKey,
    display_name: displayName,
    profile_url: profileUrl,
  };
  const upsertContact = (columns: string) =>
    ownedDbTable('contacts')
      .upsert(row, { onConflict: 'organization_id,platform,platform_user_id' })
      .select(columns)
      .single();

  // B1 reads `unified_person_id` so an existing link is never re-decided. If a
  // deployment predates the W5 column, fall back to the original projection —
  // an identity enhancement must never remove contact linkage that worked.
  let { data, error } = await upsertContact('id, unified_person_id');
  if (error && isMissingColumn(error, 'unified_person_id')) {
    ({ data, error } = await upsertContact('id'));
  }

  if (error) {
    if (isMissingRelation(error, 'contacts')) {
      console.warn('[leadSignals] contacts table missing; skipping contact linkage');
      return null;
    }
    throw new Error(error.message || 'Failed to resolve contact');
  }

  const contactRow = data as { id?: string | null; unified_person_id?: string | null } | null;
  const contactId = (contactRow?.id ?? null) || null;

  await linkContactIdentity({
    organizationId: input.organization_id,
    contactId,
    platform,
    platformUserId,
    existingPersonId: contactRow?.unified_person_id ?? null,
  });

  return contactId;
}

/**
 * B1 — close the social identity edge at the moment a contact is created.
 *
 * Until now a `contacts` row was written with six columns and no identity
 * resolution at all, so `unified_person_id` was NULL on every row in production
 * even though the column and its tenant-safe composite FK exist. This resolves
 * the platform identity against the canonical claims store and links the
 * contact when — and only when — exactly one person in this tenant matches.
 *
 * ADDITIVE AND FAIL-OPEN. The contact and the signal are already durable; the
 * resolver never throws and this guard exists so that even a driver-level fault
 * cannot cost the tenant a social signal. Failures are logged with SQLSTATEs and
 * counts only — never an identifier, handle, name or URL.
 */
async function linkContactIdentity(input: {
  organizationId: string;
  contactId: string | null;
  platform: string;
  platformUserId: string;
  existingPersonId: string | null;
}): Promise<void> {
  if (!input.contactId) return;
  try {
    const outcome = await resolveSocialContactIdentity({
      organizationId: input.organizationId,
      contactId: input.contactId,
      platform: input.platform,
      platformUserId: input.platformUserId,
      existingPersonId: input.existingPersonId,
    });

    if (outcome.outcome === 'skipped' || outcome.outcome === 'already_linked') return;

    logger.info('social_contact_identity_resolution', {
      organizationId: input.organizationId,
      contactId: input.contactId,
      platform: input.platform,
      outcome: outcome.outcome,
      claim: outcome.claim,
      candidatePersonCount: outcome.candidatePersonIds.length,
      duplicatesParked: outcome.duplicatesParked,
      failureCodes: outcome.failureCodes,
    });
  } catch {
    // resolveSocialContactIdentity absorbs its own failures; this second guard
    // exists so signal ingestion can never fail for a secondary identity write.
  }
}

async function syncThreadContact(threadId: string | null | undefined, contactId: string | null): Promise<void> {
  if (!threadId || !contactId) return;

  const { error } = await ownedDbTable('engagement_threads')
    .update({ contact_id: contactId })
    .eq('id', threadId)
    .is('contact_id', null);

  if (!error) return;
  if (isMissingColumn(error, 'contact_id') || isMissingRelation(error, 'engagement_threads')) {
    console.warn('[leadSignals] engagement_threads.contact_id missing; skipping thread linkage');
    return;
  }
  throw new Error(error.message || 'Failed to sync thread contact');
}

/** Internal write receipt: the public `{ id, inserted }` plus what adoption needs. */
type CanonicalLeadSignalWriteDetail = {
  id: string | null;
  inserted: boolean;
  /** True when this call inserted or updated the row (false: an existing row with an equal/higher score). */
  written: boolean;
  /** The persisted payload with its id (null when no id came back). */
  row: Record<string, unknown> | null;
};

export async function upsertCanonicalLeadSignal(
  input: CanonicalLeadSignalInput
): Promise<{ id: string | null; inserted: boolean }> {
  const { id, inserted } = await upsertCanonicalLeadSignalDetailed(input);
  return { id, inserted };
}

async function upsertCanonicalLeadSignalDetailed(
  input: CanonicalLeadSignalInput
): Promise<CanonicalLeadSignalWriteDetail> {
  const detectedAt = input.detected_at ?? new Date().toISOString();
  const platform = input.platform.trim().toLowerCase();
  const platformUserId = (input.platform_user_id ?? '').trim() || null;
  const contactId = input.contact_id ?? (await resolveContactId(input));
  const payload = {
    organization_id: input.organization_id,
    source_type: input.source_type,
    source_id: input.source_id,
    thread_id: input.thread_id ?? null,
    platform,
    platform_user_id: platformUserId,
    content_text: input.content_text ?? null,
    intent_score: normalizeNumeric(input.intent_score),
    urgency_score: normalizeNumeric(input.urgency_score),
    icp_score: normalizeNumeric(input.icp_score),
    confidence_score: normalizeNumeric(input.confidence_score),
    total_score: normalizeNumeric(input.total_score),
    detected_at: detectedAt,
    contact_key: buildContactKey(platform, platformUserId),
    contact_id: contactId,
    crm_lead_id: input.crm_lead_id ?? null,
    migration_source: input.migration_source,
    metadata: input.metadata ?? {},
  };

  const { data: existing, error: existingError } = await ownedDbTable('lead_signals')
    .select('id, total_score, confidence_score')
    .eq('organization_id', input.organization_id)
    .eq('source_type', input.source_type)
    .eq('source_id', input.source_id)
    .maybeSingle();

  if (existingError) {
    throw new Error(existingError.message || 'Failed to inspect canonical lead signal');
  }

  const existingRow = existing as
    | { id?: string | null; total_score?: number | null; confidence_score?: number | null }
    | null;
  const nextScore = payload.total_score ?? 0;
  const nextConfidence = payload.confidence_score ?? 0;
  const existingScore = existingRow?.total_score ?? 0;
  const existingConfidence = existingRow?.confidence_score ?? 0;

  const shouldUpdate =
    !existingRow ||
    nextScore > existingScore ||
    (nextScore === existingScore && nextConfidence > existingConfidence);

  if (!shouldUpdate) {
    const existingId = existingRow?.id ?? null;
    return {
      id: existingId,
      inserted: false,
      written: false,
      // The stored row may carry an older payload; for the bridge only the
      // identity/reference fields matter and those are keyed by the same
      // (organization_id, source_type, source_id).
      row: existingId ? { ...payload, id: existingId } : null,
    };
  }

  const { data, error } = await ownedDbTable('lead_signals')
    .upsert(payload, { onConflict: 'organization_id,source_type,source_id' })
    .select('id')
    .single();

  if (error) {
    throw new Error(error.message || 'Failed to write canonical lead signal');
  }

  await syncThreadContact(input.thread_id ?? null, contactId);

  const id = (data as { id?: string | null })?.id ?? null;
  return { id, inserted: !existingRow, written: true, row: id ? { ...payload, id } : null };
}
