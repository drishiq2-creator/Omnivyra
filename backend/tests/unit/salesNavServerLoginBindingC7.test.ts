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

describe('B-2b (SN Agent C): undoAfterSave removes ONLY what this sign-in wrote (never an existing binding)', () => {
  const noRevokes = () => { const q: any = { select: () => q, eq: () => q, is: () => q, gte: () => q, order: () => q, limit: async () => ({ data: [], error: null }) }; return q; };
  const setup = () => {
    const db = fakeDb();
    const table = (n: string) => (n === 'audit_events' ? noRevokes() : db.table(n));
    const revoke = jest.fn(async (..._a: unknown[]) => ({ credentials_deleted: true }));
    const hooks = hooksForToken({ organization_id: ORG, user_id: U, issued_at: Date.now() } as never, { table, admin: async () => true, revoke: revoke as never });
    return { db, hooks, revoke };
  };
  const rpaRows = (db: ReturnType<typeof fakeDb>) => db.t.salesnav_member_bindings.filter((r) => r.transport === 'rpa');

  it('a FRESH bind (this sign-in wrote the binding and claimed the owner) -> its binding removed, the OWNER ROW KEPT (CT 12-08), the sealed row revoked, ok', async () => {
    const { db, hooks, revoke } = setup();
    expect(await hooks.afterSave!(M1)).toEqual({ ok: true });
    expect(rpaRows(db)).toHaveLength(1);                                         // CONTROL: the bind was written
    expect(db.t.salesnav_member_owner).toEqual([expect.objectContaining({ member_id: M1, organization_id: ORG })]);
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: true });
    expect(rpaRows(db)).toEqual([]);
    // CT 12-08: undo never deletes the owner row (its FK cascade could take a binding another user wrote meanwhile);
    // the owner row is left to the explicit disconnect / unlink flow
    expect(db.t.salesnav_member_owner).toEqual([expect.objectContaining({ member_id: M1, organization_id: ORG })]);
    expect(revoke).toHaveBeenCalledWith(
      { organizationId: ORG, platform: 'linkedin', providerAccountId: M1, purpose: 'salesnav_read' },
      { actorUserId: U, source: 'salesnav_server_login:ended_during_bind' },
    );
  });

  it('CONTROL: a binding that EXISTED before this sign-in (an earlier server login, same member) is never removed', async () => {
    const { db, hooks, revoke } = setup();
    await bindServerLoginMember(ctx(), M1, { table: db.table });                 // the earlier sign-in's binding
    const before = JSON.stringify(db.t.salesnav_member_bindings) + JSON.stringify(db.t.salesnav_member_owner);
    expect(await hooks.afterSave!(M1)).toEqual({ ok: true });                    // a no-op bind (same member)
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: true });
    expect(JSON.stringify(db.t.salesnav_member_bindings) + JSON.stringify(db.t.salesnav_member_owner)).toBe(before);
    expect(revoke).toHaveBeenCalledTimes(1);                                     // the sealed row is still revoked
  });

  it('CONTROL: an owner row another user of the company holds a binding under is never removed (only this rpa row is)', async () => {
    const { db, hooks } = setup();
    await bindSalesNavMember(ctx(ORG, U2), 'extension', M1, { table: db.table }); // U2 claimed the owner
    expect(await hooks.afterSave!(M1)).toEqual({ ok: true });
    expect(rpaRows(db)).toHaveLength(1);
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: true });
    expect(rpaRows(db)).toEqual([]);
    expect(db.t.salesnav_member_bindings).toEqual([expect.objectContaining({ user_id: U2, transport: 'extension', member_id: M1 })]);
    expect(db.t.salesnav_member_owner).toEqual([expect.objectContaining({ member_id: M1, organization_id: ORG })]);
  });

  it('CT 12-08 (owner-row cascade TOCTOU): undo NEVER issues a DELETE on salesnav_member_owner; its one DELETE is the conditional binding delete', async () => {
    const db = fakeDb();
    const deletes: Array<{ table: string; filters: Array<[string, unknown]> }> = [];
    const spy = (name: string) => {
      const inner = db.table(name);
      return new Proxy(inner, { get(t, k) {
        if (k !== 'delete') return (t as any)[k];
        return (...a: unknown[]) => {
          const rec = { table: name, filters: [] as Array<[string, unknown]> };
          deletes.push(rec);
          const q: any = (t as any).delete(...a);
          const wrap = (x: any): any => new Proxy(x, { get(tt, kk) {
            if (kk === 'eq') return (c: string, v: unknown) => { rec.filters.push([c, v]); return wrap(tt.eq(c, v)); };
            return typeof tt[kk] === 'function' ? tt[kk].bind(tt) : tt[kk];
          } });
          return wrap(q);
        };
      } });
    };
    const table = (n: string) => (n === 'audit_events' ? noRevokes() : spy(n));
    const revoke = jest.fn(async () => ({ credentials_deleted: true }));
    const hooks = hooksForToken({ organization_id: ORG, user_id: U, issued_at: Date.now() } as never, { table, admin: async () => true, revoke: revoke as never });
    expect(await hooks.afterSave!(M1)).toEqual({ ok: true });
    expect(db.t.salesnav_member_owner).toHaveLength(1);                         // CONTROL: this sign-in claimed the owner
    deletes.length = 0;
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: true });
    expect(deletes.map((d) => d.table)).toEqual(['salesnav_member_bindings']);
    expect(Object.fromEntries(deletes[0].filters)).toEqual({ organization_id: ORG, user_id: U, transport: 'rpa', member_id: M1 });
  });

  // G N-5: renamed - this fake runs the writes one after another and has no FK cascade, so it pins the SEQUENTIAL case
  // only (it passed on the pre-fix code too). The race itself is proven on PostgreSQL: 090 replay concurrency case C4
  // (C:/tmp/release-prep/relOWN/replay) and G's probe g-snc-3702dbc4e-*.
  it('sequential pin (race: 090 replay C4): a binding another user wrote after this bind is untouched by the undo, and the owner row stays', async () => {
    const { db, hooks } = setup();
    expect(await hooks.afterSave!(M1)).toEqual({ ok: true });                    // this sign-in claims the owner
    await bindSalesNavMember(ctx(ORG, U2), 'extension', M1, { table: db.table }); // U2 binds under that owner meanwhile
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: true });
    expect(rpaRows(db)).toEqual([]);
    expect(db.t.salesnav_member_bindings).toEqual([expect.objectContaining({ user_id: U2, transport: 'extension', member_id: M1 })]);
    expect(db.t.salesnav_member_owner).toEqual([expect.objectContaining({ member_id: M1, organization_id: ORG })]);
  });

  it('G N-6 (M11 pin): the binding removal FAILS -> undo is NOT ok (revoke_not_proven) even though the sealed row was revoked; CONTROL: it succeeds -> ok', async () => {
    const db = fakeDb();
    let failDelete = true;
    const table = (n: string) => {
      if (n === 'audit_events') return noRevokes();
      const b = db.table(n);
      if (n === 'salesnav_member_bindings') {
        const realDelete = b.delete;
        b.delete = (...a: unknown[]) => (failDelete
          ? (() => { const c: any = { eq: () => c, then: (r: any) => Promise.resolve({ data: null, error: { code: '42501' }, status: 403 }).then(r) }; return c; })()
          : realDelete(...a));
      }
      return b;
    };
    const revoke = jest.fn(async (..._a: unknown[]) => ({ credentials_deleted: true }));
    const hooks = hooksForToken({ organization_id: ORG, user_id: U, issued_at: Date.now() } as never, { table, admin: async () => true, revoke: revoke as never });
    expect(await hooks.afterSave!(M1)).toEqual({ ok: true });
    expect(rpaRows(db)).toHaveLength(1);                                         // the scenario exists: this sign-in wrote it
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: false, code: 'revoke_not_proven' });
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(rpaRows(db)).toHaveLength(1);                                         // still there - and reported, not hidden
    failDelete = false;
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: true });         // CONTROL: the retry removes it
    expect(rpaRows(db)).toEqual([]);
  });

  it('the sealed row revoke is not proven -> { ok: false, revoke_not_proven } (the binding written is still removed)', async () => {
    const { db, hooks, revoke } = setup();
    revoke.mockImplementation(async () => ({ credentials_deleted: false }));
    await hooks.afterSave!(M1);
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: false, code: 'revoke_not_proven' });
    expect(rpaRows(db)).toEqual([]);
  });

  it('undo without a prior successful bind by this sign-in -> removes nothing, still revokes the sealed row', async () => {
    const { db, hooks, revoke } = setup();
    await bindServerLoginMember(ctx(), M1, { table: db.table });
    const before = JSON.stringify(db.t);
    expect(await (hooks as any).undoAfterSave(M1)).toEqual({ ok: true });
    expect(JSON.stringify(db.t)).toBe(before);
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});
