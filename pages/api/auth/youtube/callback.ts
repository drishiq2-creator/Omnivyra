import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { supabase } from '../../../../backend/db/supabaseClient';
import { setToken, encryptTokenColumns, TokenObject } from '../../../../backend/auth/tokenStore';
import { persistGrantedScopes } from '../../../../backend/auth/oauthScopePersistence';
import { getOAuthCredentialsForPlatform } from '../../../../backend/auth/oauthCredentialResolver';
import { getSupabaseUserFromRequest } from '../../../../backend/services/supabaseAuthService';
import { decodeOAuthState } from '../../../../backend/auth/oauthState';
import { checkAndGrantSetupCredits } from '../../../../backend/services/earnCreditsService';
import { saveToken as saveCommunityAiToken } from '../../../../backend/services/platformTokenService';
import { getBaseUrl } from '../../../../backend/auth/getBaseUrl';
import { logOAuthEvent, safeHost } from '../../../../backend/auth/oauthTelemetry';
import { describeProviderError } from '../../../../backend/auth/safeErrorLog';
import { assertTenantAccess } from '../../../../backend/security/TenantGuard';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../../backend/services/tpig/integrationGate';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { code, state, error } = req.query;
  const earlyState = decodeOAuthState(state as string);
  const { returnTo: earlyReturnTo, flow: earlyFlow } = earlyState;
  const errDest = earlyFlow === 'community-ai'
    ? ((earlyReturnTo && earlyReturnTo.startsWith('/')) ? earlyReturnTo : '/community-ai/connectors')
    : ((earlyReturnTo && earlyReturnTo.startsWith('/')) ? earlyReturnTo : '/social-platforms');
  const callbackHost = safeHost(`${getBaseUrl(req)}/api/auth/youtube/callback`);

  logOAuthEvent({
    event: 'oauth_callback_received',
    provider: 'youtube',
    callback_host: callbackHost,
    company_id: earlyState.companyId ?? null,
    state_user_id: earlyState.userId ?? null,
    state_valid: earlyState.valid === true,
    state_flow: earlyState.flow ?? null,
    request_origin: (req.headers['x-forwarded-host'] as string | undefined) || (req.headers.host as string | undefined) || null,
  });

  if (error) {
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'youtube',
      callback_host: callbackHost,
      company_id: earlyState.companyId ?? null,
      state_user_id: earlyState.userId ?? null,
      failure_point: 'provider_error',
      failure_detail: String(error),
    });
    return res.redirect(`${errDest}?error=${encodeURIComponent(error as string)}`);
  }

  if (!code) {
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'youtube',
      callback_host: callbackHost,
      company_id: earlyState.companyId ?? null,
      state_user_id: earlyState.userId ?? null,
      failure_point: 'missing_code',
    });
    return res.redirect(`${errDest}?error=${encodeURIComponent('No authorization code received')}`);
  }

  try {
    const platform = 'youtube';
    const { companyId, userId: stateUserId, returnTo, valid } = decodeOAuthState(state as string);
    if (valid === false) {
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'youtube',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        state_user_id: stateUserId ?? null,
        failure_point: 'invalid_oauth_state',
        failure_detail: earlyState.reason ?? 'state signature invalid',
      });
      return res.redirect(`${errDest}?error=${encodeURIComponent('Invalid OAuth state')}`);
    }

    // ROUTE-AUTH-001: the connection is written for the SESSION user only, and
    // only into companies that user is an active member of (the social account's
    // company AND, for the community-ai flow, the tenant whose connector token is
    // saved). The signed state proves where the flow started, not who is
    // finishing it — so the state's userId must match the session, and nothing
    // falls back to it.
    const { user: sessionUser } = await getSupabaseUserFromRequest(req);
    if (!sessionUser?.id) {
      logOAuthEvent({ event: 'oauth_failure', provider: 'youtube', callback_host: callbackHost, company_id: companyId ?? null, state_user_id: stateUserId ?? null, failure_point: 'unauthorized', failure_detail: 'no session' });
      return res.redirect(`${errDest}?error=${encodeURIComponent('Login session required — please log in and try again')}`);
    }
    if (stateUserId && stateUserId !== sessionUser.id) {
      logOAuthEvent({ event: 'oauth_failure', provider: 'youtube', callback_host: callbackHost, company_id: companyId ?? null, user_id: sessionUser.id, state_user_id: stateUserId, failure_point: 'invalid_oauth_state', failure_detail: 'state user does not match session user' });
      return res.redirect(`${errDest}?error=${encodeURIComponent('This connection was started by a different user — please try again')}`);
    }
    for (const orgId of new Set([companyId, earlyState.tenantId].filter((v): v is string => Boolean(v)))) {
      const tenant = await assertTenantAccess({ userId: sessionUser.id, organizationId: orgId });
      if (tenant.ok !== true) {
        logOAuthEvent({ event: 'oauth_failure', provider: 'youtube', callback_host: callbackHost, company_id: orgId, user_id: sessionUser.id, state_user_id: stateUserId ?? null, failure_point: 'unauthorized', failure_detail: `company access denied (${tenant.reason})` });
        return res.redirect(`${errDest}?error=${encodeURIComponent('You do not have access to this company')}`);
      }
    }
    const userId = sessionUser.id;
    // TPIG (Phase B, WS-C): THE central integration-agreement gate for the server-verified company, BEFORE the token
    // exchange and before anything is persisted - a callback reached without the start route still stops here. The community-ai flow also saves a connector token for its tenant, so that agreement is required too.
    // A refusal redirects to the callback's error destination with code INTEGRATION_AGREEMENT_REQUIRED/UNREADABLE.
    // Mode 'off' (default) returns before any read.
    if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery(errDest, q),
      { organizationId: companyId, providerKey: 'social:youtube', entryPoint: 'oauth:youtube' },
      ...(earlyState.flow === 'community-ai' && earlyState.tenantId
        ? [{ organizationId: earlyState.tenantId, providerKey: 'community:youtube', entryPoint: 'community:youtube' }] : []))) return;

    const credentials = await getOAuthCredentialsForPlatform(platform);
    if (!credentials?.client_id || !credentials?.client_secret) {
      return res.redirect(
        `${errDest}?error=${encodeURIComponent('YouTube OAuth not configured — ask your Super Admin to add credentials.')}`
      );
    }

    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: credentials.client_id,
        client_secret: credentials.client_secret,
        redirect_uri: `${getBaseUrl(req)}/api/auth/youtube/callback`,
        grant_type: 'authorization_code',
        code: code as string,
      }),
    });

    if (!tokenResponse.ok) {
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'youtube',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        state_user_id: stateUserId ?? null,
        failure_point: 'token_exchange_failed',
        failure_detail: `HTTP ${tokenResponse.status}`,
      });
      throw new Error('Token exchange failed');
    }

    const tokenData = await tokenResponse.json();

    // Get YouTube channel info
    const channelResponse = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
      headers: {
        'Authorization': `Bearer ${tokenData.access_token}`,
      }
    });

    if (!channelResponse.ok) {
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'youtube',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        state_user_id: stateUserId ?? null,
        failure_point: 'property_fetch_failed',
        failure_detail: `channel info HTTP ${channelResponse.status}`,
      });
      throw new Error('Channel info fetch failed');
    }

    const channelData = await channelResponse.json();
    const channel = channelData.items?.[0];

    if (!channel?.id) {
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'youtube',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        state_user_id: stateUserId ?? null,
        failure_point: 'property_fetch_failed',
        failure_detail: 'no channel returned from /youtube/v3/channels',
      });
      throw new Error('Failed to get YouTube channel info');
    }

    const accountName = channel.snippet?.title || 'YouTube Channel';
    const expiresIn = tokenData.expires_in || 3600; // Default 1 hour
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    const grantedScopes = String(tokenData.scope || '')
      .split(/\s+/)
      .map((scope: string) => scope.trim())
      .filter(Boolean);

    // Prepare token object
    const tokenObj: TokenObject = {
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || undefined,
      expires_at: expiresAt,
      token_type: 'Bearer',
      scope: grantedScopes.join(' '),
    };
    const encryptedCols = encryptTokenColumns(tokenObj);

    // Create or update social account
    const companyIdUuid = companyId && /^[0-9a-f-]{36}$/i.test(companyId) ? companyId : null;
    let existingAccount: { id: string } | null = null;
    if (companyIdUuid) {
      const { data: tenantRow } = await supabase
        .from('social_accounts')
        .select('id')
        .eq('user_id', userId)
        .eq('company_id', companyIdUuid)
        .eq('platform', 'youtube')
        .eq('platform_user_id', channel.id)
        .maybeSingle();
      if (tenantRow) existingAccount = tenantRow;
    }
    if (!existingAccount) {
      const { data: legacyRow } = await supabase
        .from('social_accounts')
        .select('id')
        .eq('user_id', userId)
        .is('company_id', null)
        .eq('platform', 'youtube')
        .eq('platform_user_id', channel.id)
        .maybeSingle();
      existingAccount = legacyRow;
    }

    let accountId: string;

    if (existingAccount) {
      accountId = existingAccount.id;
      await supabase
        .from('social_accounts')
        .update({
          account_name: accountName,
          username: channel.snippet?.customUrl || null,
          profile_picture_url: channel.snippet?.thumbnails?.default?.url || null,
          is_active: true,
          // `permissions` removed — column not on social_accounts (schema drift).
          token_expires_at: expiresAt,
          last_sync_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          ...(companyIdUuid ? { company_id: companyIdUuid } : {}),
        })
        .eq('id', accountId);
    } else {
      const { data: newAccount, error: insertError } = await supabase
        .from('social_accounts')
        .insert({
          user_id: userId,
          company_id: companyIdUuid,
          platform: 'youtube',
          platform_user_id: channel.id,
          account_name: accountName,
          username: channel.snippet?.customUrl || null,
          profile_picture_url: channel.snippet?.thumbnails?.default?.url || null,
          is_active: true,
          // `permissions` removed — column not on social_accounts (schema drift).
          token_expires_at: expiresAt,
          last_sync_at: new Date().toISOString(),
          access_token: encryptedCols.access_token,
          refresh_token: encryptedCols.refresh_token,
        })
        .select('id')
        .single();

      if (insertError || !newAccount) {
        logOAuthEvent({
          event: 'oauth_failure',
          provider: 'youtube',
          callback_host: callbackHost,
          company_id: companyId ?? null,
          user_id: userId,
          state_user_id: stateUserId ?? null,
          failure_point: 'persistence_failed',
          failure_detail: insertError?.message?.slice(0, 200) ?? 'social_accounts insert failed',
        });
        throw new Error('Failed to create account');
      }

      accountId = newAccount.id;
    }

    // Save encrypted tokens
    await setToken(accountId, tokenObj);
    // G1 (YouTube capability matrix, CT 2026-12-12): record what Google actually GRANTED on the account, like the
    // Facebook / Instagram / LinkedIn / X callbacks - social_accounts.granted_scopes stayed NULL for YouTube, so the
    // capability / health views could not show its scopes. Best-effort: the token is already saved, so a scope write
    // that is not persisted (or throws) only warns and never fails the connect (G m3).
    // G C1: a token response with NO scope says nothing about the grant - writing [] would overwrite a known grant
    // with "nothing granted". Then nothing is written and it is logged.
    if (grantedScopes.length > 0) {
      try {
        const recorded = await persistGrantedScopes({ socialAccountId: accountId, platform: 'youtube', grantedScopes });
        if (!recorded.persisted) console.warn('[youtube/callback] granted scopes not recorded', { accountId });
      } catch (scopeErr: any) {
        console.warn('[youtube/callback] granted scopes not recorded', { accountId, error: scopeErr?.message });
      }
    } else {
      console.warn('[youtube/callback] token response carried no scope; granted scopes left as recorded', { accountId });
    }

    console.log('✅ YouTube account saved successfully:', { accountId, accountName });

    if (companyId && userId) {
      checkAndGrantSetupCredits(companyId, userId)
        .catch(e => console.warn('[youtube/callback] setup credits check failed:', e?.message));
    }

    const { flow: stateFlow, tenantId: stateTenantId } = decodeOAuthState(state as string);
    if (stateFlow === 'community-ai' && stateTenantId) {
      await saveCommunityAiToken(stateTenantId, stateTenantId, 'youtube', {
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token || null,
        expires_at: expiresAt,
        connected_by_user_id: userId,
      });
      logOAuthEvent({
        event: 'oauth_success',
        provider: 'youtube',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        user_id: userId,
        state_user_id: stateUserId ?? null,
        state_flow: 'community-ai',
      });
      const communityDest = (returnTo && returnTo.startsWith('/')) ? returnTo : '/community-ai/connectors';
      return res.redirect(`${communityDest}?connected=youtube&status=success`);
    }

    logOAuthEvent({
      event: 'oauth_success',
      provider: 'youtube',
      callback_host: callbackHost,
      company_id: companyId ?? null,
      user_id: userId,
      state_user_id: stateUserId ?? null,
    });
    const successDest = returnTo || '/social-platforms';
    const sep = successDest.includes('?') ? '&' : '?';
    return res.redirect(`${successDest}${sep}connected=${platform}&account=${encodeURIComponent(accountName)}&success=true`);

  } catch (error: any) {
    console.error('YouTube OAuth callback error:', describeProviderError(error));
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'youtube',
      callback_host: callbackHost,
      company_id: earlyState.companyId ?? null,
      state_user_id: earlyState.userId ?? null,
      failure_point: 'callback_exception',
      failure_detail: String(error?.message ?? error).slice(0, 200),
    });
    return res.redirect(`${errDest}?error=${encodeURIComponent(error.message || 'Connection failed')}`);
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/auth/youtube/callback' });
