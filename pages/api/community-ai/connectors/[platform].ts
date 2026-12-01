import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireManageConnectors } from './utils';
import { enforceCompanyAccess } from '../../../../backend/services/userContextService';
import { revokeToken, getConnectorConnectedByUserId } from '../../../../backend/services/platformTokenService';
import { supabase } from '../../../../backend/db/supabaseClient';
import { disconnectSocialAccounts, type SocialAccountRow } from '../../../../backend/services/tenantCredentialDisconnect';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'DELETE') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const platform = typeof req.query.platform === 'string' ? req.query.platform : '';
  const tenantId = typeof req.query.tenant_id === 'string' ? req.query.tenant_id : '';
  const organizationId = typeof req.query.organization_id === 'string' ? req.query.organization_id : '';

  if (!platform) {
    return res.status(400).json({ error: 'platform is required' });
  }
  if (!tenantId || !organizationId) {
    return res.status(400).json({ error: 'tenant_id and organization_id are required' });
  }
  // Same tenancy contract as every other community-AI route (pages/api/community-ai/utils.ts): the two ids must
  // agree, and the caller must have access to that company BEFORE any tenant-owned read below.
  if (tenantId !== organizationId) {
    return res.status(400).json({ error: 'tenant_id and organization_id must match' });
  }
  const companyAccess = await enforceCompanyAccess({ req, res, companyId: organizationId });
  if (!companyAccess) return;

  const access = await requireManageConnectors(req, res, organizationId);
  if (!access) return;

  // G4.4 / G2.4: Disconnect allowed for Company Admin, Super Admin, OR connector owner
  const adminRoles = ['COMPANY_ADMIN', 'SUPER_ADMIN'];
  const isAdmin = adminRoles.includes(access.role);
  const connectedBy = await getConnectorConnectedByUserId(tenantId, organizationId, platform);
  const key = platform.toLowerCase().trim();
  const aliases = key === 'x' || key === 'twitter' ? ['x', 'twitter'] : [key];

  // EXT01 E1 follow-up: the connect callbacks write the connector metadata row LAST, so a
  // saveToken failure after a confirmed social_accounts write leaves credentials with no
  // connected_by_user_id. Without a fallback those credentials could not be removed here
  // (the connecting user is not "owner"; an admin's disconnect targeted the admin's own rows).
  // Only when metadata is missing: derive the owner(s) from the active social_accounts rows
  // themselves. Fail closed: a read failure is 500, never "no owners".
  let fallbackOwners: string[] | null = null;
  if (connectedBy == null) {
    try {
      const { data: ownerRows, error: ownerErr } = await supabase
        .from('social_accounts')
        .select('user_id')
        .eq('company_id', organizationId)
        .in('platform', aliases)
        .eq('is_active', true);
      // postgrest-js reports transport failures as { error: { code: '' }, status: 0 } and a blank
      // response as { data: null, error: null }: neither is an empty owner list.
      if (ownerErr || !Array.isArray(ownerRows)) {
        console.error('[connectors/revoke] owner lookup failed:', ownerErr?.code ?? '', ownerErr?.message ?? 'no data');
        return res.status(500).json({
          error: 'Disconnect failed: the connected account owner could not be determined. Try again.',
          code: 'CONNECTOR_OWNER_LOOKUP_FAILED',
        });
      }
      fallbackOwners = Array.from(new Set(
        (ownerRows as Array<{ user_id?: string | null }>).map((r) => r.user_id).filter((u): u is string => typeof u === 'string' && u.length > 0),
      ));
    } catch (lookupErr: any) {
      console.error('[connectors/revoke] owner lookup threw:', lookupErr?.message);
      return res.status(500).json({
        error: 'Disconnect failed: the connected account owner could not be determined. Try again.',
        code: 'CONNECTOR_OWNER_LOOKUP_FAILED',
      });
    }
  }
  const isOwner = connectedBy != null
    ? connectedBy === access.userId
    : (fallbackOwners ?? []).includes(access.userId);

  if (!isAdmin && !isOwner) {
    return res.status(403).json({
      error: 'FORBIDDEN_ROLE',
      message: 'Only Company Admin or the user who connected the account can disconnect.',
    });
  }

  try {
    // G5.5: Audit log
    console.info('[connector_audit]', JSON.stringify({ user_id: access.userId, company_id: organizationId, platform, action: 'disconnect' }));
    // R26 T-4: the tokens live in social_accounts (platformTokenService keeps metadata only). They belong to the
    // user who CONNECTED the account, which is not the caller when an admin disconnects someone else's connector,
    // so the owner's rows in THIS company are the target (the old deactivateSocialAccount used the caller's id and
    // only flipped is_active, keeping the encrypted tokens). Rows are wiped, revoked where supported, audited.
    //
    // Metadata present: unchanged (the recorded connector owner). Metadata missing: a non-admin
    // owner targets only their own rows; an admin targets the single owner, refuses an ambiguous
    // set (nothing wiped), and with no rows at all keeps the previous behaviour.
    let tokenOwner: string;
    if (connectedBy != null) {
      tokenOwner = connectedBy;
    } else if (!isAdmin) {
      tokenOwner = access.userId;
    } else if ((fallbackOwners ?? []).length === 1) {
      tokenOwner = (fallbackOwners as string[])[0];
    } else if ((fallbackOwners ?? []).length > 1) {
      return res.status(409).json({
        error: 'Disconnect refused: more than one user has this platform connected for this company and no connector owner is recorded. Nothing was disconnected.',
        code: 'CONNECTOR_OWNER_AMBIGUOUS',
        credentials_deleted: false,
      });
    } else {
      tokenOwner = access.userId;
    }
    const { data: rows, error: readErr } = await supabase
      .from('social_accounts')
      .select('id, platform, company_id, user_id')
      .eq('user_id', tokenOwner)
      .eq('company_id', organizationId)
      .in('platform', aliases)
      .eq('is_active', true);
    if (readErr) throw new Error(readErr.message);
    const outcomes = await disconnectSocialAccounts((rows ?? []) as SocialAccountRow[], {
      actorUserId: access.userId,
      companyId: organizationId,
      source: 'community-ai/connectors/disconnect',
    });
    // Integration review H-1: only a PROVEN wipe counts. Metadata goes last: if a wipe is unproven, the connector
    // still shows as connected and can be retried.
    const unproven = outcomes.filter((o) => !o.credentials_deleted);
    if (unproven.length) {
      return res.status(500).json({
        error: 'Disconnect incomplete: stored credentials could not be confirmed deleted. Try again.',
        code: 'CREDENTIALS_NOT_DELETED',
        credentials_deleted: false,
        failures: unproven.map((o) => ({ platform: o.platform, reason: o.credentials_reason ?? 'unknown' })),
      });
    }
    // The metadata row is deleted only when it was READ (connectedBy present). On the owner fallback
    // connectedBy is null, either because no row exists (nothing to delete) or because the read failed
    // (getConnectorConnectedByUserId returns null on error too). In the latter case the row may belong
    // to ANOTHER user whose credentials were not wiped here; deleting it would strip their record and
    // disconnect authority while their tokens stay live. So the fallback never deletes metadata.
    const metadataDeleted = connectedBy != null;
    if (metadataDeleted) {
      await revokeToken(tenantId, organizationId, platform);
    }
    return res.status(200).json({
      success: true,
      message: 'Account disconnected',
      credentials_deleted: true,
      // Additive: whether the connector metadata row was deleted (false on the owner-fallback path).
      metadata_deleted: metadataDeleted,
      provider_revocation: outcomes.map((o) => ({ platform: o.platform, status: o.revocation.status })),
    });
  } catch (err: any) {
    console.error('[connectors/revoke]', err);
    return res.status(500).json({ error: 'Disconnect failed: the stored credentials could not be deleted. Try again.' });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/community-ai/connectors/:platform' });
