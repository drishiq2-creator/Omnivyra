import { ownedDbTable } from '../../db/writeOwner';
import { activeExtensionBinding, type ExtensionMemberBindingPort } from '../salesNav/memberBinding';
import { canonicalMemberId } from '../salesNav/contract';

/**
 * Workstream B (2026-11-28), SESSION-STORE-ACTIVATION prerequisite 2: WHICH provider account's stored session runs
 * an RPA task. rpa_sessions is keyed by (organization, platform, provider account) (20270315000010); the runner never
 * picks an account on its own, and no producer may take the account from a client body.
 *
 * The account is resolved SERVER-SIDE from (organization, platform, acting user):
 *   - LinkedIn: the user's bound LinkedIn member through THE binding port (salesNav/memberBinding.ts
 *     activeExtensionBinding - salesnav_member_bindings today). The canonical member id IS the rpa_sessions
 *     provider_account_id for platform 'linkedin' (the save routes store exactly that id - pages/api/rpa/auth).
 *   - any other platform: the acting user's OWN non-revoked rpa_sessions binding (bound_by_user_id = the user) for
 *     that organization + platform. Exactly one -> that account; several -> ambiguous (refused, never guessed); none ->
 *     unbound.
 * The acting user itself comes from the action of record (community_ai_actions.acting_user_id, read by id AND
 * organization), never from the task the caller built.
 *
 * Every read failure is 'unreadable' (a failed read is not "unbound"); every refusal leaves the task unbound, so the
 * runner refuses RPA_SESSION_ACCOUNT_UNBOUND before a browser starts.
 */

export const RPA_LINKEDIN_PLATFORM = 'linkedin';

export type RpaAccountResolutionRefusal =
  | 'RPA_SESSION_ACCOUNT_UNBOUND'
  | 'RPA_SESSION_ACCOUNT_AMBIGUOUS'
  | 'RPA_SESSION_ACCOUNT_UNREADABLE';

export type RpaAccountResolution =
  | { readonly ok: true; readonly providerAccountId: string; readonly source: 'salesnav_member_binding' | 'rpa_session_binding' }
  | { readonly ok: false; readonly code: RpaAccountResolutionRefusal };

export interface RpaAccountResolverDeps {
  readonly table?: (name: string) => any;
  readonly binding?: ExtensionMemberBindingPort;
}

const MAX_ACCOUNT_ID_LENGTH = 256;
const unbound: RpaAccountResolution = { ok: false, code: 'RPA_SESSION_ACCOUNT_UNBOUND' };
const unreadable: RpaAccountResolution = { ok: false, code: 'RPA_SESSION_ACCOUNT_UNREADABLE' };

const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The provider account for (organization, platform, acting user). Pure over its two reads. */
export async function resolveRpaProviderAccount(
  input: { organizationId: string; platform: string; actingUserId: string | null | undefined },
  deps: RpaAccountResolverDeps = {},
): Promise<RpaAccountResolution> {
  const org = nonEmpty(input?.organizationId);
  const platform = nonEmpty(input?.platform)?.toLowerCase() ?? null;
  const user = nonEmpty(input?.actingUserId);
  if (!org || !platform || !user) return unbound;

  if (platform === RPA_LINKEDIN_PLATFORM) {
    let member: string | null | 'unreadable';
    try {
      member = await (deps.binding ?? activeExtensionBinding).memberFor(org, user, deps.table ? { table: deps.table } : {});
    } catch {
      return unreadable;
    }
    if (member === 'unreadable') return unreadable;
    const canonical = canonicalMemberId(member);
    return canonical ? { ok: true, providerAccountId: canonical, source: 'salesnav_member_binding' } : unbound;
  }

  let rows: Array<Record<string, unknown>>;
  try {
    const { data, error } = await (deps.table ?? ownedDbTable)('rpa_sessions')
      .select('provider_account_id, session_state')
      .eq('organization_id', org)
      .eq('platform', platform)
      .eq('bound_by_user_id', user);
    if (error || !Array.isArray(data)) return unreadable;
    rows = data as Array<Record<string, unknown>>;
  } catch {
    return unreadable;
  }
  const accounts = new Set<string>();
  for (const r of rows) {
    if (r.session_state === 'revoked') continue;
    const id = nonEmpty(r.provider_account_id);
    if (id && id.length <= MAX_ACCOUNT_ID_LENGTH) accounts.add(id);
  }
  if (accounts.size > 1) return { ok: false, code: 'RPA_SESSION_ACCOUNT_AMBIGUOUS' };
  const [only] = Array.from(accounts);
  return only ? { ok: true, providerAccountId: only, source: 'rpa_session_binding' } : unbound;
}

/** The acting user of the action of record (by id AND organization), or null / 'unreadable'. */
export async function actingUserOfRecord(
  input: { organizationId: string; actionId: string },
  deps: Pick<RpaAccountResolverDeps, 'table'> = {},
): Promise<string | null | 'unreadable'> {
  if (!nonEmpty(input?.organizationId) || !nonEmpty(input?.actionId)) return null;
  try {
    const { data, error } = await (deps.table ?? ownedDbTable)('community_ai_actions')
      .select('id, organization_id, acting_user_id')
      .eq('id', input.actionId)
      .eq('organization_id', input.organizationId)
      .maybeSingle();
    if (error) return 'unreadable';
    const row = data as { organization_id?: unknown; acting_user_id?: unknown } | null;
    if (!row || row.organization_id !== input.organizationId) return null;
    return nonEmpty(row.acting_user_id);
  } catch {
    return 'unreadable';
  }
}

/**
 * The server-side account for a task: the acting user of record, then the binding. Anything a caller put in
 * task.provider_account_id is ignored here (the caller is not a trusted source of the account).
 */
export async function resolveTaskProviderAccount(
  task: { organization_id: string; platform: string; action_id: string },
  deps: RpaAccountResolverDeps = {},
): Promise<RpaAccountResolution> {
  const user = await actingUserOfRecord({ organizationId: task.organization_id, actionId: task.action_id }, deps);
  if (user === 'unreadable') return unreadable;
  if (!user) return unbound;
  return resolveRpaProviderAccount({ organizationId: task.organization_id, platform: task.platform, actingUserId: user }, deps);
}
