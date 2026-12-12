/**
 * THE opaque account key for Company Admin surfaces (G review Q2 on the allocation route, extended to every Company Admin
 * Sales Navigator surface by CT walk ruling gap 4, 2026-12-12): THE LINKEDIN MEMBER ID NEVER LEAVES THE SERVER there.
 *
 *   accountKey = 'acct_' + sha256('salesnav-account:' + companyId + ':' + memberId)[0..24)
 *     - stable, per company (the same LinkedIn account has unrelated keys in two companies), not reversible to the id;
 *   label      = 'LinkedIn account ending <last 4 of the id>' (enough for an admin to tell accounts apart).
 *
 * A write takes the key and the server maps it back over THIS company's own accounts (memberForAccountKey); an unknown
 * key is "not owned", a raw member id is refused. The Super Admin seat-evidence surface (a trusted Omnivyra surface)
 * keeps ids.
 */
import { createHash } from 'crypto';
import { canonicalMemberId } from './contract';

export const ACCOUNT_KEY_RE = /^acct_[0-9a-f]{24}$/;

export function accountKeyFor(companyId: string, memberId: string): string {
  return `acct_${createHash('sha256').update(`salesnav-account:${companyId}:${memberId}`, 'utf8').digest('hex').slice(0, 24)}`;
}
export const accountLabelFor = (memberId: string): string => `LinkedIn account ending ${memberId.slice(-4)}`;
export const accountRefFor = (companyId: string, memberId: string): { accountKey: string; label: string } =>
  ({ accountKey: accountKeyFor(companyId, memberId), label: accountLabelFor(memberId) });

/** True when `v` has the account key's shape (it says nothing about ownership). */
export const isAccountKey = (v: unknown): v is string => typeof v === 'string' && ACCOUNT_KEY_RE.test(v);

/** The member id among THIS company's `memberIds` whose key is `key`; null when none (not owned / unknown key). */
export function memberForAccountKey(companyId: string, key: string, memberIds: Iterable<unknown>): string | null {
  if (!isAccountKey(key)) return null;
  for (const raw of memberIds) {
    const m = canonicalMemberId(raw);
    if (m && accountKeyFor(companyId, m) === key) return m;
  }
  return null;
}
