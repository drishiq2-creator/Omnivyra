/**
 * #513 CI (2026-12-10): what a caller tells the admin when a failed re-invite could not prove the fate of the earlier
 * invitation it had revoked (invitationService PreviousInvitationOutcome 'unconfirmed'). Kept in its own module so the
 * Team Management route (pages/api/company/users.ts) and the Super Admin route (usersMutations.ts) say the same thing,
 * and so tests that mock invitationService still see the real text.
 */
export const PREVIOUS_INVITATION_UNCONFIRMED =
  'The earlier invitation for this email may no longer work. Send the invitation again.';

/** The admin-facing sentence for an outcome, or null when there is nothing to add. */
export function previousInvitationNotice(outcome: unknown): string | null {
  return outcome === 'unconfirmed' ? PREVIOUS_INVITATION_UNCONFIRMED : null;
}
