/**
 * G pass (a) round 6 NB-8 (+ short G item 3): the ONE list of direct-message action types. buildDmCommandChain (the
 * browser DM chain), the runtime's X-DM API-only rule and twitterConnector's DM branch all use it, so a new DM type
 * cannot reach one and miss another. No dependencies on purpose (the connector imports it without pulling in the
 * executor).
 */
export const DM_ACTION_TYPES: ReadonlySet<string> = new Set(['dm']);

export function isDmActionType(actionType: unknown): boolean {
  return DM_ACTION_TYPES.has(String(actionType ?? '').trim().toLowerCase());
}
