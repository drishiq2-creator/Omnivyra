/**
 * Real-schema fixture: a VALID Sales Navigator allowance configuration, written through the PRODUCT's own services
 * (Agent C's allowancePolicy writers, with an actor minted by the real resolveAllowanceActor) into the real 050 tables.
 *
 * Why: 20270316000050 (APPLIED) fails closed - no company entitlement row = company_not_entitled, no Super Admin seat
 * evidence = not_eligible - so a run on a company the suite never configured is refused at its first /next reserve.
 * The suites that pre-date 050 exercise the loop on such companies; they now configure what a Super Admin configures
 * in production, and each keeps a CONTROL proving the unconfigured state is refused with the exact reason.
 *
 * Nothing is stubbed below the services: the inserts go through the suite's own writeOwner mock (the shared
 * pgRestTranslator over the real database, inside the suite's rollback).
 */
/* eslint-disable @typescript-eslint/no-var-requires */

/** A fixed Super Admin user id for the audit columns (uuid; 050 stores actor ids as uuid, no FK). */
export const SN_FIXTURE_SUPER_ADMIN = '5a1e5a1e-0000-4000-8000-00000000c0de';

/** The Super Admin actor, resolved by the REAL resolveAllowanceActor (role lookup injected: SUPER_ADMIN). */
export async function superAdminActor(organizationId: string): Promise<unknown> {
  const { resolveAllowanceActor } = require('../../services/salesNav/allowanceActor');
  const res: any = { status: () => res, json: () => res };
  const actor = await resolveAllowanceActor({} as never, res, { organizationId },
    { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SN_FIXTURE_SUPER_ADMIN }) });
  if (!actor) throw new Error('fixture: the Super Admin actor was not resolved');
  return actor;
}

export interface AllowanceFixtureOptions {
  /** central policy (Super Admin): default / max per eligible account per day */
  readonly policy?: { defaultDaily: number; maxDaily: number } | null;
  /** the company's daily entitlement (null = do NOT write one: the company stays not entitled) */
  readonly entitlementDaily?: number | null;
}

/** The central policy + the company entitlement. Throws (naming the step) on any refusal - a fixture never half-applies. */
export async function configureSalesNavCompany(organizationId: string, opts: AllowanceFixtureOptions = {}): Promise<void> {
  const { setCentralPolicy, setCompanyAllowance } = require('../../services/salesNav/allowancePolicy');
  const actor = await superAdminActor(organizationId);
  const policy = opts.policy === undefined ? { defaultDaily: 150, maxDaily: 200 } : opts.policy;
  if (policy) {
    const p = await setCentralPolicy(actor, { category: 'sales_navigator', ...policy });
    if (!p.ok) throw new Error(`fixture: setCentralPolicy refused: ${JSON.stringify(p)}`);
  }
  const ent = opts.entitlementDaily === undefined ? 1000 : opts.entitlementDaily;
  if (ent !== null) {
    const e = await setCompanyAllowance(actor, { organizationId, entitlementDaily: ent });
    if (!e.ok) throw new Error(`fixture: setCompanyAllowance refused: ${JSON.stringify(e)}`);
  }
}

/** Super Admin seat evidence for a member the company OWNS (bind it first: the writer refuses NOT_OWNED). */
export async function recordFixtureSeatEvidence(organizationId: string, memberId: string): Promise<void> {
  const { recordSeatEvidence } = require('../../services/salesNav/allowancePolicy');
  const actor = await superAdminActor(organizationId);
  const r = await recordSeatEvidence(actor, {
    organizationId, memberId, evidenceRef: `RS-FIXTURE-SEAT-${memberId.slice(-12)}`,
    expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
  });
  if (!r.ok) throw new Error(`fixture: recordSeatEvidence refused for ${memberId}: ${JSON.stringify(r)}`);
}
