/**
 * Sales Navigator customer agreement - present, accept, history, withdraw (round 32 A2/A3), on the EXISTING TPIG.
 *
 * - Only an APPROVED, non-placeholder agreement is ever presented: the server withholds the text of anything else, and
 *   the acceptance service refuses it again (agreement_not_approved / agreement_placeholder).
 * - The admin sees the exact text with its agreement id, version and full sha256 fingerprint; the accept request
 *   echoes the version + fingerprint SHOWN, so a changed text is refused as stale.
 * - Accept is offered only when the SERVER says the viewer is a Company Admin; the service and the database check it
 *   again. The authority declaration is the server's own wording with the legal company name filled in.
 * - One idempotency key per in-flight ATTEMPT (onboardingClient attemptKey), persisted across panel remounts until a
 *   definite answer: a retry after a lost answer can never record a second acceptance, and a deliberate re-acceptance
 *   after a withdrawal always gets a new key. Accepted is shown only from the server's re-read decision.
 * - Nothing here touches the Sales Navigator legal stop: acceptance is not LinkedIn's permission.
 */
import React, { useMemo, useState } from 'react';
import {
  acceptSalesNavAgreement, attemptKey, clearAttempt, clearCompanyAttempts, refusalText, type AttemptSlot, type HistoryLoad,
  type SnHistoryEntry, withdrawSalesNavAgreement,
} from './onboardingClient';
import type { SnAgreementView } from './onboardingSteps';

function defaultTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

export interface SalesNavAgreementPanelProps {
  companyId: string;
  agreement: SnAgreementView;
  authorityDeclaration: { prefix: string; suffix: string } | null;
  /** The SERVER's Company Admin answer (agreements route viewer.isCompanyAdmin). */
  canAccept: boolean;
  /** Already accepted at this version (decision current): show the text, no form. */
  alreadyAccepted: boolean;
  /** The newest WITHDRAWN acceptance id the server reports (decision state 'withdrawn'), or null. */
  withdrawnConsentId: string | null;
  /**
   * Re-read the server state after any answer that may have landed (done, unknown, idempotency_conflict).
   * 'accepted' ONLY when the server now shows THIS version accepted; 'unreadable' when the re-read did not answer.
   */
  reRead: () => Promise<'accepted' | 'not_accepted' | 'unreadable'>;
  onClose: () => void;
}

export function SalesNavAgreementPanel({ companyId, agreement, authorityDeclaration, canAccept, alreadyAccepted, withdrawnConsentId, reRead, onClose }: SalesNavAgreementPanelProps) {
  const [legalName, setLegalName] = useState('');
  const [yourName, setYourName] = useState('');
  const [timezone, setTimezone] = useState(defaultTimezone);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const presentable = agreement.status === 'approved' && agreement.placeholder !== true && !!agreement.text && !!agreement.textSha256;
  const declaration = useMemo(() => authorityDeclaration
    ? `${authorityDeclaration.prefix}${legalName.trim() || '[legal company name]'}${authorityDeclaration.suffix}`
    : null, [authorityDeclaration, legalName]);
  const ready = presentable && canAccept && !alreadyAccepted && confirmed && !!declaration
    && legalName.trim().length > 0 && yourName.trim().length > 0 && timezone.trim().length > 0 && !busy;

  async function accept() {
    if (!ready || !agreement.textSha256) return;
    const slot: AttemptSlot = { companyId, version: agreement.version, textSha256: agreement.textSha256, withdrawnConsentId };
    setBusy(true); setError(null);
    const out = await acceptSalesNavAgreement(companyId, {
      shownVersion: agreement.version, shownTextSha256: agreement.textSha256, legalCompanyName: legalName.trim(),
      authorityConfirmed: true, acceptedByName: yourName.trim(), timezone: timezone.trim(),
      requestedScopes: agreement.scopes, idempotencyKey: attemptKey(slot),
    });
    setBusy(false);
    // N4: a DEFINITE refusal that cannot have landed ends this attempt. idempotency_conflict is NOT one: the server saw this
    // key with a different payload, i.e. an earlier attempt with this key may already be recorded.
    if (out.outcome === 'refused' && out.code !== 'idempotency_conflict') {
      clearAttempt(slot);
      setError(refusalText(out.code));
      return;
    }
    // done / unknown / idempotency_conflict: the attempt may have landed. KEEP the key until a re-read proves the state.
    const state = await reRead();
    if (state === 'accepted') { clearAttempt(slot); return; }               // proven: shown accepted from the server
    if (out.outcome === 'done' && out.replayed && state === 'not_accepted') {
      // proven: the replayed acceptance is not current (withdrawn) - fail closed, and the next attempt is a new one
      clearAttempt(slot);
      setError('That matched an earlier acceptance which has since been withdrawn, so nothing new was recorded. Press Accept again to record a new acceptance.');
      return;
    }
    if (out.outcome === 'refused') {
      setError("An earlier attempt with these details may already be recorded, and we couldn't confirm it. Check the agreement history below before trying again; pressing Accept again cannot record it twice.");
      return;
    }
    if (out.outcome === 'done') {
      setError(state === 'unreadable'
        ? "The acceptance was sent, but we couldn't confirm it is showing. Reload to check the history; pressing Accept again cannot record it twice."
        : "The server answered, but your company's acceptance is not showing as current. Reload to check the history.");
      return;
    }
    setError("We couldn't confirm whether the acceptance was recorded. Check the agreement history below, or press Accept again: a retry cannot record it twice.");
  }

  if (!presentable) {
    // defence in depth: the checklist never opens this for a draft or placeholder
    return (
      <section className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-sm text-gray-700" data-testid="sn-agreement-panel">
        <p>The Sales Navigator agreement cannot be shown: it is not approved agreement text.</p>
      </section>
    );
  }

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" data-testid="sn-agreement-panel" aria-label="Sales Navigator customer agreement">
      <div className="flex items-start justify-between gap-4">
        <h3 className="text-sm font-semibold text-gray-900">{agreement.title}</h3>
        <button type="button" onClick={onClose} className="text-xs text-gray-600 underline">Close</button>
      </div>
      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-xs text-gray-600 sm:grid-cols-[auto,1fr]">
        <dt className="font-medium">Agreement</dt><dd data-testid="sn-agreement-id">{agreement.agreementId}</dd>
        <dt className="font-medium">Version</dt><dd data-testid="sn-agreement-version">{agreement.version}</dd>
        <dt className="font-medium">Fingerprint (SHA-256)</dt><dd className="break-all font-mono" data-testid="sn-agreement-sha">{agreement.textSha256}</dd>
        <dt className="font-medium">Covers</dt><dd>{agreement.scopes.length ? agreement.scopes.join(', ') : '—'}</dd>
      </dl>
      <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border border-gray-100 bg-gray-50 p-3 text-xs text-gray-800" data-testid="sn-agreement-text">{agreement.text}</pre>
      <p className="mt-2 text-xs text-gray-500">
        Accepting records your company&apos;s consent. It does not give LinkedIn&apos;s permission, verify a Sales Navigator subscription, or switch Sales Navigator on: those are separate steps.
      </p>

      {alreadyAccepted ? (
        <p className="mt-3 text-sm text-gray-700">Your company has accepted this version.</p>
      ) : !canAccept ? (
        <p className="mt-3 text-sm text-gray-700">Only a Company Admin of this company can accept this agreement. You can ask one to from the checklist.</p>
      ) : (
        <form className="mt-3 space-y-2" onSubmit={(e) => { e.preventDefault(); void accept(); }}>
          <label className="block text-xs font-medium text-gray-700">Legal company name
            <input data-testid="sn-agreement-legal-name" value={legalName} onChange={(e) => setLegalName(e.target.value)} maxLength={300}
              className="mt-1 block w-full rounded border border-gray-300 px-2 py-1 text-sm" />
          </label>
          <label className="block text-xs font-medium text-gray-700">Your full name
            <input data-testid="sn-agreement-your-name" value={yourName} onChange={(e) => setYourName(e.target.value)} maxLength={300}
              className="mt-1 block w-full rounded border border-gray-300 px-2 py-1 text-sm" />
          </label>
          <label className="block text-xs font-medium text-gray-700">Timezone
            <input data-testid="sn-agreement-timezone" value={timezone} onChange={(e) => setTimezone(e.target.value)} maxLength={100}
              className="mt-1 block w-full rounded border border-gray-300 px-2 py-1 text-sm" />
          </label>
          {declaration ? (
            <label className="flex items-start gap-2 text-sm text-gray-800">
              <input type="checkbox" data-testid="sn-agreement-authority-confirm" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-1" />
              <span data-testid="sn-agreement-authority">{declaration}</span>
            </label>
          ) : (
            <p className="text-sm text-red-700">The authority declaration could not be loaded, so the agreement cannot be accepted right now.</p>
          )}
          {error && <p role="alert" className="text-sm text-red-700" data-testid="sn-agreement-error">{error}</p>}
          <button type="submit" disabled={!ready} data-testid="sn-agreement-accept"
            className="rounded-lg bg-purple-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
            {busy ? 'Recording…' : 'Accept for my company'}
          </button>
        </form>
      )}
    </section>
  );
}

const fmt = (iso: string | null | undefined, tz?: string | null) => {
  if (!iso) return '—';
  try { return `${new Date(iso).toLocaleString(undefined, tz ? { timeZone: tz } : undefined)}${tz ? ` (${tz})` : ''}`; } catch { return iso; }
};
const STATUS_WORD: Record<SnHistoryEntry['status'], string> = { current: 'Current', superseded: 'Superseded', withdrawn: 'Withdrawn' };

export function SalesNavAgreementHistory({ companyId, history, canWithdraw, onChanged }: {
  companyId: string; history: HistoryLoad | null; canWithdraw: boolean; onChanged: () => void | Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  if (!history || history.state === 'disabled') return null;

  async function withdraw(e: SnHistoryEntry) {
    if (!window.confirm('Withdraw your company\'s acceptance of the Sales Navigator agreement? The record is kept, and Sales Navigator will need a new acceptance.')) return;
    setBusy(e.consentRecordId); setError(null);
    const out = await withdrawSalesNavAgreement(companyId, e.consentRecordId);
    setBusy(null);
    if (out.outcome === 'done') { clearCompanyAttempts(companyId); await onChanged(); return; }
    setError(out.outcome === 'unknown'
      ? "We couldn't confirm whether the withdrawal was recorded. Reload to check the history."
      : refusalText(out.code));
  }

  return (
    <section className="mt-4 rounded-xl border border-gray-200 bg-white p-4" data-testid="sn-agreement-history">
      <h3 className="text-sm font-semibold text-gray-900">Agreement history</h3>
      {history.state === 'unreadable' ? (
        <p className="mt-2 text-sm text-amber-800">The agreement history couldn&apos;t be loaded. It is not shown as empty.</p>
      ) : history.entries.length === 0 ? (
        <p className="mt-2 text-sm text-gray-600">No Sales Navigator agreement has been accepted for this company yet.</p>
      ) : (
        <ul className="mt-2 divide-y divide-gray-100 text-sm">
          {history.entries.map((e) => (
            <li key={e.consentRecordId} className="py-2" data-testid={`sn-agreement-history-${e.consentRecordId}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-gray-900">Version {e.version}</span>
                <span className="rounded-full border border-gray-300 px-2 py-0.5 text-xs">{STATUS_WORD[e.status] ?? e.status}</span>
              </div>
              <p className="text-xs text-gray-600">
                Accepted {fmt(e.acceptedAt, e.timezone)}{e.acceptedByName ? ` by ${e.acceptedByName}` : ''}{e.legalCompanyName ? ` for ${e.legalCompanyName}` : ''}
                {e.fingerprint ? ` · fingerprint ${e.fingerprint.slice(0, 12)}…` : ''}
                {e.withdrawn ? ` · withdrawn ${fmt(e.withdrawnAt)}` : ''}
              </p>
              {canWithdraw && e.status === 'current' && !e.withdrawn && (
                <button type="button" disabled={busy === e.consentRecordId} onClick={() => { void withdraw(e); }}
                  data-testid={`sn-agreement-withdraw-${e.consentRecordId}`}
                  className="mt-1 rounded border border-gray-300 px-2 py-0.5 text-xs text-gray-700 disabled:opacity-50">
                  Withdraw acceptance
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-red-700" data-testid="sn-agreement-history-error">{error}</p>}
    </section>
  );
}
