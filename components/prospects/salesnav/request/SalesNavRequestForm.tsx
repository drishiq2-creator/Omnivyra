/**
 * Sales Navigator saved-list REQUEST form (round 32, owner brief section 6 C1/C2; Agent B).
 *
 * The customer gives a Sales Navigator link and nothing else that steers execution: the Runtime Control Tower picks the
 * engine (the methods are SHOWN as information, never offered as a choice). Submit goes through the existing canonical
 * endpoint (POST /api/salesnav/extractions via salesNavClient.submitSalesNavExtraction) - this form adds no queue, run
 * or engine field.
 *
 * Submit opens ONLY when the server's request readiness says canSubmit (setup.eligibility) AND the link parses with THE
 * contract allowlist (parseSalesNavUrl - the same function the server validates with; the owner's
 * /sales/lists/people/<id>?sortCriteria=...&sortOrder=... shape is a lead list). Every closed gate is listed with why,
 * what is next and who acts. Absent eligibility (an older server or a failed read) keeps submit CLOSED. The server
 * re-checks every gate; this form is never the gate.
 *
 * Confirmation is a second step (Extract -> review -> "Confirm extraction"), so nothing is submitted by one click, and
 * the review says plainly that an accepted request is not an import.
 */
import React, { useMemo, useState } from 'react';
import { parseSubmittedSalesNavUrl, type SalesNavUrlKind } from '@/backend/services/salesNav/contract';
import type { SalesNavEligibility } from '../salesNavClient';
import { allowanceRefusalText, blockerText, OWNER_LABEL, STATE_TEXT, unmetPrerequisites, type RequestReadinessStateCode } from './requestReadinessText';

export const URL_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  not_a_url: 'Paste the full link, starting with https://',
  not_https: 'The link must start with https://',
  not_linkedin: 'That link is not on linkedin.com.',
  not_sales_navigator: 'That is a LinkedIn link, but not a Sales Navigator one (Sales Navigator links contain /sales/).',
  unsupported_kind: 'Only Sales Navigator people searches, saved searches and lead lists can be requested. Account lists and other pages are not supported.',
  unsupported_parameter: 'Lead list links may carry only sortCriteria and sortOrder; search links only query and savedSearchId. Copy the link again from Sales Navigator, or remove the extra part.',
});

export const KIND_TEXT: Readonly<Record<SalesNavUrlKind, string>> = Object.freeze({
  lead_list: 'Sales Navigator saved lead list',
  saved_search: 'Sales Navigator saved search',
  people_search: 'Sales Navigator people search',
});

/** Client-side check with THE contract allowlist (the server repeats it). */
export function validateListUrl(raw: string): { ok: true; kind: SalesNavUrlKind } | { ok: false; error: string } | null {
  if (!raw.trim()) return null;
  const p = parseSubmittedSalesNavUrl(raw.trim());
  if ('refused' in p && p.refused === 'unsupported_parameter') {
    return { ok: false, error: `That link has a part Omnivyra does not accept: ${(p.parameters ?? []).join(', ')}. ${URL_ERROR_TEXT.unsupported_parameter}` };
  }
  // `in`, not `p.ok`: tsconfig is "strict": false, so a boolean discriminant does not narrow the union
  if ('refused' in p) return { ok: false, error: URL_ERROR_TEXT[p.refused] ?? URL_ERROR_TEXT.not_a_url };
  return { ok: true, kind: p.kind };
}

const UNCHECKED = "We couldn't check whether your account can submit a list right now.";

export default function SalesNavRequestForm({ eligibility, starting, onSubmit, onCheckAgain, checking, hardStops = [], readinessShownAbove = false }: {
  eligibility: SalesNavEligibility | undefined;
  starting: boolean;
  onSubmit: (url: string) => void;
  onCheckAgain: () => void;
  checking: boolean;
  /**
   * Integration 2026-12-04: page-level stops that keep submit DISABLED whatever the server's readiness says (the legal
   * stop; an incomplete onboarding checklist). Each is shown in the unmet list. The server still refuses on its own.
   */
  hardStops?: readonly string[];
  /**
   * Owner 2026-12-06: the operational page's Readiness section above already names every open prerequisite (with who
   * acts and the next action). Then this form does not list the blockers again (no box, no per-blocker bullets); its
   * unmet list keeps the hard stops (which point to Readiness) and the link. A readiness that could not be read keeps
   * the "couldn't check" box - there is nothing above to point to.
   */
  readinessShownAbove?: boolean;
}) {
  const [url, setUrl] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const parsed = useMemo(() => validateListUrl(url), [url]);
  // G I-1: only a WELL-FORMED readiness counts; anything else is "couldn't check" (closed), never a crash or open
  const raw = eligibility?.readiness as Partial<NonNullable<SalesNavEligibility['readiness']>> | null | undefined;
  const readiness = raw && Array.isArray(raw.blockers) && typeof raw.canSubmit === 'boolean' && Array.isArray(raw.states)
    && raw.account && typeof raw.account.eligible === 'boolean' ? (raw as SalesNavEligibility['readiness']) : undefined;
  const blockers = readiness ? readiness.blockers : [];
  const stopped = hardStops.length > 0;
  const gatesOpen = !stopped && !!readiness && readiness.canSubmit === true && blockers.length === 0;
  const urlOk = !!parsed && parsed.ok === true;
  const allowance = eligibility?.allowance ?? null;
  const refusal = allowance && typeof allowance.refusal === 'string' && allowance.refusal ? allowanceRefusalText(allowance.refusal) : null;
  const compact = readinessShownAbove && !!readiness;
  // G F1: a READ FAILURE of the account (identity / membership / subscription unreadable) is "temporarily
  // unavailable", never rendered as the absence "no eligible account" (backend accountRefusal: *_unreadable).
  const accountUnreadable = eligibility?.signals?.providerIdentity === 'unreadable'
    || /_unreadable$/.test(String(readiness?.account?.refusal ?? ''));
  const unmet = gatesOpen && urlOk ? [] : unmetPrerequisites({ hardStops, readable: !!readiness, blockers: compact ? [] : blockers, urlOk });
  const disabledReason = unmet.length ? `Submit is unavailable until: ${unmet.length} prerequisite${unmet.length > 1 ? 's are' : ' is'} met.` : '';

  const engineStates = (readiness?.states ?? []).filter((s) => s.startsWith('chrome_') || s.startsWith('managed_browser_')) as RequestReadinessStateCode[];

  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm space-y-4" data-testid="request-form">
      <h2 className="text-base font-semibold text-gray-900">Request a Sales Navigator list</h2>

      <div className="space-y-1">
        <label className="block text-sm font-medium text-gray-800" htmlFor="salesnav-url">Sales Navigator list or search link</label>
        <input id="salesnav-url" type="url" value={url} onChange={(e) => { setUrl(e.target.value); setReviewing(false); }}
          placeholder="https://www.linkedin.com/sales/lists/people/…" aria-describedby="salesnav-url-help"
          className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
        <p id="salesnav-url-help" className={`text-sm ${parsed && !parsed.ok ? 'text-red-700' : 'text-gray-600'}`} data-testid="url-check" role={parsed && !parsed.ok ? 'alert' : undefined}>
          {!parsed ? 'Paste the link of a saved lead list, a saved search or a people search from Sales Navigator.'
            : 'error' in parsed ? parsed.error : `Recognised: ${KIND_TEXT[parsed.kind]}.`}
        </p>
      </div>

      <dl className="grid grid-cols-1 gap-2 text-sm text-gray-700 sm:grid-cols-2" data-testid="request-facts">
        <div>
          <dt className="text-gray-500">Sales Navigator account</dt>
          <dd data-testid="request-account">
            {!readiness ? "Couldn't check"
              : readiness.account.eligible ? 'Your connected account (eligible)'
                : `Not eligible: ${blockerText(readiness.account.refusal ?? '').why}`}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500">Today&apos;s allowance</dt>
          <dd data-testid="request-allowance">
            {refusal ? (
              <span data-allowance="refused">
                0 today: {refusal.why} <span className="block text-gray-600">Next: {refusal.next} (Who acts: {OWNER_LABEL[refusal.owner]})</span>
              </span>
            ) : allowance ? (
              <span data-allowance="granted">
                {`${allowance.remaining} of ${allowance.dailyLimit} leads left for this account`}
                {typeof allowance.companyCap === 'number' && typeof allowance.companyRemaining === 'number'
                  ? ` (company: ${allowance.companyRemaining} of ${allowance.companyCap} left)` : ''}
              </span>
            ) : readiness && !accountUnreadable && (eligibility?.signals?.providerIdentity !== 'bound' || !readiness.account.eligible)
              ? <span data-allowance="no_account">0 today: no eligible Sales Navigator account is connected for you. The allowance is set per eligible connected account.</span>
              : <span data-allowance="unreadable">Temporarily unavailable: Omnivyra could not read it right now (never assumed). Press &quot;Check again&quot;.</span>}
          </dd>
        </div>
        <div>
          <dt className="text-gray-500">How many leads</dt>
          <dd data-testid="request-quantity">
            The whole list, up to your remaining allowance each day. Choosing a smaller number is not available yet.
          </dd>
        </div>
        <div>
          <dt className="text-gray-500">How it can be read</dt>
          <dd>
            <ul data-testid="request-methods">
              {engineStates.length ? engineStates.map((s) => <li key={s} data-state={s}>{STATE_TEXT[s]}</li>) : <li>Couldn&apos;t check</li>}
            </ul>
            <p className="text-xs text-gray-500">Omnivyra chooses how your list is read when you submit it.</p>
          </dd>
        </div>
      </dl>

      {(!readiness || (blockers.length > 0 && !compact)) && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3" data-testid="submit-blockers">
          <p className="text-sm font-semibold text-amber-900">Before you can submit</p>
          {!readiness ? <p className="text-sm text-amber-900">{UNCHECKED}</p> : (
            <ul className="mt-1 space-y-2 text-sm text-amber-900">
              {blockers.map((code) => {
                const t = blockerText(code);
                return (
                  <li key={code} data-blocker={code}>
                    <span>{t.why}</span>{' '}
                    <span className="block text-amber-800">Next: {t.next}</span>
                    <span className="block text-xs text-amber-700">Who acts: {OWNER_LABEL[t.owner]}</span>
                  </li>
                );
              })}
            </ul>
          )}
          <button type="button" disabled={checking} onClick={onCheckAgain}
            className="mt-2 rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700 disabled:opacity-50">
            {checking ? 'Checking…' : 'Check again'}
          </button>
        </div>
      )}

      {!reviewing ? (
        <div className="space-y-1">
          <button type="button" disabled={!gatesOpen || !urlOk || starting} onClick={() => { if (gatesOpen && urlOk) setReviewing(true); }}
            aria-describedby={disabledReason ? 'salesnav-submit-why' : undefined} data-testid="request-submit"
            className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
            Extract
          </button>
          {disabledReason && (
            <div id="salesnav-submit-why" className="text-sm text-gray-700">
              <p data-testid="submit-disabled-reason">{disabledReason}</p>
              <ul className="mt-1 list-disc pl-5" data-testid="submit-unmet">
                {unmet.map((u) => <li key={u}>{u}</li>)}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-gray-200 bg-gray-50 p-3 space-y-2" data-testid="request-review">
          <p className="text-sm text-gray-800">
            You are asking Omnivyra to read this {parsed && parsed.ok ? KIND_TEXT[parsed.kind].toLowerCase() : 'list'}
            {allowance ? `, up to ${allowance.remaining} leads today` : ''}. Submitting starts a request; it does not mean any lead was imported.
            The progress and the result are shown below.
          </p>
          <div className="flex gap-2">
            <button type="button" disabled={starting || !gatesOpen || !urlOk} onClick={() => { if (gatesOpen && urlOk) onSubmit(url.trim()); setReviewing(false); }}
              className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
              {starting ? 'Submitting…' : 'Confirm extraction'}
            </button>
            <button type="button" onClick={() => setReviewing(false)} className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700">Back</button>
          </div>
        </div>
      )}
    </section>
  );
}
