/**
 * 20270316000090 salesnav_member_owner_release - on the real schema:
 *   - service_role may DELETE exactly ONE binding row with the conditional 4-column DELETE (server-login undo /
 *     Company Admin unlink), but still may NOT UPDATE or TRUNCATE bindings; client roles may not DELETE;
 *   - public.salesnav_release_member_owner(text, uuid): EXECUTE for service_role ONLY (not PUBLIC / anon /
 *     authenticated / authenticator), SECURITY INVOKER, search_path '';
 *   - released (no binding of the company names the member) / in_use (one does: nothing written) /
 *     other_company (another company's row is never deleted, its bindings untouched) / absent (unknown or NULL).
 * Every assertion that expects a refusal has a control that is accepted. The two-session race (row lock vs. the
 * binding insert's FK KEY SHARE) is proven by the throwaway replay (relOWN/replay/replay.sh, CONCURRENCY section):
 * this suite runs on ONE connection inside one transaction and cannot interleave two sessions.
 */
import { db, seedTenants, ORG_A, ORG_B, inRollback, attempt, effect } from './setup';

const M1 = 'ACoAAAsnoTest00001';
const M2 = 'ACoAAAsnoTest00002';
const U1 = '00000000-0000-4000-8000-0000000000a1';
const U2 = '00000000-0000-4000-8000-0000000000a2';
const FN = 'public.salesnav_release_member_owner(text, uuid)';

const own = (member: string, org: string) =>
  effect('INSERT INTO public.salesnav_member_owner (member_id, organization_id) VALUES ($1, $2)', [member, org]);
const bind = (org: string, transport: string, member: string, user = U1) =>
  effect('INSERT INTO public.salesnav_member_bindings (organization_id, user_id, transport, member_id) VALUES ($1, $2, $3, $4)',
    [org, user, transport, member]);
const count = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0].n as number;
const owners = (member: string) => count('SELECT count(*)::int n FROM public.salesnav_member_owner WHERE member_id = $1', [member]);
const bindings = (member: string) => count('SELECT count(*)::int n FROM public.salesnav_member_bindings WHERE member_id = $1', [member]);
/** Call the RPC as service_role (the INVOKER caller) and return its code; the role is reset afterwards. */
const release = async (member: string | null, org: string | null): Promise<string> => {
  await db.query('SET LOCAL ROLE service_role');
  try {
    const { rows } = await db.query('SELECT public.salesnav_release_member_owner($1::text, $2::uuid) AS r', [member, org]);
    return rows[0].r;
  } finally {
    await db.query('RESET ROLE');
  }
};

describe('bindings: service_role may DELETE one row, but still not UPDATE (090)', () => {
  it('the conditional 4-column DELETE removes exactly ONE binding', () => inRollback(async () => {
    await seedTenants();
    await own(M1, ORG_A);
    expect(await bind(ORG_A, 'extension', M1, U1)).toBe('ok');
    expect(await bind(ORG_A, 'rpa', M1, U1)).toBe('ok');
    expect(await bind(ORG_A, 'extension', M1, U2)).toBe('ok');
    expect(await bindings(M1)).toBe(3);   // the scenario exists before the delete
    await db.query('SET LOCAL ROLE service_role');
    const res = await db.query(
      `DELETE FROM public.salesnav_member_bindings
        WHERE organization_id = $1 AND user_id = $2 AND transport = $3 AND member_id = $4`, [ORG_A, U1, 'rpa', M1]);
    expect(res.rowCount).toBe(1);
    await db.query('RESET ROLE');
    expect(await bindings(M1)).toBe(2);
  }));

  it('service_role may NOT UPDATE or TRUNCATE a binding', () => inRollback(async () => {
    await seedTenants();
    await own(M1, ORG_A);
    expect(await bind(ORG_A, 'extension', M1)).toBe('ok');
    await db.query('SET LOCAL ROLE service_role');
    expect(await attempt('UPDATE public.salesnav_member_bindings SET bound_at = now() WHERE member_id = $1', [M1])).toBe('42501');
    expect(await attempt('TRUNCATE public.salesnav_member_bindings')).toBe('42501');
    // control: on the same table and row, the privileges it does have are accepted
    expect(await attempt('SELECT * FROM public.salesnav_member_bindings WHERE member_id = $1', [M1])).toBe('ok');
    expect(await attempt('DELETE FROM public.salesnav_member_bindings WHERE member_id = $1', [M1])).toBe('ok');
  }));

  it('the catalog: service_role holds exactly SELECT, INSERT, DELETE on bindings; owner keeps SELECT, INSERT, UPDATE, DELETE', async () => {
    const { rows } = await db.query(`
      SELECT c.relname, string_agg(a.privilege_type, ',' ORDER BY a.privilege_type) privs
        FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE c.oid IN ('public.salesnav_member_bindings'::regclass, 'public.salesnav_member_owner'::regclass)
         AND a.grantee = 'service_role'::regrole
       GROUP BY c.relname ORDER BY c.relname`);
    expect(rows).toEqual([
      { relname: 'salesnav_member_bindings', privs: 'DELETE,INSERT,SELECT' },
      { relname: 'salesnav_member_owner', privs: 'DELETE,INSERT,SELECT,UPDATE' },
    ]);
  });

  it.each(['anon', 'authenticated'])('%s may not DELETE a binding', (role) => inRollback(async () => {
    const roleExists = (await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount === 1;
    expect(roleExists).toBe(true);   // the refusal below must be about privilege, not a missing role
    await db.query(`SET LOCAL ROLE ${role}`);
    expect(await attempt('DELETE FROM public.salesnav_member_bindings')).toBe('42501');
  }));
});

describe('salesnav_release_member_owner: EXECUTE is service_role only', () => {
  it('catalog: PUBLIC / anon / authenticated / authenticator cannot EXECUTE; service_role can', async () => {
    const { rows } = await db.query(`
      SELECT has_function_privilege('public', $1, 'EXECUTE') pub, has_function_privilege('anon', $1, 'EXECUTE') anon,
             has_function_privilege('authenticated', $1, 'EXECUTE') auth, has_function_privilege('authenticator', $1, 'EXECUTE') authr,
             has_function_privilege('service_role', $1, 'EXECUTE') srv`, [FN]);
    expect(rows[0]).toEqual({ pub: false, anon: false, auth: false, authr: false, srv: true });
  });

  it('catalog: SECURITY INVOKER, search_path pinned empty, VOLATILE', async () => {
    const { rows } = await db.query(
      `SELECT prosecdef, proconfig, provolatile FROM pg_proc WHERE oid = to_regprocedure($1)`, [FN]);
    expect(rows).toEqual([{ prosecdef: false, proconfig: ['search_path=""'], provolatile: 'v' }]);
  });

  it.each(['anon', 'authenticated'])('%s calling the RPC is refused', (role) => inRollback(async () => {
    await seedTenants();
    await own(M1, ORG_A);
    const roleExists = (await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount === 1;
    expect(roleExists).toBe(true);
    await db.query(`SET LOCAL ROLE ${role}`);
    expect(await attempt('SELECT public.salesnav_release_member_owner($1, $2)', [M1, ORG_A])).toBe('42501');
    await db.query('RESET ROLE');
    expect(await owners(M1)).toBe(1);
  }));

  it('control: service_role calling the same RPC is accepted', () => inRollback(async () => {
    await seedTenants();
    await own(M1, ORG_A);
    expect(await release(M1, ORG_A)).toBe('released');
  }));
});

describe('salesnav_release_member_owner: released / in_use / other_company / absent', () => {
  it('released: no binding of the company names the member -> the owner row is gone', () => inRollback(async () => {
    await seedTenants();
    expect(await own(M1, ORG_A)).toBe('ok');
    expect(await owners(M1)).toBe(1);
    expect(await release(M1, ORG_A)).toBe('released');
    expect(await owners(M1)).toBe(0);
    expect(await own(M1, ORG_B)).toBe('ok');   // and another company may now claim it
  }));

  it('in_use: a binding of the same company names the member -> nothing written', () => inRollback(async () => {
    await seedTenants();
    await own(M1, ORG_A);
    expect(await bind(ORG_A, 'extension', M1)).toBe('ok');
    expect(await release(M1, ORG_A)).toBe('in_use');
    expect(await owners(M1)).toBe(1);
    expect(await bindings(M1)).toBe(1);
  }));

  it('control: after the one binding is unlinked, the same release is accepted', () => inRollback(async () => {
    await seedTenants();
    await own(M1, ORG_A);
    await bind(ORG_A, 'extension', M1);
    await db.query('SET LOCAL ROLE service_role');
    expect(await effect(
      `DELETE FROM public.salesnav_member_bindings
        WHERE organization_id = $1 AND user_id = $2 AND transport = $3 AND member_id = $4`, [ORG_A, U1, 'extension', M1])).toBe('ok');
    await db.query('RESET ROLE');
    expect(await release(M1, ORG_A)).toBe('released');
    expect(await owners(M1)).toBe(0);
  }));

  it('other_company: company A never releases company B\'s member, bound or not; B\'s binding untouched', () => inRollback(async () => {
    await seedTenants();
    await own(M1, ORG_B);
    expect(await bind(ORG_B, 'rpa', M1, U2)).toBe('ok');
    await own(M2, ORG_B);   // no binding: the case in_use alone would not protect
    expect(await release(M1, ORG_A)).toBe('other_company');
    expect(await release(M2, ORG_A)).toBe('other_company');
    expect(await owners(M1)).toBe(1);
    expect(await owners(M2)).toBe(1);
    expect(await bindings(M1)).toBe(1);
  }));

  it('control: company B releases its own unbound member', () => inRollback(async () => {
    await seedTenants();
    await own(M2, ORG_B);
    expect(await release(M2, ORG_B)).toBe('released');
    expect(await owners(M2)).toBe(0);
  }));

  it.each([
    ['an unknown member', 'ACoAAAsnoTest99999', ORG_A],
    ['a NULL member', null, ORG_A],
    ['a NULL company', M1, null],
  ])('absent: %s -> nothing written', (_l, member, org) => inRollback(async () => {
    await seedTenants();
    await own(M1, ORG_A);
    expect(await release(member as string | null, org as string | null)).toBe('absent');
    expect(await owners(M1)).toBe(1);
  }));
});
