import { normalizePlatform } from '../../constants/platforms';

/**
 * C1 (SALESNAV-PLAYWRIGHT-READINESS 4 "E-7"): server-side browser automation of LinkedIn ENGAGEMENT actions
 * (like / reply through rpaPlaywrightRunner) is NOT activated. The manual route
 * /api/community-ai/actions/execute accepts execution_mode 'rpa'; for LinkedIn it is refused here, before any state
 * change, until engagement RPA is deliberately activated.
 *
 * There is deliberately NO environment flag (the RPA_LOGIN_DISABLED pattern): activating it is a reviewed code
 * change. The constant is typed `boolean` so TypeScript keeps the code after the guard reachable.
 *
 * Defense in depth, independent of this switch: rpaPlaywrightRunner restores only sessions sealed for purpose
 * 'rpa_linkedin_action'; the Sales Navigator server-browser sign-in seals 'salesnav_read' (rpaSessionStore C1).
 */
export const LINKEDIN_ENGAGEMENT_RPA_ACTIVATED: boolean = false;

export const LINKEDIN_ENGAGEMENT_RPA_NOT_ACTIVATED = 'RPA_LINKEDIN_ACTIONS_NOT_ACTIVATED';

/** True when an rpa execution for this platform must be refused (LinkedIn, while not activated). */
export function linkedinEngagementRpaRefused(
  platform: string | null | undefined,
  activated: boolean = LINKEDIN_ENGAGEMENT_RPA_ACTIVATED,
): boolean {
  if (activated) return false;
  return normalizePlatform(platform) === 'linkedin';
}
