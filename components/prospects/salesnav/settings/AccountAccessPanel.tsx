/**
 * SN B3: the Company Admin's ACCOUNT ACCESS controls on the Sales Navigator settings page (one page for account
 * management, owner brief 2026-12-08).
 *
 *   Invitations - invite a member of the company to connect THEIR Sales Navigator account through the Chrome extension
 *     (only the Company Admin initiates; the invited member then signs in with the extension, which redeems it), and
 *     revoke an open invitation. GET/POST /api/salesnav/admin/invitations, POST .../invitations/revoke.
 *   Usage grants - let a member use an account the company holds; the account's OWNER must consent before it is usable
 *     (consent is the owner's own action, not here). Revoke one grant. GET/POST /api/salesnav/admin/grants, POST
 *     .../grants/revoke. "Usable" is the server's answer from the database rule, never worked out here.
 *
 * Shown ONLY to a Company Admin (display only - every route re-checks the role and the company; the writes are the
 * database's 080 functions). Every outcome is said as it is; a LOST answer is "couldn't be confirmed - reload to check",
 * never done and never not done. A failed read is "couldn't load", never "none". The managed-browser (server sign-in)
 * invitation is not offered here.
 * Walk gap 4 (CT 2026-12-12): an account is its opaque key + a last-4 label - the member id never reaches this panel; a
 * grant is created by key and revoked by its grant id.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/apiFetch';

type AccountRef = { accountKey: string; label: string };
type Invitation = { id: string; invitee_user_id: string; transport: string; expires_at: string; state: 'open' | 'expired' | 'redeemed' | 'revoked'; redeemed_account: AccountRef | null };
type Grant = { id: string; accountKey: string | null; label: string; grantee_user_id: string; state: 'consented' | 'pending_consent' | 'revoked'; usable: boolean | null };
const isAccountRef = (a: unknown): a is AccountRef => !!a && typeof a === 'object'
  && typeof (a as AccountRef).accountKey === 'string' && typeof (a as AccountRef).label === 'string';
type User = { userId: string; name: string };
type Load<T> = { s: 'loading' } | { s: 'ok'; v: T } | { s: 'error' };

export type WriteOutcome = { kind: 'done'; text: string } | { kind: 'refused'; text: string } | { kind: 'unknown'; text: string };

export const UNKNOWN_TEXT = "The outcome couldn't be confirmed: it may or may not have been saved. Reload this page to check.";

const REFUSAL_TEXT: Record<string, string> = {
  INVITATION_EXISTS: 'This member already has an open invitation. Revoke it first to send a new one.',
  INVITEE_NOT_MEMBER: 'This person is not an active member of your company.',
  GRANT_EXISTS: 'This member already has access to this account. Revoke that access first to grant it again.',
  GRANTEE_NOT_MEMBER: 'This person is not an active member of your company.',
  MEMBER_NOT_OWNED: 'Your company does not hold this LinkedIn account (any more).',
  ACCOUNT_KEY_REQUIRED: 'That account could not be identified. Reload the page and choose it again.',
  GRANT_NOT_FOUND: 'That access is not on record for your company (any more). Reload the page to see the current list.',
  COMPANY_ADMIN_REQUIRED: 'Only a Company Admin can do this.',
  RATE_LIMITED: 'Too many changes in a short time. Wait a minute and try again.',
  EXPIRY_INVALID: 'The invitation lifetime is outside the range Omnivyra allows.',
  // SN P2-B3 (CT decision E): adding an account needs the company's accepted Sales Navigator agreement
  AGREEMENT_REQUIRED: 'Accept the current Sales Navigator agreement for your company first (Sales Navigator setup), then invite.',
  AGREEMENT_UNAVAILABLE: 'The Sales Navigator agreement is not available to accept yet, so no account can be added.',
};
/** SN P2-B3: a 503 with a named cause (said plainly; still "nothing was changed"). */
const UNAVAILABLE_TEXT: Record<string, string> = {
  AGREEMENT_UNREADABLE: 'The Sales Navigator agreement could not be checked right now.',
};

/** Map a write's answer to what the admin is told. Only answers the routes give count; anything else is unknown. */
export function writeOutcomeOf(status: number, body: Record<string, unknown> | null, doneText: string): WriteOutcome {
  const error = typeof body?.error === 'string' ? body.error : null;
  if (status === 200 && (body?.outcome === 'unknown' || body?.revoked === 'unknown')) return { kind: 'unknown', text: UNKNOWN_TEXT };
  if (status === 200 && (body?.outcome === 'created' || (typeof body?.revoked === 'number' && body.revoked > 0))) return { kind: 'done', text: doneText };
  if (status === 200 && body?.revoked === 0) return { kind: 'refused', text: 'Nothing to revoke: it was already revoked, used or expired.' };
  if (status >= 400 && status < 500 && error) return { kind: 'refused', text: `${REFUSAL_TEXT[error] ?? `Not saved (${error}).`} Nothing was changed.` };
  if (status === 503 && error && UNAVAILABLE_TEXT[error]) return { kind: 'refused', text: `${UNAVAILABLE_TEXT[error]} Nothing was changed. Try again later.` };
  if (status === 503 && error && error !== 'UNEXPECTED_ANSWER') return { kind: 'refused', text: 'Unavailable right now. Nothing was changed. Try again later.' };
  return { kind: 'unknown', text: UNKNOWN_TEXT };
}

/** walk gap 8: the server's invitation lifetime in words (whole days as days, otherwise hours). */
export function lifetimeText(hours: number): string {
  if (hours % 24 === 0) { const d = hours / 24; return `${d} day${d === 1 ? '' : 's'}`; }
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}
const positiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

export const INVITATION_STATE_TEXT: Record<Invitation['state'], string> = {
  open: 'Waiting for them to sign in with the extension', expired: 'Expired', redeemed: 'Connected', revoked: 'Revoked',
};
export function grantStateText(g: Pick<Grant, 'state' | 'usable'>): string {
  if (g.state === 'revoked') return 'Revoked';
  if (g.state === 'pending_consent') return "Waiting for the account owner's consent";
  if (g.usable === true) return 'Can use this account';
  if (g.usable === false) return "Not usable: the account owner is no longer connected to it";
  return "Couldn't check whether this access is usable right now";
}

async function getJson(url: string): Promise<Record<string, unknown> | null> {
  try {
    const r = await apiFetch(url);
    return r.ok ? ((await r.json().catch(() => null)) as Record<string, unknown> | null) : null;
  } catch { return null; }
}

async function post(url: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> | null } | null> {
  try {
    const r = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => null)) as Record<string, unknown> | null };
  } catch { return null; }                                               // the request may have reached the server
}

export default function AccountAccessPanel({ companyId, isCompanyAdmin }: { companyId: string; isCompanyAdmin: boolean }) {
  const q = `?companyId=${encodeURIComponent(companyId)}`;
  const [invites, setInvites] = useState<Load<Invitation[]>>({ s: 'loading' });
  const [limits, setLimits] = useState<{ defaultHours: number; maxHours: number } | null>(null);
  const [grants, setGrants] = useState<Load<{ grants: Grant[]; accounts: AccountRef[] }>>({ s: 'loading' });
  const [users, setUsers] = useState<Load<User[]>>({ s: 'loading' });
  const [outcome, setOutcome] = useState<WriteOutcome | null>(null);
  const [inviteUser, setInviteUser] = useState('');
  const [grantUser, setGrantUser] = useState('');
  const [grantAccount, setGrantAccount] = useState('');
  const busy = useRef(false);
  const [working, setWorking] = useState(false);

  const load = useCallback(async () => {
    setInvites({ s: 'loading' }); setGrants({ s: 'loading' }); setUsers({ s: 'loading' });
    const [i, g, u] = await Promise.all([
      getJson(`/api/salesnav/admin/invitations${q}`), getJson(`/api/salesnav/admin/grants${q}`), getJson(`/api/company/users${q}`),
    ]);
    setInvites(i && Array.isArray(i.invitations) ? { s: 'ok', v: i.invitations as Invitation[] } : { s: 'error' });
    const l = (i?.limits ?? null) as { defaultHours?: unknown; maxHours?: unknown } | null;
    setLimits(l && positiveInt(l.defaultHours) && positiveInt(l.maxHours) ? { defaultHours: l.defaultHours, maxHours: l.maxHours } : null);
    setGrants(g && Array.isArray(g.grants) && Array.isArray(g.accounts)
      ? { s: 'ok', v: { grants: g.grants as Grant[], accounts: (g.accounts as unknown[]).filter(isAccountRef) } }
      : { s: 'error' });
    setUsers(u && Array.isArray(u.users)
      ? { s: 'ok', v: (u.users as Array<Record<string, unknown>>)
        .filter((x) => typeof x.user_id === 'string' && x.user_id && (x.status || 'active') === 'active')
        .map((x) => ({ userId: String(x.user_id), name: (typeof x.name === 'string' && x.name) || (typeof x.email === 'string' && x.email) || 'A company member' })) }
      : { s: 'error' });
  }, [q]);

  useEffect(() => { if (isCompanyAdmin) void load(); }, [isCompanyAdmin, load]);

  const run = async (url: string, body: unknown, doneText: string) => {
    if (busy.current) return;                                            // one write at a time
    busy.current = true; setWorking(true); setOutcome(null);
    const r = await post(url, body);
    const o = r ? writeOutcomeOf(r.status, r.body, doneText) : { kind: 'unknown' as const, text: UNKNOWN_TEXT };
    busy.current = false; setWorking(false); setOutcome(o);
    if (o.kind === 'done') void load();
  };

  if (!isCompanyAdmin) return null;
  const nameOf = (id: string) => (users.s === 'ok' ? users.v.find((u) => u.userId === id)?.name : undefined) ?? 'A company member';
  const couldNotLoad = (t: string) => <p className="text-xs text-amber-700" role="alert" data-testid={t}>We couldn&apos;t load this right now. Reload the page to try again.</p>;

  return (
    <div className="space-y-4 rounded-2xl border border-gray-200 bg-white p-5 shadow-sm" data-testid="sn-account-access">
      <h3 className="text-sm font-semibold text-gray-900">Who can connect and use Sales Navigator accounts</h3>
      {outcome && (
        <p className={`text-xs ${outcome.kind === 'done' ? 'text-gray-700' : 'text-amber-700'}`} role={outcome.kind === 'done' ? 'status' : 'alert'}
          data-testid="sn-access-outcome" data-kind={outcome.kind}>{outcome.text}</p>
      )}

      <section className="space-y-2" data-testid="sn-access-invitations">
        <h4 className="text-xs font-semibold text-gray-800">Invite a member to connect their account</h4>
        <p className="text-xs text-gray-600">
          Only a Company Admin can start adding a Sales Navigator account. The member you invite then signs in to LinkedIn in
          Chrome with the Omnivyra extension, which connects their account to your company.
          {limits && <span data-testid="sn-access-invitation-lifetime"> Invitations last {lifetimeText(limits.defaultHours)}.</span>}
        </p>
        {users.s === 'error' && couldNotLoad('sn-access-users-error')}
        {users.s === 'ok' && (
          <div className="flex items-center gap-2">
            <select aria-label="Member to invite" data-testid="sn-access-invite-user" value={inviteUser} onChange={(e) => setInviteUser(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1 text-xs">
              <option value="">Choose a member…</option>
              {users.v.map((u) => <option key={u.userId} value={u.userId}>{u.name}</option>)}
            </select>
            <button type="button" data-testid="sn-access-invite" disabled={working || !inviteUser}
              onClick={() => { void run(`/api/salesnav/admin/invitations${q}`, { inviteeUserId: inviteUser, transport: 'extension' }, 'Invitation sent.'); }}
              className="rounded-lg border border-gray-300 px-3 py-1 text-xs font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50">Invite</button>
          </div>
        )}
        {invites.s === 'loading' && <p className="text-xs text-gray-500">Checking…</p>}
        {invites.s === 'error' && couldNotLoad('sn-access-invitations-error')}
        {invites.s === 'ok' && invites.v.length === 0 && <p className="text-xs text-gray-600" data-testid="sn-access-invitations-none">No invitations yet.</p>}
        {invites.s === 'ok' && invites.v.length > 0 && (
          <ul className="space-y-1">
            {invites.v.map((i) => (
              <li key={i.id} className="flex items-center gap-3 text-xs" data-testid="sn-access-invitation" data-state={i.state}>
                <span className="text-gray-800">{nameOf(i.invitee_user_id)}</span>
                <span className="text-gray-600">{INVITATION_STATE_TEXT[i.state] ?? i.state}</span>
                {/* G F2: an EXPIRED invitation still holds the slot (one open per member); revoking frees it */}
                {(i.state === 'open' || i.state === 'expired') && (
                  <button type="button" data-testid="sn-access-invitation-revoke" disabled={working}
                    onClick={() => { void run(`/api/salesnav/admin/invitations/revoke${q}`, { invitationId: i.id }, 'Invitation revoked.'); }}
                    className="rounded-lg border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50">Revoke</button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2" data-testid="sn-access-grants">
        <h4 className="text-xs font-semibold text-gray-800">Let a member use an account your company holds</h4>
        <p className="text-xs text-gray-600">
          The member can use the account only after its owner (the person connected to it) consents, and only while the owner
          stays connected. Revoking takes effect at once and cannot be undone; grant again if needed.
        </p>
        {grants.s === 'loading' && <p className="text-xs text-gray-500">Checking…</p>}
        {grants.s === 'error' && couldNotLoad('sn-access-grants-error')}
        {grants.s === 'ok' && users.s === 'ok' && (
          <div className="flex flex-wrap items-center gap-2">
            <select aria-label="Account" data-testid="sn-access-grant-account" value={grantAccount} onChange={(e) => setGrantAccount(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1 text-xs">
              <option value="">Choose an account…</option>
              {grants.v.accounts.map((a) => <option key={a.accountKey} value={a.accountKey}>{a.label}</option>)}
            </select>
            <select aria-label="Member" data-testid="sn-access-grant-user" value={grantUser} onChange={(e) => setGrantUser(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1 text-xs">
              <option value="">Choose a member…</option>
              {users.v.map((u) => <option key={u.userId} value={u.userId}>{u.name}</option>)}
            </select>
            <button type="button" data-testid="sn-access-grant" disabled={working || !grantUser || !grantAccount}
              onClick={() => { void run(`/api/salesnav/admin/grants${q}`, { accountKey: grantAccount, granteeUserId: grantUser }, "Access granted. It becomes usable when the account's owner consents."); }}
              className="rounded-lg border border-gray-300 px-3 py-1 text-xs font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50">Grant</button>
          </div>
        )}
        {grants.s === 'ok' && grants.v.grants.length === 0 && <p className="text-xs text-gray-600" data-testid="sn-access-grants-none">No access granted yet.</p>}
        {grants.s === 'ok' && grants.v.grants.length > 0 && (
          <ul className="space-y-1">
            {grants.v.grants.map((g) => (
              <li key={g.id} className="flex flex-wrap items-center gap-3 text-xs" data-testid="sn-access-grant-row" data-state={g.state}>
                <span className="text-gray-800">{g.label}</span>
                <span className="text-gray-800">{nameOf(g.grantee_user_id)}</span>
                <span className="text-gray-600" data-testid="sn-access-grant-state">{grantStateText(g)}</span>
                {g.state !== 'revoked' && (
                  <button type="button" data-testid="sn-access-grant-revoke" disabled={working}
                    onClick={() => { void run(`/api/salesnav/admin/grants/revoke${q}`, { grantId: g.id }, 'Access revoked.'); }}
                    className="rounded-lg border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50">Revoke</button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
