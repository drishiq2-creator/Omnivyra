import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
import { answerKind } from './store';

/**
 * SN B3: the invited-member side of the 080 account invitations (migration 20270316000080).
 *
 * openExtensionInvitation - the caller's OPEN (unredeemed, unrevoked) EXTENSION invitation in the company: its id, null
 *   when there is none, 'unreadable' when the read is not an answer (callers fail closed). Expiry is NOT judged here: the
 *   redeem RPC refuses an expired invitation itself (invitation_expired). At most one open row can exist per (company,
 *   invitee, transport) (snai_one_open_per_invitee); two rows answered is treated as unreadable.
 * redeemExtensionInvitation - the ONLY binding path for an invited ordinary member: redeem_salesnav_account_invitation
 *   (CAS on the invitation + the 073 owner claim + the 073 binding in ONE transaction, SECURITY DEFINER). Caller rules
 *   (pinned by backend/tests/unit/salesnavRedeemCallerPopulation.test.ts): userId / organizationId are the VERIFIED
 *   session's, and member is the extension's ATTESTED member (the signed request), canonicalised by the caller - never
 *   any other request input.
 */
export type RedeemAnswer = { kind: 'answered'; code: string } | { kind: 'refused' } | { kind: 'lost' } | { kind: 'unknown' };

export interface AccountInvitationDeps {
  readonly table?: (name: string) => any;
  readonly rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<any>;
}

export async function openExtensionInvitation(organizationId: string, userId: string, deps: AccountInvitationDeps = {}): Promise<string | null | 'unreadable'> {
  if (!organizationId || !userId) return null;
  let r: unknown;
  try {
    r = await (deps.table ?? ownedDbTable)('salesnav_account_invitations').select('id')
      .eq('organization_id', organizationId).eq('invitee_user_id', userId).eq('transport', 'extension')
      .is('redeemed_at', null).is('revoked_at', null).limit(2);
  } catch { return 'unreadable'; }
  if (answerKind(r) !== 'answered') return 'unreadable';
  const data = (r as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length > 1) return 'unreadable';
  if (data.length === 0) return null;
  const id = (data[0] as { id?: unknown }).id;
  return typeof id === 'string' && id ? id : 'unreadable';
}

export async function redeemExtensionInvitation(
  invitationId: string, userId: string, organizationId: string, member: string, deps: AccountInvitationDeps = {},
): Promise<RedeemAnswer> {
  let r: unknown;
  try {
    r = await (deps.rpc ?? ownedDbRpc)('redeem_salesnav_account_invitation', {
      p_invitation_id: invitationId, p_user_id: userId, p_organization_id: organizationId, p_member_id: member, p_transport: 'extension',
    });
  } catch { return { kind: 'lost' }; }
  const kind = answerKind(r);
  if (kind === 'lost') return { kind: 'lost' };
  if (kind === 'refused') return { kind: 'refused' };
  const code = (r as { data?: unknown }).data;
  // G F3: an ANSWERED but blank / non-text answer (e.g. a blank 404 {204, null, null}) may follow a commit: unknown,
  // never a refusal
  return typeof code === 'string' && code ? { kind: 'answered', code } : { kind: 'unknown' };
}
