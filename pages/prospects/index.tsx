/**
 * WS-10 — the Prospect list.
 *
 * The entry point to `/prospects/[id]`, which until now was reachable only by
 * typing a URL: nothing in the application linked to it. This page is that link
 * and deliberately nothing more.
 *
 * ─── IT DECIDES NOTHING ───────────────────────────────────────────────────
 * `listProspects` already orders, bounds and tenant-scopes the page, and its own
 * contract states it "applies no qualification rule, no ranking and no filter the
 * caller did not ask for". This component re-implements none of that: it renders
 * the rows in the order the API returned them. Sorting or filtering here would be
 * a second answer to a question the backend already answers.
 *
 * ─── UNSCORED IS NOT ZERO ─────────────────────────────────────────────────
 * `qualificationScore` is `canonical_leads.qualification_score` reported verbatim,
 * including its column default of 0, and WS-1 never writes it. The API therefore
 * ships `scored` alongside it to say whether any authority wrote a score. Showing
 * the raw number would render "0" for every prospect nobody has evaluated, so an
 * unscored prospect reads "Not scored" — the same distinction the detail panel
 * makes with its em dash.
 *
 * ─── THE TENANT IS NAMED, NEVER INFERRED ──────────────────────────────────
 * `companyId` comes from CompanyContext and is passed explicitly, exactly as the
 * detail panel does. It is not authorization: `/api/prospects` validates it
 * against live membership via `requireTenantAccess` before reading anything.
 */

import React from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useImportLinksVisible } from '@/components/prospects/import/useImportAvailability';
import { isSalesNavUiEnabled } from '@/lib/prospects/salesnav/salesNavUi';
import useSWR from 'swr';
import { useCompanyContext } from '@/components/CompanyContext';
import { apiFetch } from '@/lib/apiFetch';
import ImportReviewPanel from '@/components/prospects/ImportReviewPanel';
import ApolloEnrichBar from '@/components/prospects/ApolloEnrichBar';
import LeadsViewToggle from '@/components/lead-intelligence/LeadsViewToggle';

/** Mirrors `ProspectListRow` from backend/apiHandlers/prospects/prospectIntelligenceRead.ts. */
interface ProspectListRow {
  prospectId: string;
  personId: string | null;
  source: string | null;
  externalLeadKey: string | null;
  createdAt: string | null;
  qualificationScore: number | null;
  scored: boolean;
}

/** Mirrors `ProspectListResult`. */
interface ProspectListResult {
  version: string;
  organizationId: string;
  rows: ProspectListRow[];
  page: { limit: number; offset: number; returned: number };
}

/** `null` renders as an em dash, never as a blank or a zero — matches the detail panel. */
const show = (v: string | null | undefined): React.ReactNode =>
  v === null || v === undefined || v === '' ? <span className="text-gray-400">—</span> : v;

/**
 * A stored 0 is the column default, not a verdict, so `scored` decides the label.
 * Kept as text rather than a badge colour so it cannot be read as a rating.
 */
const scoreLabel = (row: ProspectListRow): React.ReactNode =>
  row.scored && row.qualificationScore !== null
    ? <span className="font-semibold text-gray-900">{row.qualificationScore}</span>
    : <span className="text-gray-400">Not scored</span>;

/** ISO → locale date. An unparseable or absent value stays an em dash rather than "Invalid Date". */
const formatDate = (iso: string | null): React.ReactNode => {
  if (!iso) return <span className="text-gray-400">—</span>;
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? <span className="text-gray-400">—</span>
    : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};

export default function ProspectListPage() {
  const { selectedCompanyId } = useCompanyContext();
  // Build switch AND this company's server-side availability (never the switch alone).
  const importLinksVisible = useImportLinksVisible(selectedCompanyId);
  // R1: prospects selected for Apollo enrichment. Cleared when the company changes.
  const [selected, setSelected] = React.useState<string[]>([]);
  React.useEffect(() => { setSelected([]); }, [selectedCompanyId]);
  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  // Gap (c), CT 2026-12-04: an OPTIONAL read-only filter the caller asked for in the address (the Sales Navigator run
  // monitor links here with ?source=<source>&run=<run id>). Read once on the client (no router dependency); invalid
  // values are ignored, never sent; the API filters - this page decides nothing.
  const [filter, setFilter] = React.useState<{ source: string | null; run: string | null } | null>(null);
  React.useEffect(() => {
    let source: string | null = null; let run: string | null = null;
    try {
      const p = new URLSearchParams(window.location.search);
      const s = p.get('source'); const r = p.get('run');
      source = s && /^[a-z0-9_]{1,64}$/.test(s) ? s : null;
      run = r && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r) ? r : null;
    } catch { /* no address: no filter */ }
    setFilter({ source, run });
  }, []);

  const key = selectedCompanyId && filter
    ? `/api/prospects?companyId=${encodeURIComponent(selectedCompanyId)}`
      + (filter.source ? `&source=${encodeURIComponent(filter.source)}` : '')
      + (filter.run ? `&run=${encodeURIComponent(filter.run)}` : '')
    : null;

  const { data, error, isLoading } = useSWR<ProspectListResult>(
    key,
    (u: string) => apiFetch(u).then((r) => r.json()),
  );

  // A malformed payload is treated as "we could not read", never as "there are
  // none" — the same distinction the API draws between 503 and an empty list.
  const rows: ProspectListRow[] | null =
    data && Array.isArray(data.rows) ? data.rows : null;
  const malformed = Boolean(data) && rows === null;

  return (
    <>
      <Head><title>Targets | Omnivyra</title></Head>
      <main className="min-h-screen bg-gray-50 px-4 py-8 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-5xl space-y-6">
          <header className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.18em] text-purple-600">Targets</p>
                <h1 className="mt-2 text-2xl font-bold text-gray-900">Every target this company has</h1>
              </div>
              <LeadsViewToggle active="targets" />
            </div>
            {filter && (filter.source || filter.run) && (
              <p className="mt-2 text-sm text-gray-700" data-testid="prospects-filter">
                {filter.run
                  ? `Showing targets imported by Sales Navigator run ${filter.run.slice(0, 8)}…`
                  : `Showing targets from source ${filter.source}`}
                {filter.run && filter.source ? ` (source ${filter.source})` : ''}.{' '}
                <Link href="/prospects" className="font-medium text-purple-600 hover:underline">Show all targets</Link>
                {/* G review Q4: the run filter covers at most 1000 people - said, never silent */}
                {(data as { truncated?: boolean } | undefined)?.truncated === true && (
                  <span className="block text-amber-800" data-testid="prospects-filter-truncated">
                    Showing the first 1000 targets from this run.
                  </span>
                )}
              </p>
            )}
            <p className="mt-2 max-w-3xl text-sm text-gray-600">
              The canonical pursuit record, newest first. Open one to see the identity, account, engagement,
              scoring and outreach readiness the platform can evidence for it.
            </p>
            {/* Round 30 / P0-3: the import route is reachable when the company already has prospects too, not only
                from the empty state. Same switch as the empty-state link and the page itself. */}
            {importLinksVisible ? (
              <Link
                href="/prospects/import"
                className="ml-4 mt-3 inline-block text-xs font-medium text-purple-600 hover:underline"
                data-testid="prospects-import-link"
              >
                Import targets from a file →
              </Link>
            ) : null}
            {/* Release UI acceptance: /prospects/salesnav had no link anywhere in the app. Same build switch as the page
                itself (pages/prospects/salesnav.tsx), so the link never leads to a 404. Neutral words: the page says what
                is and is not available (including the legal stop), never this link. */}
            {isSalesNavUiEnabled() ? (
              <Link
                href="/prospects/salesnav"
                className="ml-4 mt-3 inline-block text-xs font-medium text-purple-600 hover:underline"
                data-testid="prospects-salesnav-link"
              >
                Sales Navigator →
              </Link>
            ) : null}
          </header>

          {selectedCompanyId ? <ImportReviewPanel companyId={selectedCompanyId} /> : null}

          <section className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
            {!selectedCompanyId ? (
              <p className="text-sm text-gray-500">Select a company to view its targets.</p>
            ) : isLoading ? (
              <p className="text-sm text-gray-500">Loading targets…</p>
            ) : error || malformed ? (
              <p className="text-sm text-rose-600">
                Targets are unavailable. Nothing has been altered — only unread.
              </p>
            ) : !rows ? (
              <p className="text-sm text-gray-500">No targets found in this company.</p>
            ) : rows.length === 0 ? (
              <div className="py-8 text-center">
                <p className="text-sm font-medium text-gray-900">No targets yet</p>
                <p className="mt-1 text-sm text-gray-500">
                  Targets appear here once a lead source has been ingested for this company.
                </p>
                {/* PI-LDB — the empty state now names an action the operator
                    can take. Describing where targets come from without
                    saying how to add any left this screen a dead end. */}
                {importLinksVisible ? (
                  <Link
                    href="/prospects/import"
                    className="mt-4 inline-block rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-purple-700"
                  >
                    Import targets from a file
                  </Link>
                ) : null}
              </div>
            ) : (
              <>
                {selected.length > 0 && selectedCompanyId ? (
                  <ApolloEnrichBar companyId={selectedCompanyId} prospectIds={selected} onDone={() => setSelected([])} />
                ) : null}
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500">
                        <th scope="col" className="py-2 pr-2 font-medium"><span className="sr-only">Select</span></th>
                        <th scope="col" className="py-2 pr-4 font-medium">Target</th>
                        <th scope="col" className="py-2 pr-4 font-medium">Source</th>
                        <th scope="col" className="py-2 pr-4 font-medium">Created</th>
                        <th scope="col" className="py-2 pr-4 font-medium">Qualification</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={row.prospectId} className="border-b border-gray-100 last:border-0 hover:bg-gray-50">
                          <td className="py-3 pr-2">
                            <input
                              type="checkbox"
                              aria-label={`Select ${row.externalLeadKey ?? row.prospectId}`}
                              checked={selected.includes(row.prospectId)}
                              onChange={() => toggle(row.prospectId)}
                            />
                          </td>
                          <td className="py-3 pr-4">
                            <Link
                              href={`/prospects/${encodeURIComponent(row.prospectId)}`}
                              className="font-medium text-purple-600 hover:underline"
                            >
                              {row.externalLeadKey ?? row.prospectId}
                            </Link>
                            {row.externalLeadKey ? (
                              <p className="mt-0.5 text-xs text-gray-400">{row.prospectId}</p>
                            ) : null}
                          </td>
                          <td className="py-3 pr-4 text-gray-600">{show(row.source)}</td>
                          <td className="py-3 pr-4 text-gray-600">{formatDate(row.createdAt)}</td>
                          <td className="py-3 pr-4">{scoreLabel(row)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="mt-4 text-xs text-gray-500">
                  Showing {data?.page?.returned ?? rows.length} target{rows.length === 1 ? '' : 's'}.
                </p>
              </>
            )}
          </section>
        </div>
      </main>
    </>
  );
}
