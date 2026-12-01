/**
 * Agent E task 2 - the extension PRODUCT on the existing heartbeat (extension_sessions, 20270315000030), and the
 * Control Tower presence that reads it. Every table double APPLIES its filters (helpers/controlTowerDoubles), so a
 * write or read that forgets its tenant / product scope returns the wrong rows and fails here.
 *   - the product comes ONLY from the verified session token; unknown / absent = legacy (NULL);
 *   - one row per (user, org, product): the engagement poll never refreshes or relabels the Sales Navigator row;
 *   - a linkedin_engagement (or legacy) session is NEVER counted as salesnav; another company's session never counts;
 *   - the Sales Navigator routes heartbeat on every signed call of an ACTIVE session (report-only: none), and
 *     /api/extension/commands heartbeats a salesnav session before its empty answer;
 *   - before the column exists: heartbeat falls back to today's write; presence to today's select (never eligible).
 */
import { recordExtensionHeartbeat } from '../../services/extensionHeartbeat';
import {
  evaluateEngineEligibility, extensionSessionsPresence, heartbeatIso, type EngineSelectionDeps,
} from '../../services/automationControlPlane/salesNavEngineSelection';
import { openRunHandler, pauseHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { rowsTable, type Row } from '../helpers/controlTowerDoubles';
import { heartbeatIso as heartbeatRowsIso } from '../../services/sessionAvailability/heartbeatRows';

const ORG = 'org-a';
const ORG_B = 'org-b';
const U1 = 'user-1';
const U2 = 'user-2';
const M1 = 'ACoAAApresenceMem0001';
const NOW = new Date('2026-11-28T12:00:00Z');
const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();
/** what PostgREST returns for a `timestamp without time zone`: no zone designator */
const pgTs = (iso: string) => iso.replace('Z', '').replace(/\.\d+$/, '');

describe('recordExtensionHeartbeat: the product from the verified session, one row per (user, org, product)', () => {
  it('a salesnav session inserts its own row (product salesnav), then updates exactly that row', async () => {
    const t = rowsTable([]);
    expect(await recordExtensionHeartbeat({ userId: U1, orgId: ORG, product: 'salesnav' }, { table: t.table, now: () => NOW })).toBe('inserted');
    expect(t.rows).toEqual([expect.objectContaining({ user_id: U1, org_id: ORG, product: 'salesnav', session_token: `heartbeat:${U1}:${ORG}:salesnav`, last_seen: NOW.toISOString() })]);
    const later = new Date(NOW.getTime() + 60_000);
    expect(await recordExtensionHeartbeat({ userId: U1, orgId: ORG, product: 'salesnav' }, { table: t.table, now: () => later })).toBe('updated');
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0].last_seen).toBe(later.toISOString());
    // calls: [0] due-update (nothing), [1] existence select (none), [2] insert, [3] the later due-update
    expect(t.calls[3].filters).toEqual(['eq:user_id', 'eq:org_id', 'eq:product', 'or']);
  });
  it('the engagement package of the SAME user gets its own row and never refreshes the salesnav row', async () => {
    const t = rowsTable([{ id: 's1', user_id: U1, org_id: ORG, product: 'salesnav', last_seen: ago(500) }]);
    expect(await recordExtensionHeartbeat({ userId: U1, orgId: ORG, product: 'linkedin_engagement' }, { table: t.table, now: () => NOW })).toBe('inserted');
    expect(t.rows.find((r) => r.product === 'salesnav')!.last_seen).toBe(ago(500));
    expect(t.rows.find((r) => r.product === 'linkedin_engagement')).toMatchObject({ user_id: U1, org_id: ORG, last_seen: NOW.toISOString() });
  });
  it('a legacy session (no product) and an UNKNOWN product are both legacy (NULL): the product row is untouched', async () => {
    const t = rowsTable([
      { id: 'l1', user_id: U1, org_id: ORG, product: null, last_seen: ago(900) },
      { id: 's1', user_id: U1, org_id: ORG, product: 'salesnav', last_seen: ago(900) },
    ]);
    expect(await recordExtensionHeartbeat({ userId: U1, orgId: ORG }, { table: t.table, now: () => NOW })).toBe('updated');
    // Agent D: an unknown product IS the legacy key, written a moment ago -> coalesced (no second write)
    expect(await recordExtensionHeartbeat({ userId: U1, orgId: ORG, product: 'salesnav_admin' }, { table: t.table, now: () => NOW })).toBe('coalesced');
    expect(t.rows.find((r) => r.id === 'l1')!.last_seen).toBe(NOW.toISOString());
    expect(t.rows.find((r) => r.id === 's1')!.last_seen).toBe(ago(900));
    expect(t.calls[0].filters).toEqual(['eq:user_id', 'eq:org_id', 'is:product', 'or']);
    expect(t.calls).toHaveLength(1);                                   // the coalesced call did no I/O
  });
  it('tenant isolation: another company\'s row of the same user id is never touched', async () => {
    const t = rowsTable([{ id: 'b1', user_id: U1, org_id: ORG_B, product: 'salesnav', last_seen: ago(900) }]);
    expect(await recordExtensionHeartbeat({ userId: U1, orgId: ORG, product: 'salesnav' }, { table: t.table, now: () => NOW })).toBe('inserted');
    expect(t.rows.find((r) => r.id === 'b1')!.last_seen).toBe(ago(900));
  });
  it('before 20270315000030 (no product column): today\'s write (legacy_fallback), never a lost heartbeat', async () => {
    const t = rowsTable([], { missingColumns: ['product'] });
    expect(await recordExtensionHeartbeat({ userId: U1, orgId: ORG, product: 'salesnav' }, { table: t.table, now: () => NOW })).toBe('legacy_fallback');
    expect(t.rows).toEqual([expect.objectContaining({ user_id: U1, org_id: ORG, session_token: `heartbeat:${U1}:${ORG}` })]);
    expect(t.rows[0]).not.toHaveProperty('product');
  });
  it('a real write failure is "failed" (no fallback write); it never throws', async () => {
    const t = rowsTable([], { fail: true });
    expect(await recordExtensionHeartbeat({ userId: U1, orgId: ORG, product: 'salesnav' }, { table: t.table, now: () => NOW })).toBe('failed');
    expect(t.calls).toHaveLength(1);
    expect(await recordExtensionHeartbeat({ userId: '', orgId: ORG }, { table: t.table })).toBe('failed');
  });
});

describe('extensionSessionsPresence: product + heartbeat, this company only, in the window', () => {
  const rows = (): Row[] => [
    { user_id: U1, org_id: ORG, product: 'salesnav', last_seen: pgTs(ago(30)) },
    { user_id: U2, org_id: ORG, product: 'linkedin_engagement', last_seen: pgTs(ago(40)) },
    { user_id: 'user-legacy', org_id: ORG, product: null, last_seen: pgTs(ago(50)) },
    { user_id: 'user-stale', org_id: ORG, product: 'salesnav', last_seen: pgTs(ago(900)) },
    { user_id: U1, org_id: ORG_B, product: 'salesnav', last_seen: pgTs(ago(10)) },
  ];
  it('returns the fresh sessions of THIS company with their product and a UTC heartbeat', async () => {
    const t = rowsTable(rows());
    const live = await extensionSessionsPresence(t.table, () => NOW).liveSessions(ORG);
    expect(live).toEqual([
      { userId: U1, product: 'salesnav', lastSeenAt: ago(30).replace(/\.\d+Z$/, '.000Z') },
      { userId: U2, product: 'linkedin_engagement', lastSeenAt: ago(40).replace(/\.\d+Z$/, '.000Z') },
      { userId: 'user-legacy', product: null, lastSeenAt: ago(50).replace(/\.\d+Z$/, '.000Z') },
    ]);
    expect(t.calls[0].filters).toEqual(['eq:org_id', 'gte:last_seen']);
  });
  it('a zoneless heartbeat is UTC, never local time; garbage is null (never fresh)', () => {
    expect(heartbeatIso('2026-11-28T11:59:30')).toBe('2026-11-28T11:59:30.000Z');
    expect(heartbeatIso('2026-11-28 11:59:30.123456')).toBe('2026-11-28T11:59:30.123Z');
    expect(heartbeatIso('2026-11-28T11:59:30+00:00')).toBe('2026-11-28T11:59:30.000Z');
    expect(heartbeatIso('soon')).toBeNull();
    expect(heartbeatIso(null)).toBeNull();
  });
  it('W6: ONE heartbeatIso - the Control Tower export IS the heartbeat-row read function (no second copy)', () => {
    expect(heartbeatIso).toBe(heartbeatRowsIso);
  });
  it('before the column exists: today\'s select (product null for every session); a read failure is unreadable', async () => {
    const t = rowsTable(rows(), { missingColumns: ['product'] });
    const live = await extensionSessionsPresence(t.table, () => NOW).liveSessions(ORG);
    expect(Array.isArray(live) && live.every((s) => s.product === null)).toBe(true);
    expect(await extensionSessionsPresence(rowsTable([], { fail: true }).table, () => NOW).liveSessions(ORG)).toBe('unreadable');
  });
});

describe('engine selection over the REAL presence: an engagement session is never the Sales Navigator package', () => {
  const OPEN_GATES = { extension: { allowed: true, reason: 'cleared' }, rpa: { allowed: false, reason: 'legal_not_cleared' } };
  async function select(sessions: Row[]) {
    const db = fakeDb();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: U1 }, 'extension', M1, { table: db.table });
    const ext = rowsTable(sessions);
    const table = (n: string) => (n === 'extension_sessions' ? ext.table(n) : db.table(n));
    const deps: EngineSelectionDeps = { store: { table, now: () => NOW }, presence: extensionSessionsPresence(table, () => NOW) };
    return evaluateEngineEligibility({ organizationId: ORG, initiatedBy: U1 }, M1, OPEN_GATES, deps);
  }
  it('a live salesnav session of the bound user -> the extension', async () => {
    expect(await select([{ user_id: U1, org_id: ORG, product: 'salesnav', last_seen: pgTs(ago(30)) }]))
      .toMatchObject({ engine: 'extension', reason: 'extension_eligible' });
  });
  it.each([['linkedin_engagement'], [null]])('a live %p session of the SAME bound user -> product_not_salesnav (control above)', async (product) => {
    expect(await select([{ user_id: U1, org_id: ORG, product, last_seen: pgTs(ago(30)) }]))
      .toMatchObject({ engine: null, detail: expect.stringContaining('extension:product_not_salesnav') });
  });
  it('tenant isolation: the same user id\'s salesnav session in ANOTHER company does not count', async () => {
    expect(await select([{ user_id: U1, org_id: ORG_B, product: 'salesnav', last_seen: pgTs(ago(30)) }]))
      .toMatchObject({ engine: null, detail: expect.stringContaining('extension:no_live_session') });
  });
});

describe('the Sales Navigator routes heartbeat on every signed call of an ACTIVE session', () => {
  function call(body: unknown, query: Record<string, string> = {}) {
    const res: any = { _status: 0, _json: undefined };
    res.status = (c: number) => { res._status = c; return res; };
    res.json = (b: unknown) => { res._json = b; return res; };
    res.setHeader = () => undefined;
    return { req: { method: 'POST', query, body } as any, res };
  }
  const flush = () => new Promise((r) => setImmediate(r));
  function env(membership?: 'report-only') {
    const db = fakeDb();
    const ext = rowsTable([]);
    const table = (n: string) => (n === 'extension_sessions' ? ext.table(n) : db.table(n));
    const deps: SalesNavExtensionDeps = {
      auth: async () => ({ session: { userId: U1, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n', product: 'salesnav' }, ...(membership ? { membership } : {}) }) as never,
      legalCleared: () => true, gate: async () => ({ allowed: true, reason: 'cleared' }), store: { table, now: () => NOW }, now: () => NOW,
    };
    return { ext, deps };
  }
  it('/runs/open of a salesnav session records a salesnav heartbeat for that user + company', async () => {
    const e = env();
    const c = call({});
    await openRunHandler(c.req, c.res, e.deps);
    await flush();
    expect(c.res._status).toBe(200);
    expect(e.ext.rows).toEqual([expect.objectContaining({ user_id: U1, org_id: ORG, product: 'salesnav' })]);
  });
  it('a report-only session (membership denied) is not "alive": no heartbeat (control above)', async () => {
    const e = env('report-only');
    const c = call({}, { id: 'run-x' });
    await pauseHandler(c.req, c.res, e.deps);
    await flush();
    expect(e.ext.rows).toEqual([]);
  });
  it('the Sales Navigator legal stop (switch not cleared): NO heartbeat is written (round 30: nothing is written)', async () => {
    const e = env();
    const c = call({});
    await openRunHandler(c.req, c.res, { ...e.deps, legalCleared: () => false });
    await flush();
    expect(e.ext.rows).toEqual([]);
  });
  it('a failing heartbeat never fails the call', async () => {
    const e = env();
    const c = call({});
    await openRunHandler(c.req, c.res, { ...e.deps, heartbeat: async () => { throw new Error('down'); } });
    expect(c.res._status).toBe(200);
  });
});
