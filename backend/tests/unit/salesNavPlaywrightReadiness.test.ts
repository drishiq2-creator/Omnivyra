/**
 * Round 32, package E (owner brief section 8): MANAGED PLAYWRIGHT readiness, synthetic only.
 *
 * Verifies the EXISTING worker + session architecture (no new mechanism): tenant / user session isolation and
 * provider-account association (rpaWorker/tenantSessionEligibility + rpaSessionStore), encrypted storage and key
 * handling incl. rotation (encryptionKeyRing via a MOCKED config with synthetic keys), expiry and invalidation, worker
 * restart recovery, browser lifecycle and cleanup (browserLauncher with a fake playwright), secret isolation, the
 * restricted network (browserSecurity/navigationPolicy), lease and fencing, cancellation, unknown-outcome
 * reconciliation and PI ingestion (driveRunUnderLease + THE reader in a JSDOM page) - and that the login prohibition
 * (owner decision #17) and the dispatch switch stay OFF.
 *
 * The login block is lifted (rpaLoginDisabled: false) ONLY inside the eligibility / engine calls of this file; the
 * production constant is asserted true. No browser starts, no network, no LinkedIn, no .env read. Every refusal has a
 * control. Synthetic success here is NOT live extraction.
 */
const mockConfig = { ENCRYPTION_KEY: 'e'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined as string | undefined };
jest.mock('@/config', () => ({ config: mockConfig }));

/* eslint-disable import/first */
import { JSDOM } from 'jsdom';
import { sealRpaSession, checkRpaSessionRow, type PlaywrightStorageState } from '../../services/rpaWorker/rpaSessionStore';
import { rpaTenantSessionEligibility, RPA_TENANT_SESSION_ELIGIBILITY } from '../../services/rpaWorker/tenantSessionEligibility';
import { RPA_LOGIN_DISABLED } from '../../services/rpaWorker/rpaLoginBlock';
import { salesNavWorkerDispatchEnabled } from '../../services/workerDispatch/dispatchFlag';
import { playwrightEligibilityFor } from '../../services/sessionAvailability/sessionAvailability';
import { isAllowedNavigation, isAllowedRpaTarget, isAllowedSubresourceHost } from '../../services/browserSecurity/navigationPolicy';
import {
  BROWSER_MARKER_SWITCH, closeBrowserWithin, launchBrowser, openBrowserCount, releaseBrowserResources, __resetBrowserRegistryForTests,
  __setBrowserRuntimeEnvForTests, __setLauncherDepsForTests,
} from '../../services/browserRuntime/browserLauncher';
import { submitSalesNavExtraction, type EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { decideNextPage, driveRunUnderLease } from '../../services/salesNav/loop';
import { claimRunLease, extensionLeaseOwner, instanceLeaseOwner, workerLeaseOwner } from '../../services/salesNav/runLease';
import { pageUrlFor, SALESNAV_SOURCE } from '../../services/salesNav/contract';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { cancelRunSessionHandler } from '../../apiHandlers/salesNav/uiRoutes';
import { createSalesNavPlaywrightReader, type ReaderPage } from '../../services/rpaWorker/salesNavPlaywrightReader';
import { loadSalesNavReaderScript } from '../../services/rpaWorker/salesNavReaderScript';
import { secureTargetDouble } from '../helpers/secureBrowserDouble';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { rowsTable } from '../helpers/controlTowerDoubles';
import fs from 'fs';
import os from 'os';
import path from 'path';
/* eslint-enable import/first */

const ORG = 'org-r32-pw';
const ORG_B = 'org-r32-pw-b';
const USER = 'user-r32-pw';
const USER_B = 'user-r32-pw-b';
const M1 = 'ACoAAAr32PwMember0001';
const M2 = 'ACoAAAr32PwMember0002';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/9000000000000000002?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';
const SECRET_COOKIE = 'synthetic-li-at-cookie-value-r32-DO-NOT-LEAK';
const STATE: PlaywrightStorageState = { cookies: [{ name: 'li_at', value: SECRET_COOKIE, domain: '.linkedin.com', path: '/' }], origins: [] } as never;
// C1: a Sales Navigator READ session (the purpose is sealed inside the ciphertext)
const KEY = (org = ORG, member = M1) => ({ organizationId: org, platform: 'linkedin', providerAccountId: member, purpose: 'salesnav_read' as const });
const NOW = Date.parse('2026-12-03T12:00:00Z');

/** An rpa_sessions row sealed by the REAL store code under the CURRENT (mocked) key. */
function sessionRow(over: Record<string, unknown> = {}, key = KEY()) {
  const sealed = sealRpaSession(key, STATE);
  return {
    organization_id: key.organizationId, platform: 'linkedin', provider_account_id: key.providerAccountId,
    session_state: 'active', encryption_key_id: sealed.keyId, expires_at: '2026-12-10T00:00:00Z',
    storage_state: sealed.envelope, bound_by_user_id: USER, ...over,
  };
}
const eligibility = (rows: Record<string, unknown>[]) =>
  rpaTenantSessionEligibility({ table: rowsTable(rows).table, rpaLoginDisabled: false, nowMs: () => NOW });

afterEach(() => { mockConfig.ENCRYPTION_KEY = 'e'.repeat(64); mockConfig.ENCRYPTION_KEY_PREVIOUS = undefined; });

// ===================================================================================================================
describe('0. the prohibitions stay in force (decision #17; dispatch off)', () => {
  it('C11: the hand-over login block stays in code (RPA_LOGIN_DISABLED true); the Playwright block is lifted for server-sign-in sessions only - set explicitly, it still answers login_disabled', async () => {
    expect(RPA_LOGIN_DISABLED).toBe(true);
    expect(await rpaTenantSessionEligibility({ rpaLoginDisabled: true }).forMember({ organizationId: ORG, memberId: M1, userId: USER })).toMatchObject({ eligible: false, reason: 'login_disabled' });
    expect(await playwrightEligibilityFor({ organizationId: ORG, memberId: M1, userId: USER }, { worker: { available: async () => true }, rpaLoginDisabled: true }))
      .toEqual({ eligible: false, reason: 'rpa_login_disabled' });
    // CONTROL: the default instance (block lifted) now READS the store - with no run user it refuses before any read
    expect(await RPA_TENANT_SESSION_ELIGIBILITY.forMember({ organizationId: ORG, memberId: M1 })).toEqual({ eligible: false, reason: 'no_session', detail: 'user_missing' });
  });
  it('the worker dispatch switch is OFF unless exactly "true" (never set here)', () => {
    expect(salesNavWorkerDispatchEnabled({})).toBe(false);
    expect(salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: 'TRUE' })).toBe(false);
    expect(salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: 'true' })).toBe(true);   // control (pure read)
  });
});

describe('1. tenant session isolation and user session ownership', () => {
  it('control: the user\'s own, active session in this tenant is eligible, with an OPAQUE reference', async () => {
    const r = await eligibility([sessionRow()]).forMember({ organizationId: ORG, memberId: M1, userId: USER });
    expect(r).toEqual({ eligible: true, sessionRef: `rpa_sessions:linkedin:${M1}` });
    expect(JSON.stringify(r)).not.toContain(SECRET_COOKIE);
  });
  it('another TENANT\'s row for the same member is never visible here', async () => {
    const r = await eligibility([sessionRow({}, KEY(ORG_B))]).forMember({ organizationId: ORG, memberId: M1, userId: USER });
    expect(r).toMatchObject({ eligible: false, reason: 'no_session' });
  });
  it('a session another USER bound (or whose binder is unknown) is never lent to this user\'s run', async () => {
    expect(await eligibility([sessionRow({ bound_by_user_id: USER_B })]).forMember({ organizationId: ORG, memberId: M1, userId: USER }))
      .toMatchObject({ eligible: false, detail: 'bound_by_other_user' });
    expect(await eligibility([sessionRow({ bound_by_user_id: null })]).forMember({ organizationId: ORG, memberId: M1, userId: USER }))
      .toMatchObject({ eligible: false, detail: 'bound_by_other_user' });
    expect(await eligibility([sessionRow()]).forMember({ organizationId: ORG, memberId: M1, userId: null }))
      .toMatchObject({ eligible: false, detail: 'user_missing' });
  });
});

describe('2. provider-account association', () => {
  it('an envelope sealed for member M1 never opens as M2, nor for another tenant (binding_mismatch)', () => {
    const row = sessionRow();
    expect(checkRpaSessionRow({ ...row, provider_account_id: undefined }, KEY(ORG, M2), NOW)).toEqual({ status: 'reauth_required', reason: 'binding_mismatch' });
    expect(checkRpaSessionRow({ ...row, organization_id: undefined as never }, KEY(ORG_B), NOW)).toEqual({ status: 'reauth_required', reason: 'binding_mismatch' });
    expect(checkRpaSessionRow(row, KEY(), NOW)).toEqual({ status: 'connected' });                              // control
  });
});

describe('3. encrypted storage, key rotation and key handling', () => {
  it('the stored envelope is ciphertext: no cookie value, no plaintext state', () => {
    const row = sessionRow();
    const stored = JSON.stringify(row.storage_state);
    expect(stored).not.toContain(SECRET_COOKIE);
    expect(stored).not.toContain('li_at');
    expect(row.storage_state).toMatchObject({ format: 'omnivyra.rpa_session.v1', alg: 'aes-256-gcm' });
  });
  it('ROTATION: after the current key changes, a session sealed under the old key opens only while the old key is PREVIOUS', () => {
    const row = sessionRow();
    mockConfig.ENCRYPTION_KEY = 'f'.repeat(64);
    expect(checkRpaSessionRow(row, KEY(), NOW)).toEqual({ status: 'reauth_required', reason: 'undecryptable' });
    mockConfig.ENCRYPTION_KEY_PREVIOUS = 'e'.repeat(64);
    expect(checkRpaSessionRow(row, KEY(), NOW)).toEqual({ status: 'connected' });                              // control
  });
  it('the row must name the key that opened it (key_id_mismatch); a missing / malformed key refuses to seal (nothing stored)', () => {
    expect(checkRpaSessionRow({ ...sessionRow(), encryption_key_id: '00000000' }, KEY(), NOW)).toEqual({ status: 'reauth_required', reason: 'key_id_mismatch' });
    mockConfig.ENCRYPTION_KEY = '';
    expect(() => sealRpaSession(KEY(), STATE)).toThrow('RPA_SESSION_ENCRYPTION_FAILED');
    mockConfig.ENCRYPTION_KEY = 'not-hex';
    expect(() => sealRpaSession(KEY(), STATE)).toThrow('RPA_SESSION_ENCRYPTION_FAILED');
  });
});

describe('4. session expiry and invalidation', () => {
  it.each([
    ['expired', { expires_at: '2026-12-01T00:00:00Z' }, 'expired'],
    ['revoked', { session_state: 'revoked' }, 'revoked'],
    ['invalidated (reauth required)', { session_state: 'reauth_required' }, 'invalidated'],
    ['legacy plaintext', { storage_state: STATE }, 'legacy_plaintext'],
  ] as Array<[string, Record<string, unknown>, string]>)('%s -> reauth_required %s, never eligible', async (_l, over, reason) => {
    const row = sessionRow(over);
    expect(checkRpaSessionRow(row, KEY(), NOW)).toEqual({ status: 'reauth_required', reason });
    expect(await eligibility([row]).forMember({ organizationId: ORG, memberId: M1, userId: USER })).toMatchObject({ eligible: false, reason: 'session_invalid' });
  });
});

describe('5. browser lifecycle and process cleanup (fake playwright; no browser starts)', () => {
  let procRoot: string;
  let kill: jest.Mock;
  const NUL = String.fromCharCode(0);
  beforeEach(() => {
    __resetBrowserRegistryForTests();
    procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r32-proc-'));
    kill = jest.fn();
    // BROWSER-ROOT-1: uid 0 = today's root image, so this lifecycle suite never depends on the host's uid or on a real
    // namespace probe (a non-root Linux runner would otherwise probe for real). Sandbox branches: browserLauncherSandbox.test.ts.
    __setLauncherDepsForTests({ procRoot, platform: 'linux', kill, getuid: () => 0 });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
  });
  afterEach(() => {
    __setBrowserRuntimeEnvForTests(null); __setLauncherDepsForTests(null); __resetBrowserRegistryForTests();
    fs.rmSync(procRoot, { recursive: true, force: true }); jest.restoreAllMocks();
  });
  const fakeBrowser = (close: () => Promise<unknown>) => ({ on: jest.fn(), close: jest.fn(close), isConnected: jest.fn(() => true) });
  it('outside the worker runtime nothing launches; control: the worker runtime launches and close empties the registry', async () => {
    __setBrowserRuntimeEnvForTests({});
    const launch = jest.fn(async () => fakeBrowser(async () => undefined));
    await expect(launchBrowser({ purpose: 'r32', playwright: { chromium: { launch } } as never })).rejects.toBeTruthy();
    expect(launch).not.toHaveBeenCalled();
    __setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' });
    const b = await launchBrowser({ purpose: 'r32', playwright: { chromium: { launch } } as never });
    expect(openBrowserCount()).toBe(1);
    expect(await closeBrowserWithin(b)).toBe('closed');
    expect(openBrowserCount()).toBe(0);
  });
  it('a browser that never closes is force-killed (its MARKED process group only) within the bound and leaves the registry', async () => {
    __setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' });
    const launch = jest.fn(async (_o: any) => fakeBrowser(() => new Promise(() => undefined)));
    const b = await launchBrowser({ purpose: 'r32', playwright: { chromium: { launch } } as never });
    const marker = (launch.mock.calls[0][0].args as string[]).find((a) => a.startsWith(BROWSER_MARKER_SWITCH))!;
    fs.mkdirSync(path.join(procRoot, '4242'), { recursive: true });
    fs.writeFileSync(path.join(procRoot, '4242', 'cmdline'), ['/ms-playwright/headless_shell', marker].join(NUL) + NUL);
    fs.mkdirSync(path.join(procRoot, '1'), { recursive: true });
    fs.writeFileSync(path.join(procRoot, '1', 'cmdline'), ['node', 'dist/backend/workers/main.js'].join(NUL) + NUL);
    expect(await closeBrowserWithin(b, 20)).toBe('force_killed');
    expect(kill.mock.calls).toEqual([[-4242, 'SIGKILL']]);                      // never the worker process itself
    expect(openBrowserCount()).toBe(0);
    // nothing left to release once the registry is empty
    expect(await releaseBrowserResources({}, 20)).toEqual({ page: 'none', context: 'none', browser: 'none' });
  });
});

describe('6. restricted network', () => {
  it('the main frame may only be an allowed Sales Navigator list/search, the identity page or a sign-in page', () => {
    expect(isAllowedNavigation('salesnav_read', LIST)).toBe(true);                                             // control
    expect(isAllowedNavigation('salesnav_read', 'https://evil.example.com/sales/lists/people/1')).toBe(false);
    expect(isAllowedNavigation('salesnav_read', 'http://www.linkedin.com/sales/lists/people/1')).toBe(false);
    expect(isAllowedNavigation('salesnav_read', 'https://user:pw@www.linkedin.com/sales/lists/people/1')).toBe(false);
    expect(isAllowedNavigation('salesnav_read', 'https://www.linkedin.com:8443/sales/lists/people/1')).toBe(false);
  });
  it('subresources: LinkedIn hosts only, never an IP literal; a non-LinkedIn RPA target is never allowed', () => {
    expect(isAllowedSubresourceHost('salesnav_read', 'www.linkedin.com')).toBe(true);
    expect(isAllowedSubresourceHost('salesnav_read', '169.254.169.254')).toBe(false);
    expect(isAllowedSubresourceHost('salesnav_read', 'attacker.example')).toBe(false);
    expect(isAllowedRpaTarget('reddit', 'https://www.reddit.com/r/x')).toBe(false);
  });
});

// -- the run-level world (lease, restart, cancel, unknown outcome, ingestion) ---------------------------------------
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;
const leadRow = (id: string, name: string) =>
  `<tr data-x--people-list--row data-x--lead--urn="urn:li:fs_salesProfile:(${id},NAME_SEARCH,tok)"><td><span data-anonymize="person-name">${name}</span><span data-anonymize="title">Head of Data</span><span data-anonymize="company-name">Synthetic Co</span></td></tr>`;
function fixtures(pages: number): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < pages; i += 1) {
    const rows = [0, 1].map((j) => leadRow(`ACwAAA${i}${j}r32pwleadkey000000000000`, `Lead ${i}-${j}`)).join('');
    const next = i + 1 < pages ? '<button data-x--pagination-next>Next</button>' : '';
    m.set(new URL(pageUrlFor(LIST, i)!.pageUrl).href, `<!doctype html><html><body>${meCode(URN)}<table><tbody>${rows}</tbody></table><nav data-x--pagination><button aria-current="true">${i + 1}</button>${next}</nav></body></html>`);
  }
  return m;
}
function jsdomPage(pages: Map<string, string>): ReaderPage & { visited: string[] } {
  let win: { eval: (s: string) => unknown } | null = null;
  let current = 'about:blank';
  const visited: string[] = [];
  return {
    visited,
    async goto(url: string) {
      const href = new URL(url).href; visited.push(href);
      const html = pages.get(href);
      if (!html) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
      win = new JSDOM(html, { url: href, runScripts: 'outside-only' }).window as unknown as { eval: (s: string) => unknown };
      current = href;
    },
    url: () => current,
    async evaluate(expr: string) { if (!win) throw new Error('no page'); const v = await win.eval(expr); return v === undefined ? v : JSON.parse(JSON.stringify(v)); },
  };
}
const WORKER = workerLeaseOwner('worker-r32', 'boot0001')!;
const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
const OPEN_GOV = (async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g) as never;
const ctx = { organizationId: ORG, initiatedBy: USER };

async function world() {
  const db = fakeDb();
  let offset = 0;
  const clock = () => new Date(NOW + offset);
  const quota = jest.fn(async (_f: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, clock);
  const store = { table: db.table, rpc: rpc as never, now: clock };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const ingest = jest.fn(async ({ records }: any) => ({
    organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0,
    outcomes: records.map((_r: unknown, i: number) => ({ externalId: 'x', ok: true, prospectId: `p-${i}`, prospectOutcome: 'created', provenanceOutcome: 'created' })),
  }));
  const screen = jest.fn(async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 }));
  const engine: EngineSelectionDeps = {
    gate: OPEN_GATE, governance: OPEN_GOV, store, rpaLoginDisabled: false,
    entitlement: { decide: async () => ({ decision: 'allowed' as const }) },
    presence: { liveSessions: async () => [] },
    worker: { available: async () => true },
    sessions: { forMember: async (i) => (i.organizationId === ORG && i.memberId === M1 && i.userId === USER ? { eligible: true, sessionRef: `rpa_sessions:linkedin:${M1}` } : { eligible: false, reason: 'no_session' }) },
  };
  const s = await submitSalesNavExtraction({ v: 1, source: 'manual', organizationId: ORG, actingUserId: USER, provider: 'linkedin_sales_navigator', url: LIST, workflow: null, idempotencyKey: null, requestedPolicy: 'interactive' }, { ...engine, emit: async () => undefined });
  if (s.outcome !== 'engine_selected') throw new Error(`not selected: ${JSON.stringify(s)}`);
  const loopDeps = (over: Record<string, unknown> = {}) => ({ store, gate: OPEN_GATE, governance: OPEN_GOV, legalCleared: () => true, screen: screen as never, ingest: ingest as never, now: clock, ...over });
  const drive = async (pages: Map<string, string>, extra: Record<string, unknown> = {}) => {
    const page = jsdomPage(pages);
    const reader = createSalesNavPlaywrightReader({ target: secureTargetDouble(page), actingMemberUrn: URN, urlKind: 'lead_list' });
    if (reader.ok === false) throw new Error(reader.code);
    const d = await driveRunUnderLease(ctx, s.runId, { engine: 'rpa', owner: WORKER, attestedMemberId: URN, readPage: reader.readPage, readerVersion: 'snr-1', ...extra }, loopDeps());
    return { d, page };
  };
  return { db, store, ingest, quota, runId: s.runId, drive, loopDeps, clock, advance: (sec: number) => { offset += sec * 1000; }, run: () => db.t.salesnav_extraction_runs.find((r) => r.id === s.runId)! };
}

describe('7. lease and fencing', () => {
  it('a run held by one worker instance refuses another; control: the holder drives it to completion', async () => {
    const w = await world();
    const other = instanceLeaseOwner(WORKER, 'other0001')!;
    expect((await claimRunLease(ctx, w.runId, { engine: 'rpa', owner: other }, w.store)).outcome).toBe('claimed');
    const blocked = await w.drive(fixtures(1));
    expect(blocked.d.stoppedBy).toBe('lease:held_by_other');
    expect(blocked.page.visited).toEqual([]);
    const w2 = await world();
    expect((await w2.drive(fixtures(2))).d).toMatchObject({ stoppedBy: 'stop:completed', pagesSubmitted: 2, released: true });
  });
  it('the extension can never claim a Playwright-selected run (one engine per run)', async () => {
    const w = await world();
    const owner = extensionLeaseOwner({ userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n-r32' } as never, 'inst-r32-ext001')!;
    const c = await claimRunLease(ctx, w.runId, { engine: 'extension', owner }, w.store);
    expect(c.outcome).toBe('engine_not_selected');
  });
});

describe('8. worker restart recovery and unknown-outcome reconciliation', () => {
  it('a worker dies with a page RESERVED: refused while its lease lives, then closed unknown/response_lost - never re-read', async () => {
    const w = await world();
    const dead = instanceLeaseOwner(WORKER, 'crashed01')!;
    const c = await claimRunLease(ctx, w.runId, { engine: 'rpa', owner: dead }, w.store);
    expect((await decideNextPage(ctx, w.runId, { route: 'rpa', attestedMemberId: URN, lease: { owner: dead, generation: c.generation } }, w.loopDeps())).kind).toBe('read');
    expect((await w.drive(fixtures(1))).d.stoppedBy).toBe('lease:held_by_other');
    w.advance(200);
    const after = await w.drive(fixtures(1));
    expect(after.d.stoppedBy).toBe('lease:reconciliation_required');
    expect(after.page.visited).toEqual([]);
    expect(w.run()).toMatchObject({ status: 'unknown', status_code: 'response_lost', uncertain_page_index: 0 });
    expect(w.ingest).not.toHaveBeenCalled();
  });
  it('CONTROL: a worker dies with NOTHING reserved: after the lapse the restarted worker claims and completes', async () => {
    const w = await world();
    await claimRunLease(ctx, w.runId, { engine: 'rpa', owner: instanceLeaseOwner(WORKER, 'crashed02')! }, w.store);
    w.advance(200);
    expect((await w.drive(fixtures(1))).d.stoppedBy).toBe('stop:completed');
  });
});

describe('9. cancellation', () => {
  it('cancelled before the drive: nothing is navigated or ingested; control: an uncancelled run reads', async () => {
    const w = await world();
    const res: any = { status: (c: number) => { res._s = c; return res; }, json: (b: unknown) => { res._j = b; return res; }, setHeader: () => undefined };
    await cancelRunSessionHandler({ method: 'POST', query: { companyId: ORG, id: w.runId }, body: {}, headers: {} } as never, res, { requireTenant: (async () => ({ userId: USER })) as never, store: w.store, now: w.clock });
    expect(w.run().status).toBe('cancelled');
    const r = await w.drive(fixtures(1));
    expect(r.page.visited).toEqual([]);
    expect(w.ingest).not.toHaveBeenCalled();
    const w2 = await world();
    expect((await w2.drive(fixtures(1))).page.visited).toHaveLength(1);
  });
});

describe('10. PI ingestion and secret isolation', () => {
  it('pages are ingested through THE canonical contract (Sales Navigator source, the run id), and no session material leaks', async () => {
    const w = await world();
    const { d } = await w.drive(fixtures(2));
    expect(d.pagesSubmitted).toBe(2);
    expect(w.ingest).toHaveBeenCalledTimes(2);
    for (const [a] of w.ingest.mock.calls as any[]) {
      expect(a).toMatchObject({ organizationId: ORG, source: SALESNAV_SOURCE, ingestionRunId: w.runId });
      expect(a.records).toHaveLength(2);
    }
    const everything = JSON.stringify({ runs: w.db.t, ingest: w.ingest.mock.calls });
    expect(everything).not.toContain(SECRET_COOKIE);
    expect(everything).not.toContain('li_at');
    expect(everything).not.toContain('rpa_sessions:linkedin');
  });
});

describe('owner 2026-12-04 (3a): a managed-browser run needs NO LinkedIn tab and NO extension heartbeat', () => {
  it('no extension session anywhere: selected for Playwright on the bound account + its own managed session, and completed', async () => {
    const w = await world();                     // presence answers [] (no tab, no heartbeat); the extension is never asked again
    expect(w.run()).toMatchObject({ active_route: 'rpa', engine_selection_reason: 'playwright_eligible' });
    const { d } = await w.drive(fixtures(2));
    expect(d).toMatchObject({ stoppedBy: 'stop:completed', pagesSubmitted: 2 });
    expect(w.ingest).toHaveBeenCalledTimes(2);
  });
});
