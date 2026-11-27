/**
 * TPIG existing-company transition (D-4 mechanism, owner decision UNRESOLVED). PURE.
 *
 * Distinguishes, per decision:
 *   - a NEW tenant (created at/after the start event)            -> never a grace period
 *   - an EXISTING tenant with an EXISTING connected integration  -> grace ONLY if the owner configured a duration
 *     (established before the start event)                          AND the provider does not require immediate suspension
 *   - a NEW integration request / connection (no establishedAt) -> never a grace period
 *   - a renewal / materially changed agreement                  -> grace only on the same terms (governance service)
 * With `graceDays` null or `startsAt` null (the repository state) this NEVER grants a grace period: no universal
 * assumption that existing integrations may keep operating (directive §11).
 */
import type { TransitionPolicy } from './agreementCatalogue';

export interface TransitionContext {
  /** The tenant (company) creation time. */
  tenantCreatedAt: string | null;
  /** When THIS integration was established (connected / configured); null = a new connection or request. */
  integrationEstablishedAt: string | null;
  /** Defaults to the catalogue's transition policy. */
  policy?: TransitionPolicy;
}

export type TransitionClass = 'new_tenant' | 'new_integration' | 'existing_integration' | 'unknown';

export function classifyTransition(ctx: TransitionContext, policy: TransitionPolicy): TransitionClass {
  const start = policy.startsAt ? Date.parse(policy.startsAt) : NaN;
  if (!Number.isFinite(start)) return 'unknown';
  const created = ctx.tenantCreatedAt ? Date.parse(ctx.tenantCreatedAt) : NaN;
  if (!Number.isFinite(created)) return 'unknown';
  if (created >= start) return 'new_tenant';
  const est = ctx.integrationEstablishedAt ? Date.parse(ctx.integrationEstablishedAt) : NaN;
  if (!Number.isFinite(est) || est >= start) return 'new_integration';
  return 'existing_integration';
}

/** The grace window this context is in, or null (no grace: policy inactive, not existing, expired, or unknown). */
export function transitionGrace(ctx: TransitionContext, now: Date): { endsAt: string } | null {
  const policy = ctx.policy;
  if (!policy || policy.graceDays === null || !Number.isInteger(policy.graceDays) || policy.graceDays <= 0) return null;
  if (classifyTransition(ctx, policy) !== 'existing_integration') return null;
  const ends = Date.parse(policy.startsAt as string) + policy.graceDays * 86_400_000;
  return now.getTime() < ends ? { endsAt: new Date(ends).toISOString() } : null;
}

/** Banner/warning status for the UI (counts nothing; decides nothing). */
export function transitionBanner(ctx: TransitionContext, now: Date): { state: 'none' | 'grace' | 'expired'; endsAt: string | null } {
  const policy = ctx.policy;
  if (!policy || policy.graceDays === null || policy.graceDays <= 0 || classifyTransition(ctx, policy) !== 'existing_integration') {
    return { state: 'none', endsAt: null };
  }
  const ends = Date.parse(policy.startsAt as string) + policy.graceDays * 86_400_000;
  return now.getTime() < ends ? { state: 'grace', endsAt: new Date(ends).toISOString() } : { state: 'expired', endsAt: new Date(ends).toISOString() };
}
