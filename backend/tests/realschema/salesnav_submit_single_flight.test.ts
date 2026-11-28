/**
 * Review 4 F-4 of 20270315000020 - on the REAL schema (local throwaway PG17 / CI replay): the single-flight /pages
 * claim (page_submit_claimed_at). The writes are issued exactly as PostgREST issues them for store.claimPageSubmission
 * / releasePageSubmission / recordSalesNavPage. Concurrency on COMMITTED rows over separate connections.
 */
import { Client } from 'pg';
import { db, seedTenants, ORG_A, inRollback, effect } from './setup';

const LIST = 'https://www.linkedin.com/sales/lists/people/4950';
const EXT_A = 'ext:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
let seq = 0;
const member = () => `ACoAAAsrlRevFour${String(++seq).padStart(5, '0')}`;

/** store.claimPageSubmission, first CAS (no claim yet) - fenced on the holder */
const CLAIM = `UPDATE public.salesnav_extraction_runs SET page_submit_claimed_at = $5::timestamptz
  WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0 AND pending_page_index = 0
    AND lease_owner = $3 AND lease_generation = $4 AND lease_expires_at > now() AND page_submit_claimed_at IS NULL`;
/** store.claimPageSubmission, second CAS (a void claim) */
const CLAIM_VOID = `UPDATE public.salesnav_extraction_runs SET page_submit_claimed_at = $5::timestamptz
  WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0 AND pending_page_index = 0
    AND lease_owner = $3 AND lease_generation = $4 AND lease_expires_at > now() AND page_submit_claimed_at < $6::timestamptz`;

describe('F-4: the submission claim on the real schema', () => {
  it('the column exists, is NOT a lease column: service_role may UPDATE and INSERT it; anon / authenticated may not', async () => {
    const { rows } = await db.query(`SELECT
        has_column_privilege('service_role', 'public.salesnav_extraction_runs', 'page_submit_claimed_at', 'UPDATE') AS su,
        has_column_privilege('service_role', 'public.salesnav_extraction_runs', 'page_submit_claimed_at', 'INSERT') AS si,
        has_column_privilege('service_role', 'public.salesnav_extraction_runs', 'lease_owner', 'UPDATE') AS lease_u,
        has_table_privilege('service_role', 'public.salesnav_extraction_runs', 'UPDATE') AS table_u,
        has_column_privilege('authenticated', 'public.salesnav_extraction_runs', 'page_submit_claimed_at', 'UPDATE') AS au,
        has_column_privilege('anon', 'public.salesnav_extraction_runs', 'page_submit_claimed_at', 'UPDATE') AS nu`);
    expect(rows[0]).toEqual({ su: true, si: true, lease_u: false, table_u: false, au: false, nu: false });
  });

  it('claim -> a second claim matches no row; the record clears it; a release only clears its own stamp', () => inRollback(async () => {
    await seedTenants();
    const run = (await db.query(
      `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status, active_route)
       VALUES ($1, 'extension', $2, 'lead_list', $3, 'running', 'extension') RETURNING id`, [ORG_A, member(), LIST])).rows[0].id;
    await db.query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'extension', $3, 110)`, [run, ORG_A, EXT_A]);
    expect(await effect(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25, page_submit_claimed_at = NULL
      WHERE id = $1 AND lease_owner = $2 AND lease_generation = 1 AND pending_page_index IS NULL`, [run, EXT_A])).toBe('ok');
    const stamp = '2026-11-28T12:00:00.000Z';
    expect((await db.query(CLAIM, [run, ORG_A, EXT_A, 1, stamp])).rowCount).toBe(1);
    expect((await db.query(CLAIM, [run, ORG_A, EXT_A, 1, '2026-11-28T12:00:01.000Z'])).rowCount).toBe(0);    // in progress
    expect((await db.query(CLAIM_VOID, [run, ORG_A, EXT_A, 1, '2026-11-28T12:00:01.000Z', '2026-11-28T11:59:00.000Z'])).rowCount).toBe(0);
    // a release with another stamp changes nothing; its own stamp clears it (PostgREST eq on timestamptz)
    expect((await db.query(`UPDATE public.salesnav_extraction_runs SET page_submit_claimed_at = NULL WHERE id = $1 AND page_submit_claimed_at = $2::timestamptz`, [run, '2026-11-28T12:00:01.000Z'])).rowCount).toBe(0);
    expect((await db.query(`UPDATE public.salesnav_extraction_runs SET page_submit_claimed_at = NULL WHERE id = $1 AND page_submit_claimed_at = $2::timestamptz`, [run, stamp])).rowCount).toBe(1);
    // a void claim (older than the cut-off) is taken over by the second CAS
    expect((await db.query(CLAIM, [run, ORG_A, EXT_A, 1, stamp])).rowCount).toBe(1);
    expect((await db.query(CLAIM_VOID, [run, ORG_A, EXT_A, 1, '2026-11-28T12:02:00.000Z', '2026-11-28T12:00:10.000Z'])).rowCount).toBe(1);
    // the record (recordSalesNavPage's guarded update) clears the claim with the reservation
    expect(await effect(`UPDATE public.salesnav_extraction_runs SET next_page_index = 1, pages_read = 1, pending_page_index = NULL,
        pending_granted = NULL, page_submit_claimed_at = NULL
      WHERE id = $1 AND status = 'running' AND next_page_index = 0 AND lease_owner = $2 AND lease_generation = 1`, [run, EXT_A])).toBe('ok');
    expect((await db.query('SELECT page_submit_claimed_at, pending_page_index FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0])
      .toEqual({ page_submit_claimed_at: null, pending_page_index: null });
  }));

  describe('concurrency on committed rows (separate connections)', () => {
    const ORG_C = '00000000-0000-4000-8000-0000000c0c0d';
    const clients: Client[] = [];
    const N = 6;
    beforeAll(async () => {
      for (let i = 0; i < N; i += 1) { const c = new Client({ connectionString: process.env.W6_DB_URL }); await c.connect(); clients.push(c); }
      await db.query(`INSERT INTO public.companies (id, name) VALUES ($1, 'W6 submit single flight') ON CONFLICT (id) DO NOTHING`, [ORG_C]);
    });
    afterAll(async () => {
      await db.query('DELETE FROM public.salesnav_extraction_runs WHERE organization_id = $1', [ORG_C]);
      await db.query('DELETE FROM public.companies WHERE id = $1', [ORG_C]);
      await Promise.all(clients.map((c) => c.end()));
    });
    it('N concurrent submissions of one reservation: exactly ONE claims (20 rounds)', async () => {
      for (let round = 0; round < 20; round += 1) {
        const run = (await db.query(
          `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, active_route)
           VALUES ($1, 'extension', $2, 'lead_list', $3, 'extension') RETURNING id`, [ORG_C, member(), LIST])).rows[0].id;
        await db.query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'extension', $3, 110)`, [run, ORG_C, EXT_A]);
        await db.query(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25 WHERE id = $1`, [run]);
        const out = await Promise.all(clients.map((c, i) => c.query(CLAIM, [run, ORG_C, EXT_A, 1, `2026-11-28T12:00:0${i}.000Z`])));
        expect(out.map((o) => o.rowCount).reduce((a, b) => a + (b ?? 0), 0)).toBe(1);
      }
    });
  });
});
