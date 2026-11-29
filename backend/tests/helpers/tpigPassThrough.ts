/**
 * Fifth review finding 1 (Agent B, 2026-11-29): the TPIG step is now evaluated with the route gate on EVERY Sales
 * Navigator execution path (lease claim/renew, /next, /pages, resume), with TPIG's adapter as the default - CLOSED
 * while TPIG_ENFORCEMENT_MODE is 'off'. Suites that exercise the loop past governance stub it to pass the gate's own
 * answer through, exactly as they stub the gate open. UNIT TESTS ONLY: production never injects a governance.
 */
export const TPIG_PASS_THROUGH = async (_ctx: unknown, _t: unknown, gate: { allowed: boolean; reason: string }) =>
  (gate && gate.allowed === true ? { allowed: true, reason: gate.reason } : { allowed: false, reason: gate?.reason ?? 'legal_not_cleared' });
