/**
 * Owner brief §7 ("a prerequisite is green only when actually satisfied"), 2026-12-08: an allowance is SHOWN only after
 * the same Node seat / agreement currency check the run gate applies.
 *
 * The database (salesnav_allowance_status / _limits, 20270316000100 option (a)) counts a Company Admin attestation
 * while its stamped TPIG acceptance is live, approved and at the attested version; it cannot see whether that
 * acceptance is still the CURRENT one in the catalogue (text or version moved on). The Node seat-evidence adapter
 * (seatEvidence.ts -> governanceService.findCurrentAcceptance) does, and the run gate refuses such an account. So a
 * display that showed the database figure alone would promise an allowance the run gate then refuses.
 *
 * ONE rule, reused by every display path (/api/salesnav/status, the Company Admin allocation view, the readiness read):
 *   - the adapter answers 'unverified' with reason 'attestation_agreement_lapsed' -> the account's allowance is 0 and
 *     the refusal is 'attestation_agreement_lapsed' (the existing contract word; both UIs already have its copy);
 *   - the adapter cannot answer -> 'unreadable' (every figure null; never a figure the gate might refuse);
 *   - anything else -> the database's figures unchanged (its own refusals - not eligible, expired, ... - stand).
 */
import { allowanceStatusToday, type SalesNavStoreDeps } from './store';
import { seatEvidenceSubscriptionPort } from './seatEvidence';
import type { MemberSubscriptionEligibilityPort } from './accountEligibilityGate';

export type AllowanceStatusRow = Exclude<Awaited<ReturnType<typeof allowanceStatusToday>>, 'unreadable'>;
export const ALLOWANCE_CURRENCY_LAPSED = 'attestation_agreement_lapsed' as const;

/** PURE: the database's allowance after the currency check (the adapter's answer for the same member). */
export function allowanceAfterCurrency(
  status: AllowanceStatusRow | 'unreadable', evidence: unknown,
): AllowanceStatusRow | 'unreadable' {
  if (status === 'unreadable' || !status) return 'unreadable';
  const e = (evidence && typeof evidence === 'object' ? evidence : null) as { state?: unknown; reason?: unknown } | null;
  if (!e || typeof e.state !== 'string' || e.state === 'unreadable') return 'unreadable';
  if (e.state !== 'verified' && e.reason === ALLOWANCE_CURRENCY_LAPSED) {
    return { ...status, memberAllowance: 0, refusal: ALLOWANCE_CURRENCY_LAPSED };
  }
  return status;
}

/** The allowance a display may show for (company, member): the currency check FIRST, then the database's figures. */
export async function allowanceForDisplay(
  organizationId: string, memberId: string, store: SalesNavStoreDeps = {},
  deps: { subscription?: MemberSubscriptionEligibilityPort } = {},
): Promise<AllowanceStatusRow | 'unreadable'> {
  let evidence: unknown;
  try {
    evidence = await (deps.subscription ?? seatEvidenceSubscriptionPort(store)).readMemberSubscriptionEligibility(organizationId, memberId);
  } catch {
    evidence = { state: 'unreadable' };
  }
  const status = await allowanceStatusToday(organizationId, memberId, store);
  return allowanceAfterCurrency(status, evidence);
}
