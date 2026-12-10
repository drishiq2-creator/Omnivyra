/**
 * GAP-CSV-01 / A2: GET / POST /api/super-admin/prospect-import-access. The route has ALREADY proven the caller's
 * authority before this runs (GET: requireSuperAdminUser; POST: requireCapability(BILLING_PLAN_MANAGE) with platform
 * authority and step-up).
 *
 *   GET  ?companyId=<uuid>                              -> 200 { companyId, companyName, access, effective }
 *   POST { companyId, action: 'grant' }                 -> 200 { ok, changed: true, companyId, access (read back),
 *                                                           intendedState, writeProven, audit, effective }
 *   POST clear with no row                              -> 200 { ok, changed: false, outcome: 'NOTHING_TO_CLEAR' }
 *                                                           (no write, no audit row)
 *   POST { companyId, action: 'suspend', reason }       -> reason required (1..500 chars, trimmed), stored in rationale
 *   POST { companyId, action: 'clear', confirm: true }  -> deletes ONLY this company's prospect_import row
 *
 * `effective` is the CSV gate's own answer for the company now (allowed + reason), or null when it could not be
 * evaluated: in pilot mode the stored setting is a Super Admin grant, not the whole decision.
 *
 * 400 bad input · 404 unknown company · 409 STATE_CHANGED (changed by someone else; nothing of ours written) ·
 * 503 ACCESS_STATUS_UNREADABLE (the read BEFORE the change failed; nothing was changed) ·
 * 500 CHANGE_UNCONFIRMED (the change may have been applied; it is audited with new_state 'unknown'; reload).
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  changeProspectImportAccess,
  readCompany,
  ProspectImportAccessError,
  readProspectImportAccess,
  SUSPEND_REASON_MAX,
  type AccessAction,
} from '../../services/leadIngestion/prospectImportAccessAdmin';
import {
  isProspectImportGateEvaluationFailure,
  resolveProspectImportAvailability,
} from '../../services/leadIngestion/prospectImportGate';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS: readonly AccessAction[] = ['grant', 'suspend', 'clear'];

/** Only a failure of the read BEFORE any change may say "Nothing was changed" (A2 G B1). */
function fail(res: NextApiResponse, err: unknown) {
  if (err instanceof ProspectImportAccessError) {
    if (err.code === 'COMPANY_NOT_FOUND') return res.status(404).json({ error: 'COMPANY_NOT_FOUND' });
    if (err.code === 'UNREADABLE') {
      return res.status(503).json({ error: 'ACCESS_STATUS_UNREADABLE', message: 'Status could not be read. Nothing was changed.' });
    }
    if (err.code === 'STALE') {
      return res.status(409).json({
        error: 'STATE_CHANGED',
        message: "This company's setting was changed by someone else. Nothing was changed by you; reload before acting.",
      });
    }
    return res.status(500).json({
      error: 'CHANGE_UNCONFIRMED',
      message: 'The change may have been applied; reload before acting.',
      audit: err.audit ?? 'failed',
    });
  }
  // Not one of ours (it may have come from anywhere, including after a write): never claim nothing happened.
  return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Something went wrong; reload before acting.' });
}

async function requireCompany(res: NextApiResponse, companyId: unknown): Promise<{ id: string; name: string | null } | null> {
  if (typeof companyId !== 'string' || !UUID.test(companyId)) {
    res.status(400).json({ error: 'companyId must be a uuid' });
    return null;
  }
  try {
    const company = await readCompany(companyId);
    if (!company) {
      res.status(404).json({ error: 'COMPANY_NOT_FOUND' });
      return null;
    }
    return company;
  } catch (err) {
    fail(res, err);
    return null;
  }
}

/**
 * The CSV gate's own answer now (A2 G N2), or null when it could not be evaluated - never a guess. The gate does not
 * throw on a failed evaluation: it answers { allowed: false, reason: 'flag_evaluation_failed:...' }. That is "could
 * not be checked", never a denial (A2 G2 item 1).
 */
async function effectiveAccess(companyId: string): Promise<{ allowed: boolean; reason: string } | null> {
  try {
    const d = await resolveProspectImportAvailability(companyId);
    if (!d || typeof d.allowed !== 'boolean' || typeof d.reason !== 'string') return null;
    if (isProspectImportGateEvaluationFailure(d.reason)) return null;
    return { allowed: d.allowed, reason: d.reason };
  } catch {
    return null;
  }
}

export async function prospectImportAccessHandler(
  req: NextApiRequest,
  res: NextApiResponse,
  actor: { id: string },
): Promise<unknown> {
  if (req.method === 'GET') {
    const company = await requireCompany(res, req.query.companyId);
    if (!company) return;
    try {
      const access = await readProspectImportAccess(company.id);
      return res.status(200).json({ companyId: company.id, companyName: company.name, access, effective: await effectiveAccess(company.id) });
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

    const company = await requireCompany(res, body.companyId);
    if (!company) return;
    try {
      const result = await changeProspectImportAccess({ companyId: company.id, actorUserId: actor.id, action, reason });
      if (result.changed === false) { // strict is off: an explicit comparison narrows the union
        // A2 G2 item 5: nothing to clear. Nothing was written and nothing was audited.
        return res.status(200).json({
          ok: true, changed: false, outcome: result.outcome, companyId: company.id, companyName: company.name,
          access: result.state, effective: await effectiveAccess(company.id),
        });
      }
      return res.status(200).json({
        ok: true, changed: true, companyId: company.id, companyName: company.name,
        // A2 G2 item 2: the write is proven; `access` is the state read back, `intendedState` what this change set.
        access: result.state, intendedState: result.intendedState, writeProven: result.writeProven, audit: result.audit,
        effective: await effectiveAccess(company.id),
      });
    } catch (err) {
      return fail(res, err);
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'Method not allowed' });
}
