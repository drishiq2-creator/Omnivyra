/**
 * GAP-CSV-01 / A2: GET / POST /api/super-admin/prospect-import-access. The route has ALREADY proven the caller is a
 * platform Super Admin (requireSuperAdminUser) before this runs.
 *
 *   GET  ?companyId=<uuid>                              -> 200 { companyId, access }
 *   POST { companyId, action: 'grant' }                 -> 200 { ok, access, audit }
 *   POST { companyId, action: 'suspend', reason }       -> reason required (1..500 chars, trimmed), stored in rationale
 *   POST { companyId, action: 'clear', confirm: true }  -> deletes ONLY this company's prospect_import row
 *
 * 400 bad input · 404 unknown company · 503 state unreadable (never "not set"; no change made) · 500 write failed.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  changeProspectImportAccess,
  companyExists,
  ProspectImportAccessError,
  readProspectImportAccess,
  SUSPEND_REASON_MAX,
  type AccessAction,
} from '../../services/leadIngestion/prospectImportAccessAdmin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS: readonly AccessAction[] = ['grant', 'suspend', 'clear'];

function fail(res: NextApiResponse, err: unknown) {
  if (err instanceof ProspectImportAccessError) {
    if (err.code === 'COMPANY_NOT_FOUND') return res.status(404).json({ error: 'COMPANY_NOT_FOUND' });
    if (err.code === 'UNREADABLE') {
      return res.status(503).json({ error: 'ACCESS_STATUS_UNREADABLE', message: 'Status could not be read. Nothing was changed.' });
    }
    return res.status(500).json({ error: 'WRITE_FAILED', message: 'The change could not be saved.' });
  }
  return res.status(500).json({ error: 'INTERNAL_ERROR' });
}

async function requireCompany(res: NextApiResponse, companyId: unknown): Promise<string | null> {
  if (typeof companyId !== 'string' || !UUID.test(companyId)) {
    res.status(400).json({ error: 'companyId must be a uuid' });
    return null;
  }
  try {
    if (!(await companyExists(companyId))) {
      res.status(404).json({ error: 'COMPANY_NOT_FOUND' });
      return null;
    }
  } catch (err) {
    fail(res, err);
    return null;
  }
  return companyId;
}

export async function prospectImportAccessHandler(
  req: NextApiRequest,
  res: NextApiResponse,
  actor: { id: string },
): Promise<unknown> {
  if (req.method === 'GET') {
    const companyId = await requireCompany(res, req.query.companyId);
    if (!companyId) return;
    try {
      return res.status(200).json({ companyId, access: await readProspectImportAccess(companyId) });
    } catch (err) {
      return fail(res, err);
    }
  }

  if (req.method === 'POST') {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const action = body.action as AccessAction;
    if (!ACTIONS.includes(action)) return res.status(400).json({ error: 'action must be grant, suspend or clear' });

    let reason: string | null = null;
    if (action === 'suspend') {
      reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason || reason.length > SUSPEND_REASON_MAX) {
        return res.status(400).json({ error: 'REASON_REQUIRED', message: `A reason (1-${SUSPEND_REASON_MAX} characters) is required to suspend.` });
      }
    }
    if (action === 'clear' && body.confirm !== true) {
      return res.status(400).json({ error: 'CONFIRM_REQUIRED', message: 'Clearing must be confirmed explicitly.' });
    }

    const companyId = await requireCompany(res, body.companyId);
    if (!companyId) return;
    try {
      const result = await changeProspectImportAccess({ companyId, actorUserId: actor.id, action, reason });
      return res.status(200).json({ ok: true, companyId, access: result.state, audit: result.audit });
    } catch (err) {
      return fail(res, err);
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'Method not allowed' });
}
