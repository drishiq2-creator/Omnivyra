/**
 * The ONE read of extension_sessions heartbeat rows (Agent D, 2026-11-29). Used by the Control Tower presence adapter
 * (salesNavEngineSelection.extensionSessionsPresence) and by the availability read (sessionAvailability.ts).
 *
 *   - tenant-scoped by the VERIFIED organizationId only; `last_seen >= since`; most recent first;
 *   - product as the heartbeat recorded it (from the SIGNED token - extensionHeartbeat.ts); before 20270315000030 the
 *     read falls back to the pre-column select and every row is product null (never Sales Navigator);
 *   - `expires_at` = the expiry of the signed token that last heartbeated (extensionHeartbeat.ts), as an ISO instant;
 *   - a read failure is 'unreadable', never an empty list; a page that hit the cap is reported `truncated` so a caller
 *     never reads "the member's session is not there" from a cut-off page.
 */
import { ownedDbTable } from '../../db/writeOwner';

export interface HeartbeatRow {
  readonly userId: string;
  readonly product: string | null;
  /** ISO (UTC) or null when unparseable. */
  readonly lastSeenAt: string | null;
  /** ISO (UTC) token expiry or null when unknown / unparseable. */
  readonly tokenExpiresAt: string | null;
}
export interface HeartbeatRowsPage { readonly rows: ReadonlyArray<HeartbeatRow>; readonly truncated: boolean }

export const HEARTBEAT_ROWS_CAP = 500;

/**
 * extension_sessions.last_seen / expires_at are `timestamp WITHOUT time zone` holding the UTC wall time the heartbeat
 * wrote (an ISO string with 'Z'; Postgres drops the offset). PostgREST returns them without a zone, which Date.parse
 * would read as LOCAL time - so a zoneless value is read as UTC. Anything unparseable -> null (never "fresh").
 */
export function heartbeatIso(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const v = raw.trim().replace(' ', 'T');
  const zoned = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(v) ? v : `${v}Z`;
  const t = Date.parse(zoned);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

const missingColumn = (e: unknown) => {
  const c = (e as { code?: unknown } | null)?.code;
  return c === 'PGRST204' || c === '42703';
};

export async function readHeartbeatRows(
  input: { organizationId: string; sinceIso: string; product?: 'salesnav' | 'linkedin_engagement' },
  table: (n: string) => any = ownedDbTable,
): Promise<HeartbeatRowsPage | 'unreadable'> {
  try {
    if (typeof input?.organizationId !== 'string' || !input.organizationId) return 'unreadable';
    const read = (cols: string, withProduct: boolean) => {
      let q = table('extension_sessions').select(cols).eq('org_id', input.organizationId).gte('last_seen', input.sinceIso);
      if (withProduct && input.product) q = q.eq('product', input.product);
      return q.order('last_seen', { ascending: false }).limit(HEARTBEAT_ROWS_CAP + 1);
    };
    let r = await read('user_id, last_seen, product, expires_at', true);
    if (r.error && missingColumn(r.error)) {
      // 20270315000030 not applied: no product exists, so a product-scoped read has nothing to return
      if (input.product) return { rows: [], truncated: false };
      r = await read('user_id, last_seen, expires_at', false);
    }
    if (r.error || !Array.isArray(r.data)) return 'unreadable';
    const data = r.data as Array<{ user_id?: unknown; last_seen?: unknown; product?: unknown; expires_at?: unknown }>;
    const rows = data.slice(0, HEARTBEAT_ROWS_CAP)
      .filter((x) => typeof x.user_id === 'string' && x.user_id)
      .map((x) => ({
        userId: x.user_id as string,
        product: typeof x.product === 'string' ? x.product : null,
        lastSeenAt: heartbeatIso(x.last_seen),
        tokenExpiresAt: heartbeatIso(x.expires_at),
      }));
    return { rows, truncated: data.length > HEARTBEAT_ROWS_CAP };
  } catch {
    return 'unreadable';
  }
}
