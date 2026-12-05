/**
 * G-2 (review of b332bae16): the Sales Navigator allowance configuration is written ONLY by a SERVER-RESOLVED actor.
 *
 * The role and the actor id come from the authenticated session through the platform's EXISTING resolution,
 * rbacService.getUserCompanyRole(req, companyId): the canonical session identity, then an ACTIVE platform
 * SUPER_ADMIN membership (isSuperAdmin), else the user's ACTIVE role in that company (user_company_roles). Nothing in
 * the request body, query or headers is read as a role.
 *
 * The resolved actor is FROZEN and registered in a module-private WeakSet; every allowancePolicy writer checks
 * isResolvedAllowanceActor and refuses anything else (FORBIDDEN). A hand-built { role: 'super_admin' } - a forged
 * actor, or one copied / spread from a real one - is therefore never accepted. The audit trigger copies the row's
 * updated_by / actor_role, which only this path sets.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { getUserCompanyRole } from '../rbacService';

export type AllowanceRole = 'super_admin' | 'company_admin';
export interface ResolvedAllowanceActor {
  readonly userId: string;
  readonly role: AllowanceRole;
  /** The company the actor was resolved FOR (a Company Admin acts only there). */
  readonly organizationId: string;
}

const RESOLVED = new WeakSet<object>();

/** True only for an actor minted by resolveAllowanceActor in this process (never a hand-built or copied object). */
export function isResolvedAllowanceActor(a: unknown): a is ResolvedAllowanceActor {
  return typeof a === 'object' && a !== null && RESOLVED.has(a);
}

export interface AllowanceActorDeps {
  /** The existing role lookup (rbacService.getUserCompanyRole). Tests inject a double. */
  readonly userCompanyRole?: (req: NextApiRequest, companyId: string) => Promise<{ role: string | null; userId: string | null }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve the caller's allowance actor for `organizationId` from the SESSION. Answers the response itself when it
 * returns null: 401 no session, 403 neither a Super Admin nor that company's Company Admin, 503 the lookup failed
 * (never treated as a role).
 */
export async function resolveAllowanceActor(
  req: NextApiRequest, res: NextApiResponse, input: { organizationId: string }, deps: AllowanceActorDeps = {},
): Promise<ResolvedAllowanceActor | null> {
  const org = typeof input?.organizationId === 'string' ? input.organizationId.trim() : '';
  if (!org) { res.status(400).json({ error: 'COMPANY_REQUIRED' }); return null; }
  let r: { role: string | null; userId: string | null };
  try {
    r = await (deps.userCompanyRole ?? getUserCompanyRole)(req, org);
  } catch {
    res.status(503).json({ error: 'ROLE_UNREADABLE' });
    return null;
  }
  if (!r || typeof r.userId !== 'string' || !r.userId) { res.status(401).json({ error: 'NOT_AUTHENTICATED' }); return null; }
  const role: AllowanceRole | null = r.role === 'SUPER_ADMIN' ? 'super_admin' : r.role === 'COMPANY_ADMIN' ? 'company_admin' : null;
  // the audit stores actor ids as uuid: a synthetic principal (e.g. a bridge identity) is never an allowance actor
  if (!role || !UUID.test(r.userId)) { res.status(403).json({ error: 'ALLOWANCE_ADMIN_REQUIRED' }); return null; }
  const actor: ResolvedAllowanceActor = Object.freeze({ userId: r.userId, role, organizationId: org });
  RESOLVED.add(actor);
  return actor;
}
