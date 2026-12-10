/**
 * CSV GA §12 — client for GET /api/lead-ingestion/import-history. Thin apiFetch wrappers, no caching.
 *
 * Three answers, never two: data, `forbidden/closed` (the server refused, with its message), or `unavailable`
 * (the history could not be READ). `unavailable` is never shown as an empty history.
 */
import { apiFetch } from '@/lib/apiFetch';

export type CsvImportStatus = 'completed' | 'completed_with_rejections' | 'failed';

export interface CsvImportHistoryEntryView {
  batchRef: string | null;
  fileName: string | null;
  companyId: string;
  importedBy: { userId: string | null; name: string | null; email: string | null };
  importedAt: string;
  lastRecordedAt: string;
  /** Operator attempts recorded for this file; the counts are the latest attempt's. */
  attempts: number;
  total: number;
  succeeded: number;
  failed: number;
  created: number | null;
  matched: number | null;
  rejected: number | null;
  duplicatesParked: number | null;
  recordsWithSuppression: number | null;
  status: CsvImportStatus;
}

export interface CsvImportHistoryPageView {
  entries: CsvImportHistoryEntryView[];
  truncated: boolean;
  actorNamesUnavailable: boolean;
}

export interface CsvBatchRecordsView {
  batchRef: string;
  runIds: string[];
  sourceRecords: Array<{ sourceRecordId: string; entityType: string; personId: string | null; accountId: string | null }>;
  prospects: Array<{ prospectId: string; role: 'originating' | 'contributing' }>;
  truncated: boolean;
}

export type HistoryResult<T> =
  | { state: 'ok'; data: T }
  | { state: 'refused'; message: string }
  | { state: 'unavailable' };

async function getJson<T>(
  url: string,
  signal?: AbortSignal,
  isData: (body: object) => boolean = () => true,
): Promise<HistoryResult<T>> {
  let res: Response;
  try {
    res = await apiFetch(url, { method: 'GET', signal });
  } catch {
    return { state: 'unavailable' };
  }
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (res.ok) {
    // CSV04 G NB-2: an OK answer is data only in the expected shape; anything else is unavailable (the panel's
    // "could not be loaded" alert), never a crash and never an empty history.
    return body && typeof body === 'object' && !Array.isArray(body) && isData(body)
      ? { state: 'ok', data: body }
      : { state: 'unavailable' };
  }
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    return { state: 'refused', message: (body && typeof body.error === 'string' && body.error) || 'You do not have access to this import history.' };
  }
  return { state: 'unavailable' };
}

export function fetchCsvImportHistory(companyId: string, signal?: AbortSignal) {
  return getJson<CsvImportHistoryPageView>(
    `/api/lead-ingestion/import-history?company_id=${encodeURIComponent(companyId)}`, signal,
    (body) => Array.isArray((body as { entries?: unknown }).entries));
}

export function fetchCsvBatchRecords(companyId: string, batchRef: string, signal?: AbortSignal) {
  return getJson<CsvBatchRecordsView>(
    `/api/lead-ingestion/import-history?company_id=${encodeURIComponent(companyId)}&batch_ref=${encodeURIComponent(batchRef)}`, signal);
}
