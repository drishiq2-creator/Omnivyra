/**
 * Workstream D - the resumable ENGINE STOP on the REAL schema (20270315000020 section 2b + the W3 function):
 *   paused_engine_unavailable (lease_unconfirmed | engine_offline) is admitted by the re-created 073 CHECK, is OPEN
 *   (closed_at NULL, holds the member's one-open-run slot), goes through salesnav_run_lease_stop_not_attempted without
 *   an uncertain page, and - paused WITHOUT the disposition - waits for reconciliation like 073's two pauses.
 * Every refusal has an accepted control. The store writes are issued as PostgREST issues them for store.ts.
 */
import { db, seedTenants, ORG_A, inRollback, attempt, effect } from './setup';

const LIST = 'https://www.linkedin.com/sales/lists/people/4950';
const EXT_A = 'ext:dddddddddddddddddddddddddddddddddddddddd';
const ACTOR = '00000000-0000-4000-8000-00000000ad04';

let seq = 0;
const member = () => `ACoAAAsrlEngStop${String(++seq).padStart(5, '0')}`;
async function newRun(m = member()): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status, active_route)
     VALUES ($1, 'extension', $2, 'lead_list', $3, 'running', 'extension') RETURNING id`, [ORG_A, m, LIST]);
  return rows[0].id;
}
const fn = async (name: string, args: unknown[]) =>
  (await db.query(`SELECT * FROM public.${name}(${args.map((_, i) => `$${i + 1}`).join(', ')})`, args)).rows[0];
const claim = (run: string) => fn('salesnav_run_lease_claim', [run, ORG_A, 'extension', EXT_A, 110]);
const row = async (run: string) => (await db.query('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0];
const reserve = (run: string, gen: number) => effect(
  `UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25, updated_at = now(), last_activity_at = now()
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0 AND pending_page_index IS NULL
      AND lease_owner = $3 AND lease_generation = $4 AND lease_expires_at > now()`, [run, ORG_A, EXT_A, gen]);
/** pauseSalesNavRun(paused_engine_unavailable), fenced - the stop WITHOUT a not-attempted disposition. */
const pause = (run: string, gen: number, code = 'lease_unconfirmed') => effect(
  `UPDATE public.salesnav_extraction_runs SET status = 'paused_engine_unavailable', status_code = $5, retry_after_at = NULL,
          updated_at = now(), last_activity_at = now(), pending_page_index = NULL, pending_granted = NULL
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND lease_owner = $3 AND lease_generation = $4
      AND lease_expires_at > now()`, [run, ORG_A, EXT_A, gen, code]);
const resume = (run: string) => attempt(
  `UPDATE public.salesnav_extraction_runs SET status = 'running', status_code = NULL, retry_after_at = NULL, updated_at = now(),
          last_activity_at = now() WHERE id = $1 AND organization_id = $2 AND status = 'paused_engine_unavailable' AND next_page_index = 0`, [run, ORG_A]);
const stopNotAttempted = (run: string, gen: unknown, page: unknown, status = 'paused_engine_unavailable', code = 'lease_unconfirmed') =>
  fn('salesnav_run_lease_stop_not_attempted', [run, ORG_A, EXT_A, gen, page, status, code, null]);

describe('the re-created 073 CHECKs and open-run index (020 section 2b)', () => {
  it.each(['lease_unconfirmed', 'engine_offline'])('(paused_engine_unavailable, %s) is admitted with closed_at NULL', (code) => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET status = 'paused_engine_unavailable', status_code = $2 WHERE id = $1`, [run, code])).toBe('ok');
  }));
  it.each([['checkpoint'], ['transport_error']])('a code outside the closed set (%p) is refused 23514; CONTROL above', (code) => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET status = 'paused_engine_unavailable', status_code = $2 WHERE id = $1`, [run, code])).toBe('23514');
  }));
  it('it is OPEN: closed_at set is refused 23514 (control: a terminal status with closed_at is fine)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET status = 'paused_engine_unavailable', status_code = 'engine_offline', closed_at = now() WHERE id = $1`, [run])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET status = 'failed', status_code = 'transport_error', closed_at = now() WHERE id = $1`, [run])).toBe('ok');
  }));
  it('it holds the member slot: a second open run for the member is refused 23505; CONTROL: after Cancel it is accepted', () => inRollback(async () => {
    await seedTenants();
    const m = member();
    const run = await newRun(m);
    await db.query(`UPDATE public.salesnav_extraction_runs SET status = 'paused_engine_unavailable', status_code = 'engine_offline' WHERE id = $1`, [run]);
    const second = () => attempt(
      `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status, active_route)
       VALUES ($1, 'extension', $2, 'lead_list', $3, 'running', 'extension')`, [ORG_A, m, LIST]);
    expect(await second()).toBe('23505');
    await db.query(`UPDATE public.salesnav_extraction_runs SET status = 'cancelled', status_code = 'user_cancelled', closed_at = now() WHERE id = $1`, [run]);
    expect(await second()).toBe('ok');
  }));
  it('the in-force definitions name the new status (catalog)', async () => {
    const { rows } = await db.query(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'public.salesnav_extraction_runs'::regclass AND conname IN ('salesnav_extraction_runs_status_code', 'salesnav_extraction_runs_closed_at')`);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.def).toContain('paused_engine_unavailable');
    const idx = await db.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'salesnav_extraction_runs_one_open_per_member'`);
    expect(idx.rows[0].indexdef).toContain('paused_engine_unavailable');
  });
});

describe('the lease renewal deadline passed before the page was opened: W3 stop as a resumable pause', () => {
  it('stop_not_attempted(paused_engine_unavailable, lease_unconfirmed): paused, closed_at NULL, no uncertain page, lease released, RESUMES', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    expect(await reserve(run, 1)).toBe('ok');
    expect(await stopNotAttempted(run, 1, 0)).toMatchObject({ outcome: 'released_not_attempted', generation: '2' });
    expect(await row(run)).toMatchObject({
      status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', closed_at: null, pending_page_index: null,
      uncertain_page_index: null, lease_owner: null, lease_expires_at: null, lease_generation: '2',
    });
    expect(await resume(run)).toBe('ok');
  }));
  it('CONTROL (the scenario before the fix): failed/transport_error not attempted CLOSES the run (closed_at set)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    expect(await stopNotAttempted(run, 1, 0, 'failed', 'transport_error')).toMatchObject({ outcome: 'released_not_attempted' });
    expect((await row(run)).closed_at).not.toBeNull();
  }));
  it('an invalid code through the function is reason_invalid and NOTHING changes', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    expect(await stopNotAttempted(run, 1, 0, 'paused_engine_unavailable', 'checkpoint')).toMatchObject({ outcome: 'reason_invalid' });
    expect(await row(run)).toMatchObject({ status: 'running', pending_page_index: 0, lease_generation: '1' });
  }));
  it('WITHOUT the disposition: the page is uncertain, resume refused 23514; reconcile confirmed_not_sent clears it, then resume works', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    expect(await pause(run, 1)).toBe('ok');
    expect(await row(run)).toMatchObject({ status: 'paused_engine_unavailable', uncertain_page_index: 0 });
    expect(await resume(run)).toBe('23514');
    const gen = Number((await row(run)).lease_generation);
    expect(await fn('salesnav_run_lease_reconcile', [run, ORG_A, ACTOR, 0, 'confirmed_not_sent', gen])).toMatchObject({ outcome: 'cleared' });
    expect(await row(run)).toMatchObject({ status: 'paused_engine_unavailable', uncertain_page_index: null });
    expect(await resume(run)).toBe('ok');
  }));
  it('reconcile outcome_unknown closes such a pause unknown/response_lost', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run);
    await reserve(run, 1);
    await pause(run, 1, 'engine_offline');
    const gen = Number((await row(run)).lease_generation);
    expect(await fn('salesnav_run_lease_reconcile', [run, ORG_A, ACTOR, 0, 'outcome_unknown', gen])).toMatchObject({ outcome: 'closed_unknown' });
    expect(await row(run)).toMatchObject({ status: 'unknown', status_code: 'response_lost' });
  }));
});
