/**
 * PL-256 Step 1: how the super-admin page reads its mount-time auth probe (GET /api/super-admin/analytics-summary?probe=1).
 *
 * The probe answers only "may this operator use the super-admin surface?". A server error (>= 500) is NOT an auth
 * outcome: it says nothing about the operator, so it never becomes an auth banner (each tab shows its own read state,
 * e.g. the analytics cards say Unknown). Only a real NOT_AUTHENTICATED redirects to login; any other refusal keeps the
 * existing inline banner. Pure: the page performs the action.
 */
import { classifyAuthFailure, isRecoverableAuthFailure } from '../security/superAdminAuthFailure';

export const INITIAL_PROBE_URL = '/api/super-admin/analytics-summary?probe=1';

export type InitialProbeAction =
  | { action: 'ok' }
  | { action: 'redirect_login'; correlationId?: string }
  | { action: 'banner'; message: string }
  | { action: 'ignore_server_error'; status: number };

export async function interpretInitialProbe(r: Response): Promise<InitialProbeAction> {
  if (r.ok) return { action: 'ok' };
  if (r.status >= 500) return { action: 'ignore_server_error', status: r.status };
  const failure = await classifyAuthFailure(r);
  if (failure.kind === 'not_authenticated') return { action: 'redirect_login', correlationId: failure.correlationId };
  if (isRecoverableAuthFailure(failure)) {
    const cap = 'capability' in failure && failure.capability ? `: ${failure.capability}` : '';
    return { action: 'banner', message: `Initial super-admin probe denied (${failure.kind}${cap}).` };
  }
  return { action: 'ok' };
}
