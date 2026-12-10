import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
/**
 * GET  /api/whatsapp/broadcasts/[id]           — broadcast detail + stats
 * POST /api/whatsapp/broadcasts/[id]/enqueue   — enqueue a draft broadcast
 * POST /api/whatsapp/broadcasts/[id]/retry     — retry failed recipients
 *
 * Action routing via ?action= query param:
 *   ?action=enqueue  → enqueueBroadcast
 *   ?action=retry    → retryFailed
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { enforceCompanyAccess } from '../../../../backend/services/userContextService';
import { enforceRole, Role } from '../../../../backend/services/rbacService';
import { supabase } from '../../../../backend/db/supabaseClient';
import {
  enqueueBroadcast,
  retryFailed,
  expandRecipients,
  senderAccountRefusalResponse,
  type ContactInput,
} from '../../../../backend/services/whatsappBroadcastService';
import { refuseIfWhatsAppDisabled } from '../../../../backend/services/whatsappAvailability';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  // Launch gate (b3, 11-18): every POST action (enqueue / retry / recipients) is refused while WhatsApp is
  // disabled - first, before the broadcast is even read. GET (detail) is unaffected.
  if (req.method === 'POST' && refuseIfWhatsAppDisabled(res)) return;

  const { id, action } = req.query as { id: string; action?: string };

  if (!id) return res.status(400).json({ error: 'Broadcast id required' });

  // Fetch broadcast first to get company_id for auth
  const { data: broadcast, error: fetchErr } = await supabase
    .from('whatsapp_broadcasts')
    .select('*')
    .eq('id', id)
    .single();

  if (fetchErr || !broadcast) return res.status(404).json({ error: 'Broadcast not found' });

  const access = await enforceCompanyAccess({ req, res, companyId: broadcast.company_id });
  if (!access) return;

  // ── GET: broadcast detail ──────────────────────────────────────────────────
  if (req.method === 'GET') {
    const { data: recipientStats } = await supabase
      .from('whatsapp_broadcast_recipients')
      .select('status', { count: 'exact' })
      .eq('broadcast_id', id);

    // Group by status
    const byStatus: Record<string, number> = {};
    if (Array.isArray(recipientStats)) {
      for (const r of recipientStats) {
        byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      }
    }

    return res.status(200).json({ broadcast, recipient_status_counts: byStatus });
  }

  // ── POST: actions (enqueue / retry / add-recipients) ──────────────────────
  if (req.method === 'POST') {
    const roleGate = await enforceRole({ req, res, allowedRoles: [Role.COMPANY_ADMIN, Role.SUPER_ADMIN] });
    if (!roleGate) return;

    if (action === 'enqueue') {
      const { plan = 'free' } = req.body || {};
      try {
        await enqueueBroadcast(id, plan as string);
        return res.status(200).json({ enqueued: true });
      } catch (err) {
        // A draft naming another company's account (created before the
        // ownership check) is refused like an unknown account.
        const refused = senderAccountRefusalResponse(err);
        if (refused) return res.status(refused.status).json({ error: refused.error });
        return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (action === 'retry') {
      try {
        // G-S b0fbc4dae: answer what was actually queued (held recipients included); nothing queued throws
        // WhatsAppNothingToRetryError, answered 400 below - never a 200 that did nothing.
        const queued = await retryFailed(id);
        return res.status(200).json({ retried: true, ...queued });
      } catch (err) {
        return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (action === 'recipients') {
      const { contacts } = req.body || {};
      if (!Array.isArray(contacts) || contacts.length === 0) {
        return res.status(400).json({ error: 'contacts[] required' });
      }
      try {
        const result = await expandRecipients(id, contacts as ContactInput[]);
        return res.status(200).json(result);
      } catch (err) {
        return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }

    return res.status(400).json({ error: 'Unknown action. Use ?action=enqueue|retry|recipients' });
  }

  res.setHeader('Allow', ['GET', 'POST']);
  return res.status(405).json({ error: 'Method not allowed' });
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/whatsapp/broadcasts/:id' });
