/**
 * In-memory stand-in for ownedDbTable / ownedDbRpc used by the TPIG Workstream F tests. It implements ONLY the query
 * shapes the TPIG modules use (select/eq/in/is/gt/order/limit/range, insert().select(), update().select()) and the
 * (order: EVERY .order call is a sort key, applied in call order like PostgREST's `order=a,b`; gt: a keyset cursor,
 * compared as strings - the TPIG keyset columns are uuids, so string order is the database's order)
 * tpig_record_acceptance RPC (consent row + document row, admin re-check, idempotency). Every answer is a real
 * PostgREST-like { data, error, status } so the "a null error is not an answer" guards are exercised.
 */
import { randomUUID } from 'crypto';

export type Row = Record<string, unknown>;

const APPEND_ONLY = new Set(['consent_records', 'integration_agreement_documents']);
const CONSENT_MUTABLE = new Set(['revoked_at', 'revoked_by']);
const DOCUMENT_RENDER_FIELDS = new Set(['storage_bucket', 'storage_path', 'document_sha256', 'rendered_at']);

export class FakeTpigDb {
  tables: Record<string, Row[]> = {
    user_company_roles: [], consent_records: [], integration_agreement_documents: [], integration_agreement_requests: [],
  };
  /** When set, every read of this table answers an error (unreadable). */
  failTable: string | null = null;
  calls: Array<{ table: string; op: string; filters: Array<[string, string, unknown]> }> = [];

  table(name: string) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const db = this;
    const filters: Array<[string, string, unknown]> = [];
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Row | null = null;
    const orders: Array<{ col: string; asc: boolean }> = [];   // G2-5: every key kept, in call order
    let limit = Infinity;
    let offset = 0;   // .range(from, to) (PostgREST offset paging): rows from..to inclusive, after the order
    const match = (r: Row) => filters.every(([kind, col, v]) =>
      kind === 'eq' ? r[col] === v : kind === 'in' ? (v as unknown[]).includes(r[col]) : kind === 'is' ? (r[col] ?? null) === v
        : kind === 'gt' ? (r[col] != null && String(r[col]) > String(v)) : true);
    const run = () => {
      db.calls.push({ table: name, op, filters: [...filters] });
      if (db.failTable === name) return { data: null, error: { message: 'boom' }, status: 500 };
      const t = (db.tables[name] ??= []);
      if (op === 'insert') {
        const row = { id: randomUUID(), status: 'pending', requested_at: new Date().toISOString(), resolved_by: null, resolved_at: null, consent_record_id: null, ...payload };
        t.push(row);
        return { data: [row], error: null, status: 201 };
      }
      // Round 32 F6: the real append-only triggers (consent_records: only revoked_at/revoked_by may change, once;
      // integration_agreement_documents: only the one-way render reference; DELETE always raises). A refused statement
      // changes NOTHING (the trigger aborts the whole statement).
      if (op === 'delete') {
        if (APPEND_ONLY.has(name)) return { data: null, error: { code: 'P0001', message: `${name} is append-only` }, status: 400 };
        const keep = t.filter((r) => !match(r));
        const gone = t.length - keep.length;
        db.tables[name] = keep;
        return { data: Array.from({ length: gone }, () => ({})), error: null, status: 200 };
      }
      if (op === 'update') {
        const hit = t.filter(match);
        const keys = Object.keys(payload ?? {});
        if (name === 'consent_records'
          && (keys.some((k) => !CONSENT_MUTABLE.has(k)) || hit.some((r) => r.revoked_at != null))) {
          return { data: null, error: { code: 'P0001', message: 'consent_records is append-only' }, status: 400 };
        }
        if (name === 'integration_agreement_documents'
          && (keys.some((k) => !DOCUMENT_RENDER_FIELDS.has(k)) || hit.some((r) => r.storage_path != null))) {
          return { data: null, error: { code: 'P0001', message: 'integration_agreement_documents is append-only' }, status: 400 };
        }
        for (const r of hit) Object.assign(r, payload);
        return { data: hit.map((r) => ({ ...r })), error: null, status: 200 };
      }
      let rows = t.filter(match).map((r) => ({ ...r }));
      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const { col, asc } of orders) {
            const x = String(a[col]); const y = String(b[col]);
            if (x !== y) return x < y ? (asc ? -1 : 1) : (asc ? 1 : -1);
          }
          return 0;
        });
      }
      rows = rows.slice(offset, limit === Infinity ? undefined : offset + limit);
      return { data: rows, error: null, status: 200 };
    };
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (c: string, v: unknown) => { filters.push(['eq', c, v]); return b; },
      in: (c: string, v: unknown[]) => { filters.push(['in', c, v]); return b; },
      is: (c: string, v: unknown) => { filters.push(['is', c, v]); return b; },
      order: (c: string, o?: { ascending?: boolean }) => { orders.push({ col: c, asc: o?.ascending !== false }); return b; },
      gt: (c: string, v: unknown) => { filters.push(['gt', c, v]); return b; },
      limit: (n: number) => { limit = n; return b; },
      range: (from: number, to: number) => { offset = from; limit = to - from + 1; return b; },
      insert: (p: Row) => { op = 'insert'; payload = p; return b; },
      update: (p: Row) => { op = 'update'; payload = p; return b; },
      delete: () => { op = 'delete'; return b; },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        try { return Promise.resolve(run()).then(resolve, reject); } catch (e) { return reject ? reject(e) : Promise.reject(e); }
      },
    };
    return b as never;
  }

  rpc(fn: string, args: Record<string, unknown>) {
    if (fn !== 'tpig_record_acceptance') return Promise.resolve({ data: null, error: { message: 'unknown rpc' } });
    const p = args.p as Row;
    const docs = this.tables.integration_agreement_documents;
    const prior = docs.find((d) => d.organization_id === p.organization_id && d.idempotency_key === p.idempotency_key);
    if (prior) return Promise.resolve({ data: { replayed: true, consent_record_id: prior.consent_record_id, document_id: prior.id }, error: null });
    const admin = this.tables.user_company_roles.some((r) => r.user_id === p.accepted_by && r.company_id === p.organization_id
      && r.status === 'active' && ['COMPANY_ADMIN', 'ADMIN'].includes(String(r.role).toUpperCase()));
    if (!admin) return Promise.resolve({ data: null, error: { code: '42501', message: 'not admin' } });
    const consentId = randomUUID();
    const docId = randomUUID();
    this.tables.consent_records.push({
      id: consentId, organization_id: p.organization_id, platform: p.platform,
      capability: p.agreement_kind === 'general' ? 'tpig_general_agreement' : 'tpig_provider_agreement',
      consent_version: p.agreement_version, granted_by: p.accepted_by, granted_at: p.accepted_at, revoked_at: null, revoked_by: null,
      scope_snapshot: p.accepted_scopes, metadata: p.consent_metadata,
    });
    docs.push({
      id: docId, organization_id: p.organization_id, consent_record_id: consentId, agreement_kind: p.agreement_kind,
      provider_key: p.provider_key, integration_name: p.integration_name, agreement_id: p.agreement_id,
      agreement_version: p.agreement_version, agreement_status: p.agreement_status, accepted_text: p.accepted_text,
      text_sha256: p.text_sha256, accepted_scopes: p.accepted_scopes, declarations: p.declarations, accepted_by: p.accepted_by,
      accepted_by_name: p.accepted_by_name, accepted_by_role: 'COMPANY_ADMIN', legal_company_name: p.legal_company_name,
      authority_declaration: p.authority_declaration, accepted_at: p.accepted_at, accepted_timezone: p.accepted_timezone,
      idempotency_key: p.idempotency_key, storage_bucket: null, storage_path: null, document_sha256: null, rendered_at: null,
      created_at: p.accepted_at,
    });
    return Promise.resolve({ data: { replayed: false, consent_record_id: consentId, document_id: docId }, error: null });
  }
}
