/**
 * SESSION-AVAILABILITY section 3: every freshness window in ONE place (Agent D, 2026-11-29).
 *
 * Freshness budget (checked by a unit test): the worst-case age of a live extension's `last_seen` is
 *   extension poll period (60 s, the 1-min commandPoll alarm) + poll jitter (<= 10 s) + HEARTBEAT_COALESCE_SECONDS (30 s)
 * = 100 s, which must stay below UNATTENDED_FRESH_SECONDS. Changing any of these numbers requires re-checking that sum.
 */
import { HEARTBEAT_COALESCE_SECONDS } from '../extensionHeartbeat';

export { HEARTBEAT_COALESCE_SECONDS };
/** The extension's command-poll alarm period (background/serviceWorker.js ALARM_SCHEDULE_MINUTES.commandPoll). */
export const EXTENSION_POLL_PERIOD_SECONDS = 60;
/** The extension's maximum startup / backoff jitter on the idle poll (serviceWorker.js). */
export const EXTENSION_POLL_JITTER_SECONDS = 10;
/** Interactive (a person at the browser now): platformHealthService's 10-minute window, unchanged. */
export const INTERACTIVE_FRESH_SECONDS = 600;
/** Unattended (scheduled / system): the heartbeat must PROVE the session is online now. Unchanged value. */
export const UNATTENDED_FRESH_SECONDS = 120;
/** Older than the mode's window but younger than this: 'stale' (display only, never eligible). */
export const STALE_SECONDS = 3600;
/** A heartbeat further in the future than this is 'unknown' (never fresh) in BOTH modes. */
export const CLOCK_SKEW_TOLERANCE_SECONDS = 5;
/** Register D-Q4: unattended eligibility refuses a session whose signed token expires within this. */
export const UNATTENDED_MIN_TOKEN_REMAINING_SECONDS = 15 * 60;
/** How long a provider-authentication OBSERVATION (a run's page read / auth_expired report) is reported. */
export const PROVIDER_AUTH_OBSERVATION_SECONDS = 1800;
/** The worker heartbeat freshness Agent A's reader applies (WORKER-DISPATCH.md 2.5); reported here for one table. */
export const WORKER_FRESH_SECONDS = 90;

export type AvailabilityMode = 'interactive' | 'unattended';
/** CLOSED resolution (governanceExecutionPolicy.ts): only the exact 'interactive' is interactive. */
export const resolveAvailabilityMode = (m: unknown): AvailabilityMode => (m === 'interactive' ? 'interactive' : 'unattended');
export const freshSecondsFor = (mode: AvailabilityMode) => (mode === 'interactive' ? INTERACTIVE_FRESH_SECONDS : UNATTENDED_FRESH_SECONDS);
