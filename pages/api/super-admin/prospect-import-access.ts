import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireSuperAdminUser } from '../../../backend/services/requestAccessService';
import { prospectImportAccessHandler } from '../../../backend/apiHandlers/superAdmin/prospectImportAccessRoutes';

/**
 * GAP-CSV-01 / A2 (owner 2026-12-09): the Super Admin grants, suspends or clears CSV import for one company. Same
 * guard and shape as /api/super-admin/salesnav-seat-evidence: requireSuperAdminUser answers 401/403 before anything
 * else runs, so no database access happens for any other caller.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const user = await requireSuperAdminUser(req, res);
  if (!user) return; // 401 / 403 already answered
  return prospectImportAccessHandler(req, res, user);
}

// W0-1 (Gate A): canonical route pipeline - pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/super-admin/prospect-import-access' });
