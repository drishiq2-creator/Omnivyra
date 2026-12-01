/**
 * Review 2 of 20270315000020 salesnav_run_lease_fencing - on the REAL schema (local throwaway PG17 / CI replay).
 * One describe per finding whose fix is in SQL:
 *   S4-4  claim / renew are ACTIVITY; a same-owner re-claim with its page reserved is a renew, not a close;
 *   S4-2  a pause / close / stale close of a lease-managed run with a page reserved records the page as uncertain;
 *         a paused run with an uncertain page cannot run again until reconciled (cleared | closed_unknown);
 *   S4-7  a reconciliation records actor, time, resolution and page;
 *   S4-8  service_role cannot UPDATE the lease columns directly; it still writes every other column, and the
 *         SECURITY DEFINER functions still work when called AS service_role;
 *   S4-9  the rollback guard refuses a lease-managed run with a page reserved under a LAPSED lease, and a paused run
 *         awaiting reconciliation; a final run's informational uncertain page does not block it.
 * The store writes are issued exactly as PostgREST issues them for store.ts (the column set and the guard).
 * Every refusal has an accepted control. Concurrency: separate connections on committed rows.
 */
import { readFileSync } from 'fs';
import { Client } from 'pg';
import { db, seedTenants, ORG_A, inRollback, attempt, effect } from './setup';

const LIST = 'https://www.linkedin.com/sales/lists/people/4848';
const EXT_A = 'ext:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ACTOR = '00000000-0000-4000-8000-00000000ac02';

let seq = 0;
const member = () => `ACoAAAsrlRevTwo${String(++seq).padStart(6, '0')}`;
async function newRun(org = ORG_A, status = 'running'): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status, active_route)
     VALUES ($1, 'extension', $2, 'lead_list', $3, $4, 'extension') RETURNING id`, [org, member(), LIST, status]);
  return rows[0].id;
}
const fn = async (name: string, args: unknown[]) =>
  (await db.query(`SELECT * FROM public.${name}(${args.map((_, i) => `$${i + 1}`).join(', ')})`, args)).rows[0];
const claim = (run: string, owner = EXT_A, ttl = 110) => fn('salesnav_run_lease_claim', [run, ORG_A, 'extension', owner, ttl]);
const renew = (run: string, gen: number, owner = EXT_A) => fn('salesnav_run_lease_renew', [run, ORG_A, owner, gen, 110]);
// review 3 R3-3: the operator presents the generation it inspected (here: the run's current one)
const reconcile = async (run: string, page: number, resolution: string, actor: string | null = ACTOR) =>
  fn('salesnav_run_lease_reconcile', [run, ORG_A, actor, page, resolution, (await row(run)).lease_generation]);
const row = async (run: string) => (await db.query('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0];
const lapse = (run: string) => db.query(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [run]);
/** markPendingReservation, fenced (store.ts). */
const reserve = (run: string, gen: number, owner = EXT_A) => effect(
  `UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25, updated_at = now(), last_activity_at = now()
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0 AND pending_page_index IS NULL
      AND lease_owner = $3 AND lease_generation = $4 AND lease_expires_at > now()`, [run, ORG_A, owner, gen]);
/** pauseSalesNavRun (auth_expired), fenced. */
const pause = (run: string, gen: number) => effect(
  `UPDATE public.salesnav_extraction_runs SET status = 'auth_expired', status_code = 'checkpoint', retry_after_at = NULL,
          updated_at = now(), last_activity_at = now(), pending_page_index = NULL, pending_granted = NULL
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND lease_owner = $3 AND lease_generation = $4
      AND lease_expires_at > now()`, [run, ORG_A, EXT_A, gen]);
/** resumeSalesNavRun's write (guarded on the paused status + position). */
const resume = (run: string) => attempt(
  `UPDATE public.salesnav_extraction_runs SET status = 'running', status_code = NULL, retry_after_at = NULL, updated_at = now(),
          last_activity_at = now() WHERE id = $1 AND organization_id = $2 AND status = 'auth_expired' AND next_page_index = 0`, [run, ORG_A]);
/** closeSalesNavRun as a user's Cancel (unfenced). */
const cancel = (run: string) => effect(
  `UPDATE public.salesnav_extraction_runs SET status = 'cancelled', status_code = 'user_cancelled', retry_after_at = NULL,
          closed_at = now(), updated_at = now(), last_activity_at = now(), pending_page_index = NULL, pending_granted = NULL
    WHERE id = $1 AND organization_id = $2 AND status IN ('running', 'queued', 'paused_daily_cap', 'auth_expired')`, [run, ORG_A]);
/** startSalesNavRun's lazy stale close. */
const staleClose = (run: string) => effect(
  `UPDATE public.salesnav_extraction_runs SET status = 'unknown', status_code = 'run_stale', closed_at = now(), updated_at = now(),
          pending_page_index = NULL, pending_granted = NULL WHERE id = $1 AND status IN ('running', 'queued')`, [run]);

describe('S4-4: claim and renew are activity; a same-owner re-claim is a renew', () => {
  it('claim, re-claim and renew each set last_activity_at = now() (the stale close keys on it)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    const old = async () => db.query(`UPDATE public.salesnav_extraction_runs SET last_activity_at = now() - interval '10 minutes' WHERE id = $1`, [run]);
    const fresh = async () => (await db.query(`SELECT last_activity_at > now() - interval '5 seconds' AS f FROM public.salesnav_extraction_runs WHERE id = $1`, [run])).rows[0].f;
    await old(); expect(await claim(run)).toMatchObject({ outcome: 'claimed' }); expect(await fresh()).toBe(true);
    await old(); expect(await claim(run)).toMatchObject({ outcome: 'already_held' }); expect(await fresh()).toBe(true);
    await old(); expect(await renew(run, 1)).toMatchObject({ outcome: 'renewed' }); expect(await fresh()).toBe(true);
    // control: a refused renew (wrong generation) is not activity
    await old(); expect(await renew(run, 9)).toMatchObject({ outcome: 'lease_lost' }); expect(await fresh()).toBe(false);
  }));
  it('same owner, lease live, its own page reserved: already_held (same generation), the run keeps RUNNING with its reservation', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    expect(await reserve(run, 1)).toBe('ok');
    expect(await claim(run)).toMatchObject({ outcome: 'already_held', generation: '1' });
    expect(await row(run)).toMatchObject({ status: 'running', pending_page_index: 0, uncertain_page_index: null, lease_generation: '1' });
    // control: ANOTHER owner after the lease lapsed closes it unknown/response_lost (the page may have been read)
    await lapse(run);
    expect(await claim(run, 'ext:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')).toMatchObject({ outcome: 'reconciliation_required' });
  }));
});

describe('S4-2: a pause / close with a page reserved records the page; resume waits for reconciliation', () => {
  it('pause mid-page -> uncertain_page_index; the database refuses running it again (CHECK) until reconciled', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    expect(await reserve(run, 1)).toBe('ok');
    expect(await pause(run, 1)).toBe('ok');
    expect(await row(run)).toMatchObject({ status: 'auth_expired', pending_page_index: null, uncertain_page_index: 0 });
    expect(await resume(run)).toBe('23514');
    expect(await reconcile(run, 0, 'confirmed_not_sent')).toMatchObject({ outcome: 'cleared', generation: '2' });
    expect(await row(run)).toMatchObject({ status: 'auth_expired', uncertain_page_index: null, lease_owner: null, lease_generation: '2' });
    expect(await resume(run)).toBe('ok');
  }));
  it('outcome_unknown on the paused run closes it unknown/response_lost (no status added)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    await pause(run, 1);
    expect(await reconcile(run, 0, 'outcome_unknown')).toMatchObject({ outcome: 'closed_unknown', generation: '2' });
    const r = await row(run);
    expect(r).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
    expect(r.closed_at).not.toBeNull();
    // and it is the existing unknown/response_lost path from here: confirmed_not_sent reopens it at the page
    expect(await reconcile(run, 0, 'confirmed_not_sent')).toMatchObject({ outcome: 'reopened' });
  }));
  it('a user Cancel with a page reserved records it (final: not reconcilable); a stale close of it is response_lost', () => inRollback(async () => {
    await seedTenants();
    const a = await newRun();
    await claim(a);
    await reserve(a, 1);
    expect(await cancel(a)).toBe('ok');
    expect(await row(a)).toMatchObject({ status: 'cancelled', uncertain_page_index: 0 });
    expect(await reconcile(a, 0, 'confirmed_not_sent')).toMatchObject({ outcome: 'not_reconcilable' });
    const b = await newRun();
    await claim(b);
    await reserve(b, 1);
    await lapse(b);
    expect(await staleClose(b)).toBe('ok');
    expect(await row(b)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
  }));
  it('controls: the page RECORD clears the reservation without any uncertain page; a LEGACY run keeps the pre-lease pause', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    expect(await effect(`UPDATE public.salesnav_extraction_runs SET next_page_index = 1, pages_read = 1, pending_page_index = NULL, pending_granted = NULL
      WHERE id = $1 AND lease_owner = $2 AND lease_generation = 1`, [run, EXT_A])).toBe('ok');
    expect(await pause(run, 1)).toBe('ok');
    expect(await row(run)).toMatchObject({ status: 'auth_expired', uncertain_page_index: null });
    const legacy = await newRun();
    expect(await effect(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25 WHERE id = $1 AND lease_generation = 0`, [legacy])).toBe('ok');
    expect(await effect(`UPDATE public.salesnav_extraction_runs SET status = 'auth_expired', status_code = 'checkpoint', pending_page_index = NULL, pending_granted = NULL
      WHERE id = $1 AND status = 'running' AND lease_generation = 0`, [legacy])).toBe('ok');
    expect(await row(legacy)).toMatchObject({ status: 'auth_expired', uncertain_page_index: null });
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET status = 'running', status_code = NULL WHERE id = $1`, [legacy])).toBe('ok');
  }));
});

describe('S4-7: the reconciliation record', () => {
  it('kept_unknown and reopened each record actor, time, resolution and page; a refused call records nothing', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    await lapse(run);
    expect(await claim(run, 'ext:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')).toMatchObject({ outcome: 'reconciliation_required' });
    expect(await reconcile(run, 0, 'confirmed_not_sent', null)).toMatchObject({ outcome: 'actor_required' });
    expect(await reconcile(run, 4, 'confirmed_not_sent')).toMatchObject({ outcome: 'page_mismatch' });
    expect(await row(run)).toMatchObject({ reconciled_by: null, reconciled_at: null, reconcile_resolution: null, reconciled_page_index: null });
    expect(await reconcile(run, 0, 'outcome_unknown')).toMatchObject({ outcome: 'kept_unknown' });
    let r = await row(run);
    expect(r).toMatchObject({ status: 'unknown', reconciled_by: ACTOR, reconcile_resolution: 'outcome_unknown', reconciled_page_index: 0 });
    expect(r.reconciled_at).not.toBeNull();
    const OTHER = '00000000-0000-4000-8000-00000000ac03';
    expect(await reconcile(run, 0, 'confirmed_not_sent', OTHER)).toMatchObject({ outcome: 'reopened' });
    r = await row(run);
    expect(r).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', uncertain_page_index: null, reconciled_by: OTHER, reconcile_resolution: 'confirmed_not_sent', reconciled_page_index: 0 });
  }));
  it('the record is complete or absent, with a known resolution (CHECKs)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET reconciled_by = $2 WHERE id = $1`, [run, ACTOR])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET reconciled_by = $2, reconciled_at = now(), reconcile_resolution = 'maybe', reconciled_page_index = 0 WHERE id = $1`, [run, ACTOR])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET reconciled_by = $2, reconciled_at = now(), reconcile_resolution = 'outcome_unknown', reconciled_page_index = 0 WHERE id = $1`, [run, ACTOR])).toBe('ok');
  }));
});

describe('S4-8: the lease columns are written ONLY through the functions', () => {
  const LEASE_COLS: Array<[string, string]> = [
    ['lease_owner', `'${EXT_A}'`], ['lease_generation', '5'], ['lease_expires_at', 'now()'], ['uncertain_page_index', '0'],
    ['engine_selection_reason', `'extension_eligible'`], ['engine_selection_detail', `'x'`], ['engine_selected_at', 'now()'],
    ['reconciled_by', `'${ACTOR}'`], ['reconciled_at', 'now()'], ['reconcile_resolution', `'outcome_unknown'`], ['reconciled_page_index', '0'],
  ];
  it.each(LEASE_COLS)('AS service_role: UPDATE %s is refused (42501)', (col, v) => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await db.query('SET LOCAL ROLE service_role');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET ${col} = ${v} WHERE id = $1`, [run])).toBe('42501');
  }));
  it('control AS service_role: the store\'s own writes (reserve / record / pause / cancel / stale close) apply, and the functions work', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await db.query('SET LOCAL ROLE service_role');
    expect(await claim(run)).toMatchObject({ outcome: 'claimed', generation: '1' });
    expect(await reserve(run, 1)).toBe('ok');
    expect(await effect(`UPDATE public.salesnav_extraction_runs SET next_page_index = 1, pages_read = pages_read + 1, leads_read = leads_read + 2,
      accepted = accepted + 2, seen_lead_keys = ARRAY['k1','k2'], last_has_next_page = true, list_total = 9, pending_page_index = NULL,
      pending_granted = NULL, updated_at = now(), last_activity_at = now()
      WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0 AND lease_owner = $3 AND lease_generation = 1`, [run, ORG_A, EXT_A])).toBe('ok');
    expect(await renew(run, 1)).toMatchObject({ outcome: 'renewed' });
    expect(await cancel(run)).toBe('ok');
    const other = await newRun();
    expect(await staleClose(other)).toBe('ok');
    await db.query('RESET ROLE');
    expect(await row(run)).toMatchObject({ status: 'cancelled', next_page_index: 1, lease_generation: '1' });
  }));
  it('the catalog: no table-level UPDATE for service_role; UPDATE on every 020-managed column; none on a lease column', async () => {
    const { rows } = await db.query(`
      SELECT a.attname, has_column_privilege('service_role', 'public.salesnav_extraction_runs', a.attname, 'UPDATE') AS u
        FROM pg_attribute a WHERE a.attrelid = 'public.salesnav_extraction_runs'::regclass AND a.attnum > 0 AND NOT a.attisdropped`);
    const lease = new Set(LEASE_COLS.map(([c]) => c));
    expect(rows.filter((r) => lease.has(r.attname)).every((r) => r.u === false)).toBe(true);
    expect(rows.filter((r) => lease.has(r.attname))).toHaveLength(11);
    // B80-4 (Agent F, 2026-11-29): 020 grants an EXPLICIT managed set (073's 33 columns + page_submit_claimed_at). A
    // later migration's columns carry that migration's own grants (20270315000080: INSERT-only, no UPDATE), so they
    // are not "non-lease columns 020 must grant". CONTROL: all 34 managed columns are present.
    const managed = new Set(['id', 'organization_id', 'transport', 'member_id', 'url_kind', 'canonical_url', 'status', 'status_code', 'next_page_index', 'vendor_cursor', 'active_route', 'pending_page_index', 'pending_granted', 'list_total', 'total_unreliable', 'last_has_next_page', 'pages_read', 'leads_read', 'accepted', 'rejected', 'created_count', 'updated_count', 'held_for_review', 'skipped_duplicates', 'dropped', 'quota_refused', 'seen_lead_keys', 'retry_after_at', 'initiated_by', 'created_at', 'updated_at', 'last_activity_at', 'closed_at', 'page_submit_claimed_at']);
    expect(rows.filter((r) => managed.has(r.attname))).toHaveLength(34);
    expect(rows.filter((r) => managed.has(r.attname)).every((r) => r.u === true)).toBe(true);
    expect((await db.query(`SELECT has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'UPDATE') u,
      has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'SELECT') s,
      has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'INSERT') i`)).rows[0]).toEqual({ u: false, s: true, i: false });
    // review 3 R3-6: table-level INSERT is replaced by column INSERT on the non-lease columns (salesnav_lease_review3)
  });
});

describe('S4-9: the rollback guard', () => {
  const rollback = readFileSync('supabase/migrations/rollbacks/salesnav_run_lease_fencing_rollback.sql', 'utf8');
  const guard = (rollback.match(/DO \$guard\$[\s\S]*?\$guard\$;/) ?? [''])[0];
  it('the guard block is found in the rollback file', () => { expect(guard).toMatch(/^DO \$guard\$/); });
  it('refuses a lease-managed RUNNING run with a page reserved under a LAPSED lease; control: the same run with no reservation', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    await lapse(run);
    expect(await attempt(guard)).toBe('P0001');
    await db.query(`UPDATE public.salesnav_extraction_runs SET pending_page_index = NULL, pending_granted = NULL WHERE id = $1`, [run]);
    // (that clear is itself recorded by the trigger only for a pause / close, not for a running run)
    expect(await row(run)).toMatchObject({ status: 'running', uncertain_page_index: null });
    expect(await attempt(guard)).toBe('ok');
  }));
  it('refuses a PAUSED run awaiting reconciliation; a CANCELLED run\'s informational uncertain page does not block it', () => inRollback(async () => {
    await seedTenants();
    const paused = await newRun();
    await claim(paused);
    await reserve(paused, 1);
    await pause(paused, 1);
    expect(await attempt(guard)).toBe('P0001');
    expect(await reconcile(paused, 0, 'confirmed_not_sent')).toMatchObject({ outcome: 'cleared' });
    expect(await attempt(guard)).toBe('ok');
    const cancelled = await newRun();
    await claim(cancelled);
    await reserve(cancelled, 1);
    await cancel(cancelled);
    expect(await row(cancelled)).toMatchObject({ status: 'cancelled', uncertain_page_index: 0 });
    expect(await attempt(guard)).toBe('ok');
  }));
});

// -- CONCURRENCY: the page record and a pause race on COMMITTED rows (separate connections) --------------------------
describe('S4-2 concurrency: a page record and a pause of the same reserved page (separate connections, 20 rounds)', () => {
  const ORG_C = '00000000-0000-4000-8000-0000000c0c0d';
  const clients: Client[] = [];
  beforeAll(async () => {
    for (let i = 0; i < 2; i += 1) { const c = new Client({ connectionString: process.env.W6_DB_URL }); await c.connect(); clients.push(c); }
    await db.query(`INSERT INTO public.companies (id, name) VALUES ($1, 'W6 lease review2 concurrency') ON CONFLICT (id) DO NOTHING`, [ORG_C]);
  });
  afterAll(async () => {
    await db.query('DELETE FROM public.salesnav_extraction_runs WHERE organization_id = $1', [ORG_C]);
    await db.query('DELETE FROM public.companies WHERE id = $1', [ORG_C]);
    await Promise.all(clients.map((c) => c.end()));
  });
  it('exactly one wins, and the page is uncertain IFF it was not recorded', async () => {
    const seen = new Set<string>();
    for (let round = 0; round < 20; round += 1) {
      const run = (await db.query(`INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, active_route)
        VALUES ($1, 'extension', $2, 'lead_list', $3, 'extension') RETURNING id`, [ORG_C, member(), LIST])).rows[0].id as string;
      await db.query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'extension', $3, 110)`, [run, ORG_C, EXT_A]);
      await db.query(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25 WHERE id = $1`, [run]);
      const [rec, pz] = await Promise.all([
        clients[0].query(`UPDATE public.salesnav_extraction_runs SET next_page_index = 1, pages_read = 1, pending_page_index = NULL, pending_granted = NULL
          WHERE id = $1 AND status = 'running' AND next_page_index = 0 AND lease_owner = $2 AND lease_generation = 1`, [run, EXT_A]),
        clients[1].query(`UPDATE public.salesnav_extraction_runs SET status = 'auth_expired', status_code = 'checkpoint', pending_page_index = NULL, pending_granted = NULL
          WHERE id = $1 AND status = 'running' AND lease_owner = $2 AND lease_generation = 1`, [run, EXT_A]),
      ]);
      const r = (await db.query('SELECT status, next_page_index, uncertain_page_index FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0];
      expect(pz.rowCount).toBe(1);                                   // the pause always applies (before or after the record)
      if (rec.rowCount === 1) expect(r).toEqual({ status: 'auth_expired', next_page_index: 1, uncertain_page_index: null });
      else expect(r).toEqual({ status: 'auth_expired', next_page_index: 0, uncertain_page_index: 0 });
      seen.add(rec.rowCount === 1 ? 'recorded-first' : 'paused-first');
    }
    expect(seen.size).toBeGreaterThanOrEqual(1);
  });
});
