/**
 * Agent E - 20270315000030 on the REAL schema: extension_sessions.product (the heartbeat's package).
 *   - nullable (legacy rows untouched), CHECK admits only the two products the server issues (control: both admitted);
 *   - the heartbeat writes exactly as extensionHeartbeat.ts issues them through PostgREST (UPDATE scoped by user, org
 *     and product -> INSERT when none) keep one row per (user, org, product);
 *   - the presence read (org-scoped, last_seen window, product) returns only this company's fresh rows;
 *   - no client role gains a privilege through the column.
 */
import { db, seedTenants, ORG_A, ORG_B, inRollback, attempt, effect } from './setup';

const U1 = '00000000-0000-4000-8000-0000000e5e01';
const U2 = '00000000-0000-4000-8000-0000000e5e02';

/**
 * last_seen is `timestamp WITHOUT time zone` holding UTC wall time (the heartbeat writes a JS ISO string; Postgres drops
 * the 'Z'). The local replay cluster runs in a non-UTC zone, so every write and comparison here uses UTC wall time
 * explicitly, exactly as the writer and the presence read (an ISO 'since') do.
 */
const UTC_NOW = `(now() AT TIME ZONE 'UTC')`;
const insert = (org: string, user: string, product: string | null, token: string, lastSeen = UTC_NOW) =>
  effect(`INSERT INTO public.extension_sessions (user_id, org_id, session_token, last_seen, product, expires_at)
          VALUES ($1, $2, $3, ${lastSeen}, $4, now() + interval '1 day')`, [user, org, token, product]);
/** extensionHeartbeat.write: UPDATE ... WHERE user_id, org_id, product (= or IS NULL) RETURNING id */
async function heartbeat(org: string, user: string, product: string | null): Promise<'updated' | 'inserted'> {
  const where = product === null ? 'product IS NULL' : 'product = $3';
  const params = product === null ? [user, org] : [user, org, product];
  const { rowCount } = await db.query(
    `UPDATE public.extension_sessions SET last_seen = ${UTC_NOW}, updated_at = now() WHERE user_id = $1 AND org_id = $2 AND ${where}`, params);
  if (rowCount && rowCount > 0) return 'updated';
  const token = product ? `heartbeat:${user}:${org}:${product}` : `heartbeat:${user}:${org}`;
  expect(await insert(org, user, product, token)).toBe('ok');
  return 'inserted';
}

describe('extension_sessions.product (20270315000030)', () => {
  it('is nullable text; legacy rows (no product) are admitted', () => inRollback(async () => {
    await seedTenants();
    const { rows } = await db.query(`SELECT data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'extension_sessions' AND column_name = 'product'`);
    expect(rows).toEqual([{ data_type: 'text', is_nullable: 'YES' }]);
    expect(await insert(ORG_A, U1, null, 'legacy-1')).toBe('ok');
  }));
  it.each([['salesnav'], ['linkedin_engagement']])('admits %p (control for the refusal below)', (p) => inRollback(async () => {
    await seedTenants();
    expect(await attempt(`INSERT INTO public.extension_sessions (user_id, org_id, session_token, product) VALUES ($1, $2, $3, $4)`, [U1, ORG_A, `t-${p}`, p])).toBe('ok');
  }));
  it.each([['salesnav_admin'], ['SALESNAV'], ['']])('refuses a product the server cannot have issued (%p) with 23514', (p) => inRollback(async () => {
    await seedTenants();
    expect(await attempt(`INSERT INTO public.extension_sessions (user_id, org_id, session_token, product) VALUES ($1, $2, $3, $4)`, [U1, ORG_A, 't-bad', p])).toBe('23514');
  }));
  it('the heartbeat keeps ONE row per (user, org, product): engagement never refreshes the salesnav row', () => inRollback(async () => {
    await seedTenants();
    expect(await heartbeat(ORG_A, U1, 'salesnav')).toBe('inserted');
    await db.query(`UPDATE public.extension_sessions SET last_seen = ${UTC_NOW} - interval '20 minutes' WHERE product = 'salesnav'`);
    expect(await heartbeat(ORG_A, U1, 'linkedin_engagement')).toBe('inserted');
    expect(await heartbeat(ORG_A, U1, 'linkedin_engagement')).toBe('updated');
    expect(await heartbeat(ORG_A, U1, null)).toBe('inserted');
    const { rows } = await db.query(`SELECT product, last_seen > ${UTC_NOW} - interval '1 minute' AS fresh FROM public.extension_sessions
      WHERE user_id = $1 AND org_id = $2 ORDER BY product NULLS LAST`, [U1, ORG_A]);
    expect(rows).toEqual([{ product: 'linkedin_engagement', fresh: true }, { product: 'salesnav', fresh: false }, { product: null, fresh: true }]);
  }));
  it('the presence read returns only THIS company\'s fresh rows, with their product (tenant isolation)', () => inRollback(async () => {
    await seedTenants();
    await insert(ORG_A, U1, 'salesnav', 'a-sn');
    await insert(ORG_A, U2, 'linkedin_engagement', 'a-le');
    await insert(ORG_A, U2, 'salesnav', 'a-stale', `${UTC_NOW} - interval '20 minutes'`);
    await insert(ORG_B, U1, 'salesnav', 'b-sn');
    // extensionSessionsPresence: select user_id, last_seen, product .eq(org_id) .gte(last_seen, since) .order(last_seen desc)
    const since = new Date(Date.now() - 600_000).toISOString();
    const { rows } = await db.query(`SELECT user_id, product FROM public.extension_sessions WHERE org_id = $1 AND last_seen >= $2
      ORDER BY last_seen DESC, product LIMIT 50`, [ORG_A, since]);
    expect(rows.map((r) => `${r.user_id}:${r.product}`).sort()).toEqual([`${U1}:salesnav`, `${U2}:linkedin_engagement`].sort());
  }));
  it('no client role gains a privilege through the column; service_role can read and write it', async () => {
    for (const role of ['anon', 'authenticated']) {
      const { rows } = await db.query(`SELECT r.rolname FROM pg_roles r WHERE r.rolname = $1`, [role]);
      if (!rows.length) continue;
      for (const p of ['SELECT', 'INSERT', 'UPDATE']) {
        const { rows: q } = await db.query(`SELECT has_column_privilege($1, 'public.extension_sessions', 'product', $2) AS col,
          has_table_privilege($1, 'public.extension_sessions', $2) AS tbl`, [role, p]);
        expect(q[0].col && !q[0].tbl).toBe(false);
      }
    }
    const { rows: sr } = await db.query(`SELECT has_column_privilege('service_role', 'public.extension_sessions', 'product', 'UPDATE') AS u`);
    expect(sr[0].u).toBe(true);
  });
});
