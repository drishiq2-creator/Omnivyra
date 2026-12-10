/**
 * #513 CI / G2 (2026-12-10): what a caller tells the admin when an invitation request ended without a proven
 * outcome. Kept in its own module so the Team Management route (pages/api/company/users.ts) and the Super Admin route
 * (usersMutations.ts) say the same thing, and so tests that mock invitationService still see the real text.
 */
export const PREVIOUS_INVITATION_UNCONFIRMED =
  'The earlier invitation for this email may no longer work. Send the invitation again.';

/** The insert's answer was lost: the invitation may exist (G2 N3). */
export const INVITATION_CREATE_UNCONFIRMED_MESSAGE =
  'The invitation may have been created. Check the team list before sending again.';

/** A replayed request whose invitation could not be confirmed as still valid; the first request may have sent it. */
export const INVITATION_REPLAY_UNCONFIRMED_MESSAGE =
  'This invitation request was already made, but its invitation could not be confirmed. Send the invitation again.';

/** The admin-facing sentence about the earlier invitation, or null when there is nothing to add. */
export function previousInvitationNotice(outcome: unknown): string | null {
  return outcome === 'unconfirmed' ? PREVIOUS_INVITATION_UNCONFIRMED : null;
}

/**
 * The admin-facing sentence for a failed invitation request, by its stable code (users.ts inviteFailureCode) and
 * the earlier invitation's outcome. null = the caller keeps its own default text.
 */
export function inviteFailureNotice(code: string | null, previousInvitation: unknown): string | null {
  if (code === 'INVITATION_CREATE_UNCONFIRMED') return INVITATION_CREATE_UNCONFIRMED_MESSAGE;
  if (code === 'INVITATION_REPLAY_UNCONFIRMED') return INVITATION_REPLAY_UNCONFIRMED_MESSAGE;
  return previousInvitationNotice(previousInvitation);
}
