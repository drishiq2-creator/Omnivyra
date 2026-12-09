/**
 * CSV04 G NB-2 (2026-12-10): an OK answer from GET /api/lead-ingestion/import-history is only data when it has an
 * `entries` array. Any other OK body (a proxy page, an empty object, a changed contract) is `unavailable`, so the
 * panel shows its "could not be loaded" alert instead of crashing on `entries.length` / `entries.map`.
 */
const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (...a: unknown[]) => mockApiFetch(...a) }));

import { fetchCsvImportHistory } from '../../../components/prospects/import/history/importHistoryClient';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

beforeEach(() => mockApiFetch.mockReset());

it.each([
  ['an empty object', {}],
  ['entries that is not an array', { entries: 'nope', truncated: false }],
  ['entries: null', { entries: null }],
  ['an array body', []],
])('an OK body with %s is unavailable, never data', async (_l, body) => {
  mockApiFetch.mockResolvedValue(ok(body));
  await expect(fetchCsvImportHistory(ORG)).resolves.toEqual({ state: 'unavailable' });
});

it('CONTROL: an OK body with an entries array (even empty) is data', async () => {
  const body = { entries: [], truncated: false, actorNamesUnavailable: false };
  mockApiFetch.mockResolvedValue(ok(body));
  await expect(fetchCsvImportHistory(ORG)).resolves.toEqual({ state: 'ok', data: body });
});
