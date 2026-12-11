/**
 * TPIG admin routing notification (Phase B, D-2): when a member asks the Company Admins to accept a provider
 * agreement, every ACTIVE COMPANY_ADMIN / ADMIN of THAT company gets an in-app notification through the existing
 * createUserNotification (the NotificationBell read path). No email here (the email hooks belong to another
 * workstream). Super Admins are not company admins and are not notified.
 */
import { ownedDbTable } from '../../db/writeOwner';
import { normalizeRole, Role } from '../rbacPrimitives';
import { createUserNotification } from '../userNotificationService';
import type { AgreementRequestRow } from './acceptanceService';
import { getAgreementCatalogue, resolveProvider, type AgreementCatalogue } from './agreementCatalogue';
import { SETTINGS_ROUTE_INTEGRATION_GOVERNANCE } from '../../../lib/settings/canonicalRegistry';

export class AdminListUnreadable extends Error {
  constructor() { super('tpig: company admin list unreadable'); this.name = 'AdminListUnreadable'; }
}

/** Rows per page and the page cap of listActiveCompanyAdminIds (G L-2: the cap refuses, it never truncates). */
export const ADMIN_LIST_PAGE = 500;
export const ADMIN_LIST_MAX_PAGES = 20;

/**
 * Active COMPANY_ADMIN / ADMIN user ids of the company. Throws AdminListUnreadable when a read did not answer.
 * G L-2 (decision F review): the role filter is applied in JS (normalizeRole accepts several stored spellings), so a
 * single `.limit(500)` BEFORE it could silently drop admins of a company with more active role rows. Every active role
 * row is now read in ordered pages until a short page; more than ADMIN_LIST_MAX_PAGES pages throws AdminListUnreadable
 * - never a partial list.
 */
export async function listActiveCompanyAdminIds(organizationId: string): Promise<string[]> {
  const ids = new Set<string>();
  for (let page = 0; page < ADMIN_LIST_MAX_PAGES; page++) {
    let res: { data?: unknown; error?: unknown; status?: number };
    try {
      res = (await ownedDbTable('user_company_roles').select('user_id, role')
        .eq('company_id', organizationId).eq('status', 'active')
        .order('user_id', { ascending: true }).order('role', { ascending: true })
        .range(page * ADMIN_LIST_PAGE, page * ADMIN_LIST_PAGE + ADMIN_LIST_PAGE - 1)) as typeof res;
    } catch {
      throw new AdminListUnreadable();
    }
    if (res.error || (res.status !== 200 && res.status !== 206) || !Array.isArray(res.data)) throw new AdminListUnreadable();
    const rows = res.data as Array<{ user_id?: unknown; role?: unknown }>;
    for (const r of rows) {
      if (typeof r.user_id === 'string' && normalizeRole(typeof r.role === 'string' ? r.role : null) === Role.COMPANY_ADMIN) ids.add(r.user_id);
    }
    if (rows.length < ADMIN_LIST_PAGE) return [...ids];
  }
  throw new AdminListUnreadable();
}

export const TPIG_REQUEST_NOTIFICATION_TYPE = 'tpig_agreement_requested';

export function notifyAdminsOfRequest(
  organizationId: string,
  deps: {
    listAdmins?: (organizationId: string) => Promise<string[]>;
    notify?: typeof createUserNotification;
    catalogue?: AgreementCatalogue;
  } = {},
): (row: AgreementRequestRow) => Promise<{ notified: number }> {
  return async (row) => {
    if (row.organization_id !== organizationId) throw new Error('tpig: request row is not this company');
    const admins = await (deps.listAdmins ?? listActiveCompanyAdminIds)(organizationId);
    if (admins.length === 0) throw new Error('tpig: no active company admin to notify');
    const c = deps.catalogue ?? getAgreementCatalogue();
    const p = resolveProvider(c, row.provider_key);
    const providerName = p?.name ?? row.provider_key;
    const notify = deps.notify ?? createUserNotification;
    for (const adminId of admins) {
      await notify({
        userId: adminId,
        type: TPIG_REQUEST_NOTIFICATION_TYPE,
        title: 'Integration agreement requested',
        message: `A team member asked a Company Admin to review and accept the ${providerName} integration agreement.`,
        metadata: {
          companyId: organizationId, requestId: row.id, providerKey: row.provider_key,
          href: SETTINGS_ROUTE_INTEGRATION_GOVERNANCE,
        },
      });
    }
    return { notified: admins.length };
  };
}
