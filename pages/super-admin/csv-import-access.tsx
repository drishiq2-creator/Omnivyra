/**
 * /super-admin/csv-import-access
 *
 * GAP-CSV-01 / A2 (owner 2026-12-09, Option A): the Super Admin grants, suspends or clears CSV import for ONE company.
 * Same shape as /super-admin/salesnav-seat-evidence: paste a company id, Load, act. The server resolves the Super Admin
 * from the session (this page sends no role) and audits every change.
 *
 * Fail closed: an unreadable state shows "Status could not be read" and offers no action; Suspend needs a reason;
 * Clear is a separate confirmed step; a failed audit is shown as a warning, never as a clean success.
 */
import React, { useCallback, useState } from 'react';
import Head from 'next/head';
import { apiFetch } from '../../lib/apiFetch';

const API = '/api/super-admin/prospect-import-access';

type Access =
  | { state: 'enabled'; note: string | null; changedBy: string | null; changedAt: string | null }
  | { state: 'suspended'; reason: string | null; changedBy: string | null; changedAt: string | null }
  | { state: 'not_set' };

type View =
  | { kind: 'idle' }
  | { kind: 'unreadable'; message: string }
  | { kind: 'loaded'; access: Access };

const STATE_LABEL: Record<Access['state'], string> = { enabled: 'Enabled', suspended: 'Suspended', not_set: 'Not set' };
const STATE_HELP: Record<Access['state'], string> = {
  enabled: 'This company may import targets from a file.',
  suspended: 'Importing is suspended for this company.',
  not_set: 'This company has no setting of its own. In pilot mode it cannot import.',
};

const fmt = (iso: string | null) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleString() : null);

export default function CsvImportAccessPage() {
  const [companyId, setCompanyId] = useState('');
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: 'idle' });
  const [reason, setReason] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);

  const load = useCallback(async () => {
    const id = companyId.trim();
    setAlert(null); setConfirmClear(false);
    try {
      const res = await apiFetch(`${API}?companyId=${encodeURIComponent(id)}`);
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.access) {
        // Never "Not set" on a failure: the state is unknown and nothing is offered.
        setLoadedFor(null);
        setView({ kind: 'unreadable', message: res.status === 404 ? 'No company has this id.' : (json?.message ?? 'Status could not be read.') });
        return;
      }
      setLoadedFor(id);
      setView({ kind: 'loaded', access: json.access as Access });
    } catch {
      setLoadedFor(null);
      setView({ kind: 'unreadable', message: 'Status could not be read.' });
    }
  }, [companyId]);

  const act = async (body: Record<string, unknown>) => {
    if (!loadedFor) return;
    setBusy(true); setAlert(null);
    try {
      const res = await apiFetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: loadedFor, ...body }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.access) {
        setAlert(json?.message ?? json?.error ?? `The change could not be saved (HTTP ${res.status}).`);
        return; // the previous state stays on screen; no success is shown
      }
      setView({ kind: 'loaded', access: json.access as Access });
      setReason(''); setConfirmClear(false);
      if (json.audit === 'failed') {
        setAlert('Saved, but the audit record could not be written. Tell the platform team.');
      }
    } catch {
      setAlert('The change could not be confirmed. Load the company again before doing anything else.');
    } finally {
      setBusy(false);
    }
  };

  const access = view.kind === 'loaded' ? view.access : null;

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
            <input value={companyId} onChange={(e) => setCompanyId(e.target.value)}
              className="mt-1 w-full rounded border border-gray-300 px-2 py-1 font-mono text-sm" placeholder="00000000-0000-0000-0000-000000000000" />
          </label>
          <button type="button" onClick={load} disabled={!companyId.trim()}
            className="rounded bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50">Load</button>
        </section>

        {alert ? <p role="alert" className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{alert}</p> : null}

        {view.kind === 'unreadable' ? (
          <p className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            Status could not be read. {view.message !== 'Status could not be read.' ? view.message : ''} Nothing was changed, and
            no action is offered until the status can be read.
          </p>
        ) : null}

        {access ? (
          <section className="space-y-4 rounded-lg border border-gray-200 bg-white p-5 shadow-sm">
            <div>
              <p className="text-xs uppercase tracking-wide text-gray-500">Current access</p>
              <p className="mt-1 text-lg font-semibold text-gray-900">{STATE_LABEL[access.state]}</p>
              <p className="text-sm text-gray-600">{STATE_HELP[access.state]}</p>
              {access.state === 'suspended' && access.reason ? <p className="mt-1 text-sm text-gray-800">Reason: {access.reason}</p> : null}
              {access.state !== 'not_set' && (access.changedBy || fmt(access.changedAt)) ? (
                <p className="mt-1 text-xs text-gray-500">
                  Last changed{access.changedBy ? ` by ${access.changedBy}` : ''}{fmt(access.changedAt) ? ` on ${fmt(access.changedAt)}` : ''}
                </p>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {access.state !== 'enabled' ? (
                <button type="button" disabled={busy} onClick={() => act({ action: 'grant' })}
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
                <button type="button" disabled={busy || !reason.trim()} onClick={() => act({ action: 'suspend', reason: reason.trim() })}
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
                  <button type="button" disabled={busy} onClick={() => act({ action: 'clear', confirm: true })}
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
