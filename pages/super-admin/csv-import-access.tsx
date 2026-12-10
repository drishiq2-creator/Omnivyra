/**
 * /super-admin/csv-import-access
 *
 * GAP-CSV-01 / A2 (owner 2026-12-09, Option A): the Super Admin grants, suspends or clears CSV import for ONE company.
 * Same shape as /super-admin/salesnav-seat-evidence: paste a company id, Load, act. The server resolves the Super Admin
 * from the session (this page sends no role) and audits every change.
 *
 * Fail closed: an unreadable state shows "Status could not be read" and offers no action; Suspend needs a reason;
 * Clear is a separate confirmed step; a failed audit is shown as a warning, never as a clean success.
 *
 * A2 G (2026-12-10):
 *  - B2 the action always targets the company SHOWN: typing a new id drops the loaded state, a late answer for an
 *    earlier request is ignored (request counter), and the action panel names the company id (and name).
 *  - B1 a change whose answer is not a 2xx, or never arrives, may have been applied: the loaded state is dropped, no
 *    action is offered, and the Super Admin must Load again before acting.
 *  - N1 an enabled row with a rollout restriction is "Enabled with restrictions" (the import gate refuses it).
 *  - N2 the import gate's own answer for the company is shown beside the stored setting.
 */
import React, { useCallback, useRef, useState } from 'react';
import Head from 'next/head';
import { apiFetch } from '../../lib/apiFetch';

const API = '/api/super-admin/prospect-import-access';

type Access =
  | { state: 'enabled'; note: string | null; changedBy: string | null; changedAt: string | null }
  | { state: 'restricted'; rolloutCohort: string | null; rolloutPercent: number | null; changedBy: string | null; changedAt: string | null }
  | { state: 'suspended'; reason: string | null; changedBy: string | null; changedAt: string | null }
  | { state: 'not_set' };

type Effective = { allowed: boolean; reason: string } | null;

type Loaded = { companyId: string; companyName: string | null; access: Access; effective: Effective };

type View =
  | { kind: 'idle' }
  | { kind: 'unreadable'; message: string }
  | { kind: 'unconfirmed'; message: string }
  | { kind: 'loaded'; loaded: Loaded };

const STATE_LABEL: Record<Access['state'], string> = {
  enabled: 'Enabled',
  restricted: 'Enabled with restrictions',
  suspended: 'Suspended',
  not_set: 'Not set',
};
const STATE_HELP: Record<Access['state'], string> = {
  enabled: 'A Super Admin grant is present for this company.',
  restricted: 'A grant is present but limited to a rollout cohort or percentage, so the import gate will refuse it. Grant removes the restriction.',
  suspended: 'Importing is suspended for this company.',
  not_set: 'This company has no setting of its own. In pilot mode it cannot import.',
};

const fmt = (iso: string | null) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleString() : null);

const effectiveOf = (v: unknown): Effective =>
  v && typeof v === 'object' && typeof (v as { allowed?: unknown }).allowed === 'boolean' && typeof (v as { reason?: unknown }).reason === 'string'
    ? { allowed: (v as { allowed: boolean }).allowed, reason: (v as { reason: string }).reason }
    : null;

export default function CsvImportAccessPage() {
  const [companyId, setCompanyId] = useState('');
  const [view, setView] = useState<View>({ kind: 'idle' });
  const [reason, setReason] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  // B2: every load and every input change bumps this; an answer for an older request is ignored.
  const seq = useRef(0);

  const onCompanyIdChange = (value: string) => {
    seq.current += 1;
    setCompanyId(value);
    setView({ kind: 'idle' });
    setAlert(null); setReason(''); setConfirmClear(false); setBusy(false);
  };

  const load = useCallback(async () => {
    const id = companyId.trim();
    const mine = ++seq.current;
    setAlert(null); setConfirmClear(false); setReason('');
    try {
      const res = await apiFetch(`${API}?companyId=${encodeURIComponent(id)}`);
      const json = await res.json().catch(() => null);
      if (mine !== seq.current) return; // a newer load or an edit happened meanwhile
      if (!res.ok || !json?.access) {
        // Never "Not set" on a failure: the state is unknown and nothing is offered.
        setView({ kind: 'unreadable', message: res.status === 404 ? 'No company has this id.' : (json?.message ?? 'Status could not be read.') });
        return;
      }
      setView({ kind: 'loaded', loaded: { companyId: id, companyName: typeof json.companyName === 'string' ? json.companyName : null, access: json.access as Access, effective: effectiveOf(json.effective) } });
    } catch {
      if (mine !== seq.current) return;
      setView({ kind: 'unreadable', message: 'Status could not be read.' });
    }
  }, [companyId]);

  const act = async (target: Loaded, body: Record<string, unknown>) => {
    const mine = ++seq.current;
    setBusy(true); setAlert(null);
    // B1: until a 2xx answer arrives the outcome is unknown; any other ending drops the state and requires a Load.
    const unconfirmed = (message: string) => {
      if (mine !== seq.current) return;
      setView({ kind: 'unconfirmed', message });
      setReason(''); setConfirmClear(false);
    };
    try {
      const res = await apiFetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: target.companyId, ...body }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.access) {
        unconfirmed(typeof json?.message === 'string' ? json.message : 'The change may have been applied; reload before acting.');
        return;
      }
      if (mine !== seq.current) return;
      setView({ kind: 'loaded', loaded: { ...target, access: json.access as Access, effective: effectiveOf(json.effective) } });
      setReason(''); setConfirmClear(false);
      if (json.audit === 'failed') {
        setAlert('Saved, but the audit record could not be written. Tell the platform team.');
      }
    } catch {
      unconfirmed('The change could not be confirmed and may have been applied. Load the company again before doing anything else.');
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  };

  const loaded = view.kind === 'loaded' ? view.loaded : null;
  const access = loaded?.access ?? null;
  const shownAlert = view.kind === 'unconfirmed' ? `${view.message} Load the company again before acting.` : alert;

  return (
    <>
      <Head><title>CSV import access | Super Admin</title></Head>
      <main className="mx-auto max-w-3xl space-y-6 px-4 py-8">
        <header>
          <h1 className="text-2xl font-bold text-gray-900">CSV import access</h1>
          <p className="mt-1 text-sm text-gray-600">
            Grant, suspend or clear one company&apos;s permission to import targets from a file. Every change is recorded
            in the Super Admin audit log.
          </p>
        </header>

        <section className="flex items-end gap-2">
          <label className="flex-1 text-sm">
            <span className="block font-medium text-gray-700">Company id</span>
            <input value={companyId} onChange={(e) => onCompanyIdChange(e.target.value)}
              className="mt-1 w-full rounded border border-gray-300 px-2 py-1 font-mono text-sm" placeholder="00000000-0000-0000-0000-000000000000" />
          </label>
          <button type="button" onClick={load} disabled={!companyId.trim()}
            className="rounded bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50">Load</button>
        </section>

        {shownAlert ? <p role="alert" className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{shownAlert}</p> : null}

        {view.kind === 'unreadable' ? (
          <p className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            Status could not be read. {view.message !== 'Status could not be read.' ? view.message : ''} Nothing was changed, and
            no action is offered until the status can be read.
          </p>
        ) : null}

        {loaded && access ? (
          <section data-testid="access-panel" className="space-y-4 rounded-lg border border-gray-200 bg-white p-5 shadow-sm">
            <div>
              <p className="text-xs uppercase tracking-wide text-gray-500">Company</p>
              <p className="mt-1 text-sm text-gray-900">
                {loaded.companyName ? <span className="font-semibold">{loaded.companyName} </span> : null}
                <span className="font-mono text-xs text-gray-600">{loaded.companyId}</span>
              </p>
            </div>
            <div>
              <p className="text-xs uppercase tracking-wide text-gray-500">Stored setting</p>
              <p className="mt-1 text-lg font-semibold text-gray-900">{STATE_LABEL[access.state]}</p>
              <p className="text-sm text-gray-600">{STATE_HELP[access.state]}</p>
              {access.state === 'restricted' ? (
                <p className="mt-1 text-sm text-gray-800">
                  Restriction: {access.rolloutCohort ? `cohort "${access.rolloutCohort}"` : ''}
                  {access.rolloutCohort && access.rolloutPercent !== null ? ', ' : ''}
                  {access.rolloutPercent !== null ? `${access.rolloutPercent}% rollout` : ''}. The gate will refuse it.
                </p>
              ) : null}
              {access.state === 'suspended' && access.reason ? <p className="mt-1 text-sm text-gray-800">Reason: {access.reason}</p> : null}
              {access.state !== 'not_set' && (access.changedBy || fmt(access.changedAt)) ? (
                <p className="mt-1 text-xs text-gray-500">
                  Last changed{access.changedBy ? ` by ${access.changedBy}` : ''}{fmt(access.changedAt) ? ` on ${fmt(access.changedAt)}` : ''}
                </p>
              ) : null}
            </div>
            <p data-testid="effective-access" className="text-sm text-gray-800">
              {loaded.effective === null
                ? 'Effective access could not be checked.'
                : loaded.effective.allowed
                  ? 'Effective now: this company can import now.'
                  : `Effective now: this company cannot import now (${loaded.effective.reason}).`}
            </p>

            <div className="flex flex-wrap items-center gap-2">
              {access.state !== 'enabled' ? (
                <button type="button" disabled={busy} onClick={() => act(loaded, { action: 'grant' })}
                  className="rounded bg-green-700 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">Grant</button>
              ) : null}
              {access.state !== 'not_set' ? (
                <button type="button" disabled={busy} onClick={() => setConfirmClear(true)}
                  className="rounded border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 disabled:opacity-50">Clear</button>
              ) : null}
            </div>

            {access.state !== 'suspended' ? (
              <div className="flex items-end gap-2">
                <label className="flex-1 text-sm">
                  <span className="block font-medium text-gray-700">Reason for suspending (required)</span>
                  <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500}
                    className="mt-1 w-full rounded border border-gray-300 px-2 py-1 text-sm" />
                </label>
                <button type="button" disabled={busy || !reason.trim()} onClick={() => act(loaded, { action: 'suspend', reason: reason.trim() })}
                  className="rounded bg-red-700 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">Suspend</button>
              </div>
            ) : null}

            {confirmClear ? (
              <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                <p>
                  Clear will remove this company&apos;s own setting. In pilot mode the company then cannot import; in general
                  availability its subscription decides.
                </p>
                <div className="mt-2 flex gap-2">
                  <button type="button" disabled={busy} onClick={() => act(loaded, { action: 'clear', confirm: true })}
                    className="rounded bg-amber-700 px-3 py-1 text-sm font-medium text-white disabled:opacity-50">Yes, clear</button>
                  <button type="button" onClick={() => setConfirmClear(false)}
                    className="rounded border border-gray-300 px-3 py-1 text-sm">Cancel</button>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}
      </main>
    </>
  );
}
