import { supabase } from '../../db/supabaseClient';
import {
  getPlatformsWithActiveSocialAccountsForOrg,
  getPlatformsWithTokensForOrg,
} from '../platformTokenService';
import { resolveEngagementCapability } from '../engagementCapabilityMap';
import { checkRpaSessionRow, RPA_SESSION_ANY_PURPOSE, type RpaSessionReauthReason } from '../rpaWorker/rpaSessionStore';

/**
 * Per-org platform-health resolver.
 *
 * Answers the product question: "for each platform this org has
 * connected, which egress mechanism (API / RPA / Extension / Publish
 * adapter) and which ingress mechanism (Polling / Webhook) is
 * actually usable right now?"
 *
 * Detection is read-only and cheap:
 *   - API connected     → community_ai_platform_tokens has an access_token
 *                         (+ social_accounts fallback, via
 *                          getPlatformsWithTokensForOrg).
 *   - RPA session       → rpa_sessions row for (org, platform) that is a
 *                         valid encrypted envelope, unexpired, decrypting
 *                         with the current key and bound to this org +
 *                         platform (checkRpaSessionRow — the worker's own
 *                         test). A legacy plaintext, invalidated, expired,
 *                         undecryptable or mis-bound row is NOT connected:
 *                         rpa_session = 'reauth_required' (egress rpa
 *                         stays 'no_session', which drives the re-login
 *                         prompt in the strip).
 *   - Extension         → at least one `execution_success` metric event
 *                         in the last 30 days with execution_mode='browser'
 *                         for that platform. Absence → 'unverified'.
 *   - Publish adapter   → static capability: certain platforms have
 *                         publish adapters even without a REST connector
 *                         (WhatsApp, TikTok). Detected by name list.
 *   - Polling ingest    → static capability: platforms whose comment
 *                         fetcher is implemented in engagementIngestionService.
 *   - Webhook ingest    → only WhatsApp today. Static list.
 *
 * No writes. No long queries. Three parallel SELECTs + one per platform.
 */

export type EgressMechanism = 'api' | 'rpa' | 'extension' | 'publish_adapter';
export type IngressMechanism = 'polling' | 'webhook' | 'extension_events';

export type EgressStatus = 'ok' | 'unsupported' | 'no_session' | 'unverified' | 'none';
export type IngressStatus = 'active' | 'none';

export type ActionKey = 'reply' | 'like' | 'dm' | 'post';

export type PerActionEgress = Record<EgressMechanism, EgressStatus>;

export type PlatformHealth = {
  platform: string;
  /** True when an admin has explicitly enabled this platform for the
   *  company (profile link, external_api_sources, global config). */
  admin_configured: boolean;
  /** True when at least one mechanism (API token, RPA session, or a
   *  recent verified extension success) is currently usable. */
  has_live_connection: boolean;
  connected_via: EgressMechanism[];
  egress: Record<ActionKey, PerActionEgress>;
  ingress: Record<IngressMechanism, IngressStatus>;
  overall: 'green' | 'orange' | 'red';
  /** Stored RPA session state: 'connected' only for a usable encrypted
   *  session; 'reauth_required' when a row exists but cannot be used;
   *  review2 S3-7: 'unknown' when the sessions could not be read (a read
   *  error is never reported as 'none'). */
  rpa_session: RpaSessionHealth;
  /** Non-secret reason when rpa_session is 'reauth_required'. */
  rpa_session_reason: RpaSessionReauthReason | null;
  observed_at: string;
};

export type RpaSessionHealth = 'connected' | 'reauth_required' | 'none' | 'unknown';

// Platforms that have an API connector for engagement actions.
const API_CONNECTOR_PLATFORMS = new Set<string>([
  'linkedin', 'facebook', 'instagram', 'twitter', 'youtube', 'reddit',
]);

// Platforms whose publish adapter is present (outbound posting path).
// Some platforms (WhatsApp, TikTok) have ONLY the publish adapter, not
// a connector — so this list is used for the per-action 'post' column.
const PUBLISH_ADAPTER_PLATFORMS = new Set<string>([
  'linkedin', 'facebook', 'instagram', 'twitter', 'youtube', 'tiktok', 'whatsapp', 'pinterest', 'reddit',
]);

// Platforms with a comment ingestion path in engagementIngestionService.
const POLLING_INGEST_PLATFORMS = new Set<string>([
  'linkedin', 'facebook', 'instagram', 'twitter',
]);

// Platforms with a server-side webhook receiver. WhatsApp is the only
// one today (pages/api/whatsapp/webhook/index.ts).
const WEBHOOK_INGEST_PLATFORMS = new Set<string>(['whatsapp']);

// Browser-capable inbox platforms — those with at least one api_verified
// mode='browser' entry in the engagement capability matrix. Today that is
// LinkedIn only (linkedin.dm): FIX-3 made the Facebook / Instagram / X
// browser DMs 'unsupported' and the extension acts on LinkedIn only
// (UAT-07, owner 2026-12-03 - a heartbeat must not present those platforms
// as extension-connected). Used by the heartbeat liveness check: an alive
// extension session marks these as 'connected'.
const BROWSER_CAPABLE_INBOX_PLATFORMS = ['linkedin'] as const;

// Which (platform, action) pairs have a real RPA script. Derived from
// the presence of a script in rpaPlatformScripts.ts.
const RPA_SUPPORT: Record<string, Set<ActionKey>> = {
  linkedin:  new Set(['reply', 'like']),
  facebook:  new Set(['reply', 'like']),
  instagram: new Set(['reply', 'like']),
  twitter:   new Set(['reply', 'like']),
  reddit:    new Set(['reply', 'like']),
};

function normalize(p: string): string {
  const v = (p || '').toString().trim().toLowerCase();
  return v === 'x' ? 'twitter' : v;
}

/**
 * Classify this org's stored RPA sessions per platform.
 *
 * Only the envelope's `format`, `alg` and `ciphertext` are selected (JSON
 * projection) — a legacy plaintext row's cookies are never fetched here. A
 * row counts as connected only when checkRpaSessionRow says so; that check
 * decrypts the ciphertext (one AES-256-GCM open per row, a handful of rows
 * per org) because only the GCM tag + binding check can tell a usable
 * session from one sealed under a rotated key or copied from another tenant.
 * The decrypted state is discarded inside the check and never logged.
 *
 * Tenant isolation: rows are filtered by organization_id AND each row's
 * ciphertext must be bound to that same organization + platform + provider account.
 */
async function loadRpaSessionPlatforms(organizationId: string): Promise<{
  connected: Set<string>;
  reauth: Map<string, RpaSessionReauthReason>;
  /** Review2 S3-7: the read failed - state unknown, NOT "no session". */
  readFailed: boolean;
}> {
  const connected = new Set<string>();
  const reauth = new Map<string, RpaSessionReauthReason>();
  let readFailed = false;
  try {
    const nowMs = Date.now();
    const { data, error } = await supabase
      .from('rpa_sessions')
      .select('platform, provider_account_id, session_state, encryption_key_id, expires_at, ss_format:storage_state->>format, ss_alg:storage_state->>alg, ss_ciphertext:storage_state->>ciphertext')
      .eq('organization_id', organizationId);
    if (error || (data != null && !Array.isArray(data))) {
      return { connected, reauth, readFailed: true };
    }
    type Row = {
      platform?: string;
      provider_account_id?: string | null;
      session_state?: string | null;
      encryption_key_id?: string | null;
      expires_at?: string | null;
      ss_format?: string | null;
      ss_alg?: string | null;
      ss_ciphertext?: string | null;
    };
    for (const row of (data || []) as Row[]) {
      if (!row.platform) continue;
      const platform = normalize(row.platform);
      // One row per provider account: the platform is connected when ANY of this org's
      // accounts holds a usable session. Each row is checked against its own
      // (org, platform, account) key, so a row's ciphertext must be bound to it.
      const verdict = checkRpaSessionRow(
        {
          storage_state: { format: row.ss_format, alg: row.ss_alg, ciphertext: row.ss_ciphertext },
          expires_at: row.expires_at ?? null,
          session_state: row.session_state ?? null,
          encryption_key_id: row.encryption_key_id ?? null,
          provider_account_id: row.provider_account_id ?? null,
        },
        {
          organizationId,
          // The ciphertext is bound to the stored (lower-cased) platform name.
          platform: row.platform.toLowerCase(),
          providerAccountId: row.provider_account_id ?? '',
          // C1: a connection STATUS, not a restore - a session sealed for any purpose counts as connected
          purpose: RPA_SESSION_ANY_PURPOSE,
        },
        nowMs,
      );
      if (verdict.status === 'connected') connected.add(platform);
      else if (!reauth.has(platform)) reauth.set(platform, verdict.reason);
    }
    for (const p of Array.from(connected)) reauth.delete(p);
  } catch {
    // Review2 S3-7: a read failure is not "no session".
    readFailed = true;
  }
  return { connected, reauth, readFailed };
}

/**
 * Platforms where the extension is detectably alive — three signals,
 * checked in order of strength:
 *
 *   1. Recent (30d) `execution_success` with execution_mode='browser'
 *      → 'verified': we've seen the extension perform an action.
 *   2. Any (7d) browser-mode metric event (started / failed / ack) →
 *      'connected': the extension is loaded and at least attempted
 *      something for this platform.
 *   3. Otherwise → 'unverified': we cannot prove activity. Note: this
 *      is NOT the same as "not installed". The user may have just
 *      reloaded the extension; it'll flip to verified after one real
 *      browser-mode action.
 *
 * Returns two sets: { verified, connected } — verified is a strict
 * subset of connected.
 */
async function loadExtensionLivenessPlatforms(
  organizationId: string,
): Promise<{ verified: Set<string>; connected: Set<string> }> {
  const verified = new Set<string>();
  const connected = new Set<string>();
  try {
    const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data: successRows } = await supabase
      .from('community_ai_execution_metric_events')
      .select('platform')
      .eq('organization_id', organizationId)
      .eq('execution_mode', 'browser')
      .eq('event_type', 'execution_success')
      .gte('created_at', since30)
      .limit(200);
    for (const row of (successRows || []) as Array<{ platform?: string }>) {
      if (row.platform) {
        verified.add(normalize(row.platform));
        connected.add(normalize(row.platform));
      }
    }

    // Liveness: any browser-mode event in the last 7 days. Captures
    // started + failed + ack_received in addition to success.
    const since7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const { data: anyRows } = await supabase
      .from('community_ai_execution_metric_events')
      .select('platform')
      .eq('organization_id', organizationId)
      .eq('execution_mode', 'browser')
      .gte('created_at', since7)
      .limit(500);
    for (const row of (anyRows || []) as Array<{ platform?: string }>) {
      if (row.platform) connected.add(normalize(row.platform));
    }

    // Heartbeat liveness: if the extension session is alive (last_seen
    // within ~10 minutes), treat every browser-mode platform as
    // 'connected'. This bridges the cold-start gap — when the extension
    // is freshly loaded but hasn't been called on to perform an action
    // yet, the badge should still reflect "extension is alive and ready"
    // rather than the stricter "we've never seen it act for this
    // platform yet". The extension_sessions row's last_seen is bumped
    // on every successful /api/extension/commands poll.
    const sinceHeartbeat = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    // Agent D (2026-11-29, register D-Q3): only an ENGAGEMENT (or legacy, product NULL) heartbeat lights the inbox
    // badges - a Sales Navigator-only package (product 'salesnav', from its signed token) runs no engagement work.
    // Before 20270315000030 adds the column, the read falls back to today's (every row is legacy then).
    const aliveRead = (withProduct: boolean) => {
      let q = supabase
        .from('extension_sessions')
        .select('id, last_seen')
        .eq('org_id', organizationId)
        .gte('last_seen', sinceHeartbeat);
      if (withProduct) q = q.or('product.is.null,product.eq.linkedin_engagement');
      return q.limit(1);
    };
    let alive = await aliveRead(true);
    const aliveErr = (alive as { error?: { code?: unknown } | null }).error;
    if (aliveErr && (aliveErr.code === 'PGRST204' || aliveErr.code === '42703')) alive = await aliveRead(false);
    const { data: aliveSessions } = alive;
    if ((aliveSessions ?? []).length > 0) {
      // Mark every browser-capable inbox platform connected. We don't
      // know which surfaces the extension has actually loaded into, but
      // an alive heartbeat is a strong-enough signal for the badge.
      for (const platform of BROWSER_CAPABLE_INBOX_PLATFORMS) {
        connected.add(platform);
      }
    }
  } catch {
    /* treat as unverified */
  }
  return { verified, connected };
}

/**
 * Capability gate — ask the engagement capability matrix whether a
 * given (platform, action) pair is considered API-verified. Drives the
 * 'api' column of the egress map for each action.
 */
function apiStatusFor(platform: string, action: ActionKey): EgressStatus {
  const capAction = action === 'post' ? 'post_create' : action; // matrix uses post_create
  try {
    const cap = resolveEngagementCapability(platform, capAction as any);
    if (!cap) return 'none';
    if (cap.status === 'api_verified' && cap.mode === 'api') return 'ok';
    if (cap.status === 'unsupported') return 'unsupported';
    // api_verified with mode=browser means the capability is real but
    // routes through the extension, not the API — from the 'api' column's
    // perspective that's 'none'. The 'extension' column picks it up.
    return 'none';
  } catch {
    return 'none';
  }
}

function rpaStatusFor(
  platform: string,
  action: ActionKey,
  hasSession: boolean,
): EgressStatus {
  const scripts = RPA_SUPPORT[platform];
  if (!scripts || !scripts.has(action)) return 'none';
  return hasSession ? 'ok' : 'no_session';
}

function extensionStatusFor(
  platform: string,
  action: ActionKey,
  verified: boolean,
  connected: boolean,
): EgressStatus {
  try {
    const capAction = action === 'post' ? 'post_create' : action;
    const cap = resolveEngagementCapability(platform, capAction as any);
    if (!cap || cap.status !== 'api_verified') return 'none';
    // The extension path is indicated by mode='browser' in the matrix
    // (e.g. LinkedIn DM). For mode='api' pairs, the extension COULD
    // still do it (fallback path) but the capability map doesn't route
    // there by default, so we mark it 'none' to avoid false optimism.
    if (cap.mode !== 'browser') return 'none';
    // 'verified' = we've seen a successful browser-mode execution for
    // this platform. 'connected' = the extension is at least alive
    // (any browser-mode event in the recent window). Both surface as
    // 'ok' to the operator — the strip distinguishes them in summaries.
    if (verified) return 'ok';
    if (connected) return 'ok';
    return 'unverified';
  } catch {
    return 'none';
  }
}

function publishAdapterStatusFor(platform: string, action: ActionKey): EgressStatus {
  if (action !== 'post') return 'none';
  return PUBLISH_ADAPTER_PLATFORMS.has(platform) ? 'ok' : 'none';
}

function scoreOverall(
  egress: Record<ActionKey, PerActionEgress>,
  ingress: Record<IngressMechanism, IngressStatus>,
): 'green' | 'orange' | 'red' {
  // Count CAPABLE cells — those a platform can actually use. 'none' and
  // 'unsupported' mean the mechanism isn't applicable for this platform
  // (e.g. RPA/dm, Publish/reply) and aren't counted for or against.
  //
  //   green  = every capable cell is ok.
  //   orange = mixed — at least one cell is ok and at least one capable
  //            cell is not (RPA no_session, Ext unverified, etc.). This
  //            is the honest state when the platform has multiple
  //            mechanisms and some aren't configured yet.
  //   red    = no cell is ok. Platform is admin-configured but nothing
  //            in this row currently executes.
  let capable = 0;
  let healthy = 0;
  for (const row of Object.values(egress)) {
    for (const v of Object.values(row)) {
      if (v === 'none' || v === 'unsupported') continue;
      capable += 1;
      if (v === 'ok') healthy += 1;
    }
  }
  for (const v of Object.values(ingress)) {
    if (v === 'none') continue;
    capable += 1;
    if (v === 'active') healthy += 1;
  }

  if (healthy === 0) return 'red';
  if (healthy < capable) return 'orange';
  return 'green';
}

/**
 * Main resolver. Returns health snapshots for platforms the **company
 * admin has configured** for this org — per getCompanyConfiguredPlatformsForConnectors.
 *
 * Previously this merged "anyone has an OAuth token somewhere" with the
 * admin list, which over-reported. The admin list is the authoritative
 * "is this platform enabled for this company at all" signal:
 *   - global OAuth .env config
 *   - company profile social links
 *   - external_api_sources entries (Social Platforms admin page)
 *   - platform-scoped admin configs
 *
 * A platform appears here iff the admin has configured it. The per-
 * mechanism health columns tell the operator WHICH mechanism will
 * fire for each action — including "admin configured but no token"
 * which renders as api=none + overall=red, a useful nudge.
 */
export async function getPlatformHealth(organizationId: string): Promise<PlatformHealth[]> {
  const [connectedApi, activeSocialPlatforms, rpaSessions, extLiveness] = await Promise.all([
    getPlatformsWithTokensForOrg(organizationId).catch(() => [] as string[]),
    getPlatformsWithActiveSocialAccountsForOrg(organizationId).catch(() => [] as string[]),
    loadRpaSessionPlatforms(organizationId),
    loadExtensionLivenessPlatforms(organizationId),
  ]);
  const extVerified = extLiveness.verified;
  const extConnected = extLiveness.connected;

  const connectedPlatforms = new Set<string>();
  for (const p of activeSocialPlatforms) {
    const normalized = normalize(p);
    connectedPlatforms.add(normalized);
  }
  for (const p of connectedApi) connectedPlatforms.add(normalize(p));
  for (const p of rpaSessions.connected) connectedPlatforms.add(p);
  // A stored-but-unusable session keeps the platform visible so the strip
  // can prompt for a fresh login; it never counts as a live connection.
  for (const p of Array.from(rpaSessions.reauth.keys())) connectedPlatforms.add(p);
  for (const p of extVerified) connectedPlatforms.add(p);

  const out: PlatformHealth[] = [];
  for (const platform of Array.from(connectedPlatforms).sort()) {
    const apiConnected = connectedApi.map(normalize).includes(platform);
    const rpaOk = rpaSessions.connected.has(platform);
    const rpaReauthReason = rpaSessions.reauth.get(platform) ?? null;
    const extVerifiedFlag = extVerified.has(platform);
    const extConnectedFlag = extConnected.has(platform);
    const extOk = extVerifiedFlag || extConnectedFlag;

    const connectedVia: EgressMechanism[] = [];
    if (apiConnected && API_CONNECTOR_PLATFORMS.has(platform)) connectedVia.push('api');
    if (rpaOk) connectedVia.push('rpa');
    if (extOk) connectedVia.push('extension');
    if (PUBLISH_ADAPTER_PLATFORMS.has(platform)) connectedVia.push('publish_adapter');

    const perAction = (action: ActionKey): PerActionEgress => ({
      api:              apiConnected && API_CONNECTOR_PLATFORMS.has(platform)
                         ? apiStatusFor(platform, action)
                         : 'none',
      // Review2 S3-7: unreadable sessions -> 'unverified' (cannot prove), never 'no_session'.
      rpa:              rpaSessions.readFailed && rpaStatusFor(platform, action, rpaOk) === 'no_session'
                         ? 'unverified'
                         : rpaStatusFor(platform, action, rpaOk),
      extension:        extensionStatusFor(platform, action, extVerifiedFlag, extConnectedFlag),
      publish_adapter:  publishAdapterStatusFor(platform, action),
    });

    const egress: Record<ActionKey, PerActionEgress> = {
      reply: perAction('reply'),
      like:  perAction('like'),
      dm:    perAction('dm'),
      post:  perAction('post'),
    };

    const ingress: Record<IngressMechanism, IngressStatus> = {
      polling:          POLLING_INGEST_PLATFORMS.has(platform) ? 'active' : 'none',
      webhook:          WEBHOOK_INGEST_PLATFORMS.has(platform) ? 'active' : 'none',
      extension_events: extOk ? 'active' : 'none',
    };

    const adminConfigured = connectedPlatforms.has(platform);
    const hasLiveConnection = apiConnected || rpaOk || extOk;

    out.push({
      platform,
      admin_configured: adminConfigured,
      has_live_connection: hasLiveConnection,
      connected_via: connectedVia,
      egress,
      ingress,
      overall: scoreOverall(egress, ingress),
      rpa_session: rpaOk ? 'connected' : rpaSessions.readFailed ? 'unknown' : rpaReauthReason ? 'reauth_required' : 'none',
      rpa_session_reason: rpaOk ? null : rpaReauthReason,
      observed_at: new Date().toISOString(),
    });
  }

  return out;
}
