export const OPEN = ['queued', 'running', 'paused_daily_cap', 'auth_expired', 'paused_engine_unavailable'];
/**
 * In-memory stand-in for the three 073 tables, enforcing the SAME keys as the migration: owner PK member_id (23505),
 * binding PK (company, user, transport) (23505) + composite FK to the owner (23503), one open run per member (23505).
 * Shared by the store tests and the route tests (one fake, so the two suites cannot disagree about the schema).
 */
export type Row = Record<string, any>;
export function fakeDb(opts: { failTable?: string; failOp?: string } = {}) {
  const t: Record<string, Row[]> = { salesnav_member_owner: [], salesnav_member_bindings: [], salesnav_extraction_runs: [], salesnav_daily_quota: [],
    // 20270316000050 (round32 Package G, the revised allowance): the configuration tables the admin service writes
    // (the counters, ledger and audit are written only inside the database functions, faked through rpc)
    salesnav_allowance_policy: [], salesnav_company_allowance: [], salesnav_account_allowance: [],
    // G-3: Super Admin seat evidence (the ONLY eligibility record)
    salesnav_account_eligibility: [],
    // SN §3 / CT D-B: attestSeat writes the paid-through evidence row here before it attests
    audit_events: [],
    // G-FLOW B-1: the durable member cool-down signal (audit_events) and its company lookup
    companies: [], audit_events: [] };
  let seq = 0;
  const violation = (name: string, row: Row, self?: Row): string | null => {
    if (name === 'salesnav_member_owner' && t[name].some((r) => r.member_id === row.member_id)) return '23505';
    if (name === 'salesnav_member_bindings') {
      if (!t.salesnav_member_owner.some((o) => o.member_id === row.member_id && o.organization_id === row.organization_id)) return '23503';
      if (t[name].some((r) => r !== row && r.organization_id === row.organization_id && r.user_id === row.user_id
        && r.transport === row.transport)) return '23505';
    }
    if (name === 'salesnav_extraction_runs' && OPEN.includes(row.status)
      && t[name].some((r) => r.member_id === row.member_id && OPEN.includes(r.status) && r.id !== row.id)) return '23505';
    // 20270316000050: the configuration primary keys
    if (name === 'salesnav_account_allowance' && t[name].some((r) => r !== row && r !== self && r.organization_id === row.organization_id
      && r.member_id === row.member_id && r.provider === row.provider && r.product === row.product)) return '23505';
    if (name === 'salesnav_account_eligibility' && t[name].some((r) => r !== row && r !== self && r.organization_id === row.organization_id
      && r.member_id === row.member_id && r.provider === row.provider && r.product === row.product)) return '23505';
    if (name === 'salesnav_company_allowance' && t[name].some((r) => r !== row && r !== self && r.organization_id === row.organization_id
      && r.provider === row.provider && r.product === row.product)) return '23505';
    // 20270315000080: one run per (company, submission key), in EVERY status
    if (name === 'salesnav_extraction_runs' && row.submission_key != null
      && t[name].some((r) => r !== row && r.id !== row.id && r.organization_id === row.organization_id && r.submission_key === row.submission_key)) return '23505:submission_key';
    return null;
  };
  /**
   * 20270315000020's fence trigger, review 2 S4-2 branch: a lease-managed run whose reservation is cleared by a pause /
   * close without the page being recorded records that page as uncertain (a stale close becomes response_lost).
   * Mirrors the SQL (proven on the real schema: backend/tests/realschema/salesnav_lease_review2.test.ts).
   */
  const uncertainOnClear = (old: Row, next: Row): Row => {
    if (!(Number(old.lease_generation ?? 0) > 0 && Number(next.lease_generation ?? 0) === Number(old.lease_generation ?? 0)
      && old.pending_page_index != null && next.pending_page_index == null && next.next_page_index === old.next_page_index)) return {};
    if (['paused_daily_cap', 'auth_expired', 'paused_engine_unavailable', 'cancelled', 'refused', 'failed', 'rate_limited'].includes(next.status)) {
      return { uncertain_page_index: old.pending_page_index };
    }
    if (next.status === 'unknown' && next.status_code === 'run_stale') return { status_code: 'response_lost', uncertain_page_index: old.pending_page_index };
    return {};
  };
  const table = (name: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    let op: 'select' | 'insert' | 'upsert' | 'update' | 'delete' = 'select';
    let payload: Row | null = null; let returning = false; let limitN = Infinity;
    const b: any = {
      select: (_c?: string) => { if (op === 'insert') returning = true; return b; },
      insert: (row: Row) => { op = 'insert'; payload = row; return b; },
      upsert: (row: Row) => { op = 'upsert'; payload = row; return b; },
      update: (patch: Row) => { op = 'update'; payload = patch; return b; },
      delete: () => { op = 'delete'; return b; },
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return b; },
      in: (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return b; },
      lt: (c: string, v: string) => { filters.push((r) => String(r[c]) < v); return b; },
      gt: (c: string, v: string) => { filters.push((r) => r[c] != null && String(r[c]) > v); return b; },
      gte: (c: string, v: string) => { filters.push((r) => r[c] != null && String(r[c]) >= v); return b; },
      is: (c: string, v: unknown) => { filters.push((r) => (r[c] ?? null) === v); return b; },
      order: () => b,
      limit: (n: number) => { limitN = n; return b; },
      then: (res: (v: unknown) => void) => res(run()),
    };
    const run = () => {
      if (opts.failTable === name && (!opts.failOp || opts.failOp === op)) return { data: null, error: { message: 'down' }, status: 500 };
      const rows = t[name];
      const match = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'select') return { data: match.slice(0, limitN).map((r) => ({ ...r })), error: null, status: 200 };
      if (op === 'insert') {
        const row: Row = { id: `run-${++seq}`, status: 'running', next_page_index: 0, pages_read: 0, leads_read: 0,
          accepted: 0, rejected: 0, created_count: 0, updated_count: 0, held_for_review: 0, skipped_duplicates: 0,
          dropped: 0, quota_refused: 0, seen_lead_keys: [], list_total: null, total_unreliable: false,
          last_has_next_page: null, status_code: null, vendor_cursor: null, closed_at: null,
          // 20270315000020's column defaults (a run starts unleased: lease_generation 0 = a legacy run, review 2 S4-1)
          ...(name === 'salesnav_extraction_runs' ? { lease_owner: null, lease_generation: 0, lease_expires_at: null, uncertain_page_index: null } : {}),
          ...payload };
        if (name !== 'salesnav_extraction_runs') delete row.id;
        if (name === 'audit_events' && !row.created_at) row.created_at = new Date().toISOString();
        // 050 (G-SNDA-D2): the eligibility trigger ALWAYS computes prior_refs ('{}' on INSERT) - a caller value is ignored
        if (name === 'salesnav_account_eligibility') {
          row.prior_refs = [];
          // 060: revoked_role is the server's (the revoker's role), never a caller value
          row.revoked_role = row.revoked_by ? row.actor_role ?? null : null;
        }
        const v = violation(name, row);
        if (v === '23505:submission_key') {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "salesnav_extraction_runs_submission_key_uq"' }, status: 409 };
        }
        if (v) return { data: null, error: { code: v }, status: 409 };
        rows.push(row);
        return { data: returning ? [{ id: row.id }] : null, error: null, status: 201 };
      }
      if (op === 'upsert') {
        const v = violation(name, payload!);
        if (v) return { data: null, error: { code: v }, status: 409 };
        const i = rows.findIndex((r) => r.organization_id === payload!.organization_id && r.transport === payload!.transport);
        if (i >= 0) rows[i] = { ...rows[i], ...payload }; else rows.push({ ...payload });
        return { data: null, error: null, status: 201 };
      }
      if (op === 'update') {
        for (const r of match) {
          const next = { ...r, ...payload };
          const v = violation(name, next, r);
          if (v) return { data: null, error: { code: v.slice(0, 5) }, status: 409, count: null };
          // 050 (G-SNDA-D2): the trigger's bookkeeping only - prior_refs := OLD.prior_refs (|| OLD.evidence_ref when the
          // reference changes); a caller value is ignored. The trigger's REFUSALS are not mirrored here, so the service's
          // own pre-check is what the unit tests prove (the database refusals are proven by the PG17 replay).
          const priorRefs = name === 'salesnav_account_eligibility'
            ? (payload && 'evidence_ref' in payload && payload.evidence_ref !== r.evidence_ref
              ? [...(r.prior_refs ?? []), r.evidence_ref] : [...(r.prior_refs ?? [])])
            : null;
          // 060: revoked_role - stamped with the revoker's role on a revoke, kept while revoked, cleared on a restore;
          // G-SEATS060-D1 G60-1: a Super Admin RE-revoke (a new revoker) of a revoked record stamps super_admin;
          // V-3: a same-ref write by another role on a Super-Admin-revoked record keeps the Super Admin as revoked_by
          const elig = name === 'salesnav_account_eligibility';
          const newRef = !!(payload && 'evidence_ref' in payload && payload.evidence_ref !== r.evidence_ref);
          const keepRevoker = elig && !newRef && r.revoked_by != null && next.revoked_by != null && next.revoked_by !== r.revoked_by
            && (r.revoked_role ?? 'super_admin') === 'super_admin' && next.actor_role !== 'super_admin';
          const revokedRole = elig
            ? (next.revoked_by == null ? null
              : newRef ? null
              : r.revoked_by == null ? (next.actor_role ?? null)
              : (next.actor_role === 'super_admin' && (next.revoked_by !== r.revoked_by || r.revoked_role !== 'super_admin')) ? 'super_admin'   // G60D2-2
              : (r.revoked_role ?? null))
            : undefined;
          const keptRevoker = keepRevoker ? r.revoked_by : undefined;
          Object.assign(r, payload, name === 'salesnav_extraction_runs' ? uncertainOnClear(r, next) : {});
          if (priorRefs) r.prior_refs = priorRefs;
          if (revokedRole !== undefined) r.revoked_role = revokedRole;
          if (keptRevoker !== undefined) r.revoked_by = keptRevoker;
        }
        return { data: null, error: null, status: 204, count: match.length };
      }
      t[name] = rows.filter((r) => !match.includes(r));
      return { data: null, error: null, status: 204 };
    };
    return b;
  };
  /**
   * 20270316000090 salesnav_release_member_owner(p_member, p_org): the SQL locks the owner row FOR UPDATE, then checks for
   * a binding of the member in the company, and deletes the owner only when none remains (proven on PG17 in the 090
   * replay, incl. the two-session race). Single-threaded here, so lock + check + delete is one step by construction.
   */
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, args });
    if (fn !== 'salesnav_release_member_owner') return { data: null, error: { code: 'PGRST202', message: 'not faked' }, status: 404 };
    const owner = t.salesnav_member_owner.find((o) => o.member_id === args.p_member);
    if (!owner) return { data: 'absent', error: null, status: 200 };
    if (owner.organization_id !== args.p_org) return { data: 'other_company', error: null, status: 200 };
    if (t.salesnav_member_bindings.some((b) => b.member_id === args.p_member && b.organization_id === args.p_org)) return { data: 'in_use', error: null, status: 200 };
    t.salesnav_member_owner = t.salesnav_member_owner.filter((o) => o !== owner);
    return { data: 'released', error: null, status: 200 };
  };
  return { t, table, rpc, rpcCalls };
}

