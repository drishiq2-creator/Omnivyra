import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
/**
 * GET  /api/whatsapp/templates   — list templates for a company
 * POST /api/whatsapp/templates   — submit a new template version to Meta
 *
 * Query params (GET): company_id, status (optional), active_only (bool)
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { enforceCompanyAccess } from '../../../../backend/services/userContextService';
import { enforceRole, Role } from '../../../../backend/services/rbacService';
import { supabase } from '../../../../backend/db/supabaseClient';
import {
  submitTemplate,
  type CreateTemplateInput,
} from '../../../../backend/services/whatsappTemplateService';
import { loadOwnedSenderAccount } from '../../../../backend/services/whatsappBroadcastService';
import { refuseIfWhatsAppDisabled } from '../../../../backend/services/whatsappAvailability';
import { tpigErrorResponse } from '../../../../backend/services/tpig/governanceService';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  // ── GET: list templates ───────────────────────────────────────────────────
  if (req.method === 'GET') {
    const { company_id, status, active_only } = req.query as Record<string, string>;

    if (!company_id) return res.status(400).json({ error: 'company_id required' });

    const access = await enforceCompanyAccess({ req, res, companyId: company_id });
    if (!access) return;

    let query = supabase
      .from('whatsapp_templates')
      .select('*')
      .eq('company_id', company_id)
      .order('template_name', { ascending: true })
      .order('version', { ascending: false });

    if (status) query = query.eq('status', status);
    if (active_only === 'true') query = query.eq('is_active', true);

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });

    return res.status(200).json({ templates: data ?? [] });
  }

  // ── POST: submit template ─────────────────────────────────────────────────
  if (req.method === 'POST') {
    // Launch gate (b3, 11-18): no template is submitted to Meta while WhatsApp is disabled. First, before any read.
    if (refuseIfWhatsAppDisabled(res)) return;

    const {
      company_id,
      social_account_id,
      template_name,
      template_category,
      language_code,
      components,
    } = req.body || {};

    if (!company_id || !social_account_id || !template_name || !template_category || !components) {
      return res.status(400).json({ error: 'company_id, social_account_id, template_name, template_category, components required' });
    }

    const access = await enforceCompanyAccess({ req, res, companyId: company_id });
    if (!access) return;

    const roleGate = await enforceRole({ req, res, allowedRoles: [Role.COMPANY_ADMIN, Role.SUPER_ADMIN] });
    if (!roleGate) return;

    // submitTemplate uses this account's Meta token; it must be company_id's.
    // Unknown and foreign accounts get the same 404 (as the broadcast routes).
    const owned = await loadOwnedSenderAccount(company_id, social_account_id);
    if (owned.ok === false) {
      return owned.reason === 'unreadable'
        ? res.status(503).json({ error: 'Social account lookup failed. Please try again.' })
        : res.status(404).json({ error: 'Social account not found' });
    }

    const input: CreateTemplateInput = {
      company_id,
      social_account_id,
      template_name,
      template_category,
      language_code,
      components,
    };

    try {
      const templateId = await submitTemplate(input);
      return res.status(201).json({ template_id: templateId });
    } catch (err) {
      const tpig = tpigErrorResponse(err); // TPIG: agreement not in force -> the central 403/503 answer
      if (tpig) return res.status(tpig.status).json(tpig.body);
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to submit template' });
    }
  }

  res.setHeader('Allow', ['GET', 'POST']);
  return res.status(405).json({ error: 'Method not allowed' });
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/whatsapp/templates' });
