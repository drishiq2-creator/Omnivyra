/**
 * In-memory stand-in for the 20270315000020 lease functions over salesNavFakeDb's run rows, for the UNIT tests of
 * the TypeScript callers (loop.ts, extensionRoutes.ts, the Control Plane). It follows the SQL bodies branch for
 * branch; the SQL itself is proven on the real schema by backend/tests/realschema/salesnav_run_lease.test.ts, which
 * runs the same scenarios (both engines competing, handoff CAS, lapsed lease with a reservation -> unknown, fencing,
 * reconciliation) against PostgreSQL. Any function it does not know is passed to `inner` (the 074 quota double).
 */
type Row = Record<string, any>;
type Rpc = (fn: string, args: any) => Promise<{ data: unknown; error: unknown; status: number }>;

const OWNER = /^(ext|wkr):[A-Za-z0-9._-]{1,120}$/;
const ans = (outcome: string, generation: number | null = null, expiresAt: string | null = null, engine: string | null = null) =>
  ({ data: [{ outcome, generation, expires_at: expiresAt, engine }], error: null, status: 200 });

export function leaseRpc(db: { t: Record<string, Row[]> }, inner: Rpc | null, clock: () => Date): Rpc & { calls: string[] } {
  const calls: string[] = [];
  const iso = (ms: number) => new Date(ms).toISOString();
  const find = (a: any): Row | undefined => db.t.salesnav_extraction_runs.find((r) => r.id === a.p_run_id && r.organization_id === a.p_organization_id);
  const gen = (r: Row) => Number(r.lease_generation ?? 0);
  const live = (r: Row) => !!r.lease_owner && Date.parse(r.lease_expires_at) > clock().getTime();
  const closeUncertain = (r: Row) => {
    Object.assign(r, { status: 'unknown', status_code: 'response_lost', closed_at: iso(clock().getTime()),
      uncertain_page_index: r.pending_page_index, pending_page_index: null, pending_granted: null,
      lease_owner: null, lease_expires_at: null, lease_generation: gen(r) + 1 });
  };
  const ownerOk = (engine: string, owner: unknown) =>
    typeof owner === 'string' && OWNER.test(owner) && (engine === 'extension') === owner.startsWith('ext:');
  const ttlOk = (t: unknown) => typeof t === 'number' && t >= 10 && t <= 300;
  const exp = (t: number) => iso(clock().getTime() + t * 1000);

  const fns: Record<string, (a: any) => ReturnType<typeof ans>> = {
    salesnav_run_lease_claim(a) {
      if (!['extension', 'rpa'].includes(a.p_engine)) return ans('engine_invalid');
      if (!ownerOk(a.p_engine, a.p_owner)) return ans('owner_invalid');
      if (!ttlOk(a.p_ttl_seconds)) return ans('ttl_invalid');
      const r = find(a);
      if (!r) return ans('run_not_found');
      if (!r.active_route) return ans('not_browser_run', gen(r));
      if (r.status !== 'running') return ans('run_not_running', gen(r), null, r.active_route);
      if (r.active_route !== a.p_engine) return ans('engine_not_selected', gen(r), null, r.active_route);
      if (live(r) && r.lease_owner === a.p_owner) {
        r.lease_expires_at = exp(a.p_ttl_seconds);
        r.last_activity_at = iso(clock().getTime());             // review 2 S4-4: a (re-)claim is activity
        return ans('already_held', gen(r), r.lease_expires_at, r.active_route);
      }
      if (live(r)) return ans('held_by_other', gen(r), null, r.active_route);
      if (r.pending_page_index !== null && r.pending_page_index !== undefined) {
        closeUncertain(r);
        return ans('reconciliation_required', gen(r), null, r.active_route);
      }
      Object.assign(r, { lease_owner: a.p_owner, lease_expires_at: exp(a.p_ttl_seconds), lease_generation: gen(r) + 1,
        last_activity_at: iso(clock().getTime()) });
      return ans('claimed', gen(r), r.lease_expires_at, r.active_route);
    },
    salesnav_run_lease_renew(a) {
      if (!ttlOk(a.p_ttl_seconds)) return ans('ttl_invalid');
      const r = find(a);
      if (!r) return ans('run_not_found');
      if ((r.lease_owner ?? null) !== a.p_owner || a.p_generation == null || gen(r) !== a.p_generation) return ans('lease_lost', gen(r), null, r.active_route);
      if (Date.parse(r.lease_expires_at) <= clock().getTime()) return ans('lease_expired', gen(r), r.lease_expires_at, r.active_route);
      if (r.status !== 'running') return ans('run_not_running', gen(r), null, r.active_route);
      r.lease_expires_at = exp(a.p_ttl_seconds);
      r.last_activity_at = iso(clock().getTime());               // review 2 S4-4: a renew is activity
      return ans('renewed', gen(r), r.lease_expires_at, r.active_route);
    },
    salesnav_run_lease_release(a) {
      const r = find(a);
      if (!r) return ans('run_not_found');
      if ((r.lease_owner ?? null) !== a.p_owner || a.p_generation == null || gen(r) !== a.p_generation) return ans('not_holder', gen(r), null, r.active_route);
      if (r.status === 'running' && r.pending_page_index != null) return ans('reservation_outstanding', gen(r), r.lease_expires_at, r.active_route);
      Object.assign(r, { lease_owner: null, lease_expires_at: null, lease_generation: gen(r) + 1 });
      return ans('released', gen(r), null, r.active_route);
    },
    salesnav_run_lease_handoff(a) {
      if (!['extension', 'rpa'].includes(a.p_to_engine)) return ans('engine_invalid');
      if (a.p_to_owner != null && !ownerOk(a.p_to_engine, a.p_to_owner)) return ans('owner_invalid');
      if (a.p_to_owner != null && !ttlOk(a.p_ttl_seconds)) return ans('ttl_invalid');
      const r = find(a);
      if (!r) return ans('run_not_found');
      if (!r.active_route) return ans('not_browser_run', gen(r));
      if (r.status !== 'running') return ans('run_not_running', gen(r), null, r.active_route);
      if (a.p_expected_generation == null || gen(r) !== a.p_expected_generation) return ans('generation_mismatch', gen(r), null, r.active_route);
      const isLive = live(r);
      if (isLive && r.lease_owner !== a.p_from_owner) return ans('held_by_other', gen(r), null, r.active_route);
      if (r.pending_page_index != null) {
        if (isLive) return ans('reservation_outstanding', gen(r), r.lease_expires_at, r.active_route);
        closeUncertain(r);
        return ans('reconciliation_required', gen(r), null, r.active_route);
      }
      Object.assign(r, { active_route: a.p_to_engine, lease_owner: a.p_to_owner ?? null,
        lease_expires_at: a.p_to_owner == null ? null : exp(a.p_ttl_seconds), lease_generation: gen(r) + 1 });
      return ans('handed_off', gen(r), r.lease_expires_at, a.p_to_engine);
    },
    salesnav_run_lease_reconcile(a) {
      if (!a.p_actor) return ans('actor_required');
      if (!['confirmed_not_sent', 'outcome_unknown'].includes(a.p_resolution)) return ans('resolution_invalid');
      const r = find(a);
      if (!r) return ans('run_not_found');
      // review 3 R3-3: CAS on the generation the operator inspected
      if (a.p_expected_generation == null || gen(r) !== a.p_expected_generation) return ans('generation_mismatch', gen(r), null, r.active_route);
      const paused = ['paused_daily_cap', 'auth_expired', 'paused_engine_unavailable'].includes(r.status);
      if (r.uncertain_page_index == null || !((r.status === 'unknown' && r.status_code === 'response_lost') || paused)) return ans('not_reconcilable', gen(r), null, r.active_route);
      if (a.p_page_index !== r.uncertain_page_index) return ans('page_mismatch', gen(r), null, r.active_route);
      // review 2 S4-7: every applied decision records who, when, which resolution, which page
      const rec = { reconciled_by: a.p_actor, reconciled_at: iso(clock().getTime()), reconcile_resolution: a.p_resolution,
        reconciled_page_index: r.uncertain_page_index };
      if (paused) {                                               // review 2 S4-2
        if (a.p_resolution === 'outcome_unknown') {
          Object.assign(r, rec, { status: 'unknown', status_code: 'response_lost', closed_at: iso(clock().getTime()), retry_after_at: null,
            lease_owner: null, lease_expires_at: null, lease_generation: gen(r) + 1 });
          return ans('closed_unknown', gen(r), null, r.active_route);
        }
        Object.assign(r, rec, { uncertain_page_index: null, lease_owner: null, lease_expires_at: null, lease_generation: gen(r) + 1 });
        return ans('cleared', gen(r), null, r.active_route);
      }
      if (a.p_resolution === 'outcome_unknown') { Object.assign(r, rec); return ans('kept_unknown', gen(r), null, r.active_route); }
      const OPEN = ['queued', 'running', 'paused_daily_cap', 'auth_expired', 'paused_engine_unavailable'];
      if (db.t.salesnav_extraction_runs.some((o) => o !== r && o.member_id === r.member_id && OPEN.includes(o.status))) {
        return ans('member_has_open_run', gen(r), null, r.active_route);
      }
      // QA I-1 (owner rule D3): reopened PAUSED (resumable), never 'running' - only a customer resume executes it again
      Object.assign(r, rec, { status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', closed_at: null, retry_after_at: null,
        uncertain_page_index: null, lease_owner: null, lease_expires_at: null, lease_generation: gen(r) + 1, last_activity_at: iso(clock().getTime()) });
      return ans('reopened', gen(r), null, r.active_route);
    },
    // review 3 R3-3 (W3): the live holder stops with its reservation not attempted (follows the SQL branch for branch)
    salesnav_run_lease_stop_not_attempted(a) {
      if (!['auth_expired', 'paused_engine_unavailable', 'rate_limited', 'refused', 'failed'].includes(a.p_status) || a.p_code == null) return ans('reason_invalid');
      const r = find(a);
      if (!r) return ans('run_not_found');
      if ((r.lease_owner ?? null) !== a.p_owner || a.p_generation == null || gen(r) !== a.p_generation) return ans('lease_lost', gen(r), null, r.active_route);
      if (Date.parse(r.lease_expires_at) <= clock().getTime()) return ans('lease_expired', gen(r), r.lease_expires_at, r.active_route);
      if (r.status !== 'running') return ans('run_not_running', gen(r), null, r.active_route);
      if (r.pending_page_index == null || a.p_page_index == null || r.pending_page_index !== a.p_page_index) return ans('page_mismatch', gen(r), null, r.active_route);
      const now = iso(clock().getTime());
      Object.assign(r, { status: a.p_status, status_code: a.p_code, retry_after_at: a.p_retry_after_at ?? null,
        closed_at: ['auth_expired', 'paused_engine_unavailable'].includes(a.p_status) ? null : now, pending_page_index: null, pending_granted: null,
        lease_owner: null, lease_expires_at: null, lease_generation: gen(r) + 1, updated_at: now, last_activity_at: now });
      return ans('released_not_attempted', gen(r), null, r.active_route);
    },
    salesnav_run_select_engine(a) {
      const e = a.p_engine ?? null;
      if ((e === null && a.p_reason !== 'customer_intervention_required') || (e === 'extension' && a.p_reason !== 'extension_eligible')
        || (e === 'rpa' && a.p_reason !== 'playwright_eligible') || (e !== null && !['extension', 'rpa'].includes(e))) return ans('reason_invalid');
      if (a.p_detail != null && (!/^[a-z0-9_:,]+$/.test(a.p_detail) || a.p_detail.length > 300)) return ans('detail_invalid');
      const r = find(a);
      if (!r) return ans('run_not_found');
      if (!r.active_route) return ans('not_browser_run', gen(r));
      if (!['queued', 'running'].includes(r.status)) return ans('run_not_open', gen(r), null, r.active_route);
      if (live(r)) return ans('lease_held', gen(r), r.lease_expires_at, r.active_route);
      if (r.pending_page_index != null) return ans('reservation_outstanding', gen(r), null, r.active_route);
      const sel = { engine_selection_reason: a.p_reason, engine_selection_detail: a.p_detail ?? null, engine_selected_at: iso(clock().getTime()) };
      if (e === null) {
        if (r.status !== 'queued') return ans('run_not_queued', gen(r), null, r.active_route);
        Object.assign(r, sel, { lease_generation: gen(r) + (r.lease_owner ? 1 : 0), lease_owner: null, lease_expires_at: null });
        return ans('recorded', gen(r), null, r.active_route);
      }
      Object.assign(r, sel, { status: 'running', status_code: null, active_route: e, lease_owner: null, lease_expires_at: null,
        lease_generation: gen(r) + 1, ...(r.status === 'queued' ? { last_activity_at: iso(clock().getTime()) } : {}) });
      return ans('selected', gen(r), null, e);
    },
  };

  const rpc = (async (fn: string, args: any) => {
    calls.push(fn);
    const f = fns[fn];
    if (f) return f(args);
    if (inner && fn === 'salesnav_allowance_status') {
      // harness gap 3 (CHARGING-DESIGN.md): /next now READS the allowance (050 salesnav_allowance_status) and charges at
      // import. The unit tests' generic quota stubs model "the database's allowance" as a reserve answer
      // { granted, remaining }; a stub that does not answer status itself is asked as it always was, and its OWN
      // `remaining` (refusal kept) is the status the database would give. A stub that answers status is used as is.
      const r = await inner(fn, args);
      const row = Array.isArray(r?.data) ? (r.data as Row[])[0] : undefined;
      if (!row || r.error || Number.isInteger(row.member_allowance)) return r;
      const rem = Number.isInteger(row.remaining) ? Math.max(0, row.remaining) : NaN;
      if (!Number.isFinite(rem)) return r;
      return { data: [{ eligibility: 'verified', member_allowance: rem, member_consumed: 0, company_allowance: rem, company_consumed: 0,
        refusal: typeof row.refusal === 'string' && row.refusal !== 'exhausted' ? row.refusal : null }], error: null, status: 200 };
    }
    if (inner) return inner(fn, args);
    return { data: null, error: { message: `no fake for ${fn}` }, status: 404 };
  }) as Rpc & { calls: string[] };
  rpc.calls = calls;
  return rpc;
}
