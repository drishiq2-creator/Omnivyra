/**
 * Round 32, package D (owner brief section 7): CHROME execution readiness, synthetic end to end.
 *
 * The REAL path, with synthetic pages only: POST /api/salesnav/extractions (controlTowerRoutes) -> engine selection
 * (submitSalesNavExtraction) -> the canonical run (store) -> the run lease + fencing (runLease + the 020 double) ->
 * the extension's page loop (leaseHandler / nextHandler / pagesHandler, THE reader evaluated in a JSDOM page built in
 * this file) -> PI ingest (recorded) -> the status view (extractionStatusHandler) -> the run monitor model.
 *
 * THE GOVERNANCE IS COMPOSED WITH THE ROUND-32 ACCOUNT GATE on every step (submission, lease, /next, /pages): the
 * provider gate and TPIG are stubbed OPEN in this file only, the account gate is REAL (accountEligibilityGate.ts) with a
 * synthetic membership + subscription verifier. Nothing contacts LinkedIn or any network; no live selector, no live
 * page, no .env read. Synthetic success here is NOT live extraction. Every scenario has a control.
 */
import { JSDOM } from 'jsdom';
import { extractionStatusHandler, submitExtractionHandler } from '../../apiHandlers/salesNav/controlTowerRoutes';
import { cancelRunExtensionHandler, leaseHandler, nextHandler, openRunHandler, pagesHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { extensionSessionsPresence, type EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { parseSalesNavUrl, pageUrlFor } from '../../services/salesNav/contract';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { withAccountEligibility, type AccountGateDeps } from '../../services/salesNav/accountEligibilityGate';
import type { MembershipSignal, SubscriptionEvidence } from '../../services/salesNav/accountEligibility';
import { activeExtensionBinding } from '../../services/salesNav/memberBinding';
import { checkExtensionSessionRevocation } from '../../services/extensionSessionRevocation';
import { loadSalesNavReaderScript } from '../../services/rpaWorker/salesNavReaderScript';
import { buildMonitorModel } from '../../../components/prospects/salesnav/run/runMonitorModel';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { rowsTable } from '../helpers/controlTowerDoubles';

const ORG = 'org-r32-chrome';
const ORG_B = 'org-r32-chrome-b';
const USER = 'user-r32-chrome';
const M1 = 'ACoAAAr32ChromeMember1';
const M2 = 'ACoAAAr32ChromeMember2';
const URN = `urn:li:fsd_profile:${M1}`;
/** The owner's reference SHAPE (round 32 section 3) with a SYNTHETIC list id: never the live list. */
const LIST = 'https://www.linkedin.com/sales/lists/people/9000000000000000001?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';
const MECH = 'synthetic_authorised_mechanism';
const SESSION = { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n-r32', product: 'salesnav' };
const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
const OPEN_TPIG = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g;

// -- synthetic Sales Navigator pages (the reader's own fixture markup; bytes from this file, never from LinkedIn) -----
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
const leadRow = (id: string, name: string) =>
  `<tr data-x--people-list--row data-x--lead--urn="urn:li:fs_salesProfile:(${id},NAME_SEARCH,tok)"><td><span data-anonymize="person-name">${name}</span><span data-anonymize="title">Head of Data</span><span data-anonymize="company-name">Synthetic Co</span></td></tr>`;
const leadId = (p: number, i: number) => `ACwAAA${p}${i}r32leadkey00000000000000`;
function fixturePage(pageIndex: number, pages: number, ids: string[]): string {
  const rows = ids.map((id, i) => leadRow(id, `Lead ${pageIndex}-${i}`)).join('');
  const next = pageIndex + 1 < pages ? '<button data-x--pagination-next>Next</button>' : '';
  return `<!doctype html><html><body>${meCode(URN)}<h1 data-x--list-name>Synthetic list</h1>`
    + `<table><tbody>${rows}</tbody></table><nav data-x--pagination><button aria-current="true">${pageIndex + 1}</button>${next}</nav></body></html>`;
}
/** pages[i] = the lead ids of page i (default: two fresh leads per page). */
function fixtures(pages: number, ids?: string[][]): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < pages; i += 1) m.set(new URL(pageUrlFor(LIST, i)!.pageUrl).href, fixturePage(i, pages, ids?.[i] ?? [leadId(i, 0), leadId(i, 1)]));
  return m;
}

// -- the world ------------------------------------------------------------------------------------------------------
interface Account { membership: MembershipSignal; subscription: SubscriptionEvidence; byMember?: Record<string, SubscriptionEvidence> }
async function world(acct: Partial<Account> = {}) {
  const db = fakeDb();
  let offset = 0;
  const base = Date.parse('2026-12-03T12:00:00Z');
  const clock = () => new Date(base + offset);
  let grant = 25;
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, grant), consumed: 1, remaining: grant }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const ext = rowsTable([]);
  const table = (n: string) => (n === 'extension_sessions' ? ext.table(n) : db.table(n));
  const store = { table, rpc: rpc as never, now: clock };
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, { table: db.table });
  const account: Account = {
    membership: acct.membership ?? 'active',
    subscription: acct.subscription ?? { state: 'verified', mechanism: MECH, verifiedAt: '2026-12-03T11:00:00Z' },
  };
  let tpig: { allowed: boolean; reason: string } | null = null;              // null = pass the provider gate through
  const accountDeps: AccountGateDeps = {
    membership: async () => account.membership, binding: activeExtensionBinding, store,
    subscription: { readMemberSubscriptionEligibility: async (_o: string, m: string) => account.byMember?.[m] ?? account.subscription },
    authorisedMechanisms: [MECH], now: clock,
  };
  const governance = withAccountEligibility(async (c, t, g) => (tpig ?? (await OPEN_TPIG(c, t, g))), accountDeps) as never;
  const ingest = jest.fn(async ({ records }: any) => ({
    organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
    outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })),
  }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const engine = (): EngineSelectionDeps => ({
    gate: OPEN_GATE, governance, store, rpaLoginDisabled: true,
    entitlement: { decide: async () => ({ decision: 'allowed' as const }) },
    presence: extensionSessionsPresence(table, clock),
  });
  let authFor: (req: any, res: any) => Promise<{ session: typeof SESSION } | null> = async () => ({ session: SESSION });
  const extDeps = (over: Partial<SalesNavExtensionDeps> = {}): SalesNavExtensionDeps => ({
    auth: (req, res) => authFor(req, res) as never, gate: OPEN_GATE, governance, legalCleared: () => true, store, screen: screen as never,
    ingest: ingest as never, secretFor: () => 'test-only-secret', now: clock, ...over,
  });
  return {
    db, ext, store, quota, ingest, engine, extDeps, account, clock,
    setTpig: (d: typeof tpig) => { tpig = d; },
    setGrant: (n: number) => { grant = n; },
    setAuth: (f: typeof authFor) => { authFor = f; },
    /** The user REBINDS the extension to another member (the binding row moves; the new member is owned by ORG). */
    rebindTo: (m: string) => {
      db.t.salesnav_member_owner.push({ member_id: m, organization_id: ORG });
      for (const b of db.t.salesnav_member_bindings) if (b.user_id === USER) b.member_id = m;
    },
    advance: (s: number) => { offset += s * 1000; },
    runs: () => db.t.salesnav_extraction_runs,
    run: (id: string) => db.t.salesnav_extraction_runs.find((r) => r.id === id)!,
  };
}
type W = Awaited<ReturnType<typeof world>>;

function call(body: unknown, query: Record<string, string> = {}, method = 'POST') {
  const res: any = { _status: 0, _json: undefined };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method, query, body, headers: {} } as any, res };
}
const flush = () => new Promise((r) => setImmediate(r));
async function extensionOnline(w: W, session = SESSION) {
  const c = call({});
  await openRunHandler(c.req, c.res, w.extDeps({ auth: async () => ({ session }) as never }));
  await flush();
}
async function submit(w: W, over: { companyId?: string; userId?: string } = {}) {
  const c = call({ url: LIST }, { companyId: over.companyId ?? ORG });
  await submitExtractionHandler(c.req, c.res, {
    requireTenant: (async () => ({ userId: over.userId ?? USER })) as never, legalCleared: () => true, engine: w.engine(), emit: async () => undefined,
  });
  return { status: c.res._status as number, body: c.res._json as any };
}
async function status(w: W, runId: string) {
  const g = call({}, { companyId: ORG, id: runId }, 'GET');
  await extractionStatusHandler(g.req, g.res, { requireTenant: (async () => ({ userId: USER })) as never, store: w.store, now: w.clock });
  return g.res._json as any;
}
async function claim(w: W, runId: string, instance = 'inst-r32-000001') {
  const l = call({ action: 'claim', leaseInstance: instance }, { id: runId });
  await leaseHandler(l.req, l.res, w.extDeps());
  return { status: l.res._status as number, body: l.res._json as any };
}
async function next(w: W, runId: string, gen: number, instance = 'inst-r32-000001') {
  const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: instance }, { id: runId });
  await nextHandler(n.req, n.res, w.extDeps());
  return { status: n.res._status as number, body: n.res._json as any };
}
function readWithReader(pages: Map<string, string>, env: any) {
  const href = new URL(env.page_url).href;
  const win = new JSDOM(pages.get(href)!, { url: href, runScripts: 'outside-only' }).window as unknown as { eval: (s: string) => unknown };
  win.eval(loadSalesNavReaderScript()!);
  return JSON.parse(JSON.stringify(win.eval(`omnivyraSalesNavReader.readSalesNavPage(document, location.href, ${JSON.stringify({
    page_url: env.page_url, page_index: env.page_index, url_kind: 'lead_list', max_leads: env.max_leads, position: env.position, acting_member_urn: URN,
  })})`)));
}
async function postPage(w: W, runId: string, gen: number, env: any, r: any, instance = 'inst-r32-000001') {
  const p = call({
    pageIndex: env.page_index, finalUrl: new URL(env.page_url).href, outcome: 'ok', hasNextPage: typeof r.has_next_page === 'boolean' ? r.has_next_page : null,
    listTotal: null, leads: r.leads, reader_version: r.reader_version, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: instance,
  }, { id: runId });
  await pagesHandler(p.req, p.res, w.extDeps());
  return { status: p.res._status as number, body: p.res._json as any };
}
/** The extension's tick loop (claim; next; read with THE reader; pages) until stop. */
async function drive(w: W, runId: string, pages: Map<string, string>) {
  const c = await claim(w, runId);
  if (c.status !== 200) return { claim: c, submitted: 0, last: null as any };
  let submitted = 0;
  let last: any = null;
  for (let i = 0; i < 10; i += 1) {
    const n = await next(w, runId, c.body.leaseGeneration);
    last = n.body;
    if (n.body?.command !== 'read') break;
    const p = await postPage(w, runId, c.body.leaseGeneration, n.body.envelope, readWithReader(pages, n.body.envelope));
    last = p.body;
    if (p.status !== 200) break;
    submitted += 1;
  }
  return { claim: c, submitted, last };
}

// ===================================================================================================================
describe('0. the owner reference URL shape is a canonical lead list (never hard-coded)', () => {
  it('/sales/lists/people/<id>?sortCriteria=..&sortOrder=.. parses as lead_list and keeps its query; page 2 adds page=2', () => {
    const p = parseSalesNavUrl(LIST);
    expect(p).toEqual({ ok: true, kind: 'lead_list', canonicalUrl: LIST });
    expect(pageUrlFor(LIST, 1)!.pageUrl).toBe(`${LIST}&page=2`);
    // the exact acceptance reference (section 3) parses too - a test literal, not a production constant
    expect(parseSalesNavUrl('https://www.linkedin.com/sales/lists/people/7534247697860702208?sortCriteria=CREATED_TIME&sortOrder=DESCENDING'))
      .toMatchObject({ ok: true, kind: 'lead_list' });
    // control: an account list is refused
    expect(parseSalesNavUrl('https://www.linkedin.com/sales/lists/company/123')).toEqual({ ok: false, refused: 'unsupported_kind' });
  });
});

describe('1. user and company association', () => {
  it('a user of ANOTHER company (no binding there) is refused; nothing is created; control: own company runs', async () => {
    const w = await world();
    await extensionOnline(w);
    expect((await submit(w, { companyId: ORG_B })).body.error).toBe('MEMBER_UNRESOLVED');
    expect(w.runs()).toHaveLength(0);
    expect((await submit(w)).body.execution).toMatchObject({ state: 'running', engine: 'extension' });
  });
  it('the same user\'s salesnav heartbeat in ANOTHER company never selects the extension here', async () => {
    const w = await world();
    await extensionOnline(w, { ...SESSION, orgId: ORG_B });
    expect((await submit(w)).body.execution.state).toBe('needs_action');
  });
});

describe('2. the correct extension product', () => {
  it('a linkedin_engagement session is never the Sales Navigator package; control: salesnav is', async () => {
    const w = await world();
    await extensionOnline(w, { ...SESSION, product: 'linkedin_engagement' });
    const s = await submit(w);
    expect(w.run(s.body.runId).engine_selection_detail).toContain('extension:product_not_salesnav');
    await extensionOnline(w);
    expect((await submit(w)).body.execution.engine).toBe('extension');
  });
});

describe('3. account eligibility is enforced BEFORE any run and on EVERY execution step', () => {
  it.each([
    ['unverified subscription (THE production state)', { subscription: { state: 'unverified' } }, 'subscription_unverified'],
    ['free LinkedIn account', { subscription: { state: 'free_account' } }, 'account_not_eligible'],
    ['departed member', { membership: 'departed' }, 'account_not_eligible'],
    ['expired subscription', { subscription: { state: 'verified', mechanism: MECH, verifiedAt: '2026-11-01T00:00:00Z', expiresAt: '2026-12-01T00:00:00Z' } }, 'account_not_eligible'],
  ] as Array<[string, Partial<Account>, string]>)('%s: 403 GATE_CLOSED (%s), no run, no quota, no ingest', async (_l, acct, reason) => {
    const w = await world(acct);
    await extensionOnline(w);
    const s = await submit(w);
    expect(s.status).toBe(403);
    expect(s.body).toMatchObject({ error: 'GATE_CLOSED', reason });
    expect(w.runs()).toHaveLength(0);
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('CONTROL: a verified, active account submits and reads', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    expect(s.status).toBe(201);
    expect((await drive(w, s.body.runId, fixtures(2))).submitted).toBe(2);
    expect(w.run(s.body.runId).status).toBe('completed');
  });
  it('the subscription EXPIRES after selection: the lease claim is refused and nothing is reserved or read', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    w.account.subscription = { state: 'expired' };
    const c = await claim(w, s.body.runId);
    expect(c.status).toBe(403);
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('the member DEPARTS mid-run: /next reserves nothing more; control: the page before was ingested', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const pages = fixtures(3);
    const c = await claim(w, s.body.runId);
    const n0 = await next(w, s.body.runId, c.body.leaseGeneration);
    expect((await postPage(w, s.body.runId, c.body.leaseGeneration, n0.body.envelope, readWithReader(pages, n0.body.envelope))).status).toBe(200);
    expect(w.ingest).toHaveBeenCalledTimes(1);
    const quotaBefore = w.quota.mock.calls.length;
    w.account.membership = 'departed';
    const n1 = await next(w, s.body.runId, c.body.leaseGeneration);
    expect(n1.body?.command).not.toBe('read');
    expect(w.quota.mock.calls.length).toBe(quotaBefore);
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });
  it('consent WITHDRAWN (TPIG) between reserve and submit: the page is NOT ingested', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const pages = fixtures(1);
    const c = await claim(w, s.body.runId);
    const n0 = await next(w, s.body.runId, c.body.leaseGeneration);
    w.setTpig({ allowed: false, reason: 'tpig_agreement:withdrawn' });
    const p = await postPage(w, s.body.runId, c.body.leaseGeneration, n0.body.envelope, readWithReader(pages, n0.body.envelope));
    expect(p.status).not.toBe(200);
    expect(w.ingest).not.toHaveBeenCalled();
  });
});

describe("C-1 (G): a rebind mid-run never lets the old run continue under the NEW member's eligibility", () => {
  it('M1 run, M1 expires, the user rebinds to a verified M2: /next is REFUSED (nothing reserved or ingested) and lease renew is refused', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const pages = fixtures(3);
    const c = await claim(w, s.body.runId);
    const n0 = await next(w, s.body.runId, c.body.leaseGeneration);
    expect((await postPage(w, s.body.runId, c.body.leaseGeneration, n0.body.envelope, readWithReader(pages, n0.body.envelope))).status).toBe(200);
    expect(w.ingest).toHaveBeenCalledTimes(1);                         // control: M1 verified, the page was ingested
    w.account.byMember = { [M1]: { state: 'expired' }, [M2]: { state: 'verified', mechanism: MECH, verifiedAt: '2026-12-03T11:00:00Z' } };
    w.rebindTo(M2);
    const quotaBefore = w.quota.mock.calls.length;
    const n1 = await next(w, s.body.runId, c.body.leaseGeneration);
    expect(n1.body?.command).not.toBe('read');
    // the ACCOUNT gate closed it (not merely the quota's "no longer bound" pause, which would let it resume later)
    expect(n1.body).toMatchObject({ command: 'stop', status: 'refused', code: 'gate_closed' });
    expect(w.run(s.body.runId)).toMatchObject({ status: 'refused', status_code: 'gate_closed' });
    expect(w.quota.mock.calls.length).toBe(quotaBefore);
    expect(w.ingest).toHaveBeenCalledTimes(1);
    const r = call({ action: 'renew', leaseInstance: 'inst-r32-000001', leaseGeneration: c.body.leaseGeneration }, { id: s.body.runId });
    await leaseHandler(r.req, r.res, w.extDeps());
    expect(r.res._status).toBe(403);
  });
  it('the same: M1 expires while STILL bound to M1 -> /next refused on M1\'s own subscription', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const c = await claim(w, s.body.runId);
    w.account.byMember = { [M1]: { state: 'expired' } };
    const n = await next(w, s.body.runId, c.body.leaseGeneration);
    expect(n.body).toMatchObject({ command: 'stop', status: 'refused', code: 'gate_closed' });
    expect(w.quota).not.toHaveBeenCalled();
  });
  it('CONTROL: M1 verified and still bound -> /next reads', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    w.account.byMember = { [M1]: { state: 'verified', mechanism: MECH, verifiedAt: '2026-12-03T11:00:00Z' }, [M2]: { state: 'expired' } };
    const c = await claim(w, s.body.runId);
    expect((await next(w, s.body.runId, c.body.leaseGeneration)).body.command).toBe('read');
  });
});

describe('4. a valid lease, fenced', () => {
  it('a second instance cannot claim a held run; a stale generation cannot reserve; control: the holder can', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const c = await claim(w, s.body.runId);
    expect(c.body.outcome).toBe('claimed');
    expect((await claim(w, s.body.runId, 'inst-r32-000002')).body.outcome).toBe('held_by_other');
    const stale = await next(w, s.body.runId, c.body.leaseGeneration - 1);
    expect(stale.body?.command).not.toBe('read');
    expect((await next(w, s.body.runId, c.body.leaseGeneration)).body.command).toBe('read');
  });
});

describe('5. stale or revoked sessions are refused', () => {
  it('a STALE heartbeat (> 600 s) does not select the extension; control: a fresh one does', async () => {
    const w = await world();
    await extensionOnline(w);
    w.advance(601);
    expect((await submit(w)).body.execution.state).toBe('needs_action');
    await extensionOnline(w);
    expect((await submit(w)).body.execution.engine).toBe('extension');
  });
  it('a REVOKED session (the server watermark decision) cannot claim; control: a token issued after the watermark can', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const watermark = w.clock().getTime();
    const authAt = (issuedAtMs: number) => async (_req: any, res: any) => {
      const v = await checkExtensionSessionRevocation({ orgId: ORG, userId: USER, product: 'salesnav', issuedAtMs },
        { strongestWatermark: async () => watermark, userRevokedAfter: async () => null });
      if (v !== 'active') { res.status(401).json({ error: 'EXTENSION_SESSION_REVOKED' }); return null; }
      return { session: SESSION };
    };
    w.setAuth(authAt(watermark - 60_000));
    expect((await claim(w, s.body.runId)).status).toBe(401);
    expect(w.run(s.body.runId).lease_owner ?? null).toBeNull();
    w.setAuth(authAt(watermark + 1));
    expect((await claim(w, s.body.runId)).body.outcome).toBe('claimed');
  });
});

describe('6. interruption', () => {
  it('a page RESERVED then the extension dies: the lapse closes unknown/response_lost and the page is never re-read', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const c = await claim(w, s.body.runId);
    expect((await next(w, s.body.runId, c.body.leaseGeneration)).body.command).toBe('read');
    w.advance(200);
    const again = await claim(w, s.body.runId, 'inst-r32-restart1');
    expect(again.body.outcome).toBe('reconciliation_required');
    expect(w.run(s.body.runId)).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
    expect(w.ingest).not.toHaveBeenCalled();
    expect(buildMonitorModel(await status(w, s.body.runId)).phase).toBe('needs_review');
  });
  it('CONTROL: a lapse with NO page reserved: a new instance claims and continues from the server position', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    await claim(w, s.body.runId);
    w.advance(200);
    expect((await drive(w, s.body.runId, fixtures(1))).submitted).toBe(1);
  });
});

describe('7. no duplicate page submission, no duplicate lead ingestion', () => {
  it('the same page posted twice is recorded once and ingested once (page_already_recorded)', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const pages = fixtures(2);
    const c = await claim(w, s.body.runId);
    const n0 = await next(w, s.body.runId, c.body.leaseGeneration);
    const r = readWithReader(pages, n0.body.envelope);
    expect((await postPage(w, s.body.runId, c.body.leaseGeneration, n0.body.envelope, r)).status).toBe(200);
    const dup = await postPage(w, s.body.runId, c.body.leaseGeneration, n0.body.envelope, r);
    expect(dup.body).toMatchObject({ recorded: false, reason: 'page_already_recorded' });
    expect(w.ingest).toHaveBeenCalledTimes(1);
  });
  it('a lead seen on page 0 again on page 1 is NOT ingested twice (counted a duplicate); control: fresh leads are', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const shared = leadId(0, 0);
    const d = await drive(w, s.body.runId, fixtures(2, [[shared, leadId(0, 1)], [shared, leadId(1, 1), leadId(1, 2)]]));
    expect(d.submitted).toBe(2);
    const ingestedKeys = w.ingest.mock.calls.flatMap(([a]: any) => a.records.map((x: any) => JSON.stringify(x)));
    expect(ingestedKeys.filter((k: string) => k.includes(shared))).toHaveLength(1);
    expect(w.ingest.mock.calls[1][0].records).toHaveLength(2);
    expect(w.run(s.body.runId).skipped_duplicates).toBeGreaterThanOrEqual(1);
  });
});

describe('8. the daily allowance', () => {
  it('no allowance left: the run pauses for today\'s limit and nothing is read; control: with allowance a page is read', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    w.setGrant(0);
    const c = await claim(w, s.body.runId);
    const n = await next(w, s.body.runId, c.body.leaseGeneration);
    expect(n.body.command).not.toBe('read');
    expect(w.run(s.body.runId).status).toBe('paused_daily_cap');
    expect(w.ingest).not.toHaveBeenCalled();
    const v = buildMonitorModel(await status(w, s.body.runId));
    expect(v).toMatchObject({ phase: 'paused', canResume: true, final: false });
    const w2 = await world();
    await extensionOnline(w2);
    const s2 = await submit(w2);
    expect((await drive(w2, s2.body.runId, fixtures(1))).submitted).toBe(1);
  });
});

describe('9. cancellation', () => {
  it('cancelled mid-run: the next reservation stops and nothing more is ingested', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const pages = fixtures(3);
    const c = await claim(w, s.body.runId);
    const n0 = await next(w, s.body.runId, c.body.leaseGeneration);
    await postPage(w, s.body.runId, c.body.leaseGeneration, n0.body.envelope, readWithReader(pages, n0.body.envelope));
    const x = call({}, { id: s.body.runId });
    await cancelRunExtensionHandler(x.req, x.res, w.extDeps());
    expect(w.run(s.body.runId).status).toBe('cancelled');
    const n1 = await next(w, s.body.runId, c.body.leaseGeneration);
    expect(n1.body?.command).not.toBe('read');
    expect(w.ingest).toHaveBeenCalledTimes(1);
    expect(buildMonitorModel(await status(w, s.body.runId))).toMatchObject({ phase: 'cancelled', final: true, canCancel: false });
  });
});

describe('10. status: accepted is never success; the counts are the run\'s own', () => {
  it('accepted -> running -> completed, with processed / accepted counts; acceptance is not shown as success', async () => {
    const w = await world();
    await extensionOnline(w);
    const s = await submit(w);
    const accepted = buildMonitorModel(await status(w, s.body.runId));
    expect(accepted.phase).toBe('accepted');
    expect(accepted.title).toBe('Request accepted - nothing has been read yet');
    expect(accepted.counts.find((c) => c.key === 'accepted')!.value).toBe(0);
    const pages = fixtures(2);
    const c = await claim(w, s.body.runId);
    const n0 = await next(w, s.body.runId, c.body.leaseGeneration);
    await postPage(w, s.body.runId, c.body.leaseGeneration, n0.body.envelope, readWithReader(pages, n0.body.envelope));
    const running = buildMonitorModel(await status(w, s.body.runId));
    expect(running).toMatchObject({ phase: 'running', final: false });
    expect(running.counts.find((x) => x.key === 'processed')!.value).toBe(2);
    const n1 = await next(w, s.body.runId, c.body.leaseGeneration);
    await postPage(w, s.body.runId, c.body.leaseGeneration, n1.body.envelope, readWithReader(pages, n1.body.envelope));
    const done = buildMonitorModel(await status(w, s.body.runId));
    expect(done).toMatchObject({ phase: 'completed', final: true });
    expect(done.counts.find((x) => x.key === 'accepted')!.value).toBe(4);
  });
  it('a run waiting for an eligible execution is "waiting", not "starting" or success', async () => {
    const w = await world();
    const s = await submit(w);                                    // no extension online, Playwright login disabled
    expect(s.status).toBe(202);
    expect(buildMonitorModel(await status(w, s.body.runId))).toMatchObject({ phase: 'waiting', title: 'Waiting for an eligible way to read your list' });
  });
});
