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
import React, { useEffect, useState } from 'react';
import {
  PAIR_CONFIRM_DELAYS_MS, PAIR_UNCONFIRMED, isSignOutSince, pairExtensionWithClaimCode, pairProductExtension, requestProductExtensionStatus,
  type ProductExtensionStatus,
} from '@/hooks/useExtensionBridge';
import type { SalesNavReadiness, SalesNavReadinessReason } from './salesNavClient';
import ExtensionSessionRevokeControls from './ExtensionSessionRevokeControls';
import type { ExtensionProductChoice } from './extensionSessionRevokeClient';
import { type SalesNavExtensionAuth, useSalesNavExtensionAuth } from './useSalesNavExtensionAuth';
import { cooldownDeadlineMs, cooldownSecondsLeft, cooldownText, pairingRefusalText } from '@/hooks/extensionPairingRefusal';
import { sameOmnivyraUser } from './onboarding/onboardingSteps';

/**
 * 'reported': what the EXTENSION says about itself (its cached state) - Omnivyra has not re-checked it for this page.
 * 'checking' (2026-12-07 1A): the extension answered "still restoring my session" (pending) - neutral, never an action.
 */
type Tone = 'ready' | 'reported' | 'action' | 'unavailable' | 'unknown' | 'info' | 'checking';
const TONE_LABEL: Record<Tone, string> = {
  ready: 'Ready', reported: 'Reported by extension', action: 'Action needed', unavailable: 'Not available', unknown: "Couldn't check", info: 'Information',
  checking: 'Checking',
};
const TONE_CLASS: Record<Tone, string> = {
  checking: 'bg-gray-50 text-gray-600 border-gray-200',
  ready: 'bg-green-50 text-green-800 border-green-200',
  reported: 'bg-green-50 text-green-800 border-green-200',
  action: 'bg-amber-50 text-amber-800 border-amber-200',
  unavailable: 'bg-gray-100 text-gray-700 border-gray-200',
  unknown: 'bg-amber-50 text-amber-800 border-amber-200',
  info: 'bg-blue-50 text-blue-800 border-blue-200',
};

/** Fixed words for the server's closed reason set (readiness.ts). */
export const READINESS_REASON_TEXT: Record<SalesNavReadinessReason, string> = {
  legal_not_cleared: "Omnivyra has not completed its legal review of LinkedIn's terms for this use.",
  tenant_flag_off: 'Sales Navigator is not switched on for your company.',
  notice_not_accepted: 'Your company has not accepted the Sales Navigator agreement.',
  notice_not_final: "The Sales Navigator agreement is still awaiting Omnivyra's legal approval, so it cannot be relied on yet.",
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
  /** canSeeRevokeAdminControls (from the page): shows the Company Admin revoke controls (display only; the server re-checks the role). */
  isCompanyAdmin?: boolean;
  /** CT gap E-2: the signed-in Omnivyra user's id; a session of ANOTHER user of this company is not "signed in here". */
  currentUserId?: string | null;
  /** Tests only. */
  probe?: typeof requestProductExtensionStatus;
  /** Defaults to pairProductExtension (2026-12-07 1C: a wait that runs out resolves PAIR_UNCONFIRMED, never throws). */
  pair?: typeof pairExtensionWithClaimCode;
  /** Tests only: the re-read schedule (UAT-01) - defaults to the bridge's bounded schedule. */
  retryDelaysMs?: readonly number[];
  /** Tests only: the re-read schedule after a sign-in (1B/1C) - defaults to PAIR_CONFIRM_DELAYS_MS. */
  pairConfirmDelaysMs?: readonly number[];
  /**
   * UAT-16: the page's ONE extension-auth state (useSalesNavExtensionAuth), shared with the onboarding checklist. A
   * sign-in here and a server-confirmed revoke re-read it in the background, so the checklist follows at once.
   * Absent: the panel keeps its own private state (unchanged behaviour).
   */
  extensionAuth?: SalesNavExtensionAuth;
  /**
   * 'full' (default): every readiness row. 'extension' (the integration settings page, UAT-15): only the extension's
   * own rows - installation, sign-in, membership, connection, ending the session - because the page shows agreement,
   * account and provider/engine readiness in their own sections.
   */
  variant?: 'full' | 'extension';
  /** Passed to the revoke controls (#504): the selected company's name, and the product they open on. */
  companyName?: string;
  revokeDefaultProduct?: ExtensionProductChoice;
  /**
   * Follow-up 2026-12-06 (UAT-17): called after a SUCCESSFUL sign-in, so the page re-reads GET /api/salesnav/setup (the
   * operational page did this before its pairing button moved here). Never called for a refusal or a lost reply.
   */
  onPaired?: () => Promise<void> | void;
}

const SIGNED_IN_NOTE = { ok: true, text: 'The Sales Navigator extension is signed in to Omnivyra for this company. Nothing was read from LinkedIn.' } as const;
const COULD_NOT_SIGN_IN = "The Sales Navigator extension couldn't sign in. Please try again.";
const COULD_NOT_REACH = "We couldn't reach the Omnivyra Sales Navigator extension. Is it installed in this Chrome profile?";
const CHECKING_NOTE = { ok: true, text: 'Checking whether the Sales Navigator extension finished signing in…' } as const;
const REDEEM_TIMEOUT_NOTE = 'The Sales Navigator extension took too long to sign in. Nothing was changed. Sign in again.';
/** G 5: while the pairing wait runs, the checking note appears after this long (not only a disabled button). */
const EARLY_CHECKING_NOTE_MS = 5000;
/**
 * G 4: an unconfirmed outcome (no reply, ACCEPT_UNVERIFIED, or a success the extension has not reported yet). The
 * extension finishes / verifies it by itself (RC8.4 revalidate alarm, every minute) - wait first; the button stays.
 * Never "please try again" for an unconfirmed outcome.
 */
const UNCONFIRMED_NOTE = { ok: true, text: "The Sales Navigator extension hasn't confirmed the sign-in yet. It checks the sign-in automatically. Wait a minute, then press Check again. Sign in again only if it still isn't signed in." } as const;
/** A sign-out the extension recorded AFTER this sign-in started (its reason is shown in the row). */
const SIGNED_OUT_AFTER_NOTE = "The Sales Navigator extension was signed out after this sign-in started (the reason is shown above). Sign in again to continue.";

/** CT gap E-2 / G F-3: signed in for THIS company, and not as a DIFFERENT Omnivyra user ('unknown' is not different). */
function signedInHereOf(s: ProductExtensionStatus | null, companyId: string, currentUserId: string | null): boolean {
  return !!s && s.detected === true && s.readable === true && s.auth.isAuthenticated && s.auth.orgId === companyId
    && sameOmnivyraUser(s.auth.userId, currentUserId) !== 'different';
}

export default function SalesNavReadinessPanel({
  companyId, readiness, bound, isCompanyAdmin = false, currentUserId = null, probe = requestProductExtensionStatus, pair = pairProductExtension,
  retryDelaysMs, pairConfirmDelaysMs = PAIR_CONFIRM_DELAYS_MS, extensionAuth, variant = 'full', companyName, revokeDefaultProduct, onPaired,
}: SalesNavReadinessPanelProps) {
  // UAT-16: the shared state when the page gives one; else a private one (idle when shared - no second probe)
  const ownAuth = useSalesNavExtensionAuth({ probe, retryDelaysMs, autoCheck: !extensionAuth });
  const auth = extensionAuth ?? ownAuth;
  const ext = auth.status;   // null = checking
  const [pairing, setPairing] = useState(false);
  // UAT-04: a revocation refusal carries the server's cooldown deadline (cooldownUntil); its text counts down to it
  const [pairNote, setPairNote] = useState<{ ok: boolean; text: string; cooldownUntil?: number | null } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // UAT-01: a request posted before the extension's page bridge is listening is lost (the bridge loads at
  // document_idle), and a woken worker can answer before it restored its session - so a check re-reads on a bounded
  // schedule instead of needing a hard refresh (useSalesNavExtensionAuth). Only the newest check may update the page.
  const check = () => auth.refresh();

  // UAT-04: the warning ends when the server's deadline passes, or at once when the extension reports a session for
  // this company (a successful re-pair here or elsewhere). Check again cannot keep an expired warning alive.
  const cooldownUntil = pairNote && !pairNote.ok ? pairNote.cooldownUntil ?? null : null;
  useEffect(() => {
    if (!cooldownUntil) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= cooldownUntil) setPairNote((n) => (n && n.cooldownUntil === cooldownUntil ? null : n));
    }, 1000);
    return () => window.clearInterval(id);
  }, [cooldownUntil]);
  // ONE expression decides "signed in here" for the effect below and for the rows (G F-3)
  const pairedHere = signedInHereOf(ext, companyId, currentUserId);
  useEffect(() => {
    // a waiting note ("hasn't confirmed yet" / "checking") ends too once the session is reported (e.g. Check again)
    if (pairedHere) setPairNote((n) => (n && (!n.ok || n === UNCONFIRMED_NOTE || n === CHECKING_NOTE) ? null : n));
  }, [pairedHere]);

  async function signIn() {
    setPairNote(null); setPairing(true);
    // G BLOCKING 1: the extension keeps its last sign-out reason until a session is verified, so a reason is news for
    // THIS sign-in only when dated after it started (same machine clock as the extension's Date.now()).
    const startedAt = Date.now();
    auth.watchPairing?.(startedAt);
    // G 5: the pairing wait can run 45 s - say what is happening after a few seconds
    const early = window.setTimeout(() => setPairNote((n) => n ?? CHECKING_NOTE), EARLY_CHECKING_NOTE_MS);
    let r: Awaited<ReturnType<typeof pair>> | undefined;
    let threw = false;
    try { r = await pair(companyId, 'salesnav'); } catch { threw = true; }
    window.clearTimeout(early);
    const paired = !threw && r?.success === true;
    // 1C: the extension did not answer the claim code in time - it may still be finishing the redeem. Not an error and
    // not a success: the extension's own status decides below.
    // Extension RC8.4: ACCEPT_UNVERIFIED (or any pending:true reply) = the token was kept and is verified in the
    // background, with no re-pair - the same as PAIR_UNCONFIRMED: read the status, never redeem a second code.
    const unconfirmed = !threw && !paired
      && (r?.code === PAIR_UNCONFIRMED || r?.code === 'ACCEPT_UNVERIFIED' || r?.pending === true);
    const now = Date.now();
    setNowMs(now);
    if (paired) setPairNote(SIGNED_IN_NOTE);
    else if (unconfirmed) setPairNote(CHECKING_NOTE);
    else if (!threw) {
      // RC8.4 REDEEM_TIMEOUT: retryable, nothing destroyed - a fresh sign-in is offered (never retried automatically).
      // D5 item 3: a refusal after a revocation is said in its own words; no code keeps the existing message
      setPairNote({
        ok: false,
        text: r?.code === 'REDEEM_TIMEOUT' ? REDEEM_TIMEOUT_NOTE : pairingRefusalText(r) ?? COULD_NOT_SIGN_IN,
        cooldownUntil: cooldownDeadlineMs(r, now),
      });
    }

    if (paired || unconfirmed) {
      // 1B/1C: confirm by READING the extension, re-read on PAIR_CONFIRM_DELAYS_MS until it reports this company's
      // session. A "not signed in, no reason" read inside that window (the worker answers at once while a pairing is in
      // flight) is not final. Fail-closed: only the extension's own isAuthenticated for this company shows signed in.
      // UAT-17: the page's /setup after a success (bound / readiness may have moved), alongside the confirming read;
      // never for a refusal. An UNCONFIRMED pairing re-reads /setup only once the extension reports the session.
      const [out] = await Promise.all([
        auth.refresh({
          background: true, delays: pairConfirmDelaysMs,
          // a reason ends the window only when dated after this sign-in started (a stale or undated one does not)
          settled: (s) => signedInHereOf(s, companyId, currentUserId) || isSignOutSince(s, startedAt),
        }),
        paired && onPaired ? Promise.resolve(onPaired()) : Promise.resolve(),
      ]);
      setPairing(false);
      const confirmed = !!out && signedInHereOf(out.status, companyId, currentUserId);
      // G 3: the note follows what the extension reported in the window - for a success:true reply as well
      setPairNote(confirmed ? SIGNED_IN_NOTE
        : out && isSignOutSince(out.status, startedAt) ? { ok: false, text: SIGNED_OUT_AFTER_NOTE }
          : unconfirmed && out && !out.answered ? { ok: false, text: COULD_NOT_REACH }
            : UNCONFIRMED_NOTE);
      if (unconfirmed && confirmed && onPaired) await Promise.resolve(onPaired());
      return;
    }

    setPairing(false);
    auth.watchPairing?.(null);   // refused or failed: nothing is being signed in, today's rule applies again
    // UAT-16: re-read the (shared) state at once, in the background - the rows never flip back to "Checking"
    const out = await auth.refresh({ background: true });
    // 1C: "couldn't reach" only when the extension ALSO did not answer the status read (a claim-code failure with an
    // answering extension is a failed sign-in, not a missing extension)
    if (threw) setPairNote({ ok: false, text: out && out.answered ? COULD_NOT_SIGN_IN : COULD_NOT_REACH });
  }

  // UAT-16: a revoke the SERVER confirmed for THIS company re-reads the state at once (a refused / unknown outcome
  // never reaches onRevoked; a revoke for another company - finished after a switch - is not this page's)
  const onRevoked = (r: { companyId: string }) => { if (r.companyId === companyId) void auth.refresh({ background: true }); };
  const full = variant === 'full';

  const checking = ext === null;
  const answered = ext?.detected === true ? ext : null;
  // I-2: an extension that answered but could not report its state is "couldn't check" - never "not signed in".
  const detected = answered && answered.readable === true ? answered : null;
  // 1A: "still restoring its session" is a neutral Checking, never "couldn't report" and never "not signed in"
  const restoring = !!answered && answered.readable === false && answered.pending === true;
  const unreadable = !!answered && answered.readable === false && !restoring;
  // CT gap E-2: this company but ANOTHER Omnivyra user (a user switch in this browser) is not "signed in here"
  const signedInAsOtherUser = !!detected && detected.auth.isAuthenticated && detected.auth.orgId === companyId
    && sameOmnivyraUser(detected.auth.userId, currentUserId) === 'different';
  const signedInHere = signedInHereOf(detected, companyId, currentUserId);
  const signedInElsewhere = !!detected && detected.auth.isAuthenticated && detected.auth.orgId !== companyId;
  const signedOutCode = detected?.signedOut?.code ?? null;
  const signedOutText = signedOutCode ? SIGNED_OUT_TEXT[signedOutCode] ?? null : null;
  const authorised = readiness?.providerAuthorisation?.extension === true;
  // M-5: a partial readiness object (older / newer server) is treated as not read, never as a crash
  const agreement = readiness?.customerAgreement;
  const acceptance = agreement?.acceptance;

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
          <h2 className="text-base font-semibold text-gray-900">{full ? 'Sales Navigator integration status' : 'Browser extension'}</h2>
          <p className="mt-1 text-sm text-gray-600">
            {full ? 'What is ready, what is not, and why. ' : 'Sign the Omnivyra Sales Navigator extension in to Omnivyra, check it, or end its sessions. '}
            Signing the extension in to Omnivyra does not read anything from LinkedIn.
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
        ) : answered ? (
          <Row id="extension" title="Sales Navigator extension" tone="ready">
            <p>The Omnivyra Sales Navigator extension is installed in this Chrome profile{detected?.version ? ` (version ${detected.version})` : ''} and answered as the Sales Navigator product.</p>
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
        ) : restoring ? (
          <Row id="pairing" title="Signed in to Omnivyra" tone="checking">
            {/* G review of 3204fcaed (a): after a sign-in here that ended unconfirmed, no "a few seconds" promise -
                wording only, no automatic re-read at the watch deadline */}
            <p>{pairNote && !pairing
              ? 'Still checking the sign-in. Press Check again in a minute.'
              : 'The extension is still restoring its Omnivyra session. This usually takes a few seconds.'}</p>
            {/* G 4 / (b): after a sign-in here the button stays, labelled for when to use it (the note says to wait first) */}
            {pairNote && !pairing && pairButton('Sign in again (only if still not signed in after a minute)')}
          </Row>
        ) : unreadable ? (
          <Row id="pairing" title="Signed in to Omnivyra" tone="unknown"><p>The extension answered but couldn&apos;t report whether it is signed in. Reload this tab, then press Check again.</p></Row>
        ) : !detected ? (
          <Row id="pairing" title="Signed in to Omnivyra" tone="unavailable"><p>Install the extension first.</p></Row>
        ) : signedInHere ? (
          <Row id="pairing" title="Signed in to Omnivyra" tone="reported"><p>The extension reports an Omnivyra session for this company.</p></Row>
        ) : (
          <Row id="pairing" title="Signed in to Omnivyra" tone="action">
            <p>{signedInElsewhere ? 'The extension is signed in for a different company.'
              : signedInAsOtherUser ? 'The extension is signed in for this company as a different Omnivyra user.'
                : 'The extension is not signed in to Omnivyra.'}</p>
            {signedOutText && <p data-testid="readiness-signed-out">{signedOutText}</p>}
            {pairButton(signedInElsewhere ? 'Sign in the Sales Navigator extension for this company'
              : signedInAsOtherUser ? 'Sign in the Sales Navigator extension as you' : 'Sign in the Sales Navigator extension')}
          </Row>
        )}
        {pairNote && (
          <li className={`pb-2 text-sm ${pairNote.ok ? 'text-gray-700' : 'text-red-700'}`} role={pairNote.ok ? 'status' : 'alert'} data-testid="readiness-pair-note">
            {pairNote.cooldownUntil ? cooldownText(cooldownSecondsLeft(pairNote.cooldownUntil, nowMs)) : pairNote.text}
          </li>
        )}

        {/* 3. tenant membership validation */}
        <Row id="membership" title="Company membership" tone={signedOutCode && MEMBERSHIP_STOP.has(signedOutCode) ? 'action' : signedInHere ? 'reported' : 'info'}>
          {signedOutCode && MEMBERSHIP_STOP.has(signedOutCode)
            ? <p>{SIGNED_OUT_TEXT[signedOutCode]} Ask a Company Admin to restore access, then sign in again.</p>
            : <p>Omnivyra checks that you belong to this company when the extension signs in, and again each time the extension re-validates its session.{signedInHere ? ' The extension reports a session that passed that check when it signed in.' : ''}</p>}
        </Row>

        {/* 4. connectivity / health */}
        <Row id="connectivity" title="Connection to Omnivyra" tone={restoring ? 'checking' : unreadable ? 'unknown' : signedInHere ? 'reported' : detected ? 'action' : 'unavailable'}>
          <p>{restoring
            ? 'The extension answered this page and is still restoring its Omnivyra session.'
            : unreadable
            ? "The extension answered this page but couldn't report its connection."
            : signedInHere
              ? 'The extension answered this page and reports an Omnivyra session for this company. Omnivyra re-checks that session and your membership on every call the extension makes; this page does not re-check it.'
              : detected ? 'The extension answered this page but has no Omnivyra session for this company.'
                : 'No extension answered this page.'}</p>
          {!authorised && <p className="text-gray-500">While Sales Navigator is switched off, Omnivyra does not record the extension&apos;s background check-ins.</p>}
        </Row>

        {/* 5. session revocation */}
        <Row id="revocation" title="Ending the session" tone="info">
          <p>There are two ways to end a session. Sign out in the extension&apos;s own menu ends it in this browser only: the extension deletes its session, signing key and linked LinkedIn account, but Omnivyra&apos;s servers are not told, so that session would stay valid there until it expires (12 hours).</p>
          <p>Sign out my extension sessions (below) ends them on Omnivyra&apos;s servers: every call they make is refused, each extension signs out at its next server call (about a minute), and pairing again is blocked for 60 seconds.</p>
          <p>Removing a person from this company stops their extension at its next call, because Omnivyra re-checks membership on every call.</p>
          {/* D5: server-side revocation through POST /api/extension-sessions/revoke */}
          <ExtensionSessionRevokeControls companyId={companyId} isCompanyAdmin={isCompanyAdmin} onRevoked={onRevoked}
            {...(companyName ? { companyName } : {})} {...(revokeDefaultProduct ? { defaultProduct: revokeDefaultProduct } : {})} />
        </Row>

        {full && (<>

        {/* 6. LinkedIn account connection */}
        {!readiness ? (
          <Row id="account" title="LinkedIn account connection" tone="unknown"><p>Couldn&apos;t check.</p></Row>
        ) : !authorised ? (
          <Row id="account" title="LinkedIn account connection" tone="unavailable">
            <p>Linking a LinkedIn account reads it from a LinkedIn page, so it stays off until Omnivyra completes its legal review. Nothing is read or linked.</p>
            {bound === true && <p data-testid="readiness-account-earlier">A LinkedIn account linked earlier is on record but is not used while this is switched off.</p>}
          </Row>
        ) : bound === true ? (
          <Row id="account" title="LinkedIn account connection" tone="ready"><p>A LinkedIn account is linked for you.</p></Row>
        ) : bound === null ? (
          <Row id="account" title="LinkedIn account connection" tone="unknown"><p>We couldn&apos;t check your LinkedIn connection right now.</p></Row>
        ) : (
          <Row id="account" title="LinkedIn account connection" tone="action"><p>Open LinkedIn in Chrome and use Link LinkedIn account in the extension.</p></Row>
        )}

        {/* 7. customer agreement */}
        {/* P2 (CT D1 + G C2): the SN agreement acceptance as the gate decided it - the retired notice is not shown */}
        {!agreement || !acceptance ? (
          <Row id="agreement" title="Customer agreement" tone="unknown"><p>Couldn&apos;t check.</p></Row>
        ) : (
          <Row id="agreement" title="Customer agreement" tone={agreement.providerAgreement !== 'approved' ? 'unavailable'
            : acceptance === 'accepted' ? 'ready' : acceptance === 'not_accepted' ? 'action' : acceptance === 'unreadable' ? 'unknown' : 'unavailable'}>
            {/* G N-a: 'unavailable' is Omnivyra's (a decided refusal); 'not_evaluated' = an earlier step closed first */}
            <p>{acceptance === 'accepted' ? 'Your company has accepted the Sales Navigator agreement.'
              : acceptance === 'not_accepted' ? 'Your company has not accepted the Sales Navigator agreement at its current version. A Company Admin accepts it in Customer agreement.'
                : acceptance === 'unreadable' ? "We couldn't check whether your company accepted the Sales Navigator agreement. Please try again."
                  : acceptance === 'unavailable' ? 'The Sales Navigator agreement is not available for your company yet. Omnivyra resolves this; no action is needed from you.'
                    : 'Checked once the earlier steps are in place.'}</p>
            {agreement.providerAgreement !== 'approved' && (
              <p>{READINESS_REASON_TEXT[agreement.providerAgreement === 'draft' ? 'provider_agreement_draft' : 'provider_agreement_unavailable']}</p>
            )}
          </Row>
        )}

        {/* 8. provider authorisation */}
        {!readiness?.providerAuthorisation ? (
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
          const e = readiness?.engines?.[k];
          if (!e || !Array.isArray(e.reasons)) return <Row key={k} id={k} title={title} tone="unknown"><p>Couldn&apos;t check.</p></Row>;
          if (e.status === 'unavailable') return <Row key={k} id={k} title={title} tone="unavailable"><Reasons reasons={e.reasons} /></Row>;
          return <Row key={k} id={k} title={title} tone="info"><p>No blocker is known here. Omnivyra checks this engine when you submit a list.</p></Row>;
        })}
        </>)}
      </ul>
    </section>
  );
}
