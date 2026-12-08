/**
 * G N-3 / owner brief §3 (one page for account management): the Company Admin's control to RELEASE this company's claim
 * on a LinkedIn account that no user here is linked to any more (an abandoned or undone sign-in left the claim behind,
 * so no other company could ever connect that account).
 *
 * Reads GET /api/salesnav/members/unbound (Company Admin only, this company's owned members with NO binding, member ids
 * only) and releases one through POST /api/salesnav/members/release. Shown ONLY to a Company Admin (display only - both
 * routes re-check the role and the company; the release itself is the database's 090 function). Every outcome is said
 * as it is: released / still linked / not owned / unavailable / unknown ("couldn't be confirmed" - a lost answer is never
 * reported as done or as not done). A failed read is "couldn't load", never "nothing to release".
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';

type ListState = { state: 'loading' } | { state: 'ok'; members: string[]; truncated: boolean } | { state: 'error' };
export type ReleaseOutcome = 'working' | 'released' | 'still_bound' | 'not_owned' | 'unavailable' | 'refused' | 'unknown';

export const RELEASE_OUTCOME_TEXT: Record<Exclude<ReleaseOutcome, 'working' | 'refused'>, string> = {
  released: 'Released. Your company no longer holds this LinkedIn account; it can be connected again.',
  still_bound: 'Not released: a user in your company is still linked to this LinkedIn account. Unlink it first.',
  not_owned: 'Not released: your company does not hold this LinkedIn account (any more).',
  unavailable: 'Not released: releasing is unavailable right now. Nothing was changed. Try again later.',
  unknown: "The outcome couldn't be confirmed: the account may or may not have been released. Reload this page to check.",
};

/**
 * G round-2 N-1: the server answers truncated:true when it stopped before checking every account the company holds (200
 * found with rows left, or its page cap). Said as it is - never "none".
 */
export const TRUNCATED_TEXT = {
  some: (n: number) => `Showing the first ${n} of these accounts; there may be more. Release some, then reload this page to see the rest.`,
  // CT copy decision 12-08: a reload restarts from the first account, so it cannot reach past the server's 25-page
  // (5,000-row) cap - say exactly that; never promise a support process that does not exist
  none: 'Only the first 5,000 accounts were checked, and all of them are linked to a user. '
    + 'Accounts beyond the first 5,000 cannot be checked from this page yet.',
};

/** Map the POST's answer to an outcome. Only answers the route can give count; anything else is 'unknown'. */
export function releaseOutcomeOf(status: number, body: { owner?: unknown; error?: unknown } | null): { outcome: ReleaseOutcome; code?: string } {
  const owner = body?.owner;
  const error = typeof body?.error === 'string' ? body.error : null;
  if (status === 200 && owner === 'released') return { outcome: 'released' };
  if (status === 409 && error === 'MEMBER_STILL_BOUND') return { outcome: 'still_bound' };
  if (status === 404 && error === 'MEMBER_NOT_OWNED') return { outcome: 'not_owned' };
  if (status === 503 && error === 'RELEASE_UNAVAILABLE') return { outcome: 'unavailable' };
  // a refusal the server ANSWERED before doing anything (role, rate limit, bad id): nothing changed
  if ((status === 400 || status === 401 || status === 403 || status === 405 || status === 429) && error) return { outcome: 'refused', code: error };
  // 200 owner:'unknown', any other 5xx (apiFetch turns a network failure into a synthetic 503), an odd body: unknown
  return { outcome: 'unknown' };
}

export default function UnboundMembersPanel({ companyId, isCompanyAdmin }: { companyId: string; isCompanyAdmin: boolean }) {
  const [list, setList] = useState<ListState>({ state: 'loading' });
  const [outcomes, setOutcomes] = useState<Record<string, { outcome: ReleaseOutcome; code?: string }>>({});
  const inFlight = useRef<Set<string>>(new Set());

  const load = useCallback(async () => {
    setList({ state: 'loading' });
    try {
      const r = await apiFetch(`/api/salesnav/members/unbound?companyId=${encodeURIComponent(companyId)}`);
      const b = r.ok ? await r.json().catch(() => null) : null;
      if (!b || !Array.isArray(b.members) || !b.members.every((m: unknown) => typeof m === 'string')) { setList({ state: 'error' }); return; }
      setList({ state: 'ok', members: b.members as string[], truncated: b.truncated === true });
    } catch { setList({ state: 'error' }); }
  }, [companyId]);

  useEffect(() => { if (isCompanyAdmin) void load(); }, [isCompanyAdmin, load]);

  const release = async (memberId: string) => {
    if (inFlight.current.has(memberId)) return;                        // one request per member at a time
    inFlight.current.add(memberId);
    setOutcomes((o) => ({ ...o, [memberId]: { outcome: 'working' } }));
    let result: { outcome: ReleaseOutcome; code?: string };
    try {
      const r = await apiFetch(`/api/salesnav/members/release?companyId=${encodeURIComponent(companyId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ memberId }),
      });
      const b = await r.json().catch(() => null);
      result = releaseOutcomeOf(r.status, b);
    } catch {
      result = { outcome: 'unknown' };                                  // the request may have reached the server
    }
    inFlight.current.delete(memberId);
    setOutcomes((o) => ({ ...o, [memberId]: result }));
  };

  if (!isCompanyAdmin) return null;
  return (
    <div className="space-y-3 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm" data-testid="sn-unbound-members">
      <h3 className="text-sm font-semibold text-gray-900">LinkedIn accounts no one here is linked to</h3>
      <p className="text-xs text-gray-600">
        Your company still holds these LinkedIn accounts although no user here is linked to them. Releasing one lets it be
        connected again (here or by another company). Only a Company Admin can release; Omnivyra re-checks before releasing.
      </p>
      {list.state === 'loading' && <p className="text-xs text-gray-500" data-testid="sn-unbound-loading">Checking…</p>}
      {list.state === 'error' && (
        <p className="text-xs text-amber-700" role="alert" data-testid="sn-unbound-error">
          We couldn&apos;t load these accounts right now. Reload the page to try again.
        </p>
      )}
      {list.state === 'ok' && list.members.length === 0 && !list.truncated && (
        <p className="text-xs text-gray-600" data-testid="sn-unbound-none">There are no such accounts.</p>
      )}
      {list.state === 'ok' && list.members.length > 0 && (
        <ul className="space-y-2">
          {list.members.map((m) => {
            const o = outcomes[m];
            const working = o?.outcome === 'working';
            const done = o?.outcome === 'released';
            const text = !o || working ? null
              : o.outcome === 'refused' ? `Not released (${o.code ?? 'refused'}). Nothing was changed.`
                : RELEASE_OUTCOME_TEXT[o.outcome];
            return (
              <li key={m} className="flex flex-col gap-1 border-t border-gray-100 pt-2 first:border-t-0 first:pt-0" data-testid="sn-unbound-member" data-member-id={m}>
                <div className="flex items-center gap-3">
                  <code className="text-xs text-gray-800" data-testid="sn-unbound-member-id">{m}</code>
                  {!done && (
                    <button type="button" data-testid="sn-unbound-release" disabled={working} onClick={() => { void release(m); }}
                      className="rounded-lg border border-red-300 px-3 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
                      {working ? 'Releasing…' : 'Release'}
                    </button>
                  )}
                </div>
                {text && (
                  <p className={`text-xs ${o?.outcome === 'released' ? 'text-gray-700' : 'text-amber-700'}`} role={o?.outcome === 'released' ? 'status' : 'alert'}
                    data-testid="sn-unbound-outcome" data-outcome={o?.outcome}>{text}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {/* G round-2 N-1: a truncated answer is NEVER "none" - the server stopped before it could check every account */}
      {list.state === 'ok' && list.truncated && (
        <p className="text-xs text-amber-700" role="status" data-testid="sn-unbound-truncated">
          {list.members.length > 0 ? TRUNCATED_TEXT.some(list.members.length) : TRUNCATED_TEXT.none}
        </p>
      )}
    </div>
  );
}
