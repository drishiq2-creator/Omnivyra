/**
 * "Team seats" (060, owner D-3 changed 2026-12-04): a Company Admin attests that its team's linked LinkedIn accounts
 * hold Sales Navigator seats. Rendered by the onboarding checklist ONLY for a server-confirmed Company Admin; the
 * server (/api/salesnav/seat-attestation) decides everything again - this panel only shows what it answers.
 *
 *  - the wording comes FROM the server; the panel sends back only its version and sha256, and the server re-checks both
 *  - no attest control while the company's Sales Navigator agreement acceptance is not active and current
 *  - attest needs an evidence reference AND the confirmation; the term is 365 days unless chosen (max 400)
 *  - a failed read says so; it is never shown as "no accounts"
 */
import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';

type Member = {
  memberId: string; state: 'verified' | 'unverified' | 'expired' | 'unreadable'; mechanism: string | null;
  verifiedAt: string | null; expiresAt: string | null; evidenceRef: string | null;
};
type Listing = {
  members: Member[];
  agreement: { accepted: boolean; state: string; agreementVersion: string | null };
  attestationText: { version: string; text: string; sha256: string };
  defaults: { termDays: number; maxTermDays: number };
};

const ERROR_TEXT: Record<string, string> = {
  SUPER_ADMIN_REVOKED: 'This seat was revoked by Omnivyra. Only Omnivyra can restore it - contact Omnivyra support.',
  NEW_EVIDENCE_REQUIRED: 'This reference was used before for this account. Give a new evidence reference.',
  AGREEMENT_NOT_ACCEPTED: 'Accept the current Sales Navigator agreement for your company first.',
  CONSENT_TEXT_MISMATCH: 'The attestation wording changed. Reload the page and read it again.',
  ATTESTATION_TEXT_NOT_APPROVED: 'The attestation wording is awaiting final approval by Omnivyra, so seats cannot be attested yet. Omnivyra can still record seat evidence.',
  NOT_OWNED: 'This LinkedIn account is no longer linked to your company.',
  NO_RECORD: 'There is no seat record to renew for this account.',
  EVIDENCE_HISTORY_FULL: 'This account has too many past references. Contact Omnivyra support.',
  INVALID: 'Check the evidence reference (no spaces, no @) and the number of days.',
  FORBIDDEN: 'Only a Company Admin of this company can attest seats.',
};
const READ_ERROR = 'The team seats could not be read. Try again in a moment.';
const STATE_TEXT: Record<Member['state'], string> = { verified: 'Attested', unverified: 'Not attested', expired: 'Expired', unreadable: 'Could not be read' };
const mechanismText = (m: string | null) =>
  m === 'company_admin_seat_attestation' ? 'Company Admin attestation' : m === 'super_admin_seat_evidence' ? 'Omnivyra seat evidence' : '-';
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '-');

export default function SalesNavTeamSeatsPanel({ companyId }: { companyId: string }) {
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [ref, setRef] = useState<Record<string, string>>({});
  const [days, setDays] = useState<Record<string, string>>({});
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
  const url = `/api/salesnav/seat-attestation?companyId=${encodeURIComponent(companyId)}`;

  const load = useCallback(async () => {
    try {
      const r = await apiFetch(url);
      if (!r.ok) { setData(null); setError(READ_ERROR); return; }
      setData(await r.json() as Listing); setError((e) => (e === READ_ERROR ? null : e));   // a write's error stays
    } catch { setData(null); setError(READ_ERROR); }
  }, [url]);
  useEffect(() => { void load(); }, [load]);

  const send = async (memberId: string, body: Record<string, unknown>) => {
    setBusy(memberId); setError(null);
    try {
      const r = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, memberId }) });
      if (!r.ok) {
        let code = '';
        try { code = String(((await r.json()) as { error?: unknown }).error ?? ''); } catch { /* no body */ }
        setError(ERROR_TEXT[code] ?? 'That did not work. Try again in a moment.');
      } else {
        setRef((x) => ({ ...x, [memberId]: '' })); setConfirmed((x) => ({ ...x, [memberId]: false }));
      }
      await load();
    } catch { setError('That did not work. Try again in a moment.'); } finally { setBusy(null); }
  };

  const attest = (m: Member, d: Listing) => {
    const termDays = days[m.memberId] ? Number(days[m.memberId]) : d.defaults.termDays;
    return send(m.memberId, {
      action: m.state === 'unverified' ? 'attest' : 'renew', evidenceRef: (ref[m.memberId] ?? '').trim(), termDays,
      consentTextVersion: d.attestationText.version, consentTextHash: d.attestationText.sha256,
    });
  };

  return (
    <section className="mt-4 rounded border border-gray-200 p-3" data-testid="team-seats">
      <h3 className="font-semibold">Team seats</h3>
      <p className="text-sm text-gray-600">Attest which of your team&apos;s linked LinkedIn accounts hold a Sales Navigator seat. Each attestation lasts 365 days unless you choose fewer (at most 400).</p>
      {error && <p role="alert" className="text-sm text-red-700" data-testid="team-seats-error">{error}</p>}
      {data && (
        <>
          {!data.agreement.accepted && (
            <p className="text-sm text-amber-700" data-testid="team-seats-agreement">
              Accept the current Sales Navigator agreement first. Until then no seat can be attested, and existing attestations do not count.
            </p>
          )}
          <details className="mt-2 text-sm">
            <summary>What you confirm (wording {data.attestationText.version})</summary>
            <p className="whitespace-pre-line" data-testid="team-seats-attestation-text">{data.attestationText.text}</p>
          </details>
          {data.members.length === 0 && <p className="text-sm">No linked LinkedIn accounts yet.</p>}
          <ul className="mt-2 space-y-2">
            {data.members.map((m) => {
              const canAttest = data.agreement.accepted && m.state !== 'unreadable';
              const ready = !!(ref[m.memberId] ?? '').trim() && confirmed[m.memberId] === true && busy !== m.memberId;
              return (
                <li key={m.memberId} className="text-sm">
                  <code>{m.memberId}</code>{' '}
                  <span data-testid={`team-seat-${m.memberId}-state`}>{STATE_TEXT[m.state]}</span>{' · '}
                  <span data-testid={`team-seat-${m.memberId}-mechanism`}>{mechanismText(m.mechanism)}</span>
                  {' · expires '}{day(m.expiresAt)}{m.evidenceRef ? ` · ref ${m.evidenceRef}` : ''}
                  {canAttest && (
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <input aria-label="Evidence reference" placeholder="Evidence reference" value={ref[m.memberId] ?? ''}
                        data-testid={`team-seat-${m.memberId}-ref`} onChange={(e) => setRef((x) => ({ ...x, [m.memberId]: e.target.value }))} />
                      <input aria-label="Days" type="number" min={1} max={data.defaults.maxTermDays} placeholder={String(data.defaults.termDays)}
                        value={days[m.memberId] ?? ''} onChange={(e) => setDays((x) => ({ ...x, [m.memberId]: e.target.value }))} style={{ width: 80 }} />
                      <label>
                        <input type="checkbox" checked={confirmed[m.memberId] === true} data-testid={`team-seat-${m.memberId}-confirm`}
                          onChange={(e) => setConfirmed((x) => ({ ...x, [m.memberId]: e.target.checked }))} />{' '}
                        I confirm the wording above
                      </label>
                      <button type="button" disabled={!ready} data-testid={`team-seat-${m.memberId}-attest`} onClick={() => attest(m, data)}>
                        {m.state === 'unverified' ? 'Attest' : 'Renew'}
                      </button>
                    </div>
                  )}
                  {m.state !== 'unverified' && m.state !== 'unreadable' && (
                    <button type="button" className="ml-2" disabled={busy === m.memberId} data-testid={`team-seat-${m.memberId}-revoke`}
                      onClick={() => send(m.memberId, { action: 'revoke' })}>Revoke</button>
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
