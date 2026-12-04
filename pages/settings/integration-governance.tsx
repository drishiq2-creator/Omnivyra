/**
 * Integration governance settings (TPIG Phase B, Workstream F).
 *
 * Server-authoritative: every value comes from /api/integration-governance/*. The page never decides who is a Company
 * Admin or what a member may see - the history route already returns the status-only projection for non-admins, and
 * the accept / request / withdraw routes refuse unless the environment enabled acceptance (acceptanceEnabled).
 * Raw server error text is never shown; codes are mapped to client copy.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { GetServerSideProps } from 'next';
import Head from 'next/head';
import { tpigAcceptanceEnabled } from '../../backend/services/tpig/governanceRouteSupport';

/** Review SF-4: the page does not exist (404) unless the TPIG surface is enabled for this environment. */
export const getServerSideProps: GetServerSideProps = async () => (tpigAcceptanceEnabled() ? { props: {} } : { notFound: true });
import { useCompanyContext } from '@/components/CompanyContext';
import { apiFetch } from '@/lib/apiFetch';
import { parseJsonResponse } from '@/lib/utils/safeFetchJson';

type Decision = { allowed: boolean; state: string; agreementVersion: string | null; acceptedVersion: string | null; acceptedAt: string | null };
type AgreementView = { agreementId: string; version: string; status: 'approved' | 'draft'; title: string; text: string | null; textSha256: string | null; scopes: string[] } | null;
type ProviderRow = { key: string; category: string; name: string; integrationName: string; agreementId: string; agreement: AgreementView; decision: Decision };
type AgreementsResponse = {
  readable: boolean;
  general: { agreementId: string; agreement: AgreementView; decision: Decision };
  onboardingPlatforms: { selection: string[] | null; status: 'configured' | 'configuration_pending'; declarationStates: string[] };
  providers: ProviderRow[];
  authorityDeclaration: { prefix: string; suffix: string };
  viewer: { isCompanyAdmin: boolean | null };
  acceptanceEnabled: boolean;
};
type HistoryEntry = {
  consentRecordId: string; kind: 'general' | 'provider'; providerKey: string | null; providerName: string | null;
  integrationName: string | null; version: string; status: 'current' | 'superseded' | 'withdrawn'; acceptedAt: string;
  timezone: string | null; fingerprint: string | null; documentAvailable: boolean; withdrawn: boolean; withdrawnAt: string | null;
  acceptedByName?: string | null; legalCompanyName?: string | null; documentId?: string | null;
};
type HistoryResponse = { audience: 'company_admin' | 'member'; entries: HistoryEntry[] };
type DocumentResponse = {
  document: { id: string; acceptedText: string; textSha256: string; fingerprintVerified: boolean; legalCompanyName: string;
    acceptedByName: string; acceptedAt: string; acceptedTimezone: string; authorityDeclaration: string; agreementVersion: string };
  pdf: { url: string } | null;
};

const REFUSAL_COPY: Record<string, string> = {
  not_company_admin: 'Only a Company Admin of this company can do this.',
  stale_text: 'The agreement changed while you were reading it. Reload and review the current version.',
  agreement_not_approved: 'This agreement is not yet approved for acceptance.',
  agreement_placeholder: 'This agreement is a placeholder, not agreement text, so it cannot be accepted.',
  agreement_unavailable: 'This agreement is not available.',
  platform_selection_unresolved: 'Configuration pending: the onboarding platform list has not been selected yet.',
  authority_not_confirmed: 'Please confirm the authority declaration.',
  legal_name_required: 'Please enter the legal company name.',
  name_required: 'Please enter your name.',
  invalid_timezone: 'Please choose a valid timezone.',
  not_a_member: 'You are not an active member of this company.',
  membership_unknown: 'We could not verify your membership. Please try again.',
  write_failed: 'Nothing was recorded. Please try again.',
};
const copyFor = (code: unknown) => (typeof code === 'string' && REFUSAL_COPY[code]) || 'Something went wrong. Please try again.';

const STATUS_CHIP: Record<string, string> = {
  current: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  superseded: 'bg-amber-50 text-amber-800 border-amber-200',
  withdrawn: 'bg-slate-100 text-slate-600 border-slate-300',
};
const fmt = (iso: string | null | undefined, tz?: string | null) => {
  if (!iso) return '—';
  try { return `${new Date(iso).toLocaleString(undefined, tz ? { timeZone: tz } : undefined)}${tz ? ` (${tz})` : ''}`; } catch { return iso; }
};
const newKey = () => {
  try { return `ui-${crypto.randomUUID()}`; } catch { return `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }
};

function Chip({ status }: { status: string }) {
  return <span className={`inline-block px-2 py-0.5 rounded-full border text-xs font-semibold ${STATUS_CHIP[status] ?? STATUS_CHIP.superseded}`}>{status}</span>;
}

export default function IntegrationGovernancePage() {
  const { selectedCompanyId } = useCompanyContext();
  const [catalogue, setCatalogue] = useState<AgreementsResponse | null>(null);
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState<ProviderRow | null>(null);
  const [doc, setDoc] = useState<DocumentResponse | null>(null);

  const q = useMemo(() => `companyId=${encodeURIComponent(selectedCompanyId || '')}`, [selectedCompanyId]);

  const load = useCallback(async () => {
    if (!selectedCompanyId) return;
    setLoading(true); setError(null);
    const [a, h] = await Promise.all([
      apiFetch(`/api/integration-governance/agreements?${q}`).then((r) => parseJsonResponse<AgreementsResponse>(r)),
      apiFetch(`/api/integration-governance/history?${q}`).then((r) => parseJsonResponse<HistoryResponse>(r)),
    ]);
    if (a.ok === true) setCatalogue(a.data); else setError('The agreement catalogue could not be loaded.');
    if (h.ok === true) setHistory(h.data); else setError('The agreement history could not be loaded. It is not shown as empty.');
    setLoading(false);
  }, [q, selectedCompanyId]);

  useEffect(() => { void load(); }, [load]);

  async function post(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; code?: unknown }> {
    const r = await apiFetch(`/api/integration-governance/${path}?${q}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const p = await parseJsonResponse<Record<string, unknown>>(r);
    if (p.ok === true) return { ok: true };
    return { ok: false, code: (p.data as Record<string, unknown> | null)?.code };
  }

  async function requestFromAdmin(p: ProviderRow) {
    const out = await post('request', { providerKey: p.key });
    if (out.ok) setNotice(`Your Company Admins were asked to review the ${p.name} agreement.`); else setError(copyFor(out.code));
  }

  async function withdraw(e: HistoryEntry) {
    if (!window.confirm('Withdraw this acceptance? The record is kept; the integration will need a new acceptance.')) return;
    const out = await post('withdraw', { consentRecordId: e.consentRecordId });
    if (out.ok) { setNotice('Acceptance withdrawn.'); await load(); } else setError(copyFor(out.code));
  }

  async function openDocument(id: string) {
    const r = await apiFetch(`/api/integration-governance/document?${q}&documentId=${encodeURIComponent(id)}`);
    const p = await parseJsonResponse<DocumentResponse>(r);
    if (p.ok === true) setDoc(p.data); else setError('The document could not be opened.');
  }

  const isAdmin = catalogue?.viewer.isCompanyAdmin === true;
  const enabled = catalogue?.acceptanceEnabled === true;

  return (
    <div className="min-h-screen bg-slate-50">
      <Head><title>Integration Governance</title></Head>
      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-6">
        <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 shadow-sm">
          <h1 className="text-2xl font-bold text-slate-900">Integration Governance</h1>
          <p className="text-sm text-slate-600 mt-1">
            Your company&apos;s acceptances of third-party integration agreements. Accepting an agreement never connects or
            authorises an integration by itself.
          </p>

          {notice && <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 px-3 py-2 text-sm">{notice}</div>}
          {error && <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 px-3 py-2 text-sm">{error}</div>}
          {loading && <div className="mt-6 text-sm text-slate-600">Loading…</div>}

          {catalogue && (
            <section className="mt-6 rounded-xl border border-slate-200 p-4">
              <h2 className="text-lg font-semibold text-slate-900">General acknowledgement</h2>
              <div className="mt-2 text-sm text-slate-700 flex flex-wrap items-center gap-2">
                <span>Status: <strong>{catalogue.general.decision.state}</strong></span>
                {catalogue.onboardingPlatforms.status === 'configuration_pending' && (
                  <span className="px-2 py-0.5 rounded-full border border-amber-200 bg-amber-50 text-amber-800 text-xs font-semibold">Configuration pending</span>
                )}
              </div>
            </section>
          )}

          {catalogue && (
            <section className="mt-6 rounded-xl border border-slate-200 p-4">
              <h2 className="text-lg font-semibold text-slate-900">Provider agreements</h2>
              <table className="mt-3 w-full text-sm">
                <thead><tr className="text-left text-slate-500"><th className="py-1">Integration</th><th>Agreement</th><th>Status</th><th /></tr></thead>
                <tbody>
                  {catalogue.providers.map((p) => (
                    <tr key={p.key} className="border-t border-slate-100">
                      <td className="py-2">{p.integrationName}</td>
                      <td>{p.agreement ? `${p.agreement.version}${p.agreement.status === 'draft' ? ' (draft)' : ''}` : 'Not available'}</td>
                      <td>{p.decision.state}</td>
                      <td className="text-right">
                        {enabled && p.agreement?.status === 'approved' && !p.decision.allowed && isAdmin && (
                          <button type="button" className="px-3 py-1.5 rounded-lg bg-indigo-700 text-white text-xs font-semibold" onClick={() => setAccepting(p)}>Review and accept</button>
                        )}
                        {enabled && p.agreement?.status === 'approved' && !p.decision.allowed && !isAdmin && (
                          <button type="button" className="px-3 py-1.5 rounded-lg border border-indigo-200 text-indigo-700 text-xs font-semibold" onClick={() => { void requestFromAdmin(p); }}>Request from an admin</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {history && (
            <section className="mt-6 rounded-xl border border-slate-200 p-4">
              <h2 className="text-lg font-semibold text-slate-900">History</h2>
              {history.entries.length === 0 ? (
                <p className="mt-2 text-sm text-slate-600">No agreements have been accepted yet.</p>
              ) : (
                <table className="mt-3 w-full text-sm">
                  <thead>
                    <tr className="text-left text-slate-500">
                      <th className="py-1">Agreement</th><th>Version</th><th>Status</th><th>Accepted</th>
                      {history.audience === 'company_admin' && <th>Accepted by</th>}
                      <th>Fingerprint</th><th />
                    </tr>
                  </thead>
                  <tbody>
                    {history.entries.map((e) => (
                      <tr key={e.consentRecordId} className="border-t border-slate-100 align-top">
                        <td className="py-2">{e.kind === 'general' ? 'General acknowledgement' : e.integrationName ?? e.providerKey}</td>
                        <td>{e.version}</td>
                        <td><Chip status={e.status} />{e.withdrawnAt && <div className="text-xs text-slate-500 mt-1">Withdrawn {fmt(e.withdrawnAt)}</div>}</td>
                        <td>{fmt(e.acceptedAt, e.timezone)}</td>
                        {history.audience === 'company_admin' && (
                          <td>{e.acceptedByName ?? '—'}{e.legalCompanyName && <div className="text-xs text-slate-500">for {e.legalCompanyName}</div>}</td>
                        )}
                        <td><code className="text-xs break-all">{e.fingerprint ? `${e.fingerprint.slice(0, 16)}…` : '—'}</code></td>
                        <td className="text-right space-x-2 whitespace-nowrap">
                          {history.audience === 'company_admin' && e.documentId && (
                            <button type="button" className="text-indigo-700 text-xs font-semibold" onClick={() => { void openDocument(e.documentId as string); }}>Document</button>
                          )}
                          {history.audience === 'company_admin' && enabled && !e.withdrawn && (
                            <button type="button" className="text-rose-700 text-xs font-semibold" onClick={() => { void withdraw(e); }}>Withdraw</button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          )}
        </div>
      </main>

      {accepting && catalogue && (
        <AcceptDialog
          provider={accepting}
          declaration={catalogue.authorityDeclaration}
          onClose={() => setAccepting(null)}
          onSubmit={async (body) => {
            const out = await post('accept', body);
            if (out.ok) { setAccepting(null); setNotice('Agreement accepted.'); await load(); return null; }
            return copyFor(out.code);
          }}
        />
      )}

      {doc && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] overflow-auto p-5">
            <h2 className="text-lg font-semibold">Accepted agreement ({doc.document.agreementVersion})</h2>
            <p className="text-xs text-slate-600 mt-1">
              Accepted by {doc.document.acceptedByName} for {doc.document.legalCompanyName}, {fmt(doc.document.acceptedAt, doc.document.acceptedTimezone)}.
              Fingerprint <code className="break-all">{doc.document.textSha256}</code> {doc.document.fingerprintVerified ? '(verified)' : '(does not match the stored text)'}
            </p>
            <pre className="mt-3 whitespace-pre-wrap text-sm bg-slate-50 border border-slate-200 rounded-lg p-3">{doc.document.acceptedText}</pre>
            <p className="mt-2 text-sm text-slate-700">{doc.document.authorityDeclaration}</p>
            <div className="mt-4 flex gap-3 justify-end">
              {doc.pdf && <a className="text-indigo-700 text-sm font-semibold" href={doc.pdf.url} target="_blank" rel="noopener noreferrer">Download PDF</a>}
              <button type="button" className="px-3 py-1.5 rounded-lg border border-slate-300 text-sm" onClick={() => setDoc(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function AcceptDialog({ provider, declaration, onClose, onSubmit }: {
  provider: ProviderRow;
  declaration: { prefix: string; suffix: string };
  onClose: () => void;
  onSubmit: (body: Record<string, unknown>) => Promise<string | null>;
}) {
  const a = provider.agreement!;
  const [legalName, setLegalName] = useState('');
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState(() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } });
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [idempotencyKey] = useState(newKey);
  const declarationText = `${declaration.prefix}${legalName.trim()}${declaration.suffix}`;

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] overflow-auto p-5">
        <h2 className="text-lg font-semibold">{a.title}</h2>
        <p className="text-xs text-slate-500">Version {a.version} · fingerprint <code className="break-all">{a.textSha256}</code></p>
        <pre className="mt-3 whitespace-pre-wrap text-sm bg-slate-50 border border-slate-200 rounded-lg p-3 max-h-72 overflow-auto">{a.text}</pre>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <label className="text-sm">Legal company name
            <input className="mt-1 w-full border border-slate-300 rounded-lg px-2 py-1.5" value={legalName} onChange={(e) => { setLegalName(e.target.value); setConfirmed(false); }} />
          </label>
          <label className="text-sm">Your name
            <input className="mt-1 w-full border border-slate-300 rounded-lg px-2 py-1.5" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="text-sm">Timezone
            <input className="mt-1 w-full border border-slate-300 rounded-lg px-2 py-1.5" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
          </label>
        </div>
        <label className="mt-4 flex items-start gap-2 text-sm">
          <input type="checkbox" checked={confirmed} disabled={!legalName.trim()} onChange={(e) => setConfirmed(e.target.checked)} />
          <span>{declarationText}</span>
        </label>
        {err && <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 px-3 py-2 text-sm">{err}</div>}
        <div className="mt-4 flex gap-3 justify-end">
          <button type="button" className="px-3 py-1.5 rounded-lg border border-slate-300 text-sm" onClick={onClose} disabled={busy}>Cancel</button>
          <button
            type="button"
            className="px-3 py-1.5 rounded-lg bg-indigo-700 text-white text-sm font-semibold disabled:opacity-50"
            disabled={busy || !confirmed || !legalName.trim() || !name.trim() || !timezone.trim()}
            onClick={async () => {
              setBusy(true); setErr(null);
              const e = await onSubmit({
                kind: 'provider', providerKey: provider.key, shownVersion: a.version, shownTextSha256: a.textSha256,
                legalCompanyName: legalName.trim(), authorityConfirmed: confirmed === true, acceptedByName: name.trim(),
                timezone: timezone.trim(), idempotencyKey,
              });
              setBusy(false);
              if (e) setErr(e);
            }}
          >
            Accept agreement
          </button>
        </div>
      </div>
    </div>
  );
}
