/**
 * CSV GA §12 — minimal authorised CSV import history view.
 *
 * One row per import (chunks are aggregated server-side): file, importer, time, counts, status. Status is always
 * WRITTEN, never colour alone. "Unknown" is shown as unknown (an import recorded before a fact was captured), and a
 * history that could not be read says so — it is never rendered as "no imports yet".
 *
 * "Show records" lists the Prospect Intelligence records that import first brought in or first attributed
 * (see csvImportHistory.ts for why re-matched records are counted, not listed).
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  fetchCsvBatchRecords,
  fetchCsvImportHistory,
  type CsvBatchRecordsView,
  type CsvImportHistoryEntryView,
  type CsvImportHistoryPageView,
  type CsvImportStatus,
  type HistoryResult,
} from './importHistoryClient';

const STATUS_LABEL: Record<CsvImportStatus, string> = {
  completed: 'Completed',
  completed_with_rejections: 'Completed with rejected rows',
  failed: 'Failed (nothing imported)',
};

const STATUS_CLASS: Record<CsvImportStatus, string> = {
  completed: 'text-green-800',
  completed_with_rejections: 'text-amber-800',
  failed: 'text-red-800',
};

const show = (v: number | null): string => (v === null ? 'Unknown' : v.toLocaleString());

function importerLabel(e: CsvImportHistoryEntryView, namesUnavailable: boolean): string {
  if (e.importedBy.name) return e.importedBy.name;
  if (e.importedBy.email) return e.importedBy.email;
  if (namesUnavailable) return 'Name could not be loaded';
  return e.importedBy.userId ? 'Former or unknown member' : 'Not recorded';
}

function BatchRecords({ companyId, batchRef }: { companyId: string; batchRef: string }) {
  const [result, setResult] = useState<HistoryResult<CsvBatchRecordsView> | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    fetchCsvBatchRecords(companyId, batchRef, ctrl.signal).then(setResult);
    return () => ctrl.abort();
  }, [companyId, batchRef]);

  if (!result) return <p className="text-xs text-gray-500">Loading records…</p>;
  if (result.state === 'unavailable') return <p role="alert" className="text-xs text-red-700">These records could not be loaded. Please try again.</p>;
  if (result.state === 'refused') return <p role="alert" className="text-xs text-red-700">{result.message}</p>;
  const { prospects, sourceRecords, truncated } = result.data;
  return (
    <div className="text-xs text-gray-700">
      <p>
        {prospects.length.toLocaleString()} prospect{prospects.length === 1 ? '' : 's'} attributed to this import
        ({prospects.filter((p) => p.role === 'originating').length.toLocaleString()} first found by it),
        {' '}{sourceRecords.length.toLocaleString()} source record{sourceRecords.length === 1 ? '' : 's'} first seen in it.
        {truncated ? ' Only the first 1,000 of each are listed.' : ''}
      </p>
      <ul className="mt-1 max-h-40 overflow-auto font-mono">
        {prospects.map((p) => (
          <li key={p.prospectId}>
            {p.prospectId} <span className="text-gray-500">({p.role === 'originating' ? 'originated here' : 'contributed'})</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface ImportHistoryPanelProps {
  companyId: string;
  /** Test seam. */
  load?: (companyId: string, signal?: AbortSignal) => Promise<HistoryResult<CsvImportHistoryPageView>>;
}

export default function ImportHistoryPanel({ companyId, load = fetchCsvImportHistory }: ImportHistoryPanelProps) {
  const [result, setResult] = useState<HistoryResult<CsvImportHistoryPageView> | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const reload = useCallback((signal?: AbortSignal) => {
    setResult(null);
    load(companyId, signal).then(setResult);
  }, [companyId, load]);

  useEffect(() => {
    const ctrl = new AbortController();
    reload(ctrl.signal);
    return () => ctrl.abort();
  }, [reload]);

  if (!result) return <p className="text-sm text-gray-500">Loading import history…</p>;
  if (result.state === 'unavailable') {
    return (
      <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
        Import history could not be loaded. This does not mean there are no imports.{' '}
        <button type="button" className="underline" onClick={() => reload()}>Try again</button>
      </div>
    );
  }
  if (result.state === 'refused') return <p role="alert" className="text-sm text-red-800">{result.message}</p>;

  const { entries, truncated, actorNamesUnavailable } = result.data;
  if (entries.length === 0) return <p className="text-sm text-gray-600">No CSV imports have been recorded for this company yet.</p>;

  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-left text-sm" aria-label="CSV import history">
        <thead className="text-xs uppercase text-gray-500">
          <tr>
            <th scope="col" className="px-2 py-1">File</th>
            <th scope="col" className="px-2 py-1">Imported by</th>
            <th scope="col" className="px-2 py-1">When</th>
            <th scope="col" className="px-2 py-1 text-right">Rows</th>
            <th scope="col" className="px-2 py-1 text-right">New</th>
            <th scope="col" className="px-2 py-1 text-right">Matched existing</th>
            <th scope="col" className="px-2 py-1 text-right">Rejected</th>
            <th scope="col" className="px-2 py-1 text-right">Possible duplicates</th>
            <th scope="col" className="px-2 py-1 text-right">With contact restrictions</th>
            <th scope="col" className="px-2 py-1">Status</th>
            <th scope="col" className="px-2 py-1"><span className="sr-only">Records</span></th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e, i) => {
            const rowKey = e.batchRef ?? `legacy-${i}`;
            return (
              <React.Fragment key={rowKey}>
                <tr className="border-t border-gray-100">
                  <td className="max-w-[16rem] truncate px-2 py-1" title={e.fileName ?? undefined}>
                    {e.fileName ?? <span className="text-gray-500">File name not recorded</span>}
                  </td>
                  <td className="px-2 py-1">{importerLabel(e, actorNamesUnavailable)}</td>
                  <td className="px-2 py-1"><time dateTime={e.importedAt}>{new Date(e.importedAt).toLocaleString()}</time></td>
                  <td className="px-2 py-1 text-right">{e.total.toLocaleString()}</td>
                  <td className="px-2 py-1 text-right">{show(e.created)}</td>
                  <td className="px-2 py-1 text-right">{show(e.matched)}</td>
                  <td className="px-2 py-1 text-right">{show(e.rejected)}</td>
                  <td className="px-2 py-1 text-right">{show(e.duplicatesParked)}</td>
                  <td className="px-2 py-1 text-right">{show(e.recordsWithSuppression)}</td>
                  <td className={`px-2 py-1 ${STATUS_CLASS[e.status]}`}>
                    {STATUS_LABEL[e.status]}
                    {e.attempts > 1 ? <span className="block text-xs text-gray-500">{e.attempts} attempts; counts are from the latest</span> : null}
                  </td>
                  <td className="px-2 py-1">
                    {e.batchRef ? (
                      <button type="button" className="text-xs underline" aria-expanded={open === e.batchRef}
                        onClick={() => setOpen(open === e.batchRef ? null : e.batchRef)}>
                        {open === e.batchRef ? 'Hide records' : 'Show records'}
                      </button>
                    ) : null}
                  </td>
                </tr>
                {open === e.batchRef && e.batchRef ? (
                  <tr><td colSpan={11} className="px-2 pb-2"><BatchRecords companyId={companyId} batchRef={e.batchRef} /></td></tr>
                ) : null}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
      {truncated ? <p className="mt-2 text-xs text-gray-500">Showing the most recent imports only; older entries may be incomplete.</p> : null}
    </div>
  );
}
