import { createApiRoute as __createApiRoute } from '../../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { saveToken } from '../../../../../backend/services/platformTokenService';
import { isWhatsAppEnabled } from '../../../../../backend/services/whatsappAvailability';
import { dualWriteSocialAccount } from '../../../../../backend/auth/tokenStore';
import { requireManageConnectors, getCommunityAiConnectorCallbackUrl, readConnectorOAuthState, withQuery } from '../utils';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../../../backend/services/tpig/integrationGate';
import { getOAuthCredentialsForPlatform } from '../../../../../backend/auth/oauthCredentialResolver';
import { syncInstagramAndThreadsFromMeta } from '../../../../../backend/services/metaDerivedAccountsService';
import { logOAuthEvent, safeHost } from '../../../../../backend/auth/oauthTelemetry';
import { summarizeProviderBody } from '../../../../../backend/auth/safeErrorLog';

/**
 * GET /api/community-ai/connectors/meta/callback
 *
 * Meta OAuth callback — saves the same access token for facebook, instagram, and whatsapp.
 * One connection covers all three Meta platforms.
 */

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { code, state, error, error_description } = req.query;
  const callbackHost = safeHost(getCommunityAiConnectorCallbackUrl('meta', req));
  const requestOrigin = (req.headers['x-forwarded-host'] as string | undefined) || (req.headers.host as string | undefined) || null;

  logOAuthEvent({
    event: 'oauth_callback_received',
    provider: 'meta',
    callback_host: callbackHost,
    state_flow: 'community-ai',
    request_origin: requestOrigin,
  });

  if (error) {
    const message = typeof error_description === 'string' ? error_description : error;
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'meta',
      callback_host: callbackHost,
      state_flow: 'community-ai',
      failure_point: 'provider_error',
      failure_detail: String(error),
    });
    return res.redirect(
      `/community-ai/connectors?error=${encodeURIComponent(String(message || 'Meta OAuth failed'))}`
    );
  }

  if (!code || typeof code !== 'string') {
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'meta',
      callback_host: callbackHost,
      state_flow: 'community-ai',
      failure_point: 'missing_code',
    });
    return res.redirect(`/community-ai/connectors?error=${encodeURIComponent('Missing authorization code')}`);
  }

  if (!state || typeof state !== 'string') {
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'meta',
      callback_host: callbackHost,
      state_flow: 'community-ai',
      failure_point: 'invalid_oauth_state',
      failure_detail: 'state query param missing',
    });
    return res.redirect(`/community-ai/connectors?error=${encodeURIComponent('Missing OAuth state')}`);
  }

  // SEC91-B5: the state must be a valid HMAC-signed community-ai connector state
  // (backend/auth/oauthState: company + tenant + starting user, 10-min TTL). The old
  // unsigned base64 JSON — which anyone could write, naming any organization and any
  // redirect — is no longer accepted.
  const connectorState = readConnectorOAuthState(state);
  if (!connectorState.ok) {
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'meta',
      callback_host: callbackHost,
      state_flow: 'community-ai',
      failure_point: 'invalid_oauth_state',
      failure_detail: connectorState.detail,
    });
    return res.redirect(
      `/community-ai/connectors?error=${encodeURIComponent('Invalid OAuth state')}`
    );
  }

  const tenantId = connectorState.tenantId;
  const organizationId = connectorState.organizationId;
  // Validated same-origin path (SEC91-B4) — never an attacker-chosen URL.
  const redirectTo = connectorState.returnTo;

  const access = await requireManageConnectors(req, res, organizationId);
  if (!access) return;

  // The signed state proves where the flow started, not who is finishing it: the
  // session user must be the user who started it (login/account-linking CSRF).
  if (access.userId !== connectorState.stateUserId) {
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'meta',
      callback_host: callbackHost,
      company_id: organizationId,
      user_id: access.userId,
      state_flow: 'community-ai',
      failure_point: 'invalid_oauth_state',
      failure_detail: 'state user does not match session user',
    });
    return res.redirect(
      `/community-ai/connectors?error=${encodeURIComponent('This connection was started by a different user — please try again')}`
    );
  }

  // TPIG (Phase B, WS-C): THE central integration-agreement gate for the state-verified company, BEFORE the token
  // exchange and before anything is saved (community:meta covers the Facebook/Instagram/WhatsApp connector tokens; social:facebook covers the dualWriteSocialAccount row (derived Instagram/Threads rows are gated at syncInstagramAndThreadsFromMeta)). A callback reached without the start route still stops
  // here; a refusal redirects back with code INTEGRATION_AGREEMENT_REQUIRED/UNREADABLE. Mode 'off' (default) returns
  // before any read.
  if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery('/community-ai/connectors', q),
    { organizationId, providerKey: 'community:meta', entryPoint: 'community:meta' },
    { organizationId, providerKey: 'social:facebook', entryPoint: 'oauth:facebook' })) return;

  const credentials = await getOAuthCredentialsForPlatform('meta');
  if (!credentials?.client_id || !credentials?.client_secret) {
    return res.redirect(`/community-ai/connectors?error=${encodeURIComponent('Meta OAuth not configured')}`);
  }

  const redirectUri = getCommunityAiConnectorCallbackUrl('meta', req);

  try {
    // Exchange code for access token
    const tokenResponse = await fetch(
      `https://graph.facebook.com/v22.0/oauth/access_token?${new URLSearchParams({
        client_id: credentials.client_id,
        client_secret: credentials.client_secret,
        redirect_uri: redirectUri,
        code,
      })}`,
      { method: 'GET' }
    );

    if (!tokenResponse.ok) {
      const errText = await tokenResponse.text();
      console.error('[meta/callback] token exchange failed:', tokenResponse.status, summarizeProviderBody(errText, { secrets: [credentials.client_secret, code] }));
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'meta',
        callback_host: callbackHost,
        company_id: organizationId,
        user_id: access.userId,
        state_flow: 'community-ai',
        failure_point: 'token_exchange_failed',
        failure_detail: `HTTP ${tokenResponse.status}`,
      });
      return res.redirect(`/community-ai/connectors?error=${encodeURIComponent('Meta connection failed. Please try again.')}`);
    }

    const tokenData = await tokenResponse.json();
    if (!tokenData.access_token) {
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'meta',
        callback_host: callbackHost,
        company_id: organizationId,
        user_id: access.userId,
        state_flow: 'community-ai',
        failure_point: 'token_exchange_failed',
        failure_detail: 'token response missing access_token',
      });
      return res.redirect(`/community-ai/connectors?error=${encodeURIComponent('Meta did not return an access token.')}`);
    }

    const expiresIn = Number(tokenData.expires_in || 0);
    const expiresAt = expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;

    // Verify token and get Meta identity
    let metaUserId: string | null = null;
    let metaName: string | null = null;
    const profileRes = await fetch(
      `https://graph.facebook.com/v22.0/me?fields=id,name&access_token=${tokenData.access_token}`
    );
    if (profileRes.ok) {
      const profile = await profileRes.json();
      metaUserId = profile.id || null;
      metaName = profile.name || null;
    } else {
      console.warn('[meta/callback] profile fetch failed:', profileRes.status);
    }

    const tokenPayload = {
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || null,
      expires_at: expiresAt,
      connected_by_user_id: access.userId,
    };

    // Dual-write Facebook to publishing layer (social_accounts).
    // Instagram is intentionally NOT dual-written here — its row needs the IG
    // Business account ID as platform_user_id (not the FB user ID), and the IG
    // username as account_name. We call syncInstagramAndThreadsFromMeta below
    // which queries /me/accounts?fields=instagram_business_account, finds the
    // real IG account linked to a Page, and inserts/updates with correct values.
    // Earlier code ran dualWriteSocialAccount for IG with FB data, leaving every
    // future IG publish call broken (FB user ID isn't a valid IG account ID).
    const dualToken = {
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || undefined,
      expires_at: expiresAt || undefined,
      scope: typeof tokenData.scope === 'string' ? tokenData.scope : undefined,
    };
    const grantedScopesList = String(tokenData.scope || '')
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const dualWrite = await dualWriteSocialAccount({
      userId: access.userId,
      companyId: organizationId,
      platform: 'facebook',
      platformUserId: metaUserId,
      accountName: metaName,
      token: dualToken,
      permissions: grantedScopesList,
    });
    // EXT01 E1-a: the social_accounts write can be rejected (CHECK, PostgREST
    // error, transport failure). Report that, never `status=success`.
    if (!dualWrite || dualWrite.ok !== true) {
      const reason = dualWrite && dualWrite.ok === false ? dualWrite.reason : 'no_result';
      const constraint = dualWrite && dualWrite.ok === false ? dualWrite.constraint : undefined;
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'meta',
        callback_host: callbackHost,
        company_id: organizationId,
        user_id: access.userId,
        state_flow: 'community-ai',
        failure_point: 'persistence_failed',
        failure_detail: `social_account_write:${reason}${constraint ? `:${constraint}` : ''}`,
      });
      // Do NOT derive Instagram/Threads rows below: they would have no Facebook parent row.
      const message = constraint === 'social_accounts_facebook_token_chk'
        ? 'Facebook was not connected: the Facebook Page token was not obtained, so nothing was saved for publishing. ' +
          'Connect through the Facebook publishing flow and select a Page. The account is not connected.'
        : 'Facebook was not connected: the account could not be saved, and nothing was recorded. Please try again.';
      return res.redirect(`/community-ai/connectors?error=${encodeURIComponent(message)}`);
    }
    // EXT01 E1 follow-up: the connector metadata row (community_ai_platform_tokens)
    // is written only AFTER the social_accounts write is confirmed. Its
    // connected_by_user_id is disconnect authority and picks whose tokens a
    // disconnect wipes ([platform].ts); saveToken is an upsert that overwrites it
    // and returns no pre-image, so a failed connect cannot cleanly undo it.
    // Writing it last means a failed connect never changes it.
    // Save to engagement layer (community_ai_platform_tokens).
    // Launch gate (b3, 11-18): WhatsApp is NOT connected while it is disabled. Facebook and Instagram
    // connect exactly as before; only the WhatsApp token save is skipped.
    await Promise.all([
      saveToken(tenantId, organizationId, 'facebook', tokenPayload),
      saveToken(tenantId, organizationId, 'instagram', tokenPayload),
      ...(isWhatsAppEnabled() ? [saveToken(tenantId, organizationId, 'whatsapp', tokenPayload)] : []),
    ]);


    // Resolve the real Instagram Business account(s) from Pages and create
    // proper instagram + threads rows. Non-fatal: if the user has no IG-linked
    // Page, the FB connection still succeeds and we just skip IG/Threads.
    let derivedThreadsCount = 0;
    let derivedInstagramCount = 0;
    try {
      const syncResult = await syncInstagramAndThreadsFromMeta({
        userId: access.userId,
        companyId: organizationId,
        accessToken: tokenData.access_token,
        expiresAt: expiresAt ?? new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
        permissions: grantedScopesList,
      });
      derivedInstagramCount = syncResult.instagramAccounts.length;
      derivedThreadsCount = syncResult.threadsAccounts.length;
    } catch (syncErr: any) {
      console.warn('[meta/callback] IG/Threads derivation skipped:', syncErr?.message);
    }

    // Audit log
    console.info('[connector_audit]', JSON.stringify({
      user_id: access.userId,
      company_id: organizationId,
      platform: 'meta',
      action: 'connect',
      meta_user_id: metaUserId,
      meta_name: metaName,
      derived_instagram_count: derivedInstagramCount,
      derived_threads_count: derivedThreadsCount,
    }));

    logOAuthEvent({
      event: 'oauth_success',
      provider: 'meta',
      callback_host: callbackHost,
      company_id: organizationId,
      user_id: access.userId,
      state_flow: 'community-ai',
    });
    return res.redirect(withQuery(redirectTo, { connected: 'meta', status: 'success' }));
  } catch (err: any) {
    console.error('[meta/callback] error:', err?.message);
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'meta',
      callback_host: callbackHost,
      company_id: organizationId,
      user_id: access.userId,
      state_flow: 'community-ai',
      failure_point: 'callback_exception',
      failure_detail: String(err?.message ?? err).slice(0, 200),
    });
    return res.redirect(`/community-ai/connectors?error=${encodeURIComponent('Meta connection failed. Please try again.')}`);
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/community-ai/connectors/meta/callback' });
