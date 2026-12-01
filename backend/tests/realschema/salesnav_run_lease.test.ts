/**
 * 20270315000020 salesnav_run_lease_fencing - on the REAL schema (Workstream 4 Control Plane, owner 2026-11-28).
 * The SQL functions themselves, plus the TypeScript lease client (runLease.ts) against them:
 *   - both engines use the SAME lease; a second claimant is refused while the lease is live;
 *   - every reserve and page record is fenced on (lease_owner, lease_generation): an old generation changes NO row;
 *   - a lapsed lease is never renewed; a lapsed lease WITH a reservation outstanding closes the run
 *     unknown/response_lost (existing status + code) and is NEVER handed off; only reconcile reopens it;
 *   - a lapsed lease with NO reservation is handed off atomically (compare-and-set on the generation);
 *   - the fence trigger refuses a holder change without a new generation, and a decreasing generation;
 *   - tenant isolation; client roles cannot execute any function;
 *   - CONCURRENCY: separate connections race claims and handoffs on committed rows - exactly one wins.
 * Every refusal has an accepted control in the same test.
 */
import { Client } from 'pg';
import { db, seedTenants, ORG_A, ORG_B, inRollback, attempt } from './setup';
/* eslint-disable @typescript-eslint/no-var-requires */
const lease = require('../../services/salesNav/runLease') as typeof import('../../services/salesNav/runLease');
/* eslint-enable @typescript-eslint/no-var-requires */

const LIST = 'https://www.linkedin.com/sales/lists/people/4242';
const EXT_A = 'ext:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EXT_B = 'ext:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const WKR_1 = 'wkr:worker-1.boot0001';
const WKR_2 = 'wkr:worker-2.boot0002';
const ACTOR = '00000000-0000-4000-8000-00000000ac01';

let seq = 0;
const member = () => `ACoAAAsrlTest${String(++seq).padStart(6, '0')}`;

async function newRun(org = ORG_A, opts: { status?: string; route?: string } = {}): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, status, active_route)
     VALUES ($1, 'extension', $2, 'lead_list', $3, $4, $5) RETURNING id`,
    [org, member(), LIST, opts.status ?? 'running', opts.route ?? 'extension']);
  return rows[0].id;
}
const fn = async (name: string, args: unknown[]) =>
  (await db.query(`SELECT * FROM public.${name}(${args.map((_, i) => `$${i + 1}`).join(', ')})`, args)).rows[0];
const claim = (run: string, engine: string, owner: string, org = ORG_A, ttl = 60) =>
  fn('salesnav_run_lease_claim', [run, org, engine, owner, ttl]);
const renew = (run: string, owner: string, gen: number, org = ORG_A) => fn('salesnav_run_lease_renew', [run, org, owner, gen, 60]);
const release = (run: string, owner: string, gen: number) => fn('salesnav_run_lease_release', [run, ORG_A, owner, gen]);
const handoff = (run: string, expected: number, from: string | null, to: string, toOwner: string | null) =>
  fn('salesnav_run_lease_handoff', [run, ORG_A, expected, from, to, toOwner, 60]);
// review 3 R3-3: the operator presents the generation it inspected (here: the run's current one)
const reconcile = async (run: string, actor: string | null, page: number, resolution: string, generation?: unknown) =>
  fn('salesnav_run_lease_reconcile', [run, ORG_A, actor, page, resolution, generation === undefined ? (await row(run)).lease_generation : generation]);
const row = async (run: string) => (await db.query('SELECT * FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0];
const lapse = (run: string) => db.query(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [run]);
/** The store's reserve write (markPendingReservation) exactly as PostgREST issues it, with the presented fence. */
const reserveWrite = async (run: string, owner: string, gen: number) => (await db.query(
  `UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 25
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0 AND pending_page_index IS NULL
      AND lease_owner = $3 AND lease_generation = $4 AND lease_expires_at > now()`, [run, ORG_A, owner, gen])).rowCount;
/** The store's page record (recordSalesNavPage's guarded update), with the presented fence. */
const recordWrite = async (run: string, owner: string, gen: number) => (await db.query(
  `UPDATE public.salesnav_extraction_runs SET next_page_index = 1, pages_read = pages_read + 1, pending_page_index = NULL, pending_granted = NULL
    WHERE id = $1 AND organization_id = $2 AND status = 'running' AND next_page_index = 0
      AND lease_owner = $3 AND lease_generation = $4 AND lease_expires_at > now()`, [run, ORG_A, owner, gen])).rowCount;

describe('claim: both engines, ONE lease', () => {
  it('the first claimant gets generation 1; a second instance is refused while it is live; the holder re-claims in place', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    expect(await claim(run, 'extension', EXT_A)).toMatchObject({ outcome: 'claimed', generation: '1', engine: 'extension' });
    expect(await claim(run, 'extension', EXT_B)).toMatchObject({ outcome: 'held_by_other', generation: '1' });
    expect(await claim(run, 'extension', EXT_A)).toMatchObject({ outcome: 'already_held', generation: '1' });
    expect(await row(run)).toMatchObject({ lease_owner: EXT_A, lease_generation: '1' });
  }));
  it('the OTHER engine cannot claim a run it is not selected for (handoff only) - control: the selected engine can', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    expect(await claim(run, 'rpa', WKR_1)).toMatchObject({ outcome: 'engine_not_selected', engine: 'extension' });
    expect(await claim(run, 'extension', EXT_A)).toMatchObject({ outcome: 'claimed' });
  }));
  it('an owner of the wrong kind is refused before any read (ext: only for the extension, wkr: only for rpa)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    expect(await claim(run, 'extension', WKR_1)).toMatchObject({ outcome: 'owner_invalid' });
    expect(await claim(run, 'extension', 'ext:has space')).toMatchObject({ outcome: 'owner_invalid' });
    expect(await claim(run, 'extension', EXT_A, ORG_A, 5)).toMatchObject({ outcome: 'ttl_invalid' });
    expect((await row(run)).lease_owner).toBeNull();
  }));
  it('tenant isolation: another company cannot claim, renew, hand off or reconcile the run', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun(ORG_A);
    expect(await claim(run, 'extension', EXT_A, ORG_B)).toMatchObject({ outcome: 'run_not_found' });
    expect(await claim(run, 'extension', EXT_A, ORG_A)).toMatchObject({ outcome: 'claimed' });
    expect(await renew(run, EXT_A, 1, ORG_B)).toMatchObject({ outcome: 'run_not_found' });
    expect(await fn('salesnav_run_lease_handoff', [run, ORG_B, 1, EXT_A, 'rpa', null, 60])).toMatchObject({ outcome: 'run_not_found' });
    expect(await renew(run, EXT_A, 1, ORG_A)).toMatchObject({ outcome: 'renewed' });
  }));
});

describe('fencing: every reserve and page record names the generation', () => {
  it('after a handoff the OLD holder can neither reserve nor record (0 rows); the new holder can', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    await lapse(run);                                                     // the extension disconnected
    expect(await handoff(run, 1, null, 'rpa', WKR_1)).toMatchObject({ outcome: 'handed_off', generation: '2', engine: 'rpa' });
    expect(await reserveWrite(run, EXT_A, 1)).toBe(0);                    // fenced
    expect(await renew(run, EXT_A, 1)).toMatchObject({ outcome: 'lease_lost' });
    expect(await reserveWrite(run, WKR_1, 2)).toBe(1);                    // control: the holder reserves
    expect(await recordWrite(run, EXT_A, 1)).toBe(0);                     // fenced
    expect(await recordWrite(run, WKR_1, 2)).toBe(1);                     // control
  }));
  it('a LAPSED holder is fenced even before anyone else takes the run (expiry is part of the fence)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    expect(await reserveWrite(run, EXT_A, 1)).toBe(1);                    // control: live
    await db.query('UPDATE public.salesnav_extraction_runs SET pending_page_index = NULL, pending_granted = NULL WHERE id = $1', [run]);
    await lapse(run);
    expect(await reserveWrite(run, EXT_A, 1)).toBe(0);
  }));
  it('renew: only the live holder at its generation; a lapsed lease is NOT renewed (the engine must stop)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    expect(await renew(run, EXT_A, 1)).toMatchObject({ outcome: 'renewed', generation: '1' });
    expect(await renew(run, EXT_A, 2)).toMatchObject({ outcome: 'lease_lost' });
    expect(await renew(run, EXT_B, 1)).toMatchObject({ outcome: 'lease_lost' });
    await lapse(run);
    expect(await renew(run, EXT_A, 1)).toMatchObject({ outcome: 'lease_expired' });
  }));
});

describe('an expired lease does NOT prove the page was not read', () => {
  it('lapsed WITH a reservation: handoff closes the run unknown/response_lost and records the page - it is NOT reassigned', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    expect(await reserveWrite(run, EXT_A, 1)).toBe(1);
    await lapse(run);
    expect(await handoff(run, 1, null, 'rpa', WKR_1)).toMatchObject({ outcome: 'reconciliation_required', generation: '2' });
    const r = await row(run);
    expect(r).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0, pending_page_index: null,
      lease_owner: null, active_route: 'extension', lease_generation: '2' });
    expect(r.closed_at).not.toBeNull();
    expect(await claim(run, 'rpa', WKR_1)).toMatchObject({ outcome: 'run_not_running' });
    expect(await claim(run, 'extension', EXT_B)).toMatchObject({ outcome: 'run_not_running' });
    expect(await recordWrite(run, EXT_A, 1)).toBe(0);                     // the late page of the old holder changes nothing
  }));
  it('the same on a re-CLAIM by another instance of the same engine (worker restart / second tab)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    await reserveWrite(run, EXT_A, 1);
    await lapse(run);
    expect(await claim(run, 'extension', EXT_B)).toMatchObject({ outcome: 'reconciliation_required' });
    expect(await row(run)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
  }));
  it('a LIVE holder with a reservation: a handoff is refused (reservation_outstanding); release is refused too', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    await reserveWrite(run, EXT_A, 1);
    expect(await handoff(run, 1, EXT_A, 'rpa', WKR_1)).toMatchObject({ outcome: 'reservation_outstanding' });
    expect(await release(run, EXT_A, 1)).toMatchObject({ outcome: 'reservation_outstanding' });
    expect(await row(run)).toMatchObject({ status: 'running', lease_owner: EXT_A, active_route: 'extension' });
  }));
  it('control: lapsed with NO reservation -> handed off atomically (generation + 1, engine changed)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    await lapse(run);
    expect(await handoff(run, 1, null, 'rpa', null)).toMatchObject({ outcome: 'handed_off', generation: '2' });
    expect(await row(run)).toMatchObject({ status: 'running', active_route: 'rpa', lease_owner: null });
    expect(await claim(run, 'rpa', WKR_1)).toMatchObject({ outcome: 'claimed', generation: '3' });
  }));
  it('handoff is a compare-and-set: a stale expected generation changes nothing', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    await lapse(run);
    expect(await handoff(run, 0, null, 'rpa', WKR_1)).toMatchObject({ outcome: 'generation_mismatch', generation: '1' });
    expect(await row(run)).toMatchObject({ active_route: 'extension', lease_owner: EXT_A });
    expect(await handoff(run, 1, null, 'rpa', WKR_1)).toMatchObject({ outcome: 'handed_off' });
  }));
  it('a LIVE lease of another instance blocks a handoff; its own holder may hand it over', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    expect(await handoff(run, 1, null, 'rpa', WKR_1)).toMatchObject({ outcome: 'held_by_other' });
    expect(await handoff(run, 1, EXT_B, 'rpa', WKR_1)).toMatchObject({ outcome: 'held_by_other' });
    expect(await handoff(run, 1, EXT_A, 'rpa', WKR_1)).toMatchObject({ outcome: 'handed_off', generation: '2' });
  }));
});

describe('reconciliation: the only way an uncertain run reopens', () => {
  async function uncertainRun() {
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    await reserveWrite(run, EXT_A, 1);
    await lapse(run);
    await handoff(run, 1, null, 'rpa', WKR_1);
    return run;
  }
  it('needs an actor, the recorded page and a known resolution; outcome_unknown keeps it unknown', () => inRollback(async () => {
    await seedTenants();
    const run = await uncertainRun();
    expect(await reconcile(run, null, 0, 'confirmed_not_sent')).toMatchObject({ outcome: 'actor_required' });
    expect(await reconcile(run, ACTOR, 1, 'confirmed_not_sent')).toMatchObject({ outcome: 'page_mismatch' });
    expect(await reconcile(run, ACTOR, 0, 'sent_unconfirmed')).toMatchObject({ outcome: 'resolution_invalid' });
    expect(await reconcile(run, ACTOR, 0, 'outcome_unknown')).toMatchObject({ outcome: 'kept_unknown' });
    expect(await row(run)).toMatchObject({ status: 'unknown', uncertain_page_index: 0 });
  }));
  it('confirmed_not_sent reopens the run AT that page PAUSED (QA I-1, owner rule D3), lease free, generation + 1 (the old holder stays fenced)', () => inRollback(async () => {
    await seedTenants();
    const run = await uncertainRun();
    expect(await reconcile(run, ACTOR, 0, 'confirmed_not_sent')).toMatchObject({ outcome: 'reopened', generation: '3' });
    expect(await row(run)).toMatchObject({ status: 'paused_engine_unavailable', status_code: 'lease_unconfirmed', closed_at: null,
      uncertain_page_index: null, next_page_index: 0, lease_owner: null, lease_generation: '3' });
    expect(await reserveWrite(run, EXT_A, 1)).toBe(0);
    // nothing claims a paused run: an operator resolution never executes anything by itself
    expect(await claim(run, 'rpa', WKR_1)).toMatchObject({ outcome: 'run_not_running' });
    expect(await claim(run, 'extension', EXT_B)).toMatchObject({ outcome: 'run_not_running' });
    // the customer's resume (store guarded update) - then the selected engine may claim it
    await db.query(`UPDATE public.salesnav_extraction_runs SET status = 'running', status_code = NULL WHERE id = $1 AND status = 'paused_engine_unavailable'`, [run]);
    expect(await claim(run, 'extension', EXT_B)).toMatchObject({ outcome: 'claimed', generation: '4' });
  }));
  it('a run that is not unknown/response_lost is not reconcilable (other unknown codes are final)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await db.query(`UPDATE public.salesnav_extraction_runs SET status = 'unknown', status_code = 'page_repeated', closed_at = now() WHERE id = $1`, [run]);
    expect(await reconcile(run, ACTOR, 0, 'confirmed_not_sent')).toMatchObject({ outcome: 'not_reconcilable' });
  }));
  it('the member started another run meanwhile: member_has_open_run, and the uncertain run stays unknown', () => inRollback(async () => {
    await seedTenants();
    const run = await uncertainRun();
    const m = (await row(run)).member_id;
    await db.query(`INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, active_route)
                    VALUES ($1, 'extension', $2, 'lead_list', $3, 'extension')`, [ORG_A, m, LIST]);
    expect(await reconcile(run, ACTOR, 0, 'confirmed_not_sent')).toMatchObject({ outcome: 'member_has_open_run' });
    expect(await row(run)).toMatchObject({ status: 'unknown', uncertain_page_index: 0 });
  }));
});

describe('the fence trigger and the CHECKs hold for ANY writer', () => {
  it('a holder change without a new generation is refused; a decreasing generation is refused; control: with +1 it applies', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET lease_owner = $2 WHERE id = $1`, [run, EXT_B])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET active_route = 'rpa', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1`, [run])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET lease_generation = 0 WHERE id = $1`, [run])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET lease_owner = $2, lease_generation = lease_generation + 1 WHERE id = $1`, [run, EXT_B])).toBe('ok');
  }));
  it('a worker owner cannot hold an extension-held run; an uncertain page needs unknown/response_lost; intervention is never running', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET lease_owner = $2, lease_expires_at = now() + interval '1 minute', lease_generation = 1 WHERE id = $1`, [run, WKR_1])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET lease_owner = $2, lease_expires_at = now() + interval '1 minute', lease_generation = 1 WHERE id = $1`, [run, EXT_A])).toBe('ok');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET uncertain_page_index = 0 WHERE id = $1`, [run])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET engine_selection_reason = 'customer_intervention_required', engine_selected_at = now() WHERE id = $1`, [run])).toBe('23514');
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET engine_selection_reason = 'extension_eligible', engine_selected_at = now() WHERE id = $1`, [run])).toBe('ok');
  }));
  it('release: only the holder; generation + 1 so any in-flight request of the old lease is fenced', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    await claim(run, 'extension', EXT_A);
    expect(await release(run, EXT_B, 1)).toMatchObject({ outcome: 'not_holder' });
    expect(await release(run, EXT_A, 1)).toMatchObject({ outcome: 'released', generation: '2' });
    expect(await reserveWrite(run, EXT_A, 1)).toBe(0);
  }));
});

describe('engine selection (the Control Plane record)', () => {
  it('intervention leaves a queued run queued with its reason; an engine starts it (queued -> running, generation + 1)', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun(ORG_A, { status: 'queued' });
    expect(await fn('salesnav_run_select_engine', [run, ORG_A, null, 'customer_intervention_required', 'extension:no_live_session'])).toMatchObject({ outcome: 'recorded' });
    expect(await row(run)).toMatchObject({ status: 'queued', engine_selection_reason: 'customer_intervention_required', engine_selection_detail: 'extension:no_live_session' });
    expect(await claim(run, 'extension', EXT_A)).toMatchObject({ outcome: 'run_not_running' });
    expect(await fn('salesnav_run_select_engine', [run, ORG_A, 'rpa', 'extension_eligible', null])).toMatchObject({ outcome: 'reason_invalid' });
    expect(await fn('salesnav_run_select_engine', [run, ORG_A, 'rpa', 'playwright_eligible', 'playwright:tenant_session'])).toMatchObject({ outcome: 'selected', generation: '1', engine: 'rpa' });
    expect(await row(run)).toMatchObject({ status: 'running', active_route: 'rpa', engine_selection_reason: 'playwright_eligible' });
    expect(await claim(run, 'rpa', WKR_1)).toMatchObject({ outcome: 'claimed', generation: '2' });
    expect(await fn('salesnav_run_select_engine', [run, ORG_A, 'extension', 'extension_eligible', null])).toMatchObject({ outcome: 'lease_held' });
  }));
});

describe('engine selection detail bound (found on the real schema: PostgreSQL regex repetition stops at 255)', () => {
  it('a 300-char detail is accepted; 301 chars and a disallowed character are refused - by the function AND the CHECK', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun(ORG_A, { status: 'queued' });
    expect(await fn('salesnav_run_select_engine', [run, ORG_A, null, 'customer_intervention_required', 'a'.repeat(301)])).toMatchObject({ outcome: 'detail_invalid' });
    expect(await fn('salesnav_run_select_engine', [run, ORG_A, null, 'customer_intervention_required', 'Extension:X'])).toMatchObject({ outcome: 'detail_invalid' });
    expect(await attempt(`UPDATE public.salesnav_extraction_runs SET engine_selection_reason = 'customer_intervention_required', engine_selected_at = now(), engine_selection_detail = $2 WHERE id = $1`, [run, 'a'.repeat(301)])).toBe('23514');
    expect(await fn('salesnav_run_select_engine', [run, ORG_A, null, 'customer_intervention_required', 'a'.repeat(300)])).toMatchObject({ outcome: 'recorded' });
  }));
});

describe('the TypeScript lease client reads the REAL answers', () => {
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const keys = Object.keys(args);
    await db.query('SAVEPOINT rl');
    try {
      const r = await db.query(`SELECT * FROM public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, keys.map((k) => args[k]));
      await db.query('RELEASE SAVEPOINT rl');
      return { data: r.rows, error: null, status: 200 };
    } catch (e: any) {
      await db.query('ROLLBACK TO SAVEPOINT rl');
      return { data: null, error: { code: e?.code }, status: 400 };
    }
  };
  it('claim -> renew -> handoff -> fenced renew, with bigint generations parsed as numbers', () => inRollback(async () => {
    await seedTenants();
    const run = await newRun();
    const ctx = { organizationId: ORG_A, initiatedBy: null };
    expect(await lease.claimRunLease(ctx, run, { engine: 'extension', owner: EXT_A }, { rpc })).toMatchObject({ outcome: 'claimed', generation: 1, engine: 'extension' });
    expect(await lease.renewRunLease(ctx, run, { owner: EXT_A, generation: 1 }, { rpc })).toMatchObject({ outcome: 'renewed', generation: 1 });
    await lapse(run);
    expect(await lease.handoffRunLease(ctx, run, { expectedGeneration: 1, fromOwner: null, toEngine: 'rpa', toOwner: WKR_1 }, { rpc }))
      .toMatchObject({ outcome: 'handed_off', generation: 2, engine: 'rpa' });
    expect(await lease.renewRunLease(ctx, run, { owner: EXT_A, generation: 1 }, { rpc })).toMatchObject({ outcome: 'lease_lost' });
    expect(lease.classifyRunPageCertainty(await row(run), Date.now())).toBe('confirmed_not_sent');
  }));
});

describe('privileges', () => {
  const FNS = [
    'salesnav_run_lease_claim(uuid, uuid, text, text, integer)', 'salesnav_run_lease_renew(uuid, uuid, text, bigint, integer)',
    'salesnav_run_lease_release(uuid, uuid, text, bigint)', 'salesnav_run_lease_handoff(uuid, uuid, bigint, text, text, text, integer)',
    'salesnav_run_lease_reconcile(uuid, uuid, uuid, integer, text, bigint)',
    'salesnav_run_lease_stop_not_attempted(uuid, uuid, text, bigint, integer, text, text, timestamptz)', 'salesnav_run_select_engine(uuid, uuid, text, text, text)',
  ];
  it.each(FNS)('%s: service_role only (anon / authenticated cannot execute)', async (f) => {
    const { rows } = await db.query(
      `SELECT has_function_privilege('service_role', $1, 'EXECUTE') s, has_function_privilege('anon', $1, 'EXECUTE') a,
              has_function_privilege('authenticated', $1, 'EXECUTE') u, p.prosecdef d, p.proconfig c
         FROM pg_proc p WHERE p.oid = to_regprocedure('public.' || $1)`, [f]);
    expect(rows[0]).toEqual({ s: true, a: false, u: false, d: true, c: ['search_path=public, pg_temp'] });
  });
  it('the internal close helper is executable by no client role and not by service_role', async () => {
    const { rows } = await db.query(`SELECT has_function_privilege('service_role', 'public.salesnav_run_lease_close_uncertain(uuid)', 'EXECUTE') s,
      has_function_privilege('authenticated', 'public.salesnav_run_lease_close_uncertain(uuid)', 'EXECUTE') u`);
    expect(rows[0]).toEqual({ s: false, u: false });
  });
});

// -- CONCURRENCY: separate connections, COMMITTED rows (a disposable org, deleted afterwards) ------------------------
describe('concurrency on committed rows (separate connections)', () => {
  const ORG_C = '00000000-0000-4000-8000-0000000c0c0c';
  const clients: Client[] = [];
  const N = 6;
  beforeAll(async () => {
    for (let i = 0; i < N; i += 1) { const c = new Client({ connectionString: process.env.W6_DB_URL }); await c.connect(); clients.push(c); }
    await db.query(`INSERT INTO public.companies (id, name) VALUES ($1, 'W6 lease concurrency') ON CONFLICT (id) DO NOTHING`, [ORG_C]);
  });
  afterAll(async () => {
    await db.query('DELETE FROM public.salesnav_extraction_runs WHERE organization_id = $1', [ORG_C]);
    await db.query('DELETE FROM public.companies WHERE id = $1', [ORG_C]);
    await Promise.all(clients.map((c) => c.end()));
  });
  const committedRun = async () => (await db.query(
    `INSERT INTO public.salesnav_extraction_runs (organization_id, transport, member_id, url_kind, canonical_url, active_route)
     VALUES ($1, 'extension', $2, 'lead_list', $3, 'extension') RETURNING id`, [ORG_C, member(), LIST])).rows[0].id as string;
  const on = (c: Client, name: string, args: unknown[]) =>
    c.query(`SELECT * FROM public.${name}(${args.map((_, i) => `$${i + 1}`).join(', ')})`, args).then((r) => r.rows[0]);

  it('N worker replicas claim one run at once: exactly ONE claimed, every other held_by_other (20 rounds)', async () => {
    for (let round = 0; round < 20; round += 1) {
      const run = await committedRun();
      await db.query(`SELECT * FROM public.salesnav_run_lease_handoff($1, $2, 0, NULL, 'rpa', NULL, 60)`, [run, ORG_C]);
      const out = await Promise.all(clients.map((c, i) => on(c, 'salesnav_run_lease_claim', [run, ORG_C, 'rpa', `wkr:replica-${i}.boot${round}xx`, 60])));
      expect(out.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
      expect(out.filter((o) => o.outcome === 'held_by_other')).toHaveLength(N - 1);
      expect((await db.query('SELECT lease_generation FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0].lease_generation).toBe('2');
    }
  });
  it('both ENGINES race a lapsed run: handoff-to-rpa CAS vs extension re-claim - exactly one wins, generation +1 once (20 rounds)', async () => {
    for (let round = 0; round < 20; round += 1) {
      const run = await committedRun();
      await on(clients[0], 'salesnav_run_lease_claim', [run, ORG_C, 'extension', EXT_A, 60]);
      await db.query(`UPDATE public.salesnav_extraction_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [run]);
      const [h1, h2, c1] = await Promise.all([
        on(clients[1], 'salesnav_run_lease_handoff', [run, ORG_C, 1, null, 'rpa', WKR_1, 60]),
        on(clients[2], 'salesnav_run_lease_handoff', [run, ORG_C, 1, null, 'rpa', WKR_2, 60]),
        on(clients[3], 'salesnav_run_lease_claim', [run, ORG_C, 'extension', EXT_B, 60]),
      ]);
      const winners = [h1, h2, c1].filter((o) => o.outcome === 'handed_off' || o.outcome === 'claimed');
      expect(winners).toHaveLength(1);
      const r = (await db.query('SELECT lease_generation, lease_owner, active_route FROM public.salesnav_extraction_runs WHERE id = $1', [run])).rows[0];
      expect(r.lease_generation).toBe('2');
      expect([WKR_1, WKR_2, EXT_B]).toContain(r.lease_owner);
      // the losers learned nothing they can write with: the old holder is fenced
      expect((await clients[4].query(`UPDATE public.salesnav_extraction_runs SET pending_page_index = 0, pending_granted = 1
        WHERE id = $1 AND lease_owner = $2 AND lease_generation = 1`, [run, EXT_A])).rowCount).toBe(0);
    }
  });
  it('a row lock serialises them: a handoff waits for a claim holding the row, then loses the CAS', async () => {
    const run = await committedRun();
    const a = clients[0]; const b = clients[1];
    await a.query('BEGIN');
    expect((await a.query(`SELECT * FROM public.salesnav_run_lease_claim($1, $2, 'extension', $3, 60)`, [run, ORG_C, EXT_A])).rows[0].outcome).toBe('claimed');
    let bDone = false;
    const bRes = b.query(`SELECT * FROM public.salesnav_run_lease_handoff($1, $2, 0, NULL, 'rpa', $3, 60)`, [run, ORG_C, WKR_1])
      .then((r) => { bDone = true; return r.rows[0]; });
    await new Promise((res) => setTimeout(res, 300));
    expect(bDone).toBe(false);                                  // blocked on the row lock
    await a.query('COMMIT');
    expect(await bRes).toMatchObject({ outcome: 'generation_mismatch', generation: '1' });
  });
});

