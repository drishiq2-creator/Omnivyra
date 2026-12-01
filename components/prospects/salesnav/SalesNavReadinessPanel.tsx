/**
 * Sales Navigator INTEGRATION READINESS (owner 2026-12-01).
 *
 * The owner's rule: Omnivyra's OWN extension infrastructure (installation, pairing, Omnivyra session, membership,
 * product identification, connectivity, revocation) is testable under the Sales Navigator legal stop; provider-page
 * account reading, extraction and messaging stay behind their legal gates. This panel shows each capability's real
 * state and never represents an unavailable capability as operational:
 *
 *   - extension rows come from the SALES NAVIGATOR package itself (a status request addressed to product 'salesnav';
 *     only that package answers) - read-only, nothing is redeemed or read from LinkedIn;
 *   - pairing redeems an Omnivyra session for product 'salesnav' (/api/extension/bootstrap + the extension's
 *     /redeem): Omnivyra authentication only. Linking a LinkedIn account (/bind) is NOT offered here and the server
 *     still refuses it under the legal stop;
 *   - capability rows come from GET /api/salesnav/setup `readiness` (backend/services/salesNav/readiness.ts). An
 *     engine is either "Not available" with its reasons, or "Checked when you submit a list" - never "Ready".
 */
import React, { useCallback, useEffect, useState } from 'react';
import { pairExtensionWithClaimCode, requestProductExtensionStatus, type ProductExtensionStatus } from '@/hooks/useExtensionBridge';
import type { SalesNavReadiness, SalesNavReadinessReason } from './salesNavClient';

type Tone = 'ready' | 'action' | 'unavailable' | 'unknown' | 'info';
const TONE_LABEL: Record<Tone, string> = {
  ready: 'Ready', action: 'Action needed', unavailable: 'Not available', unknown: "Couldn't check", info: 'Information',
};
const TONE_CLASS: Record<Tone, string> = {
  ready: 'bg-green-50 text-green-800 border-green-200',
  action: 'bg-amber-50 text-amber-800 border-amber-200',
  unavailable: 'bg-gray-100 text-gray-700 border-gray-200',
  unknown: 'bg-amber-50 text-amber-800 border-amber-200',
  info: 'bg-blue-50 text-blue-800 border-blue-200',
};

/** Fixed words for the server's closed reason set (readiness.ts). */
export const READINESS_REASON_TEXT: Record<SalesNavReadinessReason, string> = {
  legal_not_cleared: "Omnivyra has not completed its legal review of LinkedIn's terms for this use.",
  tenant_flag_off: 'Sales Navigator is not switched on for your company.',
  notice_not_accepted: 'The LinkedIn notice has not been accepted for your company.',
  gate_not_checked: "Omnivyra couldn't check whether this is enabled right now.",
  governance_off: "Omnivyra's integration-agreement controls are not switched on yet.",
  provider_agreement_draft: 'The Sales Navigator integration agreement is still a draft awaiting legal review.',
  provider_agreement_unavailable: 'No Sales Navigator integration agreement is available yet.',
  browser_login_disabled: "Signing LinkedIn in to Omnivyra's managed browser is switched off until secure session storage is enabled.",
};

/** The extension's own sign-out codes (extension popupSession.js), in the page's words. Unknown codes show nothing. */
const SIGNED_OUT_TEXT: Record<string, string> = {
  SIGNED_OUT: 'The extension was signed out from its own menu.',
  SESSION_REVOKED: 'The extension session was ended by Omnivyra.',
  SESSION_INVALID: 'The extension session could no longer be verified.',
  MEMBERSHIP_REMOVED: 'Access to this company was removed or is no longer active, so the extension stopped.',
  COMPANY_SUSPENDED: 'This company is suspended or no longer active, so the extension stopped.',
  ORG_MISMATCH: 'The extension session belonged to a different company.',
};
const MEMBERSHIP_STOP = new Set(['MEMBERSHIP_REMOVED', 'COMPANY_SUSPENDED']);
/** Notice wording that counsel has finalised (restrictionAck.ts status). Anything else - today 'placeholder' - is a draft. */
const NOTICE_FINAL = new Set(['final', 'approved']);

function Row({ id, title, tone, children }: { id: string; title: string; tone: Tone; children: React.ReactNode }) {
  return (
    <li className="flex flex-col gap-1 border-t border-gray-100 py-3 first:border-t-0 sm:flex-row sm:items-start sm:gap-4" data-testid={`readiness-${id}`} data-tone={tone}>
      <div className="w-56 shrink-0 text-sm font-medium text-gray-900">{title}</div>
      <div className="flex-1 space-y-1 text-sm text-gray-700">
        <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASS[tone]}`} data-testid={`readiness-${id}-status`}>{TONE_LABEL[tone]}</span>
        {children}
      </div>
    </li>
  );
}

function Reasons({ reasons }: { reasons: readonly SalesNavReadinessReason[] }) {
  return (
    <ul className="list-disc pl-5">
      {reasons.map((r) => <li key={r}>{READINESS_REASON_TEXT[r] ?? 'Not available right now.'}</li>)}
    </ul>
  );
}

export interface SalesNavReadinessPanelProps {
  companyId: string;
  readiness: SalesNavReadiness | undefined;
  /** setup.bound (null = could not be read). */
  bound: boolean | null;
  /** Tests only. */
  probe?: typeof requestProductExtensionStatus;
  pair?: typeof pairExtensionWithClaimCode;
}

export default function SalesNavReadinessPanel({ companyId, readiness, bound, probe = requestProductExtensionStatus, pair = pairExtensionWithClaimCode }: SalesNavReadinessPanelProps) {
  const [ext, setExt] = useState<ProductExtensionStatus | null>(null);   // null = checking
  const [pairing, setPairing] = useState(false);
  const [pairNote, setPairNote] = useState<{ ok: boolean; text: string } | null>(null);

  const check = useCallback(async () => {
    setExt(null);
    try { setExt(await probe('salesnav')); } catch { setExt({ detected: false }); }
  }, [probe]);
  useEffect(() => { void check(); }, [check]);

  async function signIn() {
    setPairNote(null); setPairing(true);
    try {
      const r = await pair(companyId, 'salesnav');
      setPairNote(r?.success
        ? { ok: true, text: 'The Sales Navigator extension is signed in to Omnivyra for this company. Nothing was read from LinkedIn.' }
        : { ok: false, text: "The Sales Navigator extension couldn't sign in. Please try again." });
    } catch {
      setPairNote({ ok: false, text: "We couldn't reach the Omnivyra Sales Navigator extension. Is it installed in this Chrome profile?" });
    } finally {
      setPairing(false);
      await check();
    }
  }

  const checking = ext === null;
  const detected = ext?.detected === true ? ext : null;
  const signedInHere = !!detected && detected.auth.isAuthenticated && detected.auth.orgId === companyId;
  const signedInElsewhere = !!detected && detected.auth.isAuthenticated && detected.auth.orgId !== companyId;
  const signedOutCode = detected?.signedOut?.code ?? null;
  const signedOutText = signedOutCode ? SIGNED_OUT_TEXT[signedOutCode] ?? null : null;
  const authorised = readiness?.providerAuthorisation.extension === true;

  const pairButton = (label: string) => (
    <button type="button" disabled={pairing} onClick={() => { void signIn(); }} data-testid="readiness-pair"
      className="mt-1 rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700 disabled:opacity-50">
      {pairing ? 'Signing in…' : label}
    </button>
  );

  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="salesnav-readiness">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Sales Navigator integration status</h2>
          <p className="mt-1 text-sm text-gray-600">
            What is ready, what is not, and why. Signing the extension in to Omnivyra does not read anything from LinkedIn.
          </p>
        </div>
        <button type="button" onClick={() => { void check(); }} disabled={checking} data-testid="readiness-check-again"
          className="shrink-0 rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 disabled:opacity-50">
          {checking ? 'Checking…' : 'Check again'}
        </button>
      </div>

      <ul className="mt-4">
        {/* 1. installation + product identification */}
        {checking ? (
          <Row id="extension" title="Sales Navigator extension" tone="unknown"><p>Checking this Chrome profile…</p></Row>
        ) : detected ? (
          <Row id="extension" title="Sales Navigator extension" tone="ready">
            <p>The Omnivyra Sales Navigator extension is installed in this Chrome profile{detected.version ? ` (version ${detected.version})` : ''} and answered as the Sales Navigator product.</p>
          </Row>
        ) : (
          <Row id="extension" title="Sales Navigator extension" tone="action">
            <p>The Omnivyra Sales Navigator extension was not detected in this Chrome profile.</p>
            <p>Install it in this Chrome profile, reload this page, then press Check again.</p>
          </Row>
        )}

        {/* 2. pairing + Omnivyra session */}
        {checking ? (
          <Row id="pairing" title="Signed in to Omnivyra" tone="unknown"><p>Checking…</p></Row>
        ) : !detected ? (
          <Row id="pairing" title="Signed in to Omnivyra" tone="unavailable"><p>Install the extension first.</p></Row>
        ) : signedInHere ? (
          <Row id="pairing" title="Signed in to Omnivyra" tone="ready"><p>The extension holds an Omnivyra session for this company.</p></Row>
        ) : (
          <Row id="pairing" title="Signed in to Omnivyra" tone="action">
            <p>{signedInElsewhere ? 'The extension is signed in for a different company.' : 'The extension is not signed in to Omnivyra.'}</p>
            {signedOutText && <p data-testid="readiness-signed-out">{signedOutText}</p>}
            {pairButton(signedInElsewhere ? 'Sign in the Sales Navigator extension for this company' : 'Sign in the Sales Navigator extension')}
          </Row>
        )}
        {pairNote && (
          <li className={`pb-2 text-sm ${pairNote.ok ? 'text-gray-700' : 'text-red-700'}`} role={pairNote.ok ? 'status' : 'alert'}>{pairNote.text}</li>
        )}

        {/* 3. tenant membership validation */}
        <Row id="membership" title="Company membership" tone={signedOutCode && MEMBERSHIP_STOP.has(signedOutCode) ? 'action' : signedInHere ? 'ready' : 'info'}>
          {signedOutCode && MEMBERSHIP_STOP.has(signedOutCode)
            ? <p>{SIGNED_OUT_TEXT[signedOutCode]} Ask a Company Admin to restore access, then sign in again.</p>
            : <p>Omnivyra checks that you belong to this company when the extension signs in, and again each time the extension re-validates its session.{signedInHere ? ' The current session passed that check.' : ''}</p>}
        </Row>

        {/* 4. connectivity / health */}
        <Row id="connectivity" title="Connection to Omnivyra" tone={signedInHere ? 'ready' : detected ? 'action' : 'unavailable'}>
          <p>{signedInHere
            ? 'The extension answered this page and holds a valid Omnivyra session.'
            : detected ? 'The extension answered this page but has no Omnivyra session for this company.'
              : 'No extension answered this page.'}</p>
          {!authorised && <p className="text-gray-500">While Sales Navigator is switched off, Omnivyra does not record the extension&apos;s background check-ins.</p>}
        </Row>

        {/* 5. session revocation */}
        <Row id="revocation" title="Ending the session" tone="info">
          <p>To end this extension&apos;s Omnivyra session, open the extension and choose Sign out. Removing a person from this company also ends their extension session the next time it checks in.</p>
          <p className="text-gray-500">Ending an extension session from this page is not available yet.</p>
        </Row>

        {/* 6. LinkedIn account connection */}
        {!readiness ? (
          <Row id="account" title="LinkedIn account connection" tone="unknown"><p>Couldn&apos;t check.</p></Row>
        ) : !authorised ? (
          <Row id="account" title="LinkedIn account connection" tone="unavailable">
            <p>Linking a LinkedIn account reads it from a LinkedIn page, so it stays off until Omnivyra completes its legal review. Nothing is read or linked.</p>
          </Row>
        ) : bound === true ? (
          <Row id="account" title="LinkedIn account connection" tone="ready"><p>A LinkedIn account is linked for you.</p></Row>
        ) : bound === null ? (
          <Row id="account" title="LinkedIn account connection" tone="unknown"><p>We couldn&apos;t check your LinkedIn connection right now.</p></Row>
        ) : (
          <Row id="account" title="LinkedIn account connection" tone="action"><p>Open LinkedIn in Chrome and use Link LinkedIn account in the extension.</p></Row>
        )}

        {/* 7. customer agreement */}
        {!readiness ? (
          <Row id="agreement" title="Customer agreement" tone="unknown"><p>Couldn&apos;t check.</p></Row>
        ) : (
          <Row id="agreement" title="Customer agreement" tone={!NOTICE_FINAL.has(readiness.customerAgreement.notice.wordingStatus) || readiness.customerAgreement.providerAgreement !== 'approved' ? 'unavailable' : readiness.customerAgreement.notice.accepted ? 'ready' : 'action'}>
            {!NOTICE_FINAL.has(readiness.customerAgreement.notice.wordingStatus)
              ? <p>The LinkedIn customer notice is a draft awaiting legal review, so it cannot be accepted yet.</p>
              : <p>{readiness.customerAgreement.notice.accepted === true ? 'Your company has accepted the LinkedIn notice.' : readiness.customerAgreement.notice.accepted === null ? "We couldn't check whether your company accepted the LinkedIn notice." : 'Your company has not accepted the LinkedIn notice yet.'}</p>}
            {readiness.customerAgreement.providerAgreement !== 'approved' && (
              <p>{READINESS_REASON_TEXT[readiness.customerAgreement.providerAgreement === 'draft' ? 'provider_agreement_draft' : 'provider_agreement_unavailable']}</p>
            )}
          </Row>
        )}

        {/* 8. provider authorisation */}
        {!readiness ? (
          <Row id="authorisation" title="Provider authorisation" tone="unknown"><p>Couldn&apos;t check.</p></Row>
        ) : authorised ? (
          <Row id="authorisation" title="Provider authorisation" tone="ready"><p>Omnivyra has cleared Sales Navigator use through the extension.</p></Row>
        ) : (
          <Row id="authorisation" title="Provider authorisation" tone="unavailable">
            <p>{READINESS_REASON_TEXT.legal_not_cleared} This is an Omnivyra decision, not a company setting.</p>
          </Row>
        )}

        {/* 9 + 10. execution engines: "unavailable" with reasons, or decided at submission - never "Ready" */}
        {([['chrome', 'Chrome extension execution'], ['playwright', "Omnivyra managed browser (Playwright)"]] as const).map(([k, title]) => {
          const e = readiness?.engines[k];
          if (!e) return <Row key={k} id={k} title={title} tone="unknown"><p>Couldn&apos;t check.</p></Row>;
          if (e.status === 'unavailable') return <Row key={k} id={k} title={title} tone="unavailable"><Reasons reasons={e.reasons} /></Row>;
          return <Row key={k} id={k} title={title} tone="info"><p>No blocker is known here. Omnivyra checks this engine when you submit a list.</p></Row>;
        })}
      </ul>
    </section>
  );
}
