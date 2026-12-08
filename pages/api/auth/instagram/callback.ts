import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { getOAuthCredentialsForPlatform } from '../../../../backend/auth/oauthCredentialResolver';
import { getSupabaseUserFromRequest } from '../../../../backend/services/supabaseAuthService';
import { getBaseUrl } from '../../../../backend/auth/getBaseUrl';
import { decodeOAuthState } from '../../../../backend/auth/oauthState';
import { checkAndGrantSetupCredits } from '../../../../backend/services/earnCreditsService';
import { syncInstagramAndThreadsFromMeta } from '../../../../backend/services/metaDerivedAccountsService';
import { supabase } from '../../../../backend/db/supabaseClient';
import { encryptTokenColumns, setToken } from '../../../../backend/auth/tokenStore';
import { exchangeForLongLivedMetaUserToken } from '../../../../backend/auth/metaLongLivedToken';
import { persistGrantedScopesByPlatformUser, normaliseScopes } from '../../../../backend/auth/oauthScopePersistence';
import { logOAuthEvent, safeHost } from '../../../../backend/auth/oauthTelemetry';
import { describeProviderError } from '../../../../backend/auth/safeErrorLog';
import { assertTenantAccess } from '../../../../backend/security/TenantGuard';
import { appendQuery, redirectIfNoIntegrationAgreement } from '../../../../backend/services/tpig/integrationGate';
import { config } from '@/config';

type MetaPageSummary = {
  id: string;
  name?: string | null;
};

type MetaPageInstagramResponse = {
  id?: string;
  name?: string | null;
  instagram_business_account?: { id?: string } | null;
};

type MetaInstagramValidationResponse = {
  id?: string;
  username?: string | null;
};

async function readMetaJson(url: string): Promise<unknown> {
  // ssrf-ok: url is a fixed graph.facebook/instagram OAuth endpoint (code exchange)
  const response = await fetch(url);
  return response.json().catch(() => ({
    error: {
      message: `Unable to parse Meta response (${response.status})`,
      status: response.status,
    },
  }));
}

async function fetchMetaJson<T>(url: string): Promise<T> {
  // ssrf-ok: url is a fixed graph.facebook/instagram OAuth endpoint (code exchange)
  const response = await fetch(url);
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error?.message ?? `Meta request failed (${response.status})`);
  }
  return body as T;
}

async function resolveInstagramBusinessPage(accessToken: string): Promise<{
  pageId: string;
  pageName: string;
  instagramId: string;
  instagramUsername: string | null;
}> {
  const pagesResponse = await fetchMetaJson<{ data?: MetaPageSummary[] }>(
    `https://graph.facebook.com/v22.0/me/accounts?access_token=${encodeURIComponent(accessToken)}`
  );
  const pages = Array.isArray(pagesResponse.data) ? pagesResponse.data : [];
  console.log('META PAGES COUNT', pages.length);

  if (pages.length === 0) {
    throw new Error('No Pages available');
  }

  const matches: Array<{ pageId: string; pageName: string; instagramId: string }> = [];
  for (const page of pages) {
    if (!page?.id) continue;
    const pageDetails = await fetchMetaJson<MetaPageInstagramResponse>(
      `https://graph.facebook.com/v22.0/${encodeURIComponent(page.id)}?` +
        new URLSearchParams({
          fields: 'name,instagram_business_account',
          access_token: accessToken,
        })
    );
    const instagramId = pageDetails.instagram_business_account?.id;
    if (typeof instagramId === 'string' && instagramId.trim()) {
      matches.push({
        pageId: page.id,
        pageName: pageDetails.name || page.name || 'Facebook Page',
        instagramId: instagramId.trim(),
      });
    }
  }

  if (matches.length === 0) {
    throw new Error('No Instagram Business Account found');
  }
  if (matches.length > 1) {
    console.warn('META MULTIPLE INSTAGRAM BUSINESS ACCOUNTS FOUND', matches);
  }

  const selected = matches[0];
  const validationResponse = await fetch(
    `https://graph.facebook.com/v22.0/${encodeURIComponent(selected.instagramId)}?` +
      new URLSearchParams({
        fields: 'id,username',
        access_token: accessToken,
      })
  );
  const validationBody = await validationResponse.json().catch(() => null) as MetaInstagramValidationResponse | null;
  if (!validationResponse.ok || validationBody?.id !== selected.instagramId) {
    throw new Error('Instagram account not accessible with current token');
  }

  const finalSelection = {
    ...selected,
    instagramUsername: validationBody.username ?? null,
  };
  console.log('META FINAL PAGE:', finalSelection.pageName);
  console.log('META FINAL PAGE ID:', finalSelection.pageId);
  console.log('META FINAL INSTAGRAM USERNAME:', finalSelection.instagramUsername);
  console.log('META FINAL INSTAGRAM ID:', finalSelection.instagramId);
  return finalSelection;
}

async function storeThreadsConnection(input: {
  userId: string;
  companyId: string | null;
  selectedPage: { pageId: string; pageName: string; instagramId: string; instagramUsername: string | null };
  accessToken: string;
  expiresAt: string;
  permissions: string[];
}): Promise<void> {
  const encrypted = encryptTokenColumns({
    access_token: input.accessToken,
    expires_at: input.expiresAt,
    token_type: 'Bearer',
    scope: input.permissions.join(','),
  });
  const now = new Date().toISOString();

  let existingQuery = supabase
    .from('social_accounts')
    .select('id')
    .eq('user_id', input.userId)
    .eq('platform', 'threads')
    .eq('platform_user_id', input.selectedPage.instagramId);
  existingQuery = input.companyId ? existingQuery.eq('company_id', input.companyId) : existingQuery.is('company_id', null);
  const { data: existing, error: existingError } = await existingQuery.maybeSingle();
  if (existingError) throw existingError;

  const payload = {
    user_id: input.userId,
    company_id: input.companyId,
    platform: 'threads',
    platform_user_id: input.selectedPage.instagramId,
    account_name: `Threads via ${input.selectedPage.pageName}`,
    username: input.selectedPage.instagramUsername,
    access_token: encrypted.access_token,
    refresh_token: encrypted.refresh_token,
    is_active: true,
    // `permissions` removed — column not on social_accounts (schema drift).
    token_expires_at: input.expiresAt,
    last_sync_at: now,
    updated_at: now,
    business_account_id: input.selectedPage.pageId,
  };

  let accountId = existing?.id as string | undefined;
  if (accountId) {
    const { error } = await supabase
      .from('social_accounts')
      .update(payload)
      .eq('id', accountId);
    if (error) throw error;
  } else {
    const { data, error } = await supabase
      .from('social_accounts')
      .insert({ ...payload, created_at: now })
      .select('id')
      .single();
    if (error) throw error;
    accountId = data?.id;
  }

  if (accountId) {
    await setToken(accountId, {
      access_token: input.accessToken,
      expires_at: input.expiresAt,
      token_type: 'Bearer',
      scope: input.permissions.join(','),
    });
  }
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { code, state, error } = req.query;
  const decoded = decodeOAuthState(state as string);
  const { returnTo: earlyReturnTo } = decoded;
  const errDest = earlyReturnTo && earlyReturnTo.startsWith('/') ? earlyReturnTo : '/social-platforms';
  const callbackHost = safeHost(`${getBaseUrl(req)}/api/auth/instagram/callback`);

  logOAuthEvent({
    event: 'oauth_callback_received',
    provider: 'instagram',
    callback_host: callbackHost,
    company_id: decoded.companyId ?? null,
    state_user_id: decoded.userId ?? null,
    state_valid: decoded.valid === true,
    state_flow: decoded.flow ?? null,
    request_origin: (req.headers['x-forwarded-host'] as string | undefined) || (req.headers.host as string | undefined) || null,
  });

  if (error) {
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'instagram',
      callback_host: callbackHost,
      company_id: decoded.companyId ?? null,
      state_user_id: decoded.userId ?? null,
      failure_point: 'provider_error',
      failure_detail: String(error),
    });
    return res.redirect(`${errDest}?error=${encodeURIComponent(error as string)}`);
  }
  if (!code) {
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'instagram',
      callback_host: callbackHost,
      company_id: decoded.companyId ?? null,
      state_user_id: decoded.userId ?? null,
      failure_point: 'missing_code',
    });
    return res.redirect(`${errDest}?error=${encodeURIComponent('No authorization code received')}`);
  }

  try {
    const platform = 'instagram';
    const { companyId, userId: stateUserId, returnTo, valid } = decodeOAuthState(state as string);
    if (!valid) {
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'instagram',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        state_user_id: stateUserId ?? null,
        failure_point: 'invalid_oauth_state',
        failure_detail: decoded.reason ?? 'state signature invalid',
      });
      return res.status(401).json({ error: 'invalid_oauth_state' });
    }

    // ROUTE-AUTH-001: the connection is written for the SESSION user only, and
    // only into a company that user is an active member of. The signed state
    // proves where the flow started, not who is finishing it — so the state's
    // userId must match the session, and nothing falls back to it.
    const { user: sessionUser } = await getSupabaseUserFromRequest(req);
    if (!sessionUser?.id) {
      logOAuthEvent({ event: 'oauth_failure', provider: 'instagram', callback_host: callbackHost, company_id: companyId ?? null, state_user_id: stateUserId ?? null, failure_point: 'unauthorized', failure_detail: 'no session' });
      return res.redirect(`${errDest}?error=${encodeURIComponent('Login session required - please log in and try again')}`);
    }
    if (stateUserId && stateUserId !== sessionUser.id) {
      logOAuthEvent({ event: 'oauth_failure', provider: 'instagram', callback_host: callbackHost, company_id: companyId ?? null, user_id: sessionUser.id, state_user_id: stateUserId, failure_point: 'invalid_oauth_state', failure_detail: 'state user does not match session user' });
      return res.redirect(`${errDest}?error=${encodeURIComponent('This connection was started by a different user - please try again')}`);
    }
    if (companyId) {
      const tenant = await assertTenantAccess({ userId: sessionUser.id, organizationId: companyId });
      if (tenant.ok !== true) {
        logOAuthEvent({ event: 'oauth_failure', provider: 'instagram', callback_host: callbackHost, company_id: companyId, user_id: sessionUser.id, state_user_id: stateUserId ?? null, failure_point: 'unauthorized', failure_detail: `company access denied (${tenant.reason})` });
        return res.redirect(`${errDest}?error=${encodeURIComponent('You do not have access to this company')}`);
      }
    }
    const userId = sessionUser.id;
    // TPIG (Phase B, WS-C): THE central integration-agreement gate for the server-verified company, BEFORE the token
    // exchange and before anything is persisted - a callback reached without the start route still stops here. This callback always also writes a Threads connection, so the Threads agreement is required too.
    // A refusal redirects to the callback's error destination with code INTEGRATION_AGREEMENT_REQUIRED/UNREADABLE.
    // Mode 'off' (default) returns before any read.
    if (await redirectIfNoIntegrationAgreement(res, (q) => appendQuery(errDest, q),
      { organizationId: companyId, providerKey: 'social:instagram', entryPoint: 'oauth:instagram' },
      { organizationId: companyId, providerKey: 'social:threads', entryPoint: 'oauth:threads' })) return;

    const oauthCredentials = await getOAuthCredentialsForPlatform('instagram');
    if (!oauthCredentials?.client_id || !oauthCredentials?.client_secret) {
      return res.redirect(`${errDest}?error=${encodeURIComponent('Instagram OAuth not configured - ask your Super Admin to add Meta credentials.')}`);
    }

    const tokenResponse = await fetch('https://graph.facebook.com/v22.0/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: oauthCredentials.client_id,
        client_secret: oauthCredentials.client_secret,
        redirect_uri: `${getBaseUrl(req)}/api/auth/instagram/callback`,
        code: code as string,
      }),
    });

    if (!tokenResponse.ok) {
      const body = await tokenResponse.json().catch(() => ({}));
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'instagram',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        state_user_id: stateUserId ?? null,
        failure_point: 'token_exchange_failed',
        failure_detail: `HTTP ${tokenResponse.status}`,
      });
      throw new Error(body?.error?.message ?? 'Token exchange failed');
    }

    const tokenData = await tokenResponse.json();
    // G-01: the long-lived exchange is required (see metaLongLivedToken.ts); a failure
    // is refused, never stored as the short-lived token.
    const longLived = await exchangeForLongLivedMetaUserToken(tokenData.access_token, oauthCredentials);
    if (longLived.ok === false) {
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'instagram',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        state_user_id: stateUserId ?? null,
        failure_point: 'token_exchange_failed',
        failure_detail: `long_lived_exchange_failed HTTP ${longLived.httpStatus ?? 'network'}`,
      });
      throw new Error('Instagram did not issue a long-lived token. Please try connecting again.');
    }
    const longLivedData = { scope: longLived.scope };
    const accessToken = longLived.accessToken;

    if (config.META_DEBUG) {
      // Never log the raw /me/accounts body: it carries every Page's access_token.
      const accountsDebug = (await readMetaJson(
        `https://graph.facebook.com/v22.0/me/accounts?fields=id,name,instagram_business_account{id}&access_token=${encodeURIComponent(accessToken)}`
      )) as { data?: Array<{ id?: string; name?: string; instagram_business_account?: { id?: string } }> } | null;
      console.log('META DEBUG /me/accounts:', JSON.stringify((accountsDebug?.data ?? []).map((p) => ({
        page_id: p?.id ?? null,
        has_instagram: Boolean(p?.instagram_business_account?.id),
      }))));

      const tokenDebug = await readMetaJson(
        `https://graph.facebook.com/v22.0/debug_token?` +
          new URLSearchParams({
            input_token: accessToken,
            access_token: `${oauthCredentials.client_id}|${oauthCredentials.client_secret}`,
          })
      );
      console.log('META DEBUG /debug_token:', JSON.stringify(tokenDebug, null, 2));
    }

    // The USER token's expiry; Page tokens derived from it get none (G-01).
    const expiresAt = longLived.expiresAt;
    const permissions = String(tokenData.scope || longLivedData.scope || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

    const selectedPage = await resolveInstagramBusinessPage(accessToken);
    await storeThreadsConnection({
      userId,
      companyId: companyId || null,
      selectedPage,
      accessToken,
      expiresAt,
      permissions,
    });

    const syncResult = await syncInstagramAndThreadsFromMeta({
      userId,
      companyId: companyId || null,
      accessToken,
      expiresAt,
      pageTokensFromLongLivedUserToken: true,
      permissions,
    });

    if (syncResult.instagramAccounts.length === 0) {
      logOAuthEvent({
        event: 'oauth_failure',
        provider: 'instagram',
        callback_host: callbackHost,
        company_id: companyId ?? null,
        user_id: userId,
        state_user_id: stateUserId ?? null,
        failure_point: 'property_fetch_failed',
        failure_detail: 'no Instagram Business accounts derived from Meta',
      });
      throw new Error('No Instagram Business account found. Connect a Facebook Page with an Instagram Business account to enable Instagram and Threads.');
    }

    // Phase 0 — persist actually-granted scopes on every social_accounts row
    // produced from this Meta connection (Threads via Page + IG Business +
    // Threads-from-IG, if present). Meta scope is comma-separated.
    const grantedMetaScopes = normaliseScopes(
      String(tokenData.scope || longLivedData.scope || ''),
      'comma',
    );
    if (grantedMetaScopes.length > 0) {
      await persistGrantedScopesByPlatformUser({
        userId,
        companyId: companyId || null,
        platform: 'threads',
        platformUserId: selectedPage.instagramId,
        grantedScopes: grantedMetaScopes,
      });
      for (const ig of syncResult.instagramAccounts) {
        const igId = (ig as { id?: string }).id;
        if (typeof igId === 'string' && igId.trim()) {
          await persistGrantedScopesByPlatformUser({
            userId,
            companyId: companyId || null,
            platform: 'instagram',
            platformUserId: igId,
            grantedScopes: grantedMetaScopes,
          });
        }
      }
      for (const th of syncResult.threadsAccounts) {
        const thId = (th as { id?: string }).id;
        if (typeof thId === 'string' && thId.trim()) {
          await persistGrantedScopesByPlatformUser({
            userId,
            companyId: companyId || null,
            platform: 'threads',
            platformUserId: thId,
            grantedScopes: grantedMetaScopes,
          });
        }
      }
    }

    if (companyId && userId) {
      checkAndGrantSetupCredits(companyId, userId).catch((e) =>
        console.warn('[instagram/callback] setup credits check failed:', e?.message)
      );
    }

    logOAuthEvent({
      event: 'oauth_success',
      provider: 'instagram',
      callback_host: callbackHost,
      company_id: companyId ?? null,
      user_id: userId,
      state_user_id: stateUserId ?? null,
    });
    const successDest = returnTo && returnTo.startsWith('/') ? returnTo : '/social-platforms';
    const sep = successDest.includes('?') ? '&' : '?';
    const accountName = syncResult.instagramAccounts[0]?.username || syncResult.instagramAccounts[0]?.name || 'Instagram';
    return res.redirect(
      `${successDest}${sep}` +
        new URLSearchParams({
          connected: platform,
          threads: syncResult.threadsAccounts.length > 0 ? 'enabled' : 'disabled',
          account: accountName,
          success: 'true',
          page_name: selectedPage.pageName,
          instagram_username: selectedPage.instagramUsername ?? '',
          instagram_id: selectedPage.instagramId,
        }).toString()
    );
  } catch (err: any) {
    console.error('Instagram OAuth callback error:', describeProviderError(err));
    logOAuthEvent({
      event: 'oauth_failure',
      provider: 'instagram',
      callback_host: callbackHost,
      company_id: decoded.companyId ?? null,
      state_user_id: decoded.userId ?? null,
      failure_point: 'callback_exception',
      failure_detail: String(err?.message ?? err).slice(0, 200),
    });
    return res.redirect(`${errDest}?error=${encodeURIComponent(err.message || 'Connection failed')}`);
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/auth/instagram/callback' });
