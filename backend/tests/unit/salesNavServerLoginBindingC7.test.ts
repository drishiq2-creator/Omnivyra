/**
 * C7: the member bound by the SERVER-BROWSER sign-in (salesnav_member_bindings, transport 'rpa' - allowed by 073's
 * CHECK, no migration). It must agree with the user's extension binding (and the reverse), and the Control Plane, the
 * reservation and the account gate accept a member bound either way (activeExtensionBinding = withServerLoginBindings).
 * Shared fake 073 store (helpers/salesNavFakeDb: the same keys as the migration). Each refusal has a control.
 */
import {
  activeExtensionBinding, bindServerLoginMember, checkServerLoginMember, salesNavStoreBindingPort, withServerLoginBindings,
} from '../../services/salesNav/memberBinding';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { submitSalesNavExtraction } from '../../services/automationControlPlane/salesNavEngineSelection';
import { hooksForToken } from '../../workers/remoteLoginWiring';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

const ORG = 'org-c7'; const ORG2 = 'org-c7-other';
const U = 'user-c7'; const U2 = 'user-c7-b';
const M1 = 'ACoAAAc7serverLogin01'; const M2 = 'ACoAAAc7serverLogin02';
const ctx = (org = ORG, user = U) => ({ organizationId: org, initiatedBy: user });
const NOW = new Date('2026-12-07T12:00:00Z');

describe('C7: checkServerLoginMember (before anything is saved)', () => {
  it('no binding -> ok; the SAME member bound on the extension -> ok', async () => {
    const db = fakeDb();
    expect(await checkServerLoginMember(ORG, U, M1, salesNavStoreBindingPort, { table: db.table })).toEqual({ ok: true });
    await bindSalesNavMember(ctx(), 'extension', M1, { table: db.table });
    expect(await checkServerLoginMember(ORG, U, M1, salesNavStoreBindingPort, { table: db.table })).toEqual({ ok: true });
  });
  it('the extension binds ANOTHER member -> member_mismatch (409 at the session: nothing saved)', async () => {
    const db = fakeDb();
    await bindSalesNavMember(ctx(), 'extension', M2, { table: db.table });
    expect(await checkServerLoginMember(ORG, U, M1, salesNavStoreBindingPort, { table: db.table })).toEqual({ ok: false, code: 'member_mismatch' });
  });
  it('an earlier server login bound ANOTHER member -> member_mismatch', async () => {
    const db = fakeDb();
    await bindServerLoginMember(ctx(), M2, { table: db.table });
    expect(await checkServerLoginMember(ORG, U, M1, salesNavStoreBindingPort, { table: db.table })).toEqual({ ok: false, code: 'member_mismatch' });
  });
  it('an unreadable store -> binding_unreadable (never ok)', async () => {
    const db = fakeDb({ failTable: 'salesnav_member_bindings', failOp: 'select' });
    expect(await checkServerLoginMember(ORG, U, M1, salesNavStoreBindingPort, { table: db.table })).toEqual({ ok: false, code: 'binding_unreadable' });
  });
});

describe('C7: bindServerLoginMember (transport rpa, the store rules)', () => {
  it('binds once; the same member again is a no-op success; another member is account_binding_conflict', async () => {
    const db = fakeDb();
    expect(await bindServerLoginMember(ctx(), M1, { table: db.table })).toEqual({ bound: true });
    expect(db.t.salesnav_member_bindings).toEqual([expect.objectContaining({ organization_id: ORG, user_id: U, transport: 'rpa', member_id: M1 })]);
    expect(await bindServerLoginMember(ctx(), M1, { table: db.table })).toEqual({ bound: true });
    expect(await bindServerLoginMember(ctx(), M2, { table: db.table })).toEqual({ bound: false, reason: 'account_binding_conflict' });
  });
  it('a member another company owns -> member_owned_by_another_company', async () => {
    const db = fakeDb();
    await bindServerLoginMember(ctx(ORG2, U2), M1, { table: db.table });
    expect(await bindServerLoginMember(ctx(), M1, { table: db.table })).toEqual({ bound: false, reason: 'member_owned_by_another_company' });
  });
});

describe('C7: the binding port accepts a member bound by the server login', () => {
  it('memberFor: the extension binding first, else the server-login one; boundInCompany: either', async () => {
    const db = fakeDb();
    const port = withServerLoginBindings(salesNavStoreBindingPort);
    expect(await port.memberFor(ORG, U, { table: db.table })).toBeNull();
    await bindServerLoginMember(ctx(), M1, { table: db.table });
    expect(await port.memberFor(ORG, U, { table: db.table })).toBe(M1);
    expect(await port.boundInCompany(ORG, M1, { table: db.table })).toBe(true);
    // CONTROL: the plain extension port does not see it
    expect(await salesNavStoreBindingPort.memberFor(ORG, U, { table: db.table })).toBeNull();
    expect(await salesNavStoreBindingPort.boundInCompany(ORG, M1, { table: db.table })).toBe(false);
  });
  it('the extension cannot bind ANOTHER member while the server login names one (control: the same member binds)', async () => {
    const db = fakeDb();
    await bindServerLoginMember(ctx(), M1, { table: db.table });
    expect(await activeExtensionBinding.bind(ctx(), M2, { table: db.table })).toEqual({ bound: false, reason: 'account_binding_conflict' });
    expect(await activeExtensionBinding.bind(ctx(), M1, { table: db.table })).toEqual({ bound: true });
  });
  it('the Control Plane resolves a server-login-only member (control: no binding -> member_unresolved)', async () => {
    const db = fakeDb();
    const quota = jest.fn(async () => ({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 }));
    const store = { table: db.table, rpc: leaseRpc(db, quota as never, () => NOW) as never, now: () => NOW };
    const deps = {
      gate: async () => ({ allowed: true, reason: 'cleared' }), governance: (async (_c: unknown, _t: unknown, g: any) => g) as never,
      presence: { liveSessions: async () => [] }, store, entitlement: { decide: async () => ({ decision: 'allowed' as const }) },
      emit: async () => undefined, memberCooldown: async () => ({ cooling: false as const }),
    };
    const req = { v: 1, source: 'manual', organizationId: ORG, actingUserId: U, workflow: null, idempotencyKey: null,
      requestedPolicy: 'interactive', provider: 'linkedin_sales_navigator', url: 'https://www.linkedin.com/sales/lists/people/777' } as never;
    expect(await submitSalesNavExtraction(req, deps as never)).toMatchObject({ outcome: 'refused', reason: 'member_unresolved' });
    await bindServerLoginMember(ctx(), M1, { table: db.table });
    expect(await submitSalesNavExtraction(req, deps as never)).not.toMatchObject({ reason: 'member_unresolved' });
    expect(db.t.salesnav_extraction_runs).toEqual([expect.objectContaining({ member_id: M1 })]);
  });
});

describe('C7: the worker wiring hooks the binding around the save', () => {
  it('beforeSave refuses a mismatching member; afterSave binds (transport rpa)', async () => {
    const db = fakeDb();
    await bindSalesNavMember(ctx(), 'extension', M2, { table: db.table });
    // the disconnect signal (audit_events) is read first: none recorded here
    const noRevokes = () => { const q: any = { select: () => q, eq: () => q, is: () => q, gte: () => q, order: () => q, limit: async () => ({ data: [], error: null }) }; return q; };
    const table = (n: string) => (n === 'audit_events' ? noRevokes() : db.table(n));
    const hooks = hooksForToken({ organization_id: ORG, user_id: U, issued_at: Date.now() } as never, { table, admin: async () => true });
    expect(await hooks.beforeSave!(M1)).toEqual({ ok: false, code: 'member_mismatch' });
    expect(await hooks.beforeSave!(M2)).toEqual({ ok: true });                       // control
    await hooks.afterSave!(M2);
    expect(db.t.salesnav_member_bindings.filter((r) => r.transport === 'rpa')).toEqual([expect.objectContaining({ member_id: M2, user_id: U })]);
  });
});

describe('G-FLOW N-2 pin: the extension bind fails CLOSED when the server-login binding cannot be read', () => {
  it('rpa binding read error -> store_unreadable (the route answers 503, not 409 and not a bind); CONTROL: readable -> binds', async () => {
    const db = fakeDb();
    const rpaReadFails = (name: string) => {
      const inner = db.table(name);
      if (name !== 'salesnav_member_bindings') return inner;
      let rpa = false;
      const q: any = new Proxy(inner, { get(t, k) {
        if (k === 'eq') return (c: string, v: unknown) => { if (c === 'transport' && v === 'rpa') rpa = true; (t as any).eq(c, v); return q; };
        if (k === 'select') return (c?: string) => { (t as any).select(c); return q; };
        if (k === 'limit') return (n: number) => (rpa ? Promise.resolve({ data: null, error: { message: 'down' }, status: 500 }) : (t as any).limit(n));
        return (t as any)[k];
      } });
      return q;
    };
    expect(await activeExtensionBinding.bind(ctx(), M1, { table: rpaReadFails })).toEqual({ bound: false, reason: 'store_unreadable' });
    expect(db.t.salesnav_member_bindings).toEqual([]);
    expect(await activeExtensionBinding.bind(ctx(), M1, { table: db.table })).toEqual({ bound: true });
  });
});
