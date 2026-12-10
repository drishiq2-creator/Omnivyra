import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { allocationHandler } from '../../../backend/apiHandlers/salesNav/allocationRoutes';

/**
 * Gap (a), CT 2026-12-04: the Company Admin's per-account Sales Navigator allocation (GET list / POST allocation or
 * suspension). Live membership (requireTenantAccess) then the server-resolved allowance actor (Company Admin of THIS
 * company, or a Super Admin). All logic: backend/apiHandlers/salesNav/allocationRoutes.ts.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return allocationHandler(req, res);
}

// W0-1 (Gate A): canonical route pipeline. AUTH-ENFORCEMENT: declarative policy - an ADMIN route (Company Admin of the
// company, or Super Admin; server-resolved). The tenant is query.companyId on GET,
// body.companyId on POST; both are validated against live membership before anything is read or written).
export default __createApiRoute(handler, {
  route: '/api/salesnav/allocation',
  policy: { v: 1, category: 'admin', companyIdFrom: 'query.companyId', role: 'COMPANY_ADMIN' },
});
