import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { fetchTrendsFromApis } from '../../../backend/services/externalApiService';
import { resolveUserContext } from '../../../backend/services/userContextService';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const geo = typeof req.query.geo === 'string' ? req.query.geo : undefined;
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const user = await resolveUserContext(req);
    const companyId = user?.defaultCompanyId;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId required' });
    }
    // G on 991a56f19 N-c-2: sources the YouTube quota ledger refused are named, so "no trends" is not "no data".
    const quotaRefusals: Array<{ source_id: string; source_name: string; reason: string }> = [];
    const trends = await fetchTrendsFromApis(companyId, geo, category, {
      recordHealth: true,
      minReliability: 0.3,
      userId: user?.userId,
      quotaRefusals,
    });
    // Only when something was refused, so the response is unchanged for every existing caller otherwise.
    return res.status(200).json(quotaRefusals.length > 0 ? { trends, quota_refused: quotaRefusals } : { trends });
  } catch (error: any) {
    console.error('Error fetching trends:', error);
    return res.status(500).json({ error: 'Failed to fetch trend signals' });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/trends/fetch' });
