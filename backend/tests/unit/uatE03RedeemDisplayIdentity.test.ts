/**
 * RC7 / UAT-03 (owner 2026-12-03): the redeem sends the extension popup the company and user NAMES of the claim's own
 * (user, org); best effort - an unreadable name is null, never a failed pairing, never someone else's name.
 */
jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: () => { throw new Error('not used'); } } }));
import { redeemDisplayIdentity } from '../../../pages/api/extension/redeem';

const ORG = 'org-1';
const USER = 'user-1';
function db(rows: { companies?: Record<string, unknown>[]; users?: Record<string, unknown>[] }, fail: string | null = null) {
  return {
    from: (t: string) => {
      const filters: Array<[string, unknown]> = [];
      const q: any = {
        select: () => q,
        eq: (c: string, v: unknown) => { filters.push([c, v]); return q; },
        maybeSingle: async () => {
          if (fail === t) return { data: null, error: { message: 'boom' } };
          const list = (rows as any)[t] ?? [];
          return { data: list.find((r: any) => filters.every(([c, v]) => r[c] === v)) ?? null, error: null };
        },
      };
      return q;
    },
  };
}

it('names for the claim\'s own company and user', async () => {
  const d = db({ companies: [{ id: 'org-2', name: 'Other' }, { id: ORG, name: ' Omnivyra ' }], users: [{ id: USER, name: 'Kuldeep Rawat', email: 'k@x' }] });
  expect(await redeemDisplayIdentity(USER, ORG, d)).toEqual({ company_name: 'Omnivyra', user_name: 'Kuldeep Rawat' });
});
it('no user name -> the email; nothing -> null', async () => {
  expect(await redeemDisplayIdentity(USER, ORG, db({ users: [{ id: USER, name: null, email: 'k@x' }] }))).toEqual({ company_name: null, user_name: 'k@x' });
});
it.each(['companies', 'users'])('a failed %s read is null for that name only (never a failed pairing)', async (t) => {
  const d = db({ companies: [{ id: ORG, name: 'Omnivyra' }], users: [{ id: USER, name: 'K' }] }, t);
  const r = await redeemDisplayIdentity(USER, ORG, d);
  expect(r[t === 'companies' ? 'company_name' : 'user_name']).toBeNull();
  expect(r[t === 'companies' ? 'user_name' : 'company_name']).not.toBeNull();
});
it('a client that throws is null, not an exception', async () => {
  await expect(redeemDisplayIdentity(USER, ORG, { from: () => { throw new Error('x'); } })).resolves.toEqual({ company_name: null, user_name: null });
});

it('W-5: a slow database never delays the redeem - past the bound the names are null', async () => {
  const slow = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => new Promise((r) => setTimeout(() => r({ data: { name: 'late' }, error: null }), 2000)) }) }) }) };
  const t0 = Date.now();
  expect(await redeemDisplayIdentity(USER, ORG, slow, 100)).toEqual({ company_name: null, user_name: null });
  expect(Date.now() - t0).toBeLessThan(1000);
});
it('W-5 CONTROL: inside the bound the names arrive', async () => {
  const quick = { from: (t: string) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: t === 'companies' ? { name: 'Omnivyra' } : { name: 'K' }, error: null }) }) }) }) };
  expect(await redeemDisplayIdentity(USER, ORG, quick, 100)).toEqual({ company_name: 'Omnivyra', user_name: 'K' });
});
