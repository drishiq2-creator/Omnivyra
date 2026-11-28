/**
 * Review F-9 — reap_community_ai_action_leases() (20270315000001, R2 + review
 * F-3(c)) on real PostgreSQL.
 *
 *   - an EXTENSION claim on a pending+browser row whose lease expired, acked or
 *     not, stays pending + leased (claimed / delivery unknown), counted in
 *     claimed_unknown, never 'failed';
 *   - a live extension lease is untouched and not counted;
 *   - a terminal row (executed / failed / skipped) loses its lease metadata;
 *   - F-3(c): an expired, unacknowledged SERVER lease (community_ai_scheduler /
 *     community_ai_manual_execute) on a pending+browser row is released
 *     (server_lease_released); a LIVE server lease and an ACKED server-holder
 *     row are not;
 *   - the function is SECURITY DEFINER with search_path pinned, and only
 *     service_role may execute it.
 * Throwaway DB only (loopback W6_DB_URL); every case runs inside a rollback.
 */
import { db, inRollback } from './setup';

const DB_URL = process.env.W6_DB_URL ?? '';
if (!/@(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(DB_URL)) {
  throw new Error('r9reap_community_ai_action_leases refuses a non-loopback W6_DB_URL');
}

/** Synthetic tenant for a disposable DB. Never a production identifier. */
const ORG = '0eda0896-0000-4000-8000-0000000000f9';
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

async function seedTenant() {
  await q(`INSERT INTO public.companies (id, name) VALUES ($1, 'F9 reaper tenant') ON CONFLICT (id) DO NOTHING`, [ORG]);
}

type Seed = {
  status: string;
  mode?: string;
  leaseId?: string | null;
  holder?: string | null;
  expiresIn?: string | null; // SQL interval relative to now(), e.g. '-10 minutes'
  acked?: boolean;
  skipReason?: string | null;
};

async function seed(s: Seed): Promise<string> {
  const r = await q(
    `INSERT INTO public.community_ai_actions
       (tenant_id, organization_id, platform, action_type, target_id, suggested_text, risk_level,
        requires_human_approval, status, skip_reason, execution_mode,
        dispatch_lease_id, dispatch_lease_holder_id, dispatch_lease_expires_at, dispatch_acknowledged_at)
     VALUES ($1, $1, 'linkedin', 'dm', 'urn:li:dm:f9-' || gen_random_uuid()::text, 'hi', 'low',
             false, $2, $3, $4,
             $5, $6,
             CASE WHEN $7::text IS NULL THEN NULL ELSE now() + $7::interval END,
             CASE WHEN $8 THEN now() - interval '20 minutes' ELSE NULL END)
     RETURNING id`,
    [ORG, s.status, s.skipReason ?? null, s.mode ?? 'browser', s.leaseId ?? null, s.holder ?? null, s.expiresIn ?? null, s.acked === true],
  );
  return r.rows[0].id as string;
}

const rowOf = async (id: string) =>
  (await q(
    `SELECT status, dispatch_lease_id, dispatch_lease_holder_id, dispatch_lease_expires_at, dispatch_acknowledged_at
       FROM public.community_ai_actions WHERE id = $1`,
    [id],
  )).rows[0];

const reap = async () => (await q(`SELECT public.reap_community_ai_action_leases() AS r`)).rows[0].r as Record<string, number>;

const LEASE = () => `00000000-0000-4000-8000-${Math.floor(Math.random() * 1e12).toString().padStart(12, '0')}`;

describe('reap_community_ai_action_leases (20270315000001)', () => {
  it('expired EXTENSION claims (acked and unacked) stay pending + leased; counted claimed_unknown; never failed', async () => {
    await inRollback(async () => {
      await seedTenant();
      const unacked = await seed({ status: 'pending', leaseId: LEASE(), holder: 'ext-holder-a', expiresIn: '-10 minutes' });
      const acked = await seed({ status: 'pending', leaseId: LEASE(), holder: 'ext-holder-b', expiresIn: '-10 minutes', acked: true });
      const before = [await rowOf(unacked), await rowOf(acked)];
      // The scenario exists: both are claimed and expired.
      for (const r of before) {
        expect(r.dispatch_lease_id).not.toBeNull();
        expect(new Date(r.dispatch_lease_expires_at).getTime()).toBeLessThan(Date.now());
      }
      const out = await reap();
      expect(out.claimed_unknown).toBeGreaterThanOrEqual(2);
      expect(out.reaped_pending).toBe(0);
      const after = [await rowOf(unacked), await rowOf(acked)];
      expect(after).toEqual(before);
      for (const r of after) expect(r.status).toBe('pending');
    });
  });

  it('a LIVE extension lease is untouched', async () => {
    await inRollback(async () => {
      await seedTenant();
      const live = await seed({ status: 'pending', leaseId: LEASE(), holder: 'ext-holder-c', expiresIn: '10 minutes' });
      const before = await rowOf(live);
      await reap();
      expect(await rowOf(live)).toEqual(before);
    });
  });

  it('terminal rows lose their lease metadata', async () => {
    await inRollback(async () => {
      await seedTenant();
      const ids = [
        await seed({ status: 'executed', mode: 'api', leaseId: LEASE(), holder: 'community_ai_manual_execute', expiresIn: '5 minutes', acked: true }),
        await seed({ status: 'failed', mode: 'browser', leaseId: LEASE(), holder: 'ext-holder-d', expiresIn: '-5 minutes' }),
        await seed({ status: 'skipped', skipReason: 'OUTCOME_UNKNOWN', mode: 'api', leaseId: LEASE(), holder: 'community_ai_scheduler', expiresIn: '-5 minutes' }),
      ];
      const out = await reap();
      expect(out.lease_cleared).toBeGreaterThanOrEqual(3);
      for (const id of ids) {
        expect(await rowOf(id)).toMatchObject({
          dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null, dispatch_acknowledged_at: null,
        });
      }
      // Status is never changed by the cleanup.
      expect((await rowOf(ids[2])).status).toBe('skipped');
    });
  });

  it('review F-3(c): an expired, unacked SERVER lease on a pending browser row is released; live / acked / non-browser are not', async () => {
    await inRollback(async () => {
      await seedTenant();
      const sched = await seed({ status: 'pending', leaseId: LEASE(), holder: 'community_ai_scheduler', expiresIn: '-1 minute' });
      const manual = await seed({ status: 'pending', leaseId: LEASE(), holder: 'community_ai_manual_execute', expiresIn: '-1 minute' });
      const live = await seed({ status: 'pending', leaseId: LEASE(), holder: 'community_ai_manual_execute', expiresIn: '10 minutes' });
      const acked = await seed({ status: 'pending', leaseId: LEASE(), holder: 'community_ai_scheduler', expiresIn: '-1 minute', acked: true });
      const apiRow = await seed({ status: 'pending', mode: 'api', leaseId: LEASE(), holder: 'community_ai_manual_execute', expiresIn: '-1 minute' });
      const approved = await seed({ status: 'approved', mode: 'browser', leaseId: LEASE(), holder: 'community_ai_scheduler', expiresIn: '-1 minute' });
      const keep = await Promise.all([live, acked, apiRow, approved].map(rowOf));
      const out = await reap();
      expect(out.server_lease_released).toBe(2);
      for (const id of [sched, manual]) {
        expect(await rowOf(id)).toMatchObject({ status: 'pending', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null });
      }
      expect(await Promise.all([live, acked, apiRow, approved].map(rowOf))).toEqual(keep);
    });
  });

  it('ACL + hardening: SECURITY DEFINER, search_path pinned, no EXECUTE for PUBLIC/anon/authenticated', async () => {
    const r = await q(
      `SELECT p.prosecdef, p.proconfig,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_x,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_x,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_x
         FROM pg_proc p WHERE p.oid = 'public.reap_community_ai_action_leases()'::regprocedure`,
    );
    expect(r.rows[0]).toMatchObject({ prosecdef: true, anon_x: false, auth_x: false, svc_x: true });
    expect(r.rows[0].proconfig).toEqual(expect.arrayContaining(['search_path=public, pg_temp']));
  });
});
