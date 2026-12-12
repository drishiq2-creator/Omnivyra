/**
 * Sales Navigator ONBOARDING - the web client for the EXISTING routes the checklist reads and the agreement UI writes:
 *   GET  /api/salesnav/setup                        (getSalesNavSetup; tenant guard = live membership)
 *   GET  /api/integration-governance/agreements     (TPIG catalogue view + central decision + server admin answer)
 *   GET  /api/integration-governance/history        (TPIG history; status-only for non-admins, decided server side)
 *   POST /api/integration-governance/accept         (acceptIntegrationAgreement; Company Admin only, in the DB too)
 *   POST /api/integration-governance/withdraw       (withdrawIntegrationAgreement)
 *   POST /api/integration-governance/request        (requestAgreementFromAdmins -> existing admin notifier)
 *
 * No new route and no second agreement system. Every result is a closed outcome; nothing throws to the component.
 * Lost-response rule: an accept whose answer we cannot see claims NOTHING (outcome 'unknown'), and the caller keeps
 * the same idempotency key so a retry can never record a second acceptance.
 */
import { apiFetch } from '@/lib/apiFetch';
import { getSalesNavSetup, SalesNavApiError } from '../salesNavClient';
import type { GovernanceState, SetupState, SnAgreementView, SnDecisionView } from './onboardingSteps';

export const SALESNAV_PROVIDER_KEY = 'salesnav:linkedin_sales_navigator' as const;

const q = (companyId: string) => `?${new URLSearchParams({ companyId }).toString()}`;
const readJson = async (r: Response): Promise<Record<string, unknown> | null> => {
  try { const b = await r.json(); return b && typeof b === 'object' ? b as Record<string, unknown> : null; } catch { return null; }
};

export async function loadSetupState(companyId: string): Promise<SetupState> {
  try {
    return { state: 'ok', setup: await getSalesNavSetup(companyId) };
  } catch (e) {
    // only the tenant guard's 403 means "not a member"; anything else is "could not read"
    if (e instanceof SalesNavApiError && e.status === 403) return { state: 'not_member' };
    return { state: 'unreadable' };
  }
}

export interface GovernanceLoad {
  state: GovernanceState;
  /** The server's authority declaration template (agreements route), for the acceptance form. */
  authorityDeclaration: { prefix: string; suffix: string } | null;
}

export async function loadGovernance(companyId: string): Promise<GovernanceLoad> {
  let r: Response;
  try { r = await apiFetch(`/api/integration-governance/agreements${q(companyId)}`); } catch { return { state: { surface: 'unreadable' }, authorityDeclaration: null }; }
  const body = await readJson(r);
  // the TPIG routes answer a bare 404 { error: 'Not found' } while TPIG_ACCEPTANCE_ENABLED is off
  if (r.status === 404 && !(body && typeof body.code === 'string')) return { state: { surface: 'disabled' }, authorityDeclaration: null };
  if (!r.ok || !body) return { state: { surface: 'unreadable' }, authorityDeclaration: null };
  const providers = Array.isArray(body.providers) ? body.providers as Array<Record<string, unknown>> : null;
  if (!providers) return { state: { surface: 'unreadable' }, authorityDeclaration: null };
  const p = providers.find((x) => x && x.key === SALESNAV_PROVIDER_KEY) ?? null;
  const viewer = body.viewer as { isCompanyAdmin?: unknown } | undefined;
  const ad = body.authorityDeclaration as { prefix?: unknown; suffix?: unknown } | undefined;
  return {
    state: {
      surface: 'enabled',
      readable: body.readable === true,
      isCompanyAdmin: viewer?.isCompanyAdmin === true ? true : viewer?.isCompanyAdmin === false ? false : null,
      agreement: (p?.agreement as SnAgreementView | null | undefined) ?? null,
      decision: (p?.decision as SnDecisionView | null | undefined) ?? null,
    },
    authorityDeclaration: ad && typeof ad.prefix === 'string' && typeof ad.suffix === 'string' ? { prefix: ad.prefix, suffix: ad.suffix } : null,
  };
}

export interface SnHistoryEntry {
  consentRecordId: string;
  version: string;
  status: 'current' | 'superseded' | 'withdrawn';
  acceptedAt: string;
  timezone: string | null;
  fingerprint: string | null;
  withdrawn: boolean;
  withdrawnAt: string | null;
  acceptedByName?: string | null;
  legalCompanyName?: string | null;
}
export type HistoryLoad = { state: 'disabled' } | { state: 'unreadable' } | { state: 'ok'; audience: 'company_admin' | 'member'; entries: SnHistoryEntry[] };

export async function loadSalesNavHistory(companyId: string): Promise<HistoryLoad> {
  let r: Response;
  try { r = await apiFetch(`/api/integration-governance/history${q(companyId)}`); } catch { return { state: 'unreadable' }; }
  const body = await readJson(r);
  if (r.status === 404 && !(body && typeof body.code === 'string')) return { state: 'disabled' };
  if (!r.ok || !body || !Array.isArray(body.entries)) return { state: 'unreadable' };
  const entries = (body.entries as Array<Record<string, unknown>>).filter((e) => e && e.providerKey === SALESNAV_PROVIDER_KEY) as unknown as SnHistoryEntry[];
  return { state: 'ok', audience: body.audience === 'company_admin' ? 'company_admin' : 'member', entries };
}

export type WriteOutcome = { outcome: 'done'; replayed?: boolean; consentRecordId?: string | null } | { outcome: 'refused'; code: string | null; status: number } | { outcome: 'unknown' };

/**
 * Walk gap 3 (CT 2026-12-12): the governance routes answer these two refusals with 503, but acceptanceService throws
 * both BEFORE any write (the admin / member check and the ledger read) - so they are DEFINITE: nothing was recorded.
 * Only these, and only in the routes' own refusal shape; every other 5xx stays 'unknown' (write_failed may have
 * committed; a codeless / synthetic 503 says nothing).
 */
const PRE_WRITE_503_CODES: ReadonlySet<string> = new Set(['membership_unknown', 'acceptance_state_unreadable']);
const GOVERNANCE_REFUSAL = /^INTEGRATION_AGREEMENT_[A-Z]+_REFUSED$/;

async function post(path: string, companyId: string, payload: Record<string, unknown>): Promise<WriteOutcome> {
  let r: Response;
  try {
    r = await apiFetch(`/api/integration-governance/${path}${q(companyId)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
  } catch {
    return { outcome: 'unknown' };
  }
  const body = await readJson(r);
  if (r.ok) {
    return {
      outcome: 'done',
      replayed: body?.replayed === true,
      consentRecordId: typeof body?.consentRecordId === 'string' ? body.consentRecordId : null,
    };
  }
  const code = body && typeof body.code === 'string' ? body.code : null;
  // walk gap 3: the code is read FIRST - a definite pre-write 503 refusal keeps its own words
  if (r.status === 503 && code && PRE_WRITE_503_CODES.has(code) && typeof body?.error === 'string' && GOVERNANCE_REFUSAL.test(body.error)) {
    return { outcome: 'refused', code, status: r.status };
  }
  // any other 5xx (including apiFetch's synthetic 503 for a lost request) = we cannot see what happened
  if (r.status >= 500) return { outcome: 'unknown' };
  return { outcome: 'refused', code, status: r.status };
}

export interface AcceptPayload {
  shownVersion: string;
  shownTextSha256: string;
  legalCompanyName: string;
  authorityConfirmed: boolean;
  acceptedByName: string;
  timezone: string;
  requestedScopes: readonly string[];
  idempotencyKey: string;
}
export function acceptSalesNavAgreement(companyId: string, p: AcceptPayload): Promise<WriteOutcome> {
  return post('accept', companyId, { kind: 'provider', providerKey: SALESNAV_PROVIDER_KEY, ...p, requestedScopes: [...p.requestedScopes] });
}
export function withdrawSalesNavAgreement(companyId: string, consentRecordId: string): Promise<WriteOutcome> {
  return post('withdraw', companyId, { consentRecordId });
}
export function requestSalesNavAcceptance(companyId: string): Promise<WriteOutcome> {
  return post('request', companyId, { providerKey: SALESNAV_PROVIDER_KEY });
}

/** Client words for the server's refusal codes (acceptanceService AcceptRefusal / RequestRefusal). */
export const REFUSAL_TEXT: Record<string, string> = {
  not_company_admin: 'Only a Company Admin of this company can do this.',
  stale_text: 'The agreement changed while you were reading it. Reload and review the current version.',
  agreement_not_approved: 'This agreement is not approved for acceptance yet.',
  agreement_placeholder: 'This agreement is a placeholder, not agreement text, so it cannot be accepted.',
  agreement_unavailable: 'This agreement is not available.',
  authority_not_confirmed: 'Please confirm the authority declaration.',
  legal_name_required: 'Please enter the legal company name.',
  name_required: 'Please enter your name.',
  invalid_timezone: 'Please choose a valid timezone.',
  scope_not_covered: 'This agreement version does not cover the requested activities.',
  idempotency_conflict: 'This acceptance conflicts with an earlier one. Reload and check the history.',
  already_accepted_current_version: 'Your company has already accepted this version. Reload to see the current acceptance.',
  acceptance_state_unreadable: "We couldn't check your company's current acceptance. Nothing was recorded. Please try again.",
  not_a_member: 'You are not an active member of this company.',
  membership_unknown: 'We could not verify your membership. Please try again.',
  not_found_or_already_withdrawn: 'That acceptance is not current (already withdrawn or not found). Reload to see the history.',
};
export const refusalText = (code: string | null | undefined): string =>
  (code && REFUSAL_TEXT[code]) || 'The request was refused. Nothing was recorded.';

export function newIdempotencyKey(): string {
  try { return `sn-ui-${crypto.randomUUID()}`; } catch { return `sn-ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`; }
}

// -- F7: the idempotency key covers ONE in-flight acceptance attempt -------------------------------------------------
//
// Created at the click, persisted (sessionStorage, with an in-memory fallback) until a DEFINITE answer, so a lost answer
// retried after the panel was closed and reopened (or the tab reloaded) replays the SAME attempt and can never record a
// second acceptance. Cleared on success, on a definite refusal, and on withdrawal, so a DELIBERATE later re-acceptance of
// the same version gets a new key (a stale key would make the server answer 'replayed' with the WITHDRAWN row).
// The slot also names the newest withdrawn acceptance, so a withdrawal made elsewhere starts a new slot.

const memorySlots = new Map<string, string>();
const SLOT_PREFIX = 'omnivyra:sn-agreement-attempt:';

export interface AttemptSlot {
  companyId: string;
  version: string;
  textSha256: string;
  /** The newest withdrawn acceptance id the server reported, or null. */
  withdrawnConsentId: string | null;
}
const slotName = (s: AttemptSlot) => `${SLOT_PREFIX}${s.companyId}:${s.version}:${s.textSha256}:${s.withdrawnConsentId ?? 'none'}`;

function readSlot(name: string): string | null {
  try { const v = window.sessionStorage.getItem(name); if (v) return v; } catch { /* storage unavailable */ }
  return memorySlots.get(name) ?? null;
}

/** The key of the attempt in flight for this slot, or a new one (persisted before the request is sent). */
export function attemptKey(slot: AttemptSlot): string {
  const name = slotName(slot);
  const existing = readSlot(name);
  if (existing) return existing;
  const key = newIdempotencyKey();
  // sessionStorage is the store; the in-memory map is ONLY the fallback when storage is unavailable (so a cleared
  // storage never resurrects an old key from memory)
  try { window.sessionStorage.setItem(name, key); } catch { memorySlots.set(name, key); }
  return key;
}

/** A definite answer for this slot: forget the attempt. */
export function clearAttempt(slot: AttemptSlot): void {
  const name = slotName(slot);
  memorySlots.delete(name);
  try { window.sessionStorage.removeItem(name); } catch { /* none */ }
}

/** A withdrawal for this company: forget EVERY pending attempt of the company. */
export function clearCompanyAttempts(companyId: string): void {
  const prefix = `${SLOT_PREFIX}${companyId}:`;
  for (const k of Array.from(memorySlots.keys())) if (k.startsWith(prefix)) memorySlots.delete(k);
  try {
    const names: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) { const k = window.sessionStorage.key(i); if (k && k.startsWith(prefix)) names.push(k); }
    for (const k of names) window.sessionStorage.removeItem(k);
  } catch { /* none */ }
}
