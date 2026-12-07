import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { enforceCompanyAccess } from '../../../backend/services/userContextService';
import { isLeadIngestionEnabled } from '../../../backend/services/leadIngestion/orchestrator';
import { resolveProspectImportGate, prospectImportClosedMessage } from '../../../backend/services/leadIngestion/prospectImportGate';
import { requireCapability } from '../../../backend/security/requireCapability';
import { PROSPECT_INGEST } from '../../../shared/contracts/security';
import {
  CsvImportHistoryError,
  getCsvBatchRecords,
  listCsvImportHistory,
} from '../../../backend/services/leadIngestion/csvImportHistory';

/**
 * CSV GA §12 — the authorised CSV import history (read-only).
 *
 *   GET /api/lead-ingestion/import-history?company_id=<uuid>[&limit=<1..200>]
 *     → 200 { entries[], truncated, actorNamesUnavailable }
 *   GET /api/lead-ingestion/import-history?company_id=<uuid>&batch_ref=<run id>
 *     → 200 { batchRef, sourceRecords[], prospects[], truncated }   (the PI records of one import)
 *   → 503 IMPORT_HISTORY_UNAVAILABLE when the history could not be READ — never an empty list.
 *
 * Same order as the CSV route's GET: the global switch (free, leaks nothing), uuid shape, verified membership,
 * the PROSPECT_INGEST capability bound to THIS company, then the per-company import gate. The tenant is the
 * verified `company_id` and every store query filters on it (csvImportHistory.ts), so a batch reference of
 * another tenant answers an empty result for this one — never that tenant's records.
 *
 * TODO(csv-ga Agent B): when the Company Admin "import history visibility" permission lands, replace the
 * PROSPECT_INGEST capability check below with B's guard (contract in C:/tmp/release-prep/csv-ga/C-needs.md).
 * Until then history is visible exactly to those who may import for the company.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!isLeadIngestionEnabled()) {
    return res.status(404).json({ error: 'Lead ingestion is not enabled.', code: 'LEAD_INGESTION_DISABLED' });
  }

  const companyId = typeof req.query.company_id === 'string' ? req.query.company_id : null;
  if (!companyId) return res.status(400).json({ error: 'company_id is required' });
  if (!UUID.test(companyId)) return res.status(400).json({ error: 'company_id must be a uuid' });

  const access = await enforceCompanyAccess({ req, res, companyId });
  if (!access) return;

  // TODO(csv-ga Agent B): history-visibility guard (see header).
  const guard = await requireCapability(req, res, {
    capability: PROSPECT_INGEST,
    organizationId: companyId,
    reason: 'csv prospect import history (read-only)',
  });
  if (guard.ok !== true) return;

  const gate = await resolveProspectImportGate(companyId);
  if (!gate.allowed) {
    return res.status(404).json({
      error: prospectImportClosedMessage(gate.reason),
      code: 'PROSPECT_IMPORT_DISABLED',
      reason: gate.reason,
    });
  }

  const batchRef = typeof req.query.batch_ref === 'string' ? req.query.batch_ref : null;
  const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;

  try {
    if (batchRef !== null) {
      return res.status(200).json(await getCsvBatchRecords({ organizationId: companyId, batchRef }));
    }
    return res.status(200).json(await listCsvImportHistory({
      organizationId: companyId,
      limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
    }));
  } catch (err) {
    if (err instanceof CsvImportHistoryError && err.kind === 'invalid_argument') {
      return res.status(400).json({ error: err.message, code: 'INVALID_HISTORY_REQUEST' });
    }
    console.error('[import-history] read failed', { kind: err instanceof CsvImportHistoryError ? err.kind : 'error' });
    return res.status(503).json({
      error: 'Import history could not be read right now. This does not mean there is no history; please try again.',
      code: 'IMPORT_HISTORY_UNAVAILABLE',
    });
  }
}

export default __createApiRoute(handler, { route: '/api/lead-ingestion/import-history' });
