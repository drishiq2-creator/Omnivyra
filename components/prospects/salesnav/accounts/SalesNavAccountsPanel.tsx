/**
 * SNUX-B (owner UAT-19, UAT-21, UAT-22): the customer-facing Sales Navigator ACCOUNTS, SEATS AND ALLOWANCE section of
 * /settings/integrations/sales-navigator. One component; it wires EXISTING routes only and decides nothing itself:
 *
 *   GET  /api/salesnav/allocation   Company Admin: central policy (default / max), company entitlement, the aggregate of
 *                                   eligible accounts' allocations, the company allowance (050's own computation), today's
 *                                   use, and every account the company owns (opaque key, last-4 label, owner user ids,
 *                                   seat state, allocation, suspension, refusal). The member id never reaches the page.
 *   POST /api/salesnav/allocation   Company Admin: an account's allocation or suspension, by its opaque key.
 *   GET  /api/salesnav/setup        Everyone: THIS user's own account signals, allowance, browser / managed-browser
 *                                   readiness and the provider-authorisation state (getSalesNavSetup).
 *   GET  /api/company/users         Company Admin: member names, and the members who have not connected an account.
 *   SalesNavTeamSeatsPanel          Company Admin seat attestation (POST /api/salesnav/seat-attestation; its authority).
 *   Reconnection / revoke           NOT embedded here (UAT-15: one control per page): a link to the settings page's
 *                                   Browser extension section (#sn-browser-extension), whose revoke controls hold scope user.
 *
 * Rules: a failed read is "temporarily unavailable" and never a zero or an empty list; every state has its own words
 * (nothing says "Unknown"); seat evidence and account ownership are never presented as LinkedIn's authorisation;
 * administrators never connect an account for someone else (each member pairs their OWN extension). Display roles are
 * convenience only - every route re-checks the caller on the server.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';
import { getSalesNavSetup, type SalesNavSetup } from '../salesNavClient';
import { allocationErrorText, REFUSAL_TEXT } from '../allocation/SalesNavAllocationPanel';
import SalesNavTeamSeatsPanel, { NOT_ADMIN_TEXT } from '../onboarding/SalesNavTeamSeatsPanel';

export interface SalesNavAccountsPanelProps {
  companyId: string; isCompanyAdmin: boolean; currentUserId: string | null;
  /**
   * walk gap 5 (CT 2026-12-12): the viewer is a Company Admin of THIS company - the seat-attestation route's own rule (a
   * platform Super Admin sees the admin view but is refused there). false -> Team seats is not mounted; its words show.
   */
  canAttestSeats?: boolean;
}

/** Where a member connects their OWN account (this settings page: extension pairing + onboarding). */
export const MEMBER_CONNECT_PATH = '/settings/integrations/sales-navigator#sn-browser-extension';

type Account = {
  accountKey: string; label: string; state: string; dailyAllocation: number | null; suspended: boolean;
  allowance: number | null; usedToday: number | null; refusal: string | null;
  ownerUserIds?: string[] | null; seat?: { mechanism: string | null; verifiedAt: string | null; expiresAt: string | null };
};
type AllocationView = {
  company: { cap: number | null; usedToday: number | null; entitlementDaily: number | null; policyMax: number; policyDefault: number; eligibleAllocationTotal?: number | null };
  accounts: Account[];
};
type Load<T> = { s: 'loading' } | { s: 'ok'; v: T } | { s: 'unavailable' } | { s: 'forbidden' } | { s: 'skipped' };
type User = { userId: string; name: string };

export type AllowanceStateCode = 'unavailable' | 'zero_usage' | 'no_eligible_accounts' | 'entitlement_not_configured' | 'exhausted' | 'restricted';
const STATE_TEXT: Record<AllowanceStateCode, string> = {
  unavailable: 'Allowance data is temporarily unavailable. Nothing is assumed; try again in a moment.',
  zero_usage: 'Nothing has been imported today.',
  no_eligible_accounts: 'No eligible linked account: no connected LinkedIn account with a Sales Navigator seat on record.',
  entitlement_not_configured: 'Company entitlement not configured: Omnivyra sets it. Until then every account gets 0.',
  exhausted: 'Today\'s allowance is used up. It resets at 00:00 UTC.',
  restricted: 'Execution restricted: Sales Navigator runs are stopped until the restriction below is lifted.',
};
const UNAVAILABLE = 'temporarily unavailable';
const EXTRA_REFUSAL: Record<string, string> = { exhausted: 'today\'s allowance is used up', free_account: 'free LinkedIn account' };
const refusalWords = (r: string) => REFUSAL_TEXT[r] ?? EXTRA_REFUSAL[r] ?? r.replace(/_/g, ' ');

const ELIGIBILITY_TEXT: Record<string, string> = {
  verified: 'Eligible: Sales Navigator seat on record',
  unverified: 'Not eligible: no seat on record',
  expired: 'Not eligible: seat record expired',
  free_account: 'Free LinkedIn account: 0 per day',
  unreadable: `Seat record ${UNAVAILABLE}`,
};
const CHROME_TEXT: Record<string, string> = {
  ready: 'ready', not_connected: 'not paired', stale: 'not seen recently', wrong_product: 'a different Omnivyra extension',
  revoked: 'signed out (revoked); pair again', identity_mismatch: 'signed in to a different LinkedIn account',
  membership_revoked: 'company membership ended', account_not_associated: 'no LinkedIn account linked yet', unreadable: UNAVAILABLE,
};
const MANAGED_TEXT: Record<string, string> = {
  ready: 'ready', login_disabled: 'sign-in disabled', no_session: 'no session', session_invalid: 'session expired',
  worker_unavailable: 'not running right now', unreadable: UNAVAILABLE,
};
const ASSOCIATION_TEXT: Record<string, string> = {
  not_associated: 'Not connected yet', unavailable_legal_stop: 'Linking is paused until LinkedIn authorisation is cleared',
  unknown: `Connection ${UNAVAILABLE}`,
};
const day = (iso: string | null | undefined) => (iso ? new Date(iso).toISOString().slice(0, 10) : '');
const nextResetUtc = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString().slice(0, 10); };

function seatText(a: Account): string {
  const m = a.seat?.mechanism ?? null;
  const by = m === 'company_admin_seat_attestation' ? 'Company Admin attestation' : m === 'super_admin_seat_evidence' ? 'Omnivyra seat evidence' : null;
  if (a.state === 'unreadable') return `Seat record ${UNAVAILABLE}`;
  if (a.state === 'expired') return `${by ?? 'Seat record'} expired ${day(a.seat?.expiresAt)}`.trim();
  if (a.state === 'verified') return `${by ?? 'Seat record'}${a.seat?.expiresAt ? `, valid until ${day(a.seat.expiresAt)}` : ''}`;
  return 'No seat evidence recorded';
}

function ConnectInstruction({ who }: { who: string | null }) {
  return (
    <p className="text-sm text-gray-700" data-testid="sn-connect-instruction">
      {who ? `Ask ${who} to sign in as themselves, ` : 'Sign in as yourself, '}open{' '}
      <a href={MEMBER_CONNECT_PATH} className="text-purple-700 underline">Settings, Integrations, Sales Navigator</a>
      {who ? ', and pair the Omnivyra extension in their own browser. ' : ', and pair the Omnivyra extension in your own browser. '}
      The LinkedIn account links when Sales Navigator is opened in that browser. Administrators never connect an account for someone else.
    </p>
  );
}

function browserText(setup: Load<SalesNavSetup>): string | null {
  if (setup.s !== 'ok' || !setup.v.eligibility) return null;
  const sig = setup.v.eligibility.signals;
  return `Chrome extension: ${CHROME_TEXT[sig.chromeSession] ?? sig.chromeSession}; Managed browser: ${MANAGED_TEXT[sig.managedBrowserSession] ?? sig.managedBrowserSession}`;
}

function Figure({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1 text-sm">
      <dt className="text-gray-600">{label}</dt>
      <dd className="text-right font-medium text-gray-900" data-testid={id}>{children}</dd>
    </div>
  );
}

function States({ codes }: { codes: AllowanceStateCode[] }) {
  if (codes.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1">
      {codes.map((c) => (
        <li key={c} data-testid={`sn-allowance-state-${c}`} role={c === 'unavailable' ? 'alert' : undefined}
          className={`rounded-lg px-3 py-1.5 text-sm ${c === 'unavailable' || c === 'restricted' || c === 'exhausted' ? 'bg-amber-50 text-amber-800' : 'bg-gray-50 text-gray-700'}`}>
          {STATE_TEXT[c]}
        </li>
      ))}
    </ul>
  );
}

const providerCleared = (setup: Load<SalesNavSetup>): boolean | null => {
  if (setup.s !== 'ok') return null;
  const pa = setup.v.readiness?.providerAuthorisation ?? setup.v.eligibility?.signals.providerAuthorisation;
  return pa ? pa.extension === true || pa.playwright === true : null;
};

export default function SalesNavAccountsPanel({ companyId, isCompanyAdmin, canAttestSeats, currentUserId }: SalesNavAccountsPanelProps) {
  const [alloc, setAlloc] = useState<Load<AllocationView>>(isCompanyAdmin ? { s: 'loading' } : { s: 'skipped' });
  const [setup, setSetup] = useState<Load<SalesNavSetup>>({ s: 'loading' });
  const [users, setUsers] = useState<Load<User[]>>(isCompanyAdmin ? { s: 'loading' } : { s: 'skipped' });
  const [draft, setDraft] = useState<Record<string, string>>({});
  // G F6: an emptied allocation is a RESET to the policy default - never sent without an explicit confirmation
  const [resetAsk, setResetAsk] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const allocUrl = `/api/salesnav/allocation?companyId=${encodeURIComponent(companyId)}`;

  const loadAlloc = useCallback(async () => {
    try {
      const r = await apiFetch(allocUrl, undefined);
      if (r.status === 403) { setAlloc({ s: 'forbidden' }); return; }
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.company || !Array.isArray(j.accounts)) { setAlloc({ s: 'unavailable' }); return; }
      setAlloc({ s: 'ok', v: j as AllocationView });
      setDraft(Object.fromEntries((j.accounts as Account[]).map((a) => [a.accountKey, a.dailyAllocation === null ? '' : String(a.dailyAllocation)])));
    } catch { setAlloc({ s: 'unavailable' }); }
  }, [allocUrl]);

  useEffect(() => {
    let live = true;
    setSetup({ s: 'loading' });
    getSalesNavSetup(companyId).then((v) => { if (live) setSetup({ s: 'ok', v }); }, () => { if (live) setSetup({ s: 'unavailable' }); });
    if (isCompanyAdmin) {
      setAlloc({ s: 'loading' }); setUsers({ s: 'loading' });
      void loadAlloc();
      (async () => {
        try {
          const r = await apiFetch(`/api/company/users?companyId=${encodeURIComponent(companyId)}`);
          const j = r.ok ? await r.json().catch(() => null) : null;
          if (!j || !Array.isArray(j.users)) { if (live) setUsers({ s: 'unavailable' }); return; }
          const list = (j.users as Array<Record<string, unknown>>)
            .filter((u) => typeof u.user_id === 'string' && u.user_id && (u.status || 'active') === 'active')
            .map((u) => ({ userId: String(u.user_id), name: (typeof u.name === 'string' && u.name) || (typeof u.email === 'string' && u.email) || 'A company member' }));
          if (live) setUsers({ s: 'ok', v: list });
        } catch { if (live) setUsers({ s: 'unavailable' }); }
      })();
    } else { setAlloc({ s: 'skipped' }); setUsers({ s: 'skipped' }); }
    return () => { live = false; };
  }, [companyId, isCompanyAdmin, loadAlloc]);

  async function change(accountKey: string, patch: { dailyAllocation: number | null } | { suspended: boolean }) {
    setBusy(accountKey); setActionError(null);
    try {
      const r = await apiFetch(allocUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId, accountKey, ...patch }) });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        // walk gap 9: the route's own words; a definite 4xx is never "could not be confirmed"
        setActionError(allocationErrorText(r.status, j?.error));
      }
    } catch { setActionError('The change could not be confirmed. Reload to see the current allocation, then try again.'); }
    finally { await loadAlloc(); setBusy(null); }
  }

  // a 403 from the admin read: the server says this viewer is not an admin here - show the member view
  const adminView = isCompanyAdmin && alloc.s !== 'forbidden';
  const settled = setup.s !== 'loading' && (!adminView || (alloc.s !== 'loading' && users.s !== 'loading'));
  const cleared = providerCleared(setup);

  const nameOf = (userId: string): string => {
    const you = userId === currentUserId;
    if (users.s !== 'ok') return you ? 'You' : 'A company member (names could not be loaded)';
    const u = users.v.find((x) => x.userId === userId);
    const name = u ? u.name : 'A former or invited member';
    return you ? `${name} (you)` : name;
  };

  // -- allowance -------------------------------------------------------------------------------------------------
  let allowanceBody: React.ReactNode = null;
  if (settled && adminView) {
    if (alloc.s !== 'ok') {
      allowanceBody = <States codes={['unavailable']} />;
    } else {
      const { company, accounts } = alloc.v;
      const noAccounts = accounts.length === 0;
      const capKnown = company.cap !== null;
      const partial = !noAccounts && (!capKnown || company.usedToday === null);
      const codes: AllowanceStateCode[] = [];
      if (partial) codes.push('unavailable');
      if (company.usedToday === 0 || (noAccounts && company.usedToday === null)) codes.push('zero_usage');
      if (!accounts.some((a) => a.state === 'verified')) codes.push('no_eligible_accounts');
      if (company.entitlementDaily === null) codes.push('entitlement_not_configured');
      if ((capKnown && (company.cap as number) > 0 && company.usedToday !== null && company.usedToday >= (company.cap as number))
        || accounts.some((a) => a.refusal === 'exhausted')) codes.push('exhausted');
      if (cleared === false || accounts.some((a) => a.refusal === 'company_suspended')) codes.push('restricted');
      const remaining = capKnown && company.usedToday !== null ? Math.max(0, (company.cap as number) - company.usedToday) : null;
      allowanceBody = (
        <>
          <dl className="divide-y divide-gray-100">
            <Figure id="sn-allow-policy-default" label="Global default allowance (per eligible account, per day)">{company.policyDefault}</Figure>
            <Figure id="sn-allow-policy-max" label="Global maximum (per account, per day)">{company.policyMax}</Figure>
            <Figure id="sn-allow-entitlement" label="Company entitlement (per day)">
              {company.entitlementDaily === null ? 'Not configured (set by Omnivyra)' : company.entitlementDaily}
            </Figure>
            <Figure id="sn-allow-eligible-total" label="Eligible accounts' allocations, combined">
              {typeof company.eligibleAllocationTotal === 'number' ? company.eligibleAllocationTotal
                : company.eligibleAllocationTotal === null ? 'Temporarily unavailable' : 'Not reported by this server version'}
            </Figure>
            <Figure id="sn-allow-company" label="Company allowance today (the lower of the two above)">
              {capKnown ? company.cap : noAccounts ? '0: no eligible linked accounts' : UNAVAILABLE}
            </Figure>
            <Figure id="sn-allow-consumed" label="Consumed today">
              {company.usedToday === 0 || (noAccounts && company.usedToday === null) ? '0 (nothing used today)' : company.usedToday ?? UNAVAILABLE}
            </Figure>
            <Figure id="sn-allow-reserved" label="Reserved">Included in consumed: a reservation is charged when it is granted</Figure>
            <Figure id="sn-allow-remaining" label="Remaining today">{remaining !== null ? remaining : noAccounts ? 0 : UNAVAILABLE}</Figure>
            <Figure id="sn-allow-reset" label="Resets">{`Daily at 00:00 UTC (next: ${nextResetUtc()} 00:00 UTC)`}</Figure>
            <Figure id="sn-allow-free" label="Free LinkedIn accounts (no seat on record)">Free LinkedIn accounts: 0 per day</Figure>
          </dl>
          <p className="mt-1 text-xs text-gray-500">Per-account allocations and today&apos;s use are in the table below. The numbers are the server&apos;s own; an allocation is capacity, never permission.</p>
          <States codes={codes} />
        </>
      );
    }
  } else if (settled) {
    const el = setup.s === 'ok' ? setup.v.eligibility : undefined;
    const al = el?.allowance ?? null;
    const assoc = el?.accountReadiness.association.state;
    if (!el || (!al && (assoc === 'associated' || assoc === 'unknown' || assoc === undefined))) {
      allowanceBody = <States codes={['unavailable']} />;
    } else if (!al) {
      allowanceBody = <States codes={['no_eligible_accounts']} />;
    } else {
      const codes: AllowanceStateCode[] = [];
      if (al.usedToday === 0) codes.push('zero_usage');
      if (el.signals.subscription.state !== 'verified' && el.signals.subscription.state !== 'unreadable') codes.push('no_eligible_accounts');
      if (al.refusal === 'company_not_entitled') codes.push('entitlement_not_configured');
      if (al.refusal === 'exhausted' || (al.dailyLimit > 0 && al.remaining === 0)) codes.push('exhausted');
      if (cleared === false || al.refusal === 'company_suspended' || al.refusal === 'account_suspended') codes.push('restricted');
      const adminOnly = 'Shown to company administrators';
      allowanceBody = (
        <>
          <dl className="divide-y divide-gray-100">
            <Figure id="sn-allow-policy-default" label="Global default allowance">{adminOnly}</Figure>
            <Figure id="sn-allow-policy-max" label="Global maximum">{adminOnly}</Figure>
            <Figure id="sn-allow-entitlement" label="Company entitlement">{al.refusal === 'company_not_entitled' ? 'Not configured (set by Omnivyra)' : adminOnly}</Figure>
            <Figure id="sn-allow-account" label="Your account's allowance today">{al.dailyLimit}</Figure>
            <Figure id="sn-allow-company" label="Company allowance today">{typeof al.companyCap === 'number' ? al.companyCap : adminOnly}</Figure>
            <Figure id="sn-allow-consumed" label="You have used today">{al.usedToday === 0 ? '0 (nothing used today)' : al.usedToday}</Figure>
            <Figure id="sn-allow-reserved" label="Reserved">Included in used: a reservation is charged when it is granted</Figure>
            <Figure id="sn-allow-remaining" label="Remaining for you today">{al.remaining}</Figure>
            <Figure id="sn-allow-reset" label="Resets">{`Daily at 00:00 UTC (next: ${nextResetUtc()} 00:00 UTC)`}</Figure>
            <Figure id="sn-allow-free" label="Free LinkedIn accounts (no seat on record)">Free LinkedIn accounts: 0 per day</Figure>
          </dl>
          <States codes={codes} />
        </>
      );
    }
  }

  // -- accounts --------------------------------------------------------------------------------------------------
  let accountsBody: React.ReactNode = null;
  if (settled && adminView) {
    if (alloc.s !== 'ok') {
      accountsBody = <p role="alert" className="text-sm text-amber-800" data-testid="sn-accounts-table-unavailable">The account list is temporarily unavailable. Nothing is assumed; try again in a moment.</p>;
    } else {
      const { company, accounts } = alloc.v;
      const ownersKnown = accounts.every((a) => Array.isArray(a.ownerUserIds));
      const owning = new Set(accounts.flatMap((a) => a.ownerUserIds ?? []));
      const unconnected = users.s === 'ok' && ownersKnown ? users.v.filter((u) => !owning.has(u.userId)) : [];
      const mine = browserText(setup);
      accountsBody = (
        <>
          {users.s !== 'ok' && (
            <p className="text-sm text-amber-800" data-testid="sn-members-unavailable">Member names could not be loaded, so members who have not connected an account are not listed. Try again in a moment.</p>
          )}
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-sm" data-testid="sn-accounts-table">
              <thead className="text-xs uppercase text-gray-500">
                <tr><th className="py-2 pr-3">LinkedIn account</th><th className="pr-3">Owner</th><th className="pr-3">Subscription</th><th className="pr-3">Seat evidence</th>
                  <th className="pr-3">Today</th><th className="pr-3">Restrictions</th><th className="pr-3">Browser readiness</th><th className="pr-3">Allocation</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {accounts.map((a) => {
                  const own = !!currentUserId && (a.ownerUserIds ?? []).includes(currentUserId);
                  const restriction = a.suspended ? 'Suspended by your company'
                    : a.refusal ? `0 today: ${refusalWords(a.refusal)}${a.refusal === 'not_eligible' ? ' (free LinkedIn accounts get 0)' : ''}` : 'None';
                  return (
                    <tr key={a.accountKey} data-testid={`sn-account-row-${a.accountKey}`} className="align-top">
                      <td className="py-2 pr-3 text-gray-900">{a.label}</td>
                      <td className="pr-3" data-testid="sn-account-owner">
                        {a.ownerUserIds === null || a.ownerUserIds === undefined ? 'Owner could not be read right now'
                          : a.ownerUserIds.length === 0 ? 'No member currently connected' : a.ownerUserIds.map(nameOf).join(', ')}
                      </td>
                      <td className="pr-3" data-testid="sn-account-eligibility">{ELIGIBILITY_TEXT[a.state] ?? `Seat state: ${a.state}`}</td>
                      <td className="pr-3" data-testid="sn-account-seat">{seatText(a)}</td>
                      <td className="pr-3" data-testid="sn-account-today">
                        {a.allowance === null ? `Today's figures ${UNAVAILABLE}` : `${a.usedToday ?? UNAVAILABLE} of ${a.allowance} used today`}
                      </td>
                      <td className="pr-3" data-testid="sn-account-restriction">{restriction}</td>
                      <td className="pr-3" data-testid="sn-account-browser">{own && mine ? mine : 'Shown only to the account owner on their own page'}</td>
                      <td className="pr-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="flex items-center gap-1 text-gray-700">Daily allocation
                            <input type="number" min={0} max={company.entitlementDaily === null ? company.policyMax : Math.min(company.policyMax, company.entitlementDaily)} value={draft[a.accountKey] ?? ''} placeholder={`default ${company.policyDefault}`}
                              onChange={(e) => setDraft((d) => ({ ...d, [a.accountKey]: e.target.value }))} className="w-20 rounded border border-gray-300 px-2 py-1" />
                          </label>
                          <button type="button" disabled={busy === a.accountKey}
                            onClick={() => {
                              const v = (draft[a.accountKey] ?? '').trim();
                              if (v !== '') { setResetAsk(null); void change(a.accountKey, { dailyAllocation: Number(v) }); return; }
                              // empty: already on the default -> nothing to do; a custom allocation -> ask first
                              if (a.dailyAllocation !== null) setResetAsk(a.accountKey);
                            }}
                            className="rounded-lg bg-purple-600 px-3 py-1 text-white disabled:opacity-50">Save</button>
                          <button type="button" disabled={busy === a.accountKey} onClick={() => { void change(a.accountKey, { suspended: !a.suspended }); }}
                            className="rounded-lg border border-gray-300 px-3 py-1 text-gray-700 disabled:opacity-50">{a.suspended ? 'Resume' : 'Suspend'}</button>
                        </div>
                        {resetAsk === a.accountKey && (
                          <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-sm text-gray-800" role="dialog" aria-label="Reset allocation" data-testid="sn-alloc-reset-confirm">
                            <p>Reset this account&apos;s allocation to the default ({company.policyDefault})? Its custom allocation of {a.dailyAllocation} is removed.</p>
                            <div className="mt-1 flex gap-2">
                              <button type="button" disabled={busy === a.accountKey}
                                onClick={() => { setResetAsk(null); void change(a.accountKey, { dailyAllocation: null }); }}
                                className="rounded-lg bg-purple-600 px-3 py-1 text-white disabled:opacity-50">Reset to default</button>
                              <button type="button" onClick={() => setResetAsk(null)} className="rounded-lg border border-gray-300 px-3 py-1 text-gray-700">Cancel</button>
                            </div>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {unconnected.map((u) => (
                  <tr key={u.userId} data-testid={`sn-member-unconnected-${u.userId}`} className="align-top">
                    <td className="py-2 pr-3 text-gray-500">No Sales Navigator account connected</td>
                    <td className="pr-3">{nameOf(u.userId)}</td>
                    <td className="pr-3" colSpan={6}><ConnectInstruction who={u.userId === currentUserId ? null : u.name} /></td>
                  </tr>
                ))}
                {accounts.length === 0 && unconnected.length === 0 && (
                  <tr><td colSpan={8} className="py-2 text-gray-600">No LinkedIn account is connected to this company yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          {actionError && <p role="alert" className="text-sm text-red-700" data-testid="sn-accounts-action-error">{actionError}</p>}
          <p className="text-xs text-gray-500">No fixed number of accounts: every member may connect their own. An allocation is capacity only; it never makes an account eligible.</p>
        </>
      );
    }
  } else if (settled) {
    const el = setup.s === 'ok' ? setup.v.eligibility : undefined;
    const assoc = el?.accountReadiness.association;
    const assocText = !el ? `Your account details are ${UNAVAILABLE}.`
      : assoc?.state === 'associated' ? `Connected${(assoc as { accountLabel?: string | null }).accountLabel ? ` (${(assoc as { accountLabel?: string | null }).accountLabel})` : ''}`
        : assoc?.state === 'refused' ? `Not usable: ${String((assoc as { reason?: string }).reason ?? '').replace(/_/g, ' ')}`
          : ASSOCIATION_TEXT[assoc?.state ?? 'unknown'] ?? `Connection ${UNAVAILABLE}`;
    accountsBody = (
      <div className="rounded-xl border border-gray-200 p-3 text-sm" data-testid="sn-own-account-row">
        <p className="font-medium text-gray-900">Your LinkedIn account: <span className="font-normal">{assocText}</span></p>
        {el && (
          <>
            <p data-testid="sn-account-eligibility">{ELIGIBILITY_TEXT[el.signals.subscription.state] ?? `Seat state: ${el.signals.subscription.state}`}</p>
            <p data-testid="sn-account-browser">{browserText(setup)}</p>
            {el.allowance?.refusal && <p data-testid="sn-account-restriction">{`0 today: ${refusalWords(el.allowance.refusal)}`}</p>}
            {assoc?.state === 'not_associated' && <ConnectInstruction who={null} />}
          </>
        )}
      </div>
    );
  }

  // -- provider authorisation (a separate prerequisite) -----------------------------------------------------------
  const pa = setup.s === 'ok' ? setup.v.readiness?.providerAuthorisation ?? setup.v.eligibility?.signals.providerAuthorisation : undefined;
  const providerBody = setup.s === 'loading' ? 'Checking LinkedIn provider authorisation...'
    : cleared === null ? 'LinkedIn provider authorisation could not be checked right now.'
      : cleared ? `LinkedIn provider authorisation: cleared for ${[pa?.extension ? 'the Chrome extension' : null, pa?.playwright ? 'Omnivyra\'s managed browser' : null].filter(Boolean).join(' and ')}.`
        : 'Outstanding: LinkedIn provider authorisation (LinkedIn, with Omnivyra legal). No account runs until it is cleared, whatever its seat evidence or allocation.';

  return (
    <section className="space-y-4 rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="sn-accounts-panel">
      <div>
        <h2 className="text-lg font-semibold text-gray-900">Sales Navigator accounts, seats and allowance</h2>
        <div className="mt-1 space-y-1 text-sm text-gray-600" data-testid="sn-accounts-how-linked">
          <p>How an account gets linked: each person connects their own LinkedIn account. They sign in to Omnivyra as themselves, pair the Omnivyra extension in their own Chrome, and open Sales Navigator there; the account is then linked to them in this company.</p>
          <p>{isCompanyAdmin
            ? 'As a company administrator you see every account, set allocations, record seat evidence for your team and can revoke a member\'s extension session so they reconnect. You never connect an account for someone else.'
            : 'You see your own account and allowance here. Your company administrator manages allocations and seat evidence.'}</p>
        </div>
      </div>

      <div className="rounded-xl border border-gray-200 p-3 text-sm" data-testid="sn-provider-authorisation">
        <p className={cleared === false ? 'text-amber-800' : 'text-gray-700'}>{providerBody}</p>
        <p className="mt-1 text-xs text-gray-500">Seat evidence and account ownership are not provider authorisation.{' '}
          <a href="#sn-provider" className="text-purple-700 underline" data-testid="sn-provider-authorisation-link">Details and who acts</a></p>
      </div>

      <div>
        <h3 className="text-base font-semibold text-gray-900">Allowance</h3>
        {settled ? <div data-testid="sn-allowance">{allowanceBody}</div> : <p className="text-sm text-gray-500" data-testid="sn-allowance-loading">Loading...</p>}
      </div>

      <div>
        <h3 className="text-base font-semibold text-gray-900">{adminView ? 'Accounts' : 'Your account'}</h3>
        {settled ? accountsBody : <p className="text-sm text-gray-500">Loading...</p>}
      </div>

      {adminView && (
        <>
          <div>
            <h3 className="text-base font-semibold text-gray-900">Seat evidence</h3>
            <p className="text-sm text-gray-600" data-testid="sn-seat-evidence-note">
              Seat evidence records that an account holds a Sales Navigator seat. It is not LinkedIn&apos;s authorisation and runs nothing by itself.
              A seat that Omnivyra revoked can be restored only by Omnivyra.
            </p>
            {canAttestSeats === false
              ? <p className="mt-2 text-sm text-gray-700" data-testid="team-seats-not-admin">{NOT_ADMIN_TEXT}</p>
              : <SalesNavTeamSeatsPanel companyId={companyId} />}
          </div>
          <div>
            <h3 className="text-base font-semibold text-gray-900">Request reconnection or revoke</h3>
            <p className="text-sm text-gray-600" data-testid="sn-accounts-revoke-link">
              Revoking signs a member&apos;s extension out; they reconnect by pairing their own extension again. Use the revoke
              controls in{' '}<a href="#sn-browser-extension" className="text-purple-700 underline">Browser extension</a>{' '}
              (choose &quot;Revoke a user&apos;s extension sessions&quot; for one person).
            </p>
          </div>
        </>
      )}
    </section>
  );
}
