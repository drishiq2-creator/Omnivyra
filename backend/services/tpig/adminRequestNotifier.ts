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

/** Active COMPANY_ADMIN / ADMIN user ids of the company. Throws AdminListUnreadable when the read did not answer. */
export async function listActiveCompanyAdminIds(organizationId: string): Promise<string[]> {
  let res: { data?: unknown; error?: unknown; status?: number };
  try {
    res = (await ownedDbTable('user_company_roles').select('user_id, role')
      .eq('company_id', organizationId).eq('status', 'active').limit(500)) as typeof res;
  } catch {
    throw new AdminListUnreadable();
  }
  if (res.error || (res.status !== 200 && res.status !== 206) || !Array.isArray(res.data)) throw new AdminListUnreadable();
  const ids = (res.data as Array<{ user_id?: unknown; role?: unknown }>)
    .filter((r) => typeof r.user_id === 'string' && normalizeRole(typeof r.role === 'string' ? r.role : null) === Role.COMPANY_ADMIN)
    .map((r) => r.user_id as string);
  return [...new Set(ids)];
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
