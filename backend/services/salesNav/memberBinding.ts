/**
 * THE ONE PORT for "which LinkedIn member does this USER use on the EXTENSION" (b3, 2026-11-21).
 *
 * PATH 1 (preferred, one store): read a9's extension_account_bindings (applied in production by EXPAND-35), written
 * by /api/extension/bind-account - which arrives on main with the stage-0 merge.
 * PATH 2 (ACTIVE until stage 0 is on main): salesnav_member_bindings via the store, written by /api/salesnav/bind,
 * with a9's exact rules (one active member per (company, user, transport); a different member -> 409).
 * In both paths the one-company-per-member owner row (073) is claimed, because the shared cap (074) keys on it.
 *
 * Switching path is ONE line: `activeExtensionBinding` below. Every route reads the binding through it (who the
 * user's member is, AND whether a member is bound in the company - resume and the quota reservation ask that), never
 * through a table directly, so the switch cannot leave a route reading the old store. `storeDepsFor` builds the
 * store deps that route every binding question through the port.
 */
import {
  bindSalesNavMember, boundMember, memberBoundInCompany, type BindOutcome, type SalesNavStoreDeps,
} from './store';
import { canonicalMemberId, type SalesNavCallerContext } from './contract';
import { ownedDbTable } from '../../db/writeOwner';

export interface ExtensionMemberBindingPort {
  readonly path: 'salesnav_member_bindings' | 'extension_account_bindings';
  /** The member the user has bound for the extension: the canonical id, null when none, or 'unreadable'. */
  memberFor(organizationId: string, userId: string, deps?: SalesNavStoreDeps): Promise<string | null | 'unreadable'>;
  /** Is the member bound for the extension by ANY user of the company? (resume, quota reservation) */
  boundInCompany(organizationId: string, member: string, deps?: SalesNavStoreDeps): Promise<boolean | 'unreadable'>;
  /** Bind the CALLING user's member (attested by the extension). */
  bind(ctx: SalesNavCallerContext, rawMemberId: unknown, deps?: SalesNavStoreDeps): Promise<BindOutcome>;
}

/** PATH 2: the store's own binding table, a9's rules. */
export const salesNavStoreBindingPort: ExtensionMemberBindingPort = {
  path: 'salesnav_member_bindings',
  memberFor: (org, userId, deps) => boundMember(org, userId, 'extension', deps),
  boundInCompany: (org, member, deps) => memberBoundInCompany(org, 'extension', member, deps),
  bind: (ctx, raw, deps) => bindSalesNavMember(ctx, 'extension', raw, deps),
};

// -- C7: the member bound by the SERVER-BROWSER sign-in (remoteLoginSession; binding source transport 'rpa') -----------
//
// The server sign-in reads the member from LinkedIn's SERVER bytes on the Sales Navigator page; it is recorded in the
// same store (salesnav_member_bindings, transport 'rpa' - already allowed by 073's CHECK, no migration) with the same
// rules (one member per (company, user, source); a different member -> refused; one owning company per member).
// The two sources must agree: a user whose extension binding names member A can never bind B by server sign-in, and
// the reverse.

export type ServerLoginBindingCheck = { ok: true } | { ok: false; code: 'member_mismatch' | 'binding_unreadable' | 'member_owned_by_another_company' };

/** BEFORE the server sign-in saves anything: may this user bind `member` in this company? */
export async function checkServerLoginMember(
  organizationId: string, userId: string, member: string, port: ExtensionMemberBindingPort = salesNavStoreBindingPort,
  deps: SalesNavStoreDeps = {},
): Promise<ServerLoginBindingCheck> {
  const id = canonicalMemberId(member);
  if (!id || !organizationId || !userId) return { ok: false, code: 'member_mismatch' };
  const [ext, srv] = await Promise.all([port.memberFor(organizationId, userId, deps), boundMember(organizationId, userId, 'rpa', deps)]);
  if (ext === 'unreadable' || srv === 'unreadable') return { ok: false, code: 'binding_unreadable' };
  if ((ext && ext !== id) || (srv && srv !== id)) return { ok: false, code: 'member_mismatch' };
  // G-FLOW N-3: one owning company per member (073 salesnav_member_owner) - refused BEFORE anything is saved
  try {
    const owner = await (deps.table ?? ownedDbTable)('salesnav_member_owner').select('organization_id').eq('member_id', id).limit(1);
    if (owner.error || !Array.isArray(owner.data)) return { ok: false, code: 'binding_unreadable' };
    const o = (owner.data[0] as { organization_id?: unknown } | undefined)?.organization_id;
    if (typeof o === 'string' && o !== organizationId) return { ok: false, code: 'member_owned_by_another_company' };
  } catch {
    return { ok: false, code: 'binding_unreadable' };
  }
  return { ok: true };
}

/** AFTER the session is sealed: record the server-login binding (transport 'rpa'), the store's rules. */
export function bindServerLoginMember(ctx: SalesNavCallerContext, member: string, deps: SalesNavStoreDeps = {}): Promise<BindOutcome> {
  return bindSalesNavMember(ctx, 'rpa', member, deps);
}

/**
 * B-2b: what exists BEFORE a server-login bind, so a later undo can remove ONLY what that bind wrote. 'unreadable'
 * means "cannot prove" - the undo then removes nothing of that kind.
 */
export interface ServerLoginBindPreState {
  readonly binding: string | null | 'unreadable';
  readonly owner: 'none' | 'present' | 'unreadable';
}
export async function serverLoginBindPreState(
  organizationId: string, userId: string, member: string, deps: SalesNavStoreDeps = {},
): Promise<ServerLoginBindPreState> {
  const binding = await boundMember(organizationId, userId, 'rpa', deps).catch(() => 'unreadable' as const);
  let owner: ServerLoginBindPreState['owner'] = 'unreadable';
  try {
    const r = await (deps.table ?? ownedDbTable)('salesnav_member_owner').select('organization_id').eq('member_id', member).limit(1);
    if (!r.error && Array.isArray(r.data)) owner = r.data.length === 0 ? 'none' : 'present';
  } catch { owner = 'unreadable'; }
  return { binding, owner };
}

/**
 * B-2b: undo exactly what ONE server-login bind wrote - its (company, user, 'rpa', member) binding row when it created it,
 * and the owner row when it claimed it AND no binding of that member remains in the company (another user's binding may
 * rest on it). Never touches a binding that existed before the bind. true = every removal it attempted succeeded.
 */
export async function unbindServerLoginMemberWritten(
  ctx: SalesNavCallerContext, member: string, wrote: { readonly binding: boolean; readonly owner: boolean }, deps: SalesNavStoreDeps = {},
): Promise<boolean> {
  const table = deps.table ?? ownedDbTable;
  if (!ctx.initiatedBy) return false;
  try {
    if (wrote.binding) {
      const del = await table('salesnav_member_bindings').delete()
        .eq('organization_id', ctx.organizationId).eq('user_id', ctx.initiatedBy).eq('transport', 'rpa').eq('member_id', member);
      if (del?.error) return false;
    }
    if (wrote.owner) {
      const rest = await table('salesnav_member_bindings').select('user_id').eq('organization_id', ctx.organizationId).eq('member_id', member).limit(1);
      if (rest?.error || !Array.isArray(rest?.data)) return false;
      if (rest.data.length === 0) {
        const del = await table('salesnav_member_owner').delete().eq('member_id', member).eq('organization_id', ctx.organizationId);
        if (del?.error) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * C7: a port that ALSO answers from the server-login binding: memberFor = the extension binding, else the server-login
 * one; boundInCompany = bound by either; bind (the extension's) is refused while a server-login binding of this user
 * names ANOTHER member. The Control Plane, the reservation and the account gate then accept a member bound either way.
 */
export function withServerLoginBindings(port: ExtensionMemberBindingPort): ExtensionMemberBindingPort {
  return {
    path: port.path,
    async memberFor(org, userId, deps) {
      const ext = await port.memberFor(org, userId, deps);
      if (ext !== null) return ext;                                 // a member, or 'unreadable'
      return boundMember(org, userId, 'rpa', deps);
    },
    async boundInCompany(org, member, deps) {
      const ext = await port.boundInCompany(org, member, deps);
      if (ext === true) return true;
      const srv = await memberBoundInCompany(org, 'rpa', member, deps);
      if (srv === true) return true;
      return ext === 'unreadable' || srv === 'unreadable' ? 'unreadable' : false;
    },
    async bind(ctx, raw, deps) {
      const id = canonicalMemberId(raw);
      if (ctx.initiatedBy && id) {
        const srv = await boundMember(ctx.organizationId, ctx.initiatedBy, 'rpa', deps);
        if (srv === 'unreadable') return { bound: false, reason: 'store_unreadable' };
        if (srv && srv !== id) return { bound: false, reason: 'account_binding_conflict' };
      }
      return port.bind(ctx, raw, deps);
    },
  };
}

/**
 * THE switch (b3): path 2 until the stage-0 merge puts a9's writer on main; then a9's table reader goes here.
 * C7: wrapped so a member bound by the server-browser sign-in counts too (withServerLoginBindings).
 */
export const activeExtensionBinding: ExtensionMemberBindingPort = withServerLoginBindings(salesNavStoreBindingPort);

/** Store deps that send EVERY binding question for the extension through the port (other transports: the store). */
export function storeDepsFor(port: ExtensionMemberBindingPort, base: SalesNavStoreDeps = {}): SalesNavStoreDeps {
  return {
    ...base,
    memberFor: (org, userId, transport) =>
      (transport === 'extension' ? port.memberFor(org, userId, base) : boundMember(org, userId, transport, base)),
    boundInCompany: (org, transport, member) =>
      (transport === 'extension' ? port.boundInCompany(org, member, base) : memberBoundInCompany(org, transport, member, base)),
  };
}
