/**
 * Agent E task 8 - the REAL-SCHEMA counterpart of backend/tests/unit/controlTowerEndToEnd.test.ts, for the steps
 * whose behaviour is SQL (20270315000020 + 073 + 20270315000030). The TypeScript lease client (runLease.ts) calls the
 * real functions through a pg adapter shaped like PostgREST's rpc:
 *   - selection: a queued run selected for Playwright starts (running, lease-managed, no holder); an intervention run
 *     stays queued and no engine can claim it;
 *   - mutual exclusion: the other engine's claim is refused engine_not_selected; a second worker refused held_by_other;
 *   - never switch while uncertain: a reserved page blocks any handoff; a lapse with the page reserved closes the run
 *     unknown/response_lost on the next claim;
 *   - the driver's engine stop: stop_not_attempted from the LIVE holder pauses paused_engine_unavailable with no
 *     uncertain page (generation + 1); a STALE generation is refused and changes nothing;
 *   - tenant isolation: another company's claim finds no run;
 *   - presence: the heartbeat product (20270315000030) - only this company's 'salesnav' rows are salesnav.
 * Every refusal has an accepted control.
 */
import { db, seedTenants, ORG_A, ORG_B, inRollback } from './setup';
/* eslint-disable @typescript-eslint/no-var-requires */
const lease = require('../../services/salesNav/runLease') as typeof import('../../services/salesNav/runLease');
/* eslint-enable @typescript-eslint/no-var-requires */

const LIST = 'https://www.linkedin.com/sales/lists/people/6262';
const WKR_1 = 'wkr:worker-e2e.boot0001.drive0001';
const WKR_2 = 'wkr:worker-e2e.boot0002.drive0002';
const EXT_A = 'ext:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ctx = { organizationId: ORG_A, initiatedBy: null };
let seq = 0;
const member = () => `ACoAAAe2eRealSchema${String(++seq).padStart(3, '0')}`;

const rpc = async (name: string, args: Record<string, unknown>) => {
  const keys = Object.keys(args);
  await db.query('SAVEPOINT ct');
  try {
    const r = await db.query(`SELECT * FROM public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, keys.map((k) => args[k]));
    await db.query('RELEASE SAVEPOINT ct');
    return { data: r.rows, error: null, status: 200 };
  } catch (e: any) {
    await db.query('ROLLBACK TO SAVEPOINT ct');
    return { data: null, error: { code: e?.code }, status: 400 };
  }
};
const deps = { rpc } as never;
async function queuedRun(org = ORG_A): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status, active_route)
     VALUES ($1, 'extension', $2, 'lead_list', $3, 'queued', 'extension') RETURNING id`, [org, member(), LIST]);
  return rows[0].id;
}
const row = async (run: string) => (await db.query('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0];
const lapse = (run: string) => db.query(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [run]);
/** markPendingReservation, fenced, as PostgREST issues it */
const reserve = async (run: string, owner: string, gen: number) => (await db.query(
  `UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0 AND pending_page_index IS NULL
      AND lease_owner = $3 AND lease_generation = $4 AND lease_expires_at > now()`, [run, ORG_A, owner, gen])).rowCount;
const selectRpa = (run: string) => lease.selectRunEngine(ctx, run, { engine: 'rpa', reason: 'playwright_eligible', detail: 'playwright:tenant_session' }, deps);

describe('selection and mutual exclusion on the real lease functions', () => {
  it('Playwright selected: running + lease-managed; the extension is refused, the worker claims, a second worker is refused', () => inRollback(async () => {
    await seedTenants();
    const run = await queuedRun();
    expect(await selectRpa(run)).toMatchObject({ outcome: 'selected' });
    expect(await row(run)).toMatchObject({ status: 'running', active_route: 'rpa', lease_owner: null });
    expect(Number((await row(run)).lease_generation)).toBeGreaterThanOrEqual(1);
    expect(await lease.claimRunLease(ctx, run, { engine: 'extension', owner: EXT_A }, deps)).toMatchObject({ outcome: 'engine_not_selected' });
    const c = await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_1 }, deps);
    expect(c).toMatchObject({ outcome: 'claimed' });
    expect(await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_2 }, deps)).toMatchObject({ outcome: 'held_by_other' });
  }));
  it('customer intervention: the run stays queued; no engine can claim it (control above claims)', () => inRollback(async () => {
    await seedTenants();
    const run = await queuedRun();
    expect(await lease.selectRunEngine(ctx, run, { engine: null, reason: 'customer_intervention_required', detail: 'extension:no_live_session,playwright:rpa_login_disabled' }, deps))
      .toMatchObject({ outcome: 'recorded' });
    expect(await row(run)).toMatchObject({ status: 'queued' });
    expect(await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_1 }, deps)).toMatchObject({ outcome: 'run_not_running' });
    expect(await lease.claimRunLease(ctx, run, { engine: 'extension', owner: EXT_A }, deps)).toMatchObject({ outcome: 'run_not_running' });
  }));
  it('tenant isolation: another company cannot claim (run_not_found)', () => inRollback(async () => {
    await seedTenants();
    const run = await queuedRun();
    await selectRpa(run);
    expect(await lease.claimRunLease({ organizationId: ORG_B, initiatedBy: null }, run, { engine: 'rpa', owner: WKR_1 }, deps)).toMatchObject({ outcome: 'run_not_found' });
  }));
});

describe('never switch while an outcome is uncertain; worker restart', () => {
  it('a reserved page blocks the handoff; after the lapse the restarted worker\'s claim closes the run unknown/response_lost', () => inRollback(async () => {
    await seedTenants();
    const run = await queuedRun();
    await selectRpa(run);
    const c = await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_1 }, deps);
    expect(await reserve(run, WKR_1, c.generation as number)).toBe(1);
    expect((await lease.handoffRunLease(ctx, run, { expectedGeneration: c.generation as number, fromOwner: WKR_1, toEngine: 'extension', toOwner: null }, deps)).outcome).not.toBe('handed_off');
    await lapse(run);
    // the lapsed lease WITH the page reserved is never handed off: the attempt itself closes the run for reconciliation
    const h = await lease.handoffRunLease(ctx, run, { expectedGeneration: c.generation as number, fromOwner: null, toEngine: 'extension', toOwner: null }, deps);
    expect(h.outcome).not.toBe('handed_off');
    expect(await row(run)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
    // ... and the restarted worker can never re-read it
    expect(await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_2 }, deps)).toMatchObject({ outcome: 'run_not_running' });
  }));
  it('the same lapse met first by the restarted worker CLAIM: reconciliation_required, unknown/response_lost', () => inRollback(async () => {
    await seedTenants();
    const run = await queuedRun();
    await selectRpa(run);
    const c = await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_1 }, deps);
    await reserve(run, WKR_1, c.generation as number);
    await lapse(run);
    expect(await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_2 }, deps)).toMatchObject({ outcome: 'reconciliation_required' });
    expect(await row(run)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
  }));
  it('control: a lapse with NO page reserved hands off to the extension atomically', () => inRollback(async () => {
    await seedTenants();
    const run = await queuedRun();
    await selectRpa(run);
    const c = await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_1 }, deps);
    await lapse(run);
    expect(await lease.handoffRunLease(ctx, run, { expectedGeneration: c.generation as number, fromOwner: null, toEngine: 'extension', toOwner: null }, deps)).toMatchObject({ outcome: 'handed_off', engine: 'extension' });
  }));
});

describe('the driver\'s engine stop (W3, paused_engine_unavailable) on the real function', () => {
  it('live holder, not attempted -> paused_engine_unavailable, no uncertain page, generation + 1, resumable', () => inRollback(async () => {
    await seedTenants();
    const run = await queuedRun();
    await selectRpa(run);
    const c = await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_1 }, deps);
    await reserve(run, WKR_1, c.generation as number);
    const r = await lease.stopRunNotAttempted(ctx, run, { lease: { owner: WKR_1, generation: c.generation as number }, pageIndex: 0, status: 'paused_engine_unavailable', code: 'engine_offline' }, deps);
    expect(r).toMatchObject({ outcome: 'released_not_attempted' });
    expect(await row(run)).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'engine_offline', uncertain_page_index: null, pending_page_index: null, lease_owner: null, closed_at: null });
    expect(Number((await row(run)).lease_generation)).toBe((c.generation as number) + 1);
  }));
  it('a STALE generation is refused and changes nothing (fenced)', () => inRollback(async () => {
    await seedTenants();
    const run = await queuedRun();
    await selectRpa(run);
    const c = await lease.claimRunLease(ctx, run, { engine: 'rpa', owner: WKR_1 }, deps);
    await reserve(run, WKR_1, c.generation as number);
    const r = await lease.stopRunNotAttempted(ctx, run, { lease: { owner: WKR_1, generation: (c.generation as number) - 1 }, pageIndex: 0, status: 'paused_engine_unavailable', code: 'engine_offline' }, deps);
    expect(r.outcome).not.toBe('released_not_attempted');
    expect(await row(run)).toMatchObject({ status: 'running', pending_page_index: 0, lease_owner: WKR_1 });
  }));
});

describe('presence on the real heartbeat rows (20270315000030)', () => {
  it('only THIS company\'s fresh rows with product salesnav are salesnav (engagement / legacy / other company are not)', () => inRollback(async () => {
    await seedTenants();
    const U = '00000000-0000-4000-8000-0000000e2e01';
    const utc = `(now() AT TIME ZONE 'UTC')`;
    for (const [org, product, tok] of [[ORG_A, 'salesnav', 'a1'], [ORG_A, 'linkedin_engagement', 'a2'], [ORG_A, null, 'a3'], [ORG_B, 'salesnav', 'b1']] as const) {
      await db.query(`INSERT INTO public.extension_sessions (user_id, org_id, session_token, last_seen, product) VALUES ($1, $2, $3, ${utc}, $4)`, [U, org, `e2e-${tok}`, product]);
    }
    const since = new Date(Date.now() - 600_000).toISOString();
    const { rows } = await db.query(`SELECT product FROM public.extension_sessions WHERE org_id = $1 AND last_seen >= $2`, [ORG_A, since]);
    expect(rows.filter((r) => r.product === 'salesnav')).toHaveLength(1);
    expect(rows).toHaveLength(3);
  }));
});
