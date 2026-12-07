import type http from 'http';
import { createRemoteLoginGateway, remoteLoginWsEnabled, type RemoteLoginGateway } from './remoteLoginGateway';
import { salesNavRouteGate } from '../services/salesNav/gate';
import type { RemoteLoginHooks } from '../services/browserSecurity/remoteLoginSession';
import type { RemoteLoginTokenPayload } from '../services/rpaWorker/rpaAuthTokens';
import { activeExtensionBinding, bindServerLoginMember, checkServerLoginMember } from '../services/salesNav/memberBinding';
import type { SalesNavStoreDeps } from '../services/salesNav/store';

/**
 * C6: the PRODUCTION wiring of the sign-in WebSocket on the worker's HTTP server (healthServer). Called by main.ts only
 * when remoteLoginWsEnabled() (SALESNAV_REMOTE_LOGIN_WS_ENABLED exactly 'true' on the browser worker; default OFF).
 * Without it no 'upgrade' listener exists and Node closes every upgrade request.
 *
 * While a session is open, the gate is re-checked every 15 s (legal switch, flags, final notice, acknowledgement for
 * transport 'rpa'): a closed gate closes the session (revoke). The heavy slot is held for the session's lifetime.
 */
/**
 * C7: the member read from LinkedIn's server bytes must agree with the user's existing binding (extension or an
 * earlier server login) BEFORE anything is saved; after the session is sealed it is bound (transport 'rpa').
 */
export function hooksForToken(p: RemoteLoginTokenPayload, store: SalesNavStoreDeps = {}): RemoteLoginHooks {
  return {
    beforeSave: (member) => checkServerLoginMember(p.organization_id, p.user_id, member, activeExtensionBinding, store),
    afterSave: async (member) => {
      const r = await bindServerLoginMember({ organizationId: p.organization_id, initiatedBy: p.user_id }, member, store);
      if (r.bound !== true) console.warn('[remote-login] binding not recorded', { code: (r as { reason?: string }).reason ?? 'unknown' });
    },
  };
}

export function mountRemoteLoginGateway(
  server: http.Server, heavySlot?: <T>(fn: () => Promise<T>) => Promise<T>, env: Record<string, string | undefined> = process.env,
): RemoteLoginGateway | null {
  if (!remoteLoginWsEnabled(env)) return null;
  const gateway = createRemoteLoginGateway({
    env,
    stillAllowed: async (p) => (await salesNavRouteGate({ organizationId: p.organization_id, initiatedBy: p.user_id }, 'rpa')).allowed === true,
    hooksFor: (p) => hooksForToken(p),
    startOptions: heavySlot ? { heavySlot } : {},
  });
  server.on('upgrade', gateway.onUpgrade);
  console.info('[remote-login] sign-in endpoint mounted');
  return gateway;
}
