/**
 * "Team seats" (060, owner D-3 changed 2026-12-04): a Company Admin attests that its team's linked LinkedIn accounts
 * hold Sales Navigator seats. Rendered by the onboarding checklist ONLY for a server-confirmed Company Admin; the
 * server (/api/salesnav/seat-attestation) decides everything again - this panel only shows what it answers.
 *
 *  - the wording comes FROM the server; the panel sends back only its version and sha256, and the server re-checks both
 *  - no attest control while the company's Sales Navigator agreement acceptance is not active and current
 *  - §3: the wording is the approved Sales Navigator agreement's seat attestation section; while there is none (a draft or
 *    unapproved agreement) NO attest control is shown
 *  - attest needs an evidence reference, the seat's PAID-THROUGH date (CT D-B) AND the confirmation; the term is 365 days
 *    unless chosen (max 400) and never outlasts the paid-through date - the server reports which limit applied
 *  - G F1 on §3: an attested seat that no longer counts (the server's currency) says why and offers Renew
 *  - G F6: the paid-through date is a UTC calendar day (labelled so; no day before today, UTC)
 *  - a failed read says so; it is never shown as "no accounts"
 *  - walk gap 5 (CT 2026-12-12): the route answers 403 to anyone but THIS company's Company Admin (a Super Admin records
 *    evidence on its own route) - the panel says who attests, never "could not be read"
 *  - walk gap 8: the term and its maximum are the server's defaults, shown only once it answered
 */
import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';

type Member = {
  /** walk gap 4 (CT 2026-12-12): the opaque per-company key + a last-4 label - the member id never reaches this panel. */
  accountKey: string; label: string; state: 'verified' | 'unverified' | 'expired' | 'unreadable'; mechanism: string | null;
  verifiedAt: string | null; expiresAt: string | null; evidenceRef: string | null;
  /** G F1: on a verified seat, whether it still counts (the server asks the run gate's adapter). */
  currency?: 'current' | 'agreement_lapsed' | 'wording_changed' | 'unreadable';
};
type Listing = {
  members: Member[];
  agreement: { accepted: boolean; state: string; agreementVersion: string | null };
  /** §3: null while no approved agreement section exists (attestationTextUnavailable names why). */
  attestationText: { version: string; text: string; sha256: string } | null;
  attestationTextUnavailable?: string;
  defaults: { termDays: number; maxTermDays: number };
};

const ERROR_TEXT: Record<string, string> = {
  SUPER_ADMIN_REVOKED: 'This seat was revoked by Omnivyra. Only Omnivyra can restore it - contact Omnivyra support.',
  NEW_EVIDENCE_REQUIRED: 'This reference was used before for this account. Give a new evidence reference.',
  AGREEMENT_NOT_ACCEPTED: 'Accept the current Sales Navigator agreement for your company first.',
  CONSENT_TEXT_MISMATCH: 'The attestation wording changed. Reload the page and read it again.',
  ATTESTATION_TEXT_UNAVAILABLE: 'The Sales Navigator agreement with the attestation wording is not approved yet, so seats cannot be attested. Omnivyra can still record seat evidence.',
  EVIDENCE_NOT_RECORDED: 'The attestation could not be recorded, so nothing was attested. Try again in a moment.',
  NOT_OWNED: 'This LinkedIn account is no longer linked to your company.',
  NO_RECORD: 'There is no seat record to renew for this account.',
  EVIDENCE_HISTORY_FULL: 'This account has too many past references. Contact Omnivyra support.',
  INVALID: 'Check the evidence reference (no spaces, no @), the number of days and the paid-through date (today or later).',
  FORBIDDEN: 'Only a Company Admin of this company can attest seats.',
};
const READ_ERROR = 'The team seats could not be read. Try again in a moment.';
/** walk gap 5: the seat route's own refusal for a viewer who is not THIS company's Company Admin. */
export const NOT_ADMIN_TEXT = 'Only a Company Admin of this company attests its team\'s Sales Navigator seats. Omnivyra records seat evidence from its own admin console, not here.';
const NOT_ADMIN_CODES = new Set(['COMPANY_ADMIN_REQUIRED', 'ALLOWANCE_ADMIN_REQUIRED']);
const STATE_TEXT: Record<Member['state'], string> = { verified: 'Attested', unverified: 'Not attested', expired: 'Expired', unreadable: 'Could not be read' };
const CURRENCY_TEXT: Record<string, string> = {
  wording_changed: 'Lapsed: the attestation wording changed - renew it',
  agreement_lapsed: 'Lapsed: accept the current Sales Navigator agreement, then renew',
  unreadable: 'Attested - could not be checked',
};
/**
 * G A-1 on §3: agreement_lapsed = the attestation was made under an acceptance that is no longer the current one. Once the
 * company HAS accepted the current agreement again, the only step left is to renew - never "accept the agreement".
 */
const LAPSED_UNDER_EARLIER_ACCEPTANCE = 'Lapsed: attested under an earlier acceptance of the agreement - renew it';
const stateText = (m: Member, accepted: boolean) =>
  (m.state === 'verified' && m.currency === 'agreement_lapsed' && accepted ? LAPSED_UNDER_EARLIER_ACCEPTANCE : null)
  || (m.state === 'verified' && m.currency && CURRENCY_TEXT[m.currency]) || STATE_TEXT[m.state];
/** G F6: today as a UTC calendar day (the server checks paidThrough in UTC). */
const todayUtc = () => new Date().toISOString().slice(0, 10);
const mechanismText = (m: string | null) =>
  m === 'company_admin_seat_attestation' ? 'Company Admin attestation' : m === 'super_admin_seat_evidence' ? 'Omnivyra seat evidence' : '-';
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '-');

export default function SalesNavTeamSeatsPanel({ companyId }: { companyId: string }) {
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [ref, setRef] = useState<Record<string, string>>({});
  const [days, setDays] = useState<Record<string, string>>({});
  const [paid, setPaid] = useState<Record<string, string>>({});
  const [result, setResult] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
  const [notAdmin, setNotAdmin] = useState(false);
  const url = `/api/salesnav/seat-attestation?companyId=${encodeURIComponent(companyId)}`;

  const load = useCallback(async () => {
    try {
      const r = await apiFetch(url);
      if (r.status === 403) {
        let code = '';
        try { code = String(((await r.json()) as { error?: unknown }).error ?? ''); } catch { /* no body */ }
        if (NOT_ADMIN_CODES.has(code)) { setData(null); setNotAdmin(true); setError(null); return; }
      }
      if (!r.ok) { setData(null); setError(READ_ERROR); return; }
      setData(await r.json() as Listing); setError((e) => (e === READ_ERROR ? null : e));   // a write's error stays
    } catch { setData(null); setError(READ_ERROR); }
  }, [url]);
  useEffect(() => { void load(); }, [load]);

  const send = async (accountKey: string, body: Record<string, unknown>) => {
    setBusy(accountKey); setError(null);
    try {
      const r = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, accountKey }) });
      if (!r.ok) {
        let code = '';
        try { code = String(((await r.json()) as { error?: unknown }).error ?? ''); } catch { /* no body */ }
        setError(ERROR_TEXT[code] ?? 'That did not work. Try again in a moment.');
      } else {
        setRef((x) => ({ ...x, [accountKey]: '' })); setConfirmed((x) => ({ ...x, [accountKey]: false })); setPaid((x) => ({ ...x, [accountKey]: '' }));
        // CT D-B: say which limit decided the expiry
        try {
          const a = ((await r.json()) as { attestation?: { expiresAt: string; bindingLimit: string; paidThrough: string } }).attestation;
          setResult(a ? `Attested until ${day(a.expiresAt)} - ${a.bindingLimit === 'paid_through' ? `the seat's paid-through date (${a.paidThrough})` : 'the chosen number of days'} decided this.` : null);
        } catch { setResult(null); }
      }
      await load();
    } catch { setError('That did not work. Try again in a moment.'); } finally { setBusy(null); }
  };

  const attest = (m: Member, d: Listing) => {
    if (!d.attestationText) return Promise.resolve();
    const termDays = days[m.accountKey] ? Number(days[m.accountKey]) : d.defaults.termDays;
    return send(m.accountKey, {
      action: m.state === 'unverified' ? 'attest' : 'renew', evidenceRef: (ref[m.accountKey] ?? '').trim(), termDays,
      paidThrough: paid[m.accountKey] ?? '',
      consentTextVersion: d.attestationText.version, consentTextHash: d.attestationText.sha256,
    });
  };

  return (
    <section className="mt-4 rounded border border-gray-200 p-3" data-testid="team-seats">
      <h3 className="font-semibold">Team seats</h3>
      <p className="text-sm text-gray-600">Attest which of your team&apos;s linked LinkedIn accounts hold a Sales Navigator seat. An attestation never lasts beyond the seat&apos;s paid-through date.</p>
      {notAdmin && <p className="text-sm text-gray-700" data-testid="team-seats-not-admin">{NOT_ADMIN_TEXT}</p>}
      {error && <p role="alert" className="text-sm text-red-700" data-testid="team-seats-error">{error}</p>}
      {result && <p role="status" className="text-sm text-green-700" data-testid="team-seats-result">{result}</p>}
      {data && (
        <>
          <p className="text-sm text-gray-600" data-testid="team-seats-term">
            Each attestation lasts {data.defaults.termDays} days unless you choose fewer (at most {data.defaults.maxTermDays}).
          </p>
          {!data.agreement.accepted && (
            <p className="text-sm text-amber-700" data-testid="team-seats-agreement">
              Accept the current Sales Navigator agreement first. Until then no seat can be attested, and existing attestations do not count.
            </p>
          )}
          {data.attestationText ? (
            <details className="mt-2 text-sm">
              <summary>What you confirm (wording {data.attestationText.version})</summary>
              <p className="whitespace-pre-line" data-testid="team-seats-attestation-text">{data.attestationText.text}</p>
            </details>
          ) : (
            <p className="mt-2 text-sm text-amber-700" data-testid="team-seats-text-unavailable">
              The Sales Navigator agreement with the attestation wording is not approved yet, so seats cannot be attested. Omnivyra can still record seat evidence.
            </p>
          )}
          {data.members.length === 0 && <p className="text-sm">No linked LinkedIn accounts yet.</p>}
          <ul className="mt-2 space-y-2">
            {data.members.map((m) => {
              const canAttest = data.agreement.accepted && !!data.attestationText && m.state !== 'unreadable';
              const ready = !!(ref[m.accountKey] ?? '').trim() && /^\d{4}-\d{2}-\d{2}$/.test(paid[m.accountKey] ?? '') && confirmed[m.accountKey] === true && busy !== m.accountKey;
              return (
                <li key={m.accountKey} className="text-sm">
                  <span data-testid={`team-seat-${m.accountKey}-label`}>{m.label}</span>{' '}
                  <span data-testid={`team-seat-${m.accountKey}-state`}>{stateText(m, data.agreement.accepted === true)}</span>{' · '}
                  <span data-testid={`team-seat-${m.accountKey}-mechanism`}>{mechanismText(m.mechanism)}</span>
                  {' · expires '}{day(m.expiresAt)}{m.evidenceRef ? ` · ref ${m.evidenceRef}` : ''}
                  {canAttest && (
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <input aria-label="Evidence reference" placeholder="Evidence reference" value={ref[m.accountKey] ?? ''}
                        data-testid={`team-seat-${m.accountKey}-ref`} onChange={(e) => setRef((x) => ({ ...x, [m.accountKey]: e.target.value }))} />
                      <input aria-label="Days" type="number" min={1} max={data.defaults.maxTermDays} placeholder={String(data.defaults.termDays)}
                        value={days[m.accountKey] ?? ''} onChange={(e) => setDays((x) => ({ ...x, [m.accountKey]: e.target.value }))} style={{ width: 80 }} />
                      <label>
                        Seat paid through (UTC){' '}
                        <input aria-label="Seat paid through (UTC)" type="date" min={todayUtc()} value={paid[m.accountKey] ?? ''} data-testid={`team-seat-${m.accountKey}-paid-through`}
                          onChange={(e) => setPaid((x) => ({ ...x, [m.accountKey]: e.target.value }))} />
                      </label>
                      <label>
                        <input type="checkbox" checked={confirmed[m.accountKey] === true} data-testid={`team-seat-${m.accountKey}-confirm`}
                          onChange={(e) => setConfirmed((x) => ({ ...x, [m.accountKey]: e.target.checked }))} />{' '}
                        I confirm the wording above
                      </label>
                      <button type="button" disabled={!ready} data-testid={`team-seat-${m.accountKey}-attest`} onClick={() => attest(m, data)}>
                        {m.state === 'unverified' ? 'Attest' : 'Renew'}
                      </button>
                    </div>
                  )}
                  {m.state !== 'unverified' && m.state !== 'unreadable' && (
                    <button type="button" className="ml-2" disabled={busy === m.accountKey} data-testid={`team-seat-${m.accountKey}-revoke`}
                      onClick={() => send(m.accountKey, { action: 'revoke' })}>Revoke</button>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
