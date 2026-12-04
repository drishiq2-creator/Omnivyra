/**
 * Server-side extension session revocation (EXTENSION-SESSION-REVOCATION-DESIGN.md; owner priority 1, 2026-12-02).
 * Extension tokens stay STATELESS: revocation is a WATERMARK - "tokens issued before T are refused" - checked in
 * requireExtensionAuth after the signature and before the membership check. Two watermark sources:
 *   1. public.extension_session_revocations (migration 20270316000030): per company, optionally narrowed to one user
 *      and/or one product (NULL = all). Written by POST /api/extension-sessions/revoke (self, or a Company Admin for
 *      one user / the whole company) - forward-only (a newer revocation never moves the watermark back).
 *   2. public.users.session_revoked_after: the EXISTING web "sign out everywhere" / force-logout / password-change /
 *      recovery-login epoch (lifecycleGovernance.revokeAllAccessForUser). Honouring it here makes those revoke the
 *      user's extension sessions too, with no extra write.
 * A token issued at or after every applicable watermark is unaffected (re-pairing after a revocation works).
 * Before the migration is applied the table is absent (42P01 / PGRST205): only source 2 applies (never a lockout,
 * never a silent "not revoked" for a real read error). Any other read failure is 'unreadable' (fail closed upstream).
 */
import type { ExtensionProduct } from './extensionSessionService';

/** 'user_missing': the token's user row no longer exists (permanent - never 'retry later'). */
export type RevocationVerdict = 'active' | 'revoked' | 'user_missing' | 'unreadable';

export interface RevocationPorts {
  /** the newest revoked_before (ms) applicable to (org, user|ALL, product|ALL); null = none; 'absent' = table missing. */
  readonly strongestWatermark: (orgId: string, userId: string, product: ExtensionProduct | null) => Promise<number | null | 'absent' | 'unreadable'>;
  /** users.session_revoked_after (ms) for the user; null = never revoked; 'no_user' = the user row is gone. */
  readonly userRevokedAfter: (userId: string) => Promise<number | null | 'unreadable' | 'no_user'>;
}

export async function checkExtensionSessionRevocation(
  s: { orgId: string; userId: string; product?: ExtensionProduct | null; issuedAtMs: number }, ports: RevocationPorts,
): Promise<RevocationVerdict> {
  if (!Number.isFinite(s.issuedAtMs)) return 'unreadable';
  let w: number | null | 'absent' | 'unreadable';
  let u: number | null | 'unreadable' | 'no_user';
  try {
    [w, u] = await Promise.all([ports.strongestWatermark(s.orgId, s.userId, s.product ?? null), ports.userRevokedAfter(s.userId)]);
  } catch { return 'unreadable'; }
  if (w === 'unreadable' || u === 'unreadable') return 'unreadable';
  // G-8: a token whose user no longer exists is definitely dead (the middleware signs it out, not 503 forever); a
  // distinct verdict so redeem can refuse it permanently instead of "recently revoked, retry in 60 s"
  if (u === 'no_user') return 'user_missing';
  // strictly-before: a token issued in the same millisecond as the revocation is refused too (revocation wins ties)
  if (typeof w === 'number' && s.issuedAtMs <= w) return 'revoked';
  if (typeof u === 'number' && s.issuedAtMs <= u) return 'revoked';
  return 'active';
}

type QueryFn = (table: string) => any;
interface Res { data: unknown; error: unknown; status?: number }
const ok = (r: Res) => !r?.error && (r?.status === undefined || (r.status >= 200 && r.status < 300));
const missing = (r: Res) => { const c = (r?.error as { code?: unknown } | null)?.code; return c === '42P01' || c === 'PGRST205'; };
const ms = (v: unknown): number | null => {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? NaN : t;
};

export function supabaseRevocationPorts(from: QueryFn): RevocationPorts {
  return {
    async strongestWatermark(orgId, userId, product) {
      const r = (await from('extension_session_revocations').select('revoked_before, user_id, product')
        .eq('organization_id', orgId)) as Res;
      if (missing(r)) return 'absent';
      if (!ok(r) || !Array.isArray(r.data)) return 'unreadable';
      let best: number | null = null;
      for (const x of r.data as Array<{ revoked_before?: unknown; user_id?: unknown; product?: unknown }>) {
        const forUser = x.user_id === null || x.user_id === userId;
        // G-2: a product-specific revocation also covers a LEGACY product-less token (redeem still mints them for
        // older builds): such a token can act as either product, so it must not survive a revoke of one of them.
        const forProduct = x.product === null || product === null || x.product === product;
        if (!forUser || !forProduct) continue;
        const t = ms(x.revoked_before);
        if (t === null || Number.isNaN(t)) return 'unreadable';          // a malformed row is never "no revocation"
        if (best === null || t > best) best = t;
      }
      return best;
    },
    async userRevokedAfter(userId) {
      const r = (await from('users').select('session_revoked_after').eq('id', userId).limit(2)) as Res;
      if (!ok(r) || !Array.isArray(r.data) || r.data.length > 1) return 'unreadable';
      if (r.data.length === 0) return 'no_user';                         // the token names a user that no longer exists
      const t = ms((r.data[0] as { session_revoked_after?: unknown }).session_revoked_after);
      return t === null ? null : Number.isNaN(t) ? 'unreadable' : t;
    },
  };
}
