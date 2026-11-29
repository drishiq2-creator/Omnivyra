/**
 * Agent D (2026-11-29) - SESSION-AVAILABILITY.md H-1..H-6: the heartbeat is THROTTLED and its product comes only from
 * the signed token.
 *   - a flood of signed calls from one session writes the row at most once per HEARTBEAT_COALESCE_SECONDS
 *     (layer 1: in-process memory, no I/O; layer 2: the conditional UPDATE when another instance wrote it);
 *   - a later-expiring token (a re-paired session) is recorded at once; an earlier-expiring one is not;
 *   - the tenant cap bounds new rows per company; another company is unaffected;
 *   - a body / header / query never sets the product; the verified session does.
 * Every refusal is paired with a control showing the scenario exists and the same call writes when it should.
 */
import {
  HEARTBEAT_COALESCE_SECONDS, HEARTBEAT_ORG_INSERTS_PER_HOUR, recordExtensionHeartbeat, type HeartbeatMemo,
} from '../../services/extensionHeartbeat';
import {
  EXTENSION_POLL_JITTER_SECONDS, EXTENSION_POLL_PERIOD_SECONDS, UNATTENDED_FRESH_SECONDS,
} from '../../services/sessionAvailability/windows';
import { openRunHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { rowsTable, type Row } from '../helpers/controlTowerDoubles';

const ORG = 'org-hb-a';
const ORG_B = 'org-hb-b';
const U1 = 'user-hb-1';
const T0 = new Date('2026-11-29T10:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const EXP = T0.getTime() + 12 * 3600_000;
const sn = (over: Partial<{ userId: string; orgId: string; product: unknown; expiresAt: unknown }> = {}) =>
  ({ userId: U1, orgId: ORG, product: 'salesnav', expiresAt: EXP, ...over });
const freshMemo = (): HeartbeatMemo => ({ writes: new Map(), orgInserts: new Map() });
const writes = (t: ReturnType<typeof rowsTable>) => t.calls.filter((c) => c.op === 'insert' || c.op === 'update');
const rowWrites = (t: ReturnType<typeof rowsTable>) => t.calls.filter((c) => c.op === 'insert').length
  + t.calls.filter((c) => c.op === 'update').length;

describe('heartbeat flooding is throttled', () => {
  it('1 000 signed calls inside the window: ONE insert, then coalesced in memory with no I/O at all', async () => {
    const t = rowsTable([]);
    const out: string[] = [];
    for (let i = 0; i < 1000; i++) out.push(await recordExtensionHeartbeat(sn(), { table: t.table, now: () => at(i * 25) }));
    expect(out[0]).toBe('inserted');
    expect(out.slice(1).every((o) => o === 'coalesced')).toBe(true);
    expect(t.rows).toHaveLength(1);
    expect(t.calls).toHaveLength(3);                                   // due-update, existence select, insert - then nothing
    expect(t.rows[0].last_seen).toBe(T0.toISOString());
  });
  it('CONTROL: the same session after the window writes again (the flood refusal is about time, not the session)', async () => {
    const t = rowsTable([]);
    expect(await recordExtensionHeartbeat(sn(), { table: t.table, now: () => T0 })).toBe('inserted');
    expect(await recordExtensionHeartbeat(sn(), { table: t.table, now: () => at(HEARTBEAT_COALESCE_SECONDS * 1000 - 1) })).toBe('coalesced');
    expect(await recordExtensionHeartbeat(sn(), { table: t.table, now: () => at(HEARTBEAT_COALESCE_SECONDS * 1000) })).toBe('updated');
    expect(t.rows[0].last_seen).toBe(at(HEARTBEAT_COALESCE_SECONDS * 1000).toISOString());
  });
  it('layer 2 (another instance wrote it - no shared memory): the conditional UPDATE changes nothing inside the window', async () => {
    const t = rowsTable([]);
    expect(await recordExtensionHeartbeat(sn(), { table: t.table, now: () => T0, memo: freshMemo() })).toBe('inserted');
    for (let i = 1; i <= 20; i++) {
      expect(await recordExtensionHeartbeat(sn(), { table: t.table, now: () => at(i * 1000), memo: freshMemo() })).toBe('coalesced');
    }
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0].last_seen).toBe(T0.toISOString());               // never moved by the 20 instances
    expect(t.calls.filter((c) => c.op === 'insert')).toHaveLength(1);
    // CONTROL: a cold instance after the window does write
    expect(await recordExtensionHeartbeat(sn(), { table: t.table, now: () => at(31_000), memo: freshMemo() })).toBe('updated');
    expect(t.rows[0].last_seen).toBe(at(31_000).toISOString());
  });
  it('a concurrent first heartbeat (unique token already inserted) is coalesced, never a failure or a second row', async () => {
    const t = rowsTable([]);
    const table = (n: string) => {
      const b = t.table(n);
      const insert = b.insert;
      b.insert = (row: Row) => { insert(row); return { then: (ok: any) => Promise.resolve({ data: null, error: { code: '23505' } }).then(ok) }; };
      return b;
    };
    expect(await recordExtensionHeartbeat(sn(), { table, now: () => T0 })).toBe('coalesced');
  });
  it('a later-expiring token (re-paired) is recorded inside the window; an earlier-expiring one is not', async () => {
    const t = rowsTable([]);
    await recordExtensionHeartbeat(sn(), { table: t.table, now: () => T0 });
    expect(t.rows[0].expires_at).toBe(new Date(EXP).toISOString());
    expect(await recordExtensionHeartbeat(sn({ expiresAt: EXP - 3600_000 }), { table: t.table, now: () => at(5000) })).toBe('coalesced');
    expect(t.rows[0].expires_at).toBe(new Date(EXP).toISOString());
    expect(await recordExtensionHeartbeat(sn({ expiresAt: EXP + 3600_000 }), { table: t.table, now: () => at(6000) })).toBe('updated');
    expect(t.rows[0].expires_at).toBe(new Date(EXP + 3600_000).toISOString());
    // a flood alternating the two tokens writes no more (the later one is recorded; the earlier never lowers it)
    const before = rowWrites(t);
    for (let i = 0; i < 50; i++) {
      await recordExtensionHeartbeat(sn({ expiresAt: i % 2 ? EXP - 3600_000 : EXP + 3600_000 }), { table: t.table, now: () => at(7000 + i * 100) });
    }
    expect(rowWrites(t)).toBe(before);
  });
  it('an expired / missing / non-numeric expiry never moves expires_at (the insert keeps the +24 h placeholder)', async () => {
    const t = rowsTable([]);
    await recordExtensionHeartbeat(sn({ expiresAt: 'tomorrow' }), { table: t.table, now: () => T0 });
    expect(t.rows[0].expires_at).toBe(new Date(T0.getTime() + 24 * 3600_000).toISOString());
    expect(writes(t).find((c) => c.op === 'update')!.payload).not.toHaveProperty('expires_at');
  });
  it('the freshness budget: poll period + jitter + coalescing stays inside the unattended window', () => {
    expect(EXTENSION_POLL_PERIOD_SECONDS + EXTENSION_POLL_JITTER_SECONDS + HEARTBEAT_COALESCE_SECONDS).toBeLessThan(UNATTENDED_FRESH_SECONDS);
  });
});

describe('tenant-level abuse protection (new rows per company per hour)', () => {
  it(`the ${HEARTBEAT_ORG_INSERTS_PER_HOUR + 1}th new row of one company is suppressed; another company is not; the window resets`, async () => {
    const t = rowsTable([]);
    for (let i = 0; i < HEARTBEAT_ORG_INSERTS_PER_HOUR; i++) {
      expect(await recordExtensionHeartbeat(sn({ userId: `u-${i}` }), { table: t.table, now: () => T0 })).toBe('inserted');
    }
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await recordExtensionHeartbeat(sn({ userId: 'u-over' }), { table: t.table, now: () => T0 })).toBe('suppressed');
    expect(await recordExtensionHeartbeat(sn({ userId: 'u-over-2' }), { table: t.table, now: () => at(1000) })).toBe('suppressed');
    expect(warn).toHaveBeenCalledTimes(1);                             // logged once per window
    warn.mockRestore();
    expect(t.rows).toHaveLength(HEARTBEAT_ORG_INSERTS_PER_HOUR);
    // CONTROL: another company inserts; an EXISTING row of the capped company is still refreshed (updates are not capped)
    expect(await recordExtensionHeartbeat(sn({ orgId: ORG_B }), { table: t.table, now: () => T0 })).toBe('inserted');
    expect(await recordExtensionHeartbeat(sn({ userId: 'u-0' }), { table: t.table, now: () => at(40_000) })).toBe('updated');
    // a suppressed write is not remembered: after the hour the same user inserts
    expect(await recordExtensionHeartbeat(sn({ userId: 'u-over' }), { table: t.table, now: () => at(3600_000) })).toBe('inserted');
  });
});

describe('product identity comes ONLY from the signed token', () => {
  function call(body: unknown, headers: Record<string, string> = {}, query: Record<string, string> = {}) {
    const res: any = { _status: 0, _json: undefined };
    res.status = (c: number) => { res._status = c; return res; };
    res.json = (b: unknown) => { res._json = b; return res; };
    res.setHeader = () => undefined;
    return { req: { method: 'POST', query, body, headers } as any, res };
  }
  const flush = () => new Promise((r) => setImmediate(r));
  function env(product: string | undefined) {
    const db = fakeDb();
    const ext = rowsTable([]);
    const table = (n: string) => (n === 'extension_sessions' ? ext.table(n) : db.table(n));
    const deps: SalesNavExtensionDeps = {
      auth: async () => ({ session: { userId: U1, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n', ...(product ? { product } : {}) } }) as never,
      legalCleared: () => true, gate: async () => ({ allowed: true, reason: 'cleared' }), store: { table, now: () => T0 }, now: () => T0,
    };
    return { ext, deps };
  }
  it.each([[undefined, null], ['linkedin_engagement', 'linkedin_engagement']])(
    'a %p session claiming salesnav in body, header and query is recorded as %p', async (product, recorded) => {
      const e = env(product);
      const c = call({ product: 'salesnav', extension_product: 'salesnav' }, { 'x-omnivyra-product': 'salesnav' }, { product: 'salesnav' });
      await openRunHandler(c.req, c.res, e.deps);
      await flush();
      expect(e.ext.rows).toHaveLength(1);
      expect(e.ext.rows[0].product ?? null).toBe(recorded);
    });
  it('CONTROL: a session whose SIGNED token says salesnav is recorded as salesnav', async () => {
    const e = env('salesnav');
    const c = call({});
    await openRunHandler(c.req, c.res, e.deps);
    await flush();
    expect(e.ext.rows).toEqual([expect.objectContaining({ product: 'salesnav' })]);
  });
  it('an unknown product in the token is legacy (null), never stored', async () => {
    const t = rowsTable([]);
    await recordExtensionHeartbeat(sn({ product: 'salesnav_admin' }), { table: t.table, now: () => T0 });
    expect(t.rows[0]).not.toHaveProperty('product');
    expect(t.rows[0].session_token).toBe(`heartbeat:${U1}:${ORG}`);
  });
});
