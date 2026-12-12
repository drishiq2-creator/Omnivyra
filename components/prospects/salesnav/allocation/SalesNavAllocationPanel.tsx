/**
 * Gap (a), CT 2026-12-04: the Company Admin's per-account Sales Navigator allocation control.
 *
 * Shown ONLY when the page says the viewer is a company admin (display only - GET/POST /api/salesnav/allocation
 * re-check with live membership + the server-resolved allowance actor). Loads when the admin opens it, so the page's
 * own reads are unchanged. Every number is the server's (050 salesnav_allowance_status, C's policy / entitlement);
 * this component computes nothing. An allocation is capacity, never permission: it cannot make an account eligible.
 */
import React, { useCallback, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';

type Account = { accountKey: string; label: string; state: string; dailyAllocation: number | null; suspended: boolean;
  allowance: number | null; usedToday: number | null; refusal: string | null };
type View = { company: { cap: number | null; usedToday: number | null; entitlementDaily: number | null; policyMax: number; policyDefault: number };
  accounts: Account[] };

const API = '/api/salesnav/allocation';
export const ERROR_TEXT: Record<string, string> = {
  OUT_OF_BOUNDS: 'That allocation is above the policy maximum or the company entitlement (or not a whole number).',
  COMPANY_NOT_ENTITLED: 'Your company has no Sales Navigator entitlement yet. Ask your Omnivyra Super Admin to set it first.',
  NOT_OWNED: 'That account is not linked to this company.',
  FORBIDDEN: 'Only a company administrator of this company can change allocations.',
  ALLOWANCE_ADMIN_REQUIRED: 'Only a company administrator of this company can change allocations.',
  // walk gap 9 (CT 2026-12-12): every other code the allocation route answers (each is DEFINITE - nothing was written).
  // WRITE_FAILED is deliberately absent: it may follow a commit, so it reads "could not be confirmed".
  COMPANY_REQUIRED: 'No company was named, so nothing was changed. Reload the page and try again.',
  COMPANY_MISMATCH: 'The change named a different company, so nothing was changed. Reload the page and try again.',
  ACCOUNT_KEY_REQUIRED: 'That account could not be identified, so nothing was changed. Reload the page and try again.',
  INVALID: 'That change is not valid, so nothing was changed.',
  UNREADABLE: 'Sales Navigator data could not be read right now, so nothing was changed. Try again in a moment.',
  ROLE_UNREADABLE: 'Your role could not be checked right now, so nothing was changed. Try again in a moment.',
  NOT_AUTHENTICATED: 'You are signed out, so nothing was changed. Sign in again, then retry.',
  METHOD_NOT_ALLOWED: 'That request is not supported, so nothing was changed.',
};
const ALLOCATION_REFUSED = 'The change was refused, so the allocation was not changed. Reload to see the current allocation.';
const ALLOCATION_UNCONFIRMED = 'The change could not be confirmed. Reload to see the current allocation, then try again.';
/**
 * walk gap 9: the words for an allocation write's answer. The route's code first; an unmapped 4xx is still a DEFINITE
 * refusal (nothing changed); only a 5xx / no answer - which may follow a commit - is "could not be confirmed".
 */
export function allocationErrorText(status: number, code: unknown): string {
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_TEXT, code)) return ERROR_TEXT[code];
  if (status >= 400 && status < 500) return ALLOCATION_REFUSED;
  return ALLOCATION_UNCONFIRMED;
}
export const REFUSAL_TEXT: Record<string, string> = {
  account_suspended: 'suspended by your company', not_eligible: 'no seat on record', eligibility_expired: 'seat record expired',
  company_not_entitled: 'company not entitled', company_suspended: 'company suspended', not_owner: 'not this company\'s account',
  attestation_agreement_lapsed: 'Seat attestation paused: the company\'s Sales Navigator agreement must be accepted again.',
  // owner brief §7 (display-only word): the allowance check lapses an attestation because a newer acceptance row exists
  // G F1 on §3 (display-only word): the agreement is current but the attestation wording changed
  attestation_wording_changed: 'Seat attestation paused: the attestation wording changed. Renew the attestation in Team seats.',
  attestation_newer_acceptance_live: 'Seat attestation not counted: a newer acceptance of the Sales Navigator agreement is on record. Withdraw the current acceptance, accept the agreement again, then record the attestation again.',
};

export default function SalesNavAllocationPanel({ companyId, isCompanyAdmin }: { companyId: string; isCompanyAdmin: boolean }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch(`${API}?companyId=${encodeURIComponent(companyId)}`, undefined);
      const j = await r.json().catch(() => ({}));
      if (r.status === 403) { setView(null); setError(ERROR_TEXT.FORBIDDEN); return; }
      if (!r.ok || !j || !Array.isArray(j.accounts) || !j.company) { setView(null); setError("We couldn't load the account allocations. Please try again."); return; }
      setView(j as View);
      setDraft(Object.fromEntries((j.accounts as Account[]).map((a) => [a.accountKey, a.dailyAllocation === null ? '' : String(a.dailyAllocation)])));
    } catch { setView(null); setError("We couldn't load the account allocations. Please try again."); }
  }, [companyId]);

  // G review: the company in the QUERY (the route's one tenant source); the account by its opaque key (never an id)
  async function change(accountKey: string, patch: { dailyAllocation: number | null } | { suspended: boolean }) {
    setBusy(accountKey); setError(null);
    try {
      const r = await apiFetch(`${API}?companyId=${encodeURIComponent(companyId)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId, accountKey, ...patch }) });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setError(ERROR_TEXT[String(j?.error)] ?? "We couldn't save the change. Please try again.");
      }
    } catch { setError("We couldn't save the change. Please try again."); }
    finally { await load(); setBusy(null); }
  }

  if (!isCompanyAdmin) return null;
  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm space-y-3" data-testid="allocation-panel">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Account allocations (company administrators)</h2>
          <p className="text-sm text-gray-600">How many contacts each linked Sales Navigator account may import per day, within the policy and your company&apos;s entitlement. An allocation never makes an account eligible.</p>
        </div>
        {!open && (
          <button type="button" onClick={() => { setOpen(true); void load(); }}
            className="shrink-0 rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700">Show account allocations</button>
        )}
      </div>
      {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
      {open && view && (
        <>
          <p className="text-sm text-gray-700" data-testid="allocation-company">
            {/* SNUX-B (UAT-21/22): never "unknown" - no linked accounts says why it is 0; an unreadable figure says so */}
            {view.company.cap !== null ? `Company cap today: ${view.company.cap} (${view.company.usedToday ?? 'temporarily unavailable'} used). `
              : view.accounts.length === 0 ? 'Company allowance today: 0 (no eligible linked accounts). ' : 'Company allowance today: temporarily unavailable. '}
            {view.company.entitlementDaily === null ? 'Entitlement: not set. ' : `Entitlement: ${view.company.entitlementDaily} per day. `}
            {`Policy: default ${view.company.policyDefault}, max ${view.company.policyMax} per account.`}
          </p>
          {view.accounts.length === 0 ? <p className="text-sm text-gray-600">No Sales Navigator accounts are linked to this company yet.</p> : (
            <ul className="divide-y divide-gray-100">
              {view.accounts.map((a) => (
                <li key={a.accountKey} className="flex flex-wrap items-center gap-3 py-2 text-sm" data-testid={`allocation-row-${a.accountKey}`}>
                  <span className="text-gray-800">{a.label}</span>
                  <span className="text-gray-600">{a.state}{a.suspended ? ' · Suspended' : ''}</span>
                  <span className="text-gray-700">
                    {a.refusal ? `0 today: ${REFUSAL_TEXT[a.refusal] ?? a.refusal}` : a.allowance === null ? "today's figures temporarily unavailable"
                      : `${a.usedToday ?? 'temporarily unavailable'} of ${a.allowance} used today`}
                  </span>
                  <label className="flex items-center gap-1 text-gray-700">Daily allocation
                    <input type="number" min={0} max={view.company.policyMax} value={draft[a.accountKey] ?? ''} placeholder={`default ${view.company.policyDefault}`}
                      onChange={(e) => setDraft((d) => ({ ...d, [a.accountKey]: e.target.value }))} className="w-24 rounded border border-gray-300 px-2 py-1" />
                  </label>
                  <button type="button" disabled={busy === a.accountKey}
                    onClick={() => { const v = (draft[a.accountKey] ?? '').trim(); void change(a.accountKey, { dailyAllocation: v === '' ? null : Number(v) }); }}
                    className="rounded-lg bg-purple-600 px-3 py-1 text-white disabled:opacity-50">Save</button>
                  <button type="button" disabled={busy === a.accountKey} onClick={() => { void change(a.accountKey, { suspended: !a.suspended }); }}
                    className="rounded-lg border border-gray-300 px-3 py-1 text-gray-700 disabled:opacity-50">{a.suspended ? 'Resume' : 'Suspend'}</button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
