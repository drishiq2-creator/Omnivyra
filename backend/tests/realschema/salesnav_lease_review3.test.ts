/**
 * Review 3 of 20270315000020 salesnav_run_lease_fencing - on the REAL schema (local throwaway PG17 / CI replay).
 *   R3-3 / W3  salesnav_run_lease_stop_not_attempted: the LIVE holder stops (auth_expired pause or a route-reportable
 *              close) with its reservation NOT attempted -> released, never recorded uncertain, a paused run stays
 *              resumable. Anyone else (stale generation, lapsed lease, wrong page) changes nothing.
 *   R3-3       reconciliation is a CAS on the generation the operator inspected.
 * Every refusal has an accepted control. The store writes are issued exactly as PostgREST issues them for store.ts.
 */
import { db, seedTenants, ORG_A, inRollback, attempt, effect } from './setup';

const LIST = 'https://www.linkedin.com/sales/lists/people/4949';
const EXT_A = 'ext:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ACTOR = '00000000-0000-4000-8000-00000000ac03';

let seq = 0;
const member = () => `ACoAAAsrlRevThree${String(++seq).padStart(4, '0')}`;
async function newRun(): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status, active_route)
     VALUES ($1, 'extension', $2, 'lead_list', $3, 'running', 'extension') RETURNING id`, [ORG_A, member(), LIST]);
  return rows[0].id;
}
const fn = async (name: string, args: unknown[]) =>
  (await db.query(`SELECT * FROM public.${name}(${args.map((_, i) => `$${i + 1}`).join(', ')})`, args)).rows[0];
const claim = (run: string) => fn('salesnav_run_lease_claim', [run, ORG_A, 'extension', EXT_A, 110]);
const row = async (run: string) => (await db.query('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0];
const lapse = (run: string) => db.query(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [run]);
const reserve = (run: string, gen: number) => effect(
  `UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25, updated_at = now(), last_activity_at = now()
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0 AND pending_page_index IS NULL
      AND lease_owner = $3 AND lease_generation = $4 AND lease_expires_at > now()`, [run, ORG_A, EXT_A, gen]);
/** pauseSalesNavRun (auth_expired), fenced - today's stop (the page is recorded uncertain). */
const pause = (run: string, gen: number) => effect(
  `UPDATE public.salesnav_extraction_runs SET status = 'auth_expired', status_code = 'checkpoint', retry_after_at = NULL,
          updated_at = now(), last_activity_at = now(), pending_page_index = NULL, pending_granted = NULL
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND lease_owner = $3 AND lease_generation = $4
      AND lease_expires_at > now()`, [run, ORG_A, EXT_A, gen]);
const resume = (run: string) => attempt(
  `UPDATE public.salesnav_extraction_runs SET status = 'running', status_code = NULL, retry_after_at = NULL, updated_at = now(),
          last_activity_at = now() WHERE id = $1 AND organization_id = $2 AND status = 'auth_expired' AND next_page_index = 0`, [run, ORG_A]);
const stopNotAttempted = (run: string, gen: unknown, page: unknown, status = 'auth_expired', code = 'checkpoint', owner = EXT_A) =>
  fn('salesnav_run_lease_stop_not_attempted', [run, ORG_A, owner, gen, page, status, code, null]);

describe('R3-3 / W3: the live holder stops with its reservation NOT attempted', () => {
  it('auth_expired pause, not attempted: no uncertain page, lease released (generation + 1), the run RESUMES', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    expect(await reserve(run, 1)).toBe('ok');
    expect(await stopNotAttempted(run, 1, 0)).toMatchObject({ outcome: 'released_not_attempted', generation: '2' });
    expect(await row(run)).toMatchObject({
      status: 'auth_expired', status_code: 'checkpoint', closed_at: null, pending_page_index: null, pending_granted: null,
      uncertain_page_index: null, lease_owner: null, lease_expires_at: null, lease_generation: '2',
    });
    expect(await resume(run)).toBe('ok');
  }));
  it('CONTROL: the same pause WITHOUT the disposition (today\'s stop) records the page uncertain and resume is refused (23514)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    expect(await pause(run, 1)).toBe('ok');
    expect(await row(run)).toMatchObject({ status: 'auth_expired', uncertain_page_index: 0 });
    expect(await resume(run)).toBe('23514');
  }));
  it('a route-reportable CLOSE not attempted: closed, closed_at set, no uncertain page', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    expect(await stopNotAttempted(run, 1, 0, 'failed', 'transport_error')).toMatchObject({ outcome: 'released_not_attempted' });
    const r = await row(run);
    expect(r).toMatchObject({ status: 'failed', status_code: 'transport_error', uncertain_page_index: null, pending_page_index: null, lease_owner: null });
    expect(r.closed_at).not.toBeNull();
  }));
  it.each([
    ['a stale generation', 7, 0, EXT_A, 'lease_lost'],
    ['another owner', 1, 0, 'ext:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'lease_lost'],
    ['the wrong page', 1, 3, EXT_A, 'page_mismatch'],
  ])('REFUSED (%s) -> %s, NOTHING changes (still running, page reserved)', (_n, gen, page, owner, outcome) => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    const before = await row(run);
    expect(await stopNotAttempted(run, gen, page, 'auth_expired', 'checkpoint', owner as string)).toMatchObject({ outcome });
    expect(await row(run)).toEqual(before);
  }));
  it('REFUSED: a LAPSED lease -> lease_expired, nothing changes; CONTROL: a claim by another owner then closes it unknown/response_lost', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    await lapse(run);
    expect(await stopNotAttempted(run, 1, 0)).toMatchObject({ outcome: 'lease_expired' });
    expect(await row(run)).toMatchObject({ status: 'running', pending_page_index: 0, uncertain_page_index: null });
  }));
  it('a (status, code) pair 073 does not allow -> reason_invalid, nothing changes (the CHECK violation is caught)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    expect(await stopNotAttempted(run, 1, 0, 'failed', 'not_a_real_code')).toMatchObject({ outcome: 'reason_invalid' });
    expect(await stopNotAttempted(run, 1, 0, 'completed', 'no_next_page')).toMatchObject({ outcome: 'reason_invalid' });
    expect(await row(run)).toMatchObject({ status: 'running', pending_page_index: 0, lease_generation: '1' });
  }));
  it('callable AS service_role (the application role)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    await db.query('SET LOCAL ROLE service_role');
    expect(await stopNotAttempted(run, 1, 0)).toMatchObject({ outcome: 'released_not_attempted' });
    await db.query('RESET ROLE');
    expect(await row(run)).toMatchObject({ status: 'auth_expired', uncertain_page_index: null });
  }));
});

describe('R3-6: service_role cannot INSERT the lease columns (only their defaults); the store\'s run creation still works', () => {
  const LEASE_COLS: Array<[string, string]> = [
    ['lease_owner', `'${EXT_A}'`], ['lease_generation', '5'], ['lease_expires_at', 'now()'], ['uncertain_page_index', '0'],
    ['engine_selection_reason', `'extension_eligible'`], ['engine_selection_detail', `'x'`], ['engine_selected_at', 'now()'],
    ['reconciled_by', `'${ACTOR}'`], ['reconciled_at', 'now()'], ['reconcile_resolution', `'outcome_unknown'`], ['reconciled_page_index', '0'],
  ];
  const insertWith = (col: string | null, v: string | null) => attempt(
    `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status,
       initiated_by, last_activity_at, active_route${col ? ', ' + col : ''})
     VALUES ($1, 'extension', $2, 'lead_list', $3, 'running', NULL, now(), 'extension'${v ? ', ' + v : ''}) RETURNING id`,
    [ORG_A, member(), LIST]);
  it.each(LEASE_COLS)('AS service_role: INSERT naming %s is refused (42501)', (col, v) => inRollback(async () => {
    await seedTenants();
    await db.query('SET LOCAL ROLE service_role');
    expect(await insertWith(col, v)).toBe('42501');
  }));
  it('CONTROL AS service_role: the store\'s own run INSERT (startSalesNavRun\'s column set, RETURNING id) applies; the lease columns take their defaults', () => inRollback(async () => {
    await seedTenants();
    await db.query('SET LOCAL ROLE service_role');
    expect(await insertWith(null, null)).toBe('ok');
    const { rows } = await db.query(
      `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status,
         initiated_by, last_activity_at, active_route)
       VALUES ($1, 'extension', $2, 'lead_list', $3, 'queued', NULL, now(), 'extension') RETURNING id`, [ORG_A, member(), LIST]);
    await db.query('RESET ROLE');
    expect(await row(rows[0].id)).toMatchObject({ lease_owner: null, lease_generation: '0', lease_expires_at: null, uncertain_page_index: null,
      engine_selection_reason: null, reconciled_by: null });
  }));
  it('the catalog: no table-level INSERT / UPDATE for service_role; INSERT + UPDATE on every 020-managed column; neither on a lease column', async () => {
    const { rows } = await db.query(`
      SELECT a.attname,
             has_column_privilege('service_role', 'public.salesnav_extraction_runs', a.attname, 'INSERT') AS i,
             has_column_privilege('service_role', 'public.salesnav_extraction_runs', a.attname, 'UPDATE') AS u
        FROM pg_attribute a WHERE a.attrelid = 'public.salesnav_extraction_runs'::regclass AND a.attnum > 0 AND NOT a.attisdropped`);
    const lease = new Set(LEASE_COLS.map(([c]) => c));
    expect(rows.filter((r) => lease.has(r.attname))).toHaveLength(11);
    expect(rows.filter((r) => lease.has(r.attname)).every((r) => r.i === false && r.u === false)).toBe(true);
    // B80-4 (Agent F, 2026-11-29): 020 grants an EXPLICIT managed set (073's 33 columns + page_submit_claimed_at). A
    // later migration's columns carry that migration's own grants (20270315000080: INSERT-only, no UPDATE), so they
    // are not "non-lease columns 020 must grant". CONTROL: all 34 managed columns are present.
    const managed = new Set(['id', 'organization_id', 'transport', 'member_id', 'url_kind', 'canonical_url', 'status', 'status_code', 'next_page_index', 'vendor_cursor', 'active_route', 'pending_page_index', 'pending_granted', 'list_total', 'total_unreliable', 'last_has_next_page', 'pages_read', 'leads_read', 'accepted', 'rejected', 'created_count', 'updated_count', 'held_for_review', 'skipped_duplicates', 'dropped', 'quota_refused', 'seen_lead_keys', 'retry_after_at', 'initiated_by', 'created_at', 'updated_at', 'last_activity_at', 'closed_at', 'page_submit_claimed_at']);
    expect(rows.filter((r) => managed.has(r.attname))).toHaveLength(34);
    expect(rows.filter((r) => managed.has(r.attname)).every((r) => r.i === true && r.u === true)).toBe(true);
    expect((await db.query(`SELECT has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'INSERT') i,
      has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'UPDATE') u`)).rows[0]).toEqual({ i: false, u: false });
  });
});

describe('R3-3: reconciliation is a CAS on the inspected generation', () => {
  it('a stale expected generation -> generation_mismatch, nothing written; CONTROL: the current one clears it', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    await pause(run, 1);
    const before = await row(run);
    expect(before).toMatchObject({ status: 'auth_expired', uncertain_page_index: 0, lease_generation: '1' });
    expect(await fn('salesnav_run_lease_reconcile', [run, ORG_A, ACTOR, 0, 'confirmed_not_sent', 0])).toMatchObject({ outcome: 'generation_mismatch', generation: '1' });
    expect(await fn('salesnav_run_lease_reconcile', [run, ORG_A, ACTOR, 0, 'confirmed_not_sent', null])).toMatchObject({ outcome: 'generation_mismatch' });
    expect(await row(run)).toEqual(before);
    expect(await fn('salesnav_run_lease_reconcile', [run, ORG_A, ACTOR, 0, 'confirmed_not_sent', 1])).toMatchObject({ outcome: 'cleared', generation: '2' });
    // a second operator acting on the generation it saw (1) now loses
    expect(await fn('salesnav_run_lease_reconcile', [run, ORG_A, ACTOR, 0, 'outcome_unknown', 1])).toMatchObject({ outcome: 'generation_mismatch' });
  }));
});
