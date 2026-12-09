/**
 * D5 (owner 2026-12-03): end extension sessions on Omnivyra's servers from the Sales Navigator readiness panel.
 *
 * Uses the EXISTING POST /api/extension-sessions/revoke (no second mechanism) through extensionSessionRevokeClient:
 *   - everyone: "Sign out my extension sessions" (scope self);
 *   - Company Admins (the page passes canSeeRevokeAdminControls(userRole, user.userId) - the revoke route's role set
 *     minus the synthetic legacy super-admin role): one member (scope user, picked from the existing
 *     GET /api/company/users) or the whole company (scope company). Hiding them is a convenience only: the server
 *     re-checks the role and a 403 renders as a plain sentence;
 *   - one product choice for every action: Sales Navigator, LinkedIn Engagement, or both (product omitted);
 *   - every revoke goes through a confirmation that names the scope and the product;
 *   - a result is shown ONLY as the server classified it: success needs a 200 with revoked_before; a network failure
 *     or 5xx is "state unknown, try again"; a failed member-list read is an alert, never "nothing to revoke";
 *   - one request at a time (a ref guard - a second click before React re-renders sends nothing).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';
import {
  formatRevokedBefore, revokeExtensionSessions, type ExtensionProductChoice, type RevokeOutcome, type RevokeRequest, type RevokeScope,
} from './extensionSessionRevokeClient';

const PRODUCT_LABEL: Record<ExtensionProductChoice, string> = {
  salesnav: 'Sales Navigator',
  linkedin_engagement: 'LinkedIn Engagement',
  both: 'Sales Navigator and LinkedIn Engagement',
};
const PRODUCT_ORDER: ExtensionProductChoice[] = ['both', 'salesnav', 'linkedin_engagement'];
const PRODUCT_OPTION_LABEL: Record<ExtensionProductChoice, string> = {
  both: 'Both', salesnav: 'Sales Navigator', linkedin_engagement: 'LinkedIn Engagement',
};
export const REVOKE_EFFECT_TEXT = 'The extension signs out at its next server call (about a minute). Pairing again is blocked for 60 seconds.';

/**
 * G F-2: a product-specific revoke ALSO ends product-less (legacy / combined-build) sessions: their heartbeat rows expire
 * (migration 20270316000030, `s.product IS NULL OR s.product = p_product`), their tokens are refused (watermark
 * forProduct: `x.product === null || product === null || ...`), and a product-less redeem in the next 60 s is refused
 * (redeem checks the code as issued 60 s earlier against the same watermark). A product-less session can act as
 * either product, so the dialog names the OTHER product.
 */
export function legacySessionText(product: ExtensionProductChoice): string | null {
  if (product === 'both') return null;
  const other = product === 'salesnav' ? 'LinkedIn Engagement' : 'Sales Navigator';
  return `It also signs out any older extension session that was paired without a product (an older or combined Omnivyra extension), even one being used for ${other}, and blocks pairing it again for 60 seconds.`;
}

/**
 * G F-4: a revoke still in flight when the page switches company (the controls remount per company) must not lose its
 * result, and must never show it on the new company. A finished request whose controls are gone is published here;
 * the page renders it once, labelled with the company it was for (RevokeResultCarryOver).
 */
export interface CarriedRevokeResult { id: number; companyId: string; ok: boolean; unknown: boolean; text: string }
const carriedListeners = new Set<(c: CarriedRevokeResult) => void>();
let carriedSeq = 0;
function publishCarried(c: Omit<CarriedRevokeResult, 'id'>) {
  carriedSeq += 1;
  const item = { ...c, id: carriedSeq };
  carriedListeners.forEach((fn) => fn(item));
}

export function RevokeResultCarryOver({ companies }: { companies: ReadonlyArray<{ company_id: string; name: string }> }) {
  const [items, setItems] = useState<CarriedRevokeResult[]>([]);
  useEffect(() => {
    const fn = (c: CarriedRevokeResult) => setItems((prev) => [...prev, c]);
    carriedListeners.add(fn);
    return () => { carriedListeners.delete(fn); };
  }, []);
  if (items.length === 0) return null;
  return (
    <div className="space-y-2">
      {items.map((c) => {
        const name = companies.find((x) => x.company_id === c.companyId)?.name || 'the company you switched from';
        return (
          <div key={c.id} data-testid="revoke-carried" role={c.ok ? 'status' : 'alert'}
            className={`rounded-xl border p-3 text-sm ${c.ok ? 'border-gray-200 bg-white text-gray-700' : 'border-amber-200 bg-amber-50 text-amber-800'}`}>
            <p>Revocation for {name}: {c.text}</p>
            {/* G delta-1: the controls that could Try again belong to that company - say exactly how to retry */}
            {c.unknown && <p>To retry, select {name} again and repeat the revocation; it is safe to repeat.</p>}
            <button type="button" className="mt-1 underline" onClick={() => setItems((prev) => prev.filter((x) => x.id !== c.id))}>Dismiss</button>
          </div>
        );
      })}
    </div>
  );
}

function resultText(outcome: RevokeOutcome, request: Pending): string {
  return outcome.kind === 'revoked'
    ? `${successText(request)} Sessions issued before ${formatRevokedBefore(outcome.revokedBefore)} are refused at their next server call.`
    : outcome.message;
}

interface Member { userId: string; label: string }
type MembersState = { state: 'loading' } | { state: 'error' } | { state: 'ok'; members: Member[] };

interface Pending { scope: RevokeScope; product: ExtensionProductChoice; userId?: string; userLabel?: string }

function question(p: Pending, companyName?: string): string {
  const product = PRODUCT_LABEL[p.product];
  // G F-W3: name the company the revoke acts on when the page knows it (it may differ from the extension's company)
  const where = companyName ? `in ${companyName}` : 'in this company';
  if (p.scope === 'self') return `Sign out your own ${product} extension sessions ${where}?`;
  if (p.scope === 'user') return `Revoke ${p.userLabel}'s ${product} extension sessions ${where}?`;
  return `Revoke every ${product} extension session for everyone ${where}?`;
}

function successText(p: Pending): string {
  const product = PRODUCT_LABEL[p.product];
  if (p.scope === 'self') return `Done. Your ${product} extension sessions in this company were revoked.`;
  if (p.scope === 'user') return `Done. ${p.userLabel}'s ${product} extension sessions in this company were revoked.`;
  return `Done. All ${product} extension sessions in this company were revoked.`;
}

async function loadMembers(companyId: string): Promise<Member[] | null> {
  try {
    const res = await apiFetch(`/api/company/users?companyId=${encodeURIComponent(companyId)}`);
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { users?: unknown } | null;
    if (!body || !Array.isArray(body.users)) return null;                 // a malformed read is a failed read
    return (body.users as Array<Record<string, unknown>>)
      // G F-6: only ACTIVE members (invited / removed rows are not people whose sessions an admin manages here); a
      // missing or empty status is active, exactly as the server reports it (`row.status || 'active'`)
      .filter((u) => typeof u.user_id === 'string' && u.user_id && (u.status || 'active') === 'active')
      .map((u) => {
        const name = typeof u.name === 'string' && u.name ? u.name : '';
        const email = typeof u.email === 'string' && u.email ? u.email : '';
        const label = name && email ? `${name} (${email})` : name || email || String(u.user_id);
        return { userId: String(u.user_id), label };
      });
  } catch {
    return null;
  }
}

export interface ExtensionSessionRevokeControlsProps {
  companyId: string;
  /** canSeeRevokeAdminControls for the selected company (computed by the page). Display only: the server is the authority. */
  isCompanyAdmin: boolean;
  /** The product chosen when the controls open (default 'both'). The Engagement page opens on LinkedIn Engagement. */
  defaultProduct?: ExtensionProductChoice;
  /** The selected company's name, shown in the confirmation (G F-W3). Omitted: "this company". */
  companyName?: string;
  /**
   * Called once per revoke the SERVER CONFIRMED (outcome 'revoked'), with the company it was for - also when the
   * controls were unmounted meanwhile (company switch). Never called for a refused or unknown outcome.
   */
  onRevoked?: (r: { companyId: string; scope: RevokeScope; product: ExtensionProductChoice; userId?: string }) => void;
}

export default function ExtensionSessionRevokeControls({ companyId, isCompanyAdmin, defaultProduct = 'both', companyName, onRevoked }: ExtensionSessionRevokeControlsProps) {
  const [product, setProduct] = useState<ExtensionProductChoice>(defaultProduct);
  const [members, setMembers] = useState<MembersState>({ state: 'loading' });
  const [userId, setUserId] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);        // the confirmation dialog
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [result, setResult] = useState<{ outcome: RevokeOutcome; request: Pending } | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const readMembers = useCallback(async () => {
    setMembers({ state: 'loading' });
    const m = await loadMembers(companyId);
    setMembers(m ? { state: 'ok', members: m } : { state: 'error' });
  }, [companyId]);
  useEffect(() => { if (isCompanyAdmin) void readMembers(); }, [isCompanyAdmin, readMembers]);

  const chosen = members.state === 'ok' ? members.members.find((m) => m.userId === userId) ?? null : null;

  async function confirm() {
    if (!pending || inFlight.current) return;
    inFlight.current = true;
    const request = pending;
    setPending(null); setBusy(true); setResult(null);
    const req: RevokeRequest = { organizationId: companyId, scope: request.scope, product: request.product, userId: request.userId };
    let outcome: RevokeOutcome;
    try {
      outcome = await revokeExtensionSessions(req);
    } catch {
      outcome = { kind: 'unknown', status: null, code: null, message: "We couldn't reach Omnivyra, so the revocation state is unknown. Please try again." };
    }
    inFlight.current = false;
    if (outcome.kind === 'revoked') {
      try { onRevoked?.({ companyId, scope: request.scope, product: request.product, userId: request.userId }); } catch { /* never blocks the result */ }
    }
    if (!mounted.current) {
      // G F-4: the company changed while this was in flight - report it labelled with ITS company, never here
      publishCarried({ companyId, ok: outcome.kind === 'revoked', unknown: outcome.kind === 'unknown', text: resultText(outcome, request) });
      return;
    }
    setResult({ outcome, request });
    setBusy(false);
  }

  const btn = 'rounded-lg border px-3 py-1.5 text-sm disabled:opacity-50';

  return (
    <div className="mt-2 space-y-3" data-testid="revoke-controls">
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium text-gray-900">Which extension</legend>
        <div className="flex flex-wrap gap-3">
          {PRODUCT_ORDER.map((p) => (
            <label key={p} className="flex items-center gap-1 text-sm text-gray-700">
              <input type="radio" name={`revoke-product-${companyId}`} value={p} checked={product === p}
                onChange={() => setProduct(p)} data-testid={`revoke-product-${p}`} disabled={busy} />
              {PRODUCT_OPTION_LABEL[p]}
            </label>
          ))}
        </div>
      </fieldset>

      <div>
        <button type="button" disabled={busy} data-testid="revoke-self"
          onClick={() => setPending({ scope: 'self', product })}
          className={`${btn} border-purple-600 text-purple-700`}>
          Sign out my extension sessions
        </button>
      </div>

      {isCompanyAdmin && (
        <div className="space-y-2 rounded-lg border border-gray-200 p-3" data-testid="revoke-admin">
          <p className="text-sm font-medium text-gray-900">Company Admin</p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            {members.state === 'ok' ? (
              members.members.length === 0
                ? <p className="text-sm text-gray-600">This company has no active members to choose from.</p>
                : (
                  <select value={userId} onChange={(e) => setUserId(e.target.value)} disabled={busy}
                    data-testid="revoke-user-select" aria-label="Person"
                    className="rounded-lg border border-gray-300 px-2 py-1.5 text-sm text-gray-700">
                    <option value="">Choose a person…</option>
                    {members.members.map((m) => <option key={m.userId} value={m.userId}>{m.label}</option>)}
                  </select>
                )
            ) : members.state === 'loading' ? (
              <p className="text-sm text-gray-500">Loading this company&apos;s people…</p>
            ) : (
              <div className="text-sm text-red-700" role="alert" data-testid="revoke-members-error">
                We couldn&apos;t load this company&apos;s people, so no one can be chosen yet.{' '}
                <button type="button" onClick={() => { void readMembers(); }} className="underline">Retry</button>
              </div>
            )}
            <button type="button" disabled={busy || !chosen} data-testid="revoke-user"
              onClick={() => chosen && setPending({ scope: 'user', product, userId: chosen.userId, userLabel: chosen.label })}
              className={`${btn} border-gray-300 text-gray-700`}>
              Revoke a user&apos;s extension sessions
            </button>
          </div>
          <button type="button" disabled={busy} data-testid="revoke-company"
            onClick={() => setPending({ scope: 'company', product })}
            className={`${btn} border-red-300 text-red-700`}>
            Revoke all extension sessions in this company
          </button>
        </div>
      )}

      {busy && <p className="text-sm text-gray-500" data-testid="revoke-busy">Revoking…</p>}

      {result && (result.outcome.kind === 'revoked' ? (
        <div className="text-sm text-gray-700" role="status" data-testid="revoke-result">
          <p>{successText(result.request)}</p>
          <p>Sessions issued before{' '}
            <time dateTime={result.outcome.revokedBefore} title={result.outcome.revokedBefore} data-testid="revoke-result-time">
              {formatRevokedBefore(result.outcome.revokedBefore)}
            </time>{' '}are refused at their next server call.</p>
        </div>
      ) : (
        <div className="text-sm text-red-700" role="alert" data-testid="revoke-result">
          {result.outcome.message}
          {result.outcome.kind === 'unknown' && (
            <>
              {' '}
              <button type="button" disabled={busy} data-testid="revoke-retry" className="underline"
                onClick={() => setPending(result.request)}>Try again</button>
            </>
          )}
        </div>
      ))}

      {pending && (
        <div role="dialog" aria-modal="true" aria-labelledby="revoke-dialog-title" data-testid="revoke-dialog"
          className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-gray-800">
          <p id="revoke-dialog-title" className="font-medium">{question(pending, companyName)}</p>
          <p className="mt-1">{REVOKE_EFFECT_TEXT}</p>
          {legacySessionText(pending.product) && <p className="mt-1" data-testid="revoke-dialog-legacy">{legacySessionText(pending.product)}</p>}
          <div className="mt-2 flex gap-2">
            <button type="button" data-testid="revoke-confirm" onClick={() => { void confirm(); }}
              className={`${btn} border-red-600 bg-red-600 text-white`}>Confirm</button>
            <button type="button" onClick={() => setPending(null)} className={`${btn} border-gray-300 text-gray-700`}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}
