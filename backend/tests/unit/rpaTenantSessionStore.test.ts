/**
 * D2 (2026-11-28) — encrypted tenant browser-session store (rpaSessionStore over the
 * EXTENDED rpa_sessions table, migration 20270315000010).
 *
 *   R1 tenant + provider-account isolation (no cross-tenant / cross-account read path)
 *   R2 no plaintext at rest; key id recorded; rotation
 *   R3 fail closed: no local-file fallback (write or read), no write without encryption
 *   R4 restoration verifies identity before Playwright gets the state
 *   R5 expiry → reauth_required; login wall → reauth_required (pure detector + runner hook)
 *   R6 revocation: wipe → prove → audit (tenantCredentialDisconnect pattern)
 *   R7 audit: who / when / what, never the secret
 *
 * Every fixture is synthetic. No database, no network, no browser, no real site.
 */
import { secureBrowserDouble } from '../helpers/secureBrowserDouble';
import fs from 'fs';
import os from 'os';
import path from 'path';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const mockConfig: { ENCRYPTION_KEY: string | undefined; ENCRYPTION_KEY_PREVIOUS: string | undefined } = {
  ENCRYPTION_KEY: KEY_A,
  ENCRYPTION_KEY_PREVIOUS: undefined,
};
jest.mock('@/config', () => ({ config: mockConfig }));

// ── in-memory PostgREST fake (honours projections incl. alias:col->>key) ──────
type Row = Record<string, any>;
const mockTables: Record<string, Row[]> = {};
const mockFail: { select?: boolean; upsert?: boolean; update?: boolean; updateFlaw?: boolean } = {};
const mockWrites: Array<{ table: string; op: string; payload: unknown }> = [];

function mockJsonText(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' ? v : JSON.stringify(v);
}
function mockProject(r: Row, cols: string): Row {
  if (cols.trim() === '*') return { ...r };
  const out: Row = {};
  for (const raw of cols.split(',')) {
    const tok = raw.trim();
    const m = tok.match(/^(?:(\w+):)?(\w+)->>(\w+)$/);
    if (m) {
      const base = r[m[2]];
      out[m[1] ?? m[3]] = base && typeof base === 'object' && !Array.isArray(base) ? mockJsonText(base[m[3]]) : null;
    } else out[tok] = r[tok];
  }
  return JSON.parse(JSON.stringify(out));
}
function mockFrom(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let cols = '*';
  let op: 'select' | 'update' | 'upsert' | 'insert' = 'select';
  let payload: Row | null = null;
  let single = false;
  let onConflict = '';
  const rows = () => (mockTables[table] ??= []);
  const run = () => {
    if (op === 'insert') {
      rows().push(JSON.parse(JSON.stringify(payload)));
      return { data: null, error: null };
    }
    if (op === 'upsert') {
      if (mockFail.upsert) return { data: null, error: { message: 'synthetic upsert failure' } };
      const keys = onConflict.split(',').map((k) => k.trim());
      const hit = rows().find((r) => keys.every((k) => r[k] === payload![k]));
      if (hit) Object.assign(hit, JSON.parse(JSON.stringify(payload)));
      else rows().push({ id: `row-${rows().length + 1}`, ...JSON.parse(JSON.stringify(payload)) });
      return { data: null, error: null };
    }
    if (op === 'update') {
      if (mockFail.update) return { data: null, error: { message: 'synthetic update failure' } };
      const matched = rows().filter((r) => filters.every((f) => f(r)));
      for (const r of matched) {
        Object.assign(r, JSON.parse(JSON.stringify(payload)));
        // A flawed writer: the ciphertext survives the "wipe" (proof must catch it).
        if (mockFail.updateFlaw) r.storage_state = { ...r.storage_state, ciphertext: '0'.repeat(24) + ':' + '0'.repeat(32) + ':ab' };
      }
      const out = matched.map((r) => mockProject(r, cols));
      return { data: single ? out[0] ?? null : out, error: null };
    }
    if (mockFail.select) return { data: null, error: { message: 'synthetic read failure' } };
    const out = rows().filter((r) => filters.every((f) => f(r))).map((r) => mockProject(r, cols));
    return { data: single ? out[0] ?? null : out, error: null };
  };
  const q: any = {
    select(c?: string) { cols = c ?? '*'; return q; },
    eq(k: string, v: unknown) { filters.push((r) => r[k] === v); return q; },
    upsert(p: Row, o?: { onConflict?: string }) { op = 'upsert'; payload = p; onConflict = o?.onConflict ?? ''; mockWrites.push({ table, op, payload: p }); return q; },
    update(p: Row) { op = 'update'; payload = p; mockWrites.push({ table, op, payload: p }); return q; },
    insert(p: Row) { op = 'insert'; payload = p; mockWrites.push({ table, op, payload: p }); return q; },
    maybeSingle() { single = true; return Promise.resolve(run()); },
    then(res: any, rej: any) { return Promise.resolve(run()).then(res, rej); },
  };
  return q;
}
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));

// Runner seams (no browser): env probe, Playwright module, launcher, artifacts, cancel.
const mockLaunch = jest.fn();
jest.mock('../../services/rpaWorker/rpaEnv', () => ({
  rpaEnvReady: async () => ({ ok: true }),
  isProbeFailure: () => false,
  loadPlaywrightModule: async () => ({ chromium: { launch: (...a: unknown[]) => mockLaunch(...a) } }),
}));
jest.mock('../../services/browserRuntime/browserLauncher', () => ({
  launchBrowser: async (o: { playwright: { chromium: { launch: () => unknown } } }) => o.playwright.chromium.launch(),
  releaseBrowserResources: async () => ({}),
}));
jest.mock('../../services/rpaWorker/rpaArtifactStore', () => ({ saveRpaArtifact: async () => null }));
// Workstream B: the runner verifies the page's logged-in account before any step; R4 here is about WHICH stored
// state is handed to Playwright, so the identity verdict is 'match' (the gate itself: rpaSessionIdentity.test.ts).
jest.mock('../../services/rpaWorker/rpaSessionIdentity', () => ({
  RPA_IDENTITY_PROBED_PLATFORMS: new Set(['linkedin']),
  verifyIdentityOnNeutralPage: jest.fn(async () => ({ verdict: 'match' })),
}));
jest.mock('../../services/rpaWorker/rpaCancellationChecker', () => {
  class RpaCancelledError extends Error {}
  return { makeCancellationChecker: () => async () => false, RpaCancelledError };
});
const mockResolveSelector = jest.fn();
jest.mock('../../services/rpaWorker/selectorResolver', () => ({
  resolveSelector: (...a: unknown[]) => mockResolveSelector(...a),
  waitForAny: async () => true,
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const store = require('../../services/rpaWorker/rpaSessionStore');
const { detectLoginWall } = require('../../services/rpaWorker/rpaLoginWall');
const { runRpaScript } = require('../../services/rpaWorker/rpaPlaywrightRunner');
const { encryptionKeyId } = require('../../auth/encryptionKeyRing');
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const ACCT_1 = 'urn:li:member:fake-1';
const ACCT_2 = 'urn:li:member:fake-2';
const SECRET_1 = 'FAKE-COOKIE-ONE-DO-NOT-LOG-91ab';
const SECRET_2 = 'FAKE-COOKIE-TWO-DO-NOT-LOG-27cd';
const stateWith = (secret: string) => ({ cookies: [{ name: 'fake_sess', value: secret, domain: '.example.invalid', path: '/' }], origins: [] });
const K = (org: string, account: string, platform = 'linkedin') => ({ organizationId: org, platform, providerAccountId: account });
// C1: the runner restores only sessions sealed for LinkedIn ACTIONS
const KA = (org: string, account: string) => ({ ...K(org, account), purpose: 'rpa_linkedin_action' as const });
const ACTOR = { actorUserId: '00000000-0000-0000-0000-0000000000ff', source: 'unit_test' };
const FUTURE = () => new Date(Date.now() + 3_600_000).toISOString();
const PAST = () => new Date(Date.now() - 60_000).toISOString();
const sessions = () => mockTables.rpa_sessions;
const findRow = (org: string, account: string, platform = 'linkedin') =>
  sessions().find((r) => r.organization_id === org && r.provider_account_id === account && r.platform === platform);

let consoleSpies: jest.SpyInstance[] = [];
const loggedText = () => consoleSpies.flatMap((s) => s.mock.calls)
  .map((args) => args.map((a: unknown) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')).join('\n');
let sessionDir: string;

beforeEach(() => {
  for (const k of Object.keys(mockTables)) delete mockTables[k];
  mockTables.rpa_sessions = [];
  mockTables.audit_events = [];
  // Review2 S3-6: the fixture organizations are companies rows (the audit FK target).
  mockTables.companies = [{ id: ORG_A }, { id: ORG_B }];
  for (const k of Object.keys(mockFail)) delete (mockFail as Row)[k];
  mockWrites.length = 0;
  mockConfig.ENCRYPTION_KEY = KEY_A;
  mockConfig.ENCRYPTION_KEY_PREVIOUS = undefined;
  sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpa-d2-'));
  process.env.RPA_SESSION_DIR = sessionDir;
  process.env.RPA_SCREENSHOT_DIR = sessionDir;
  mockLaunch.mockReset();
  mockResolveSelector.mockReset();
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const)
    .map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => {
  consoleSpies.forEach((s) => s.mockRestore());
  fs.rmSync(sessionDir, { recursive: true, force: true });
  delete process.env.RPA_SESSION_DIR;
  delete process.env.RPA_SCREENSHOT_DIR;
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R1 tenant and provider-account isolation', () => {
  it('each (org, account) restores only its own state; no other key reaches it', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    await store.saveRpaSession(K(ORG_A, ACCT_2), stateWith(SECRET_2), undefined, ACTOR);
    // Scenario exists: two rows for org A (one per account) — the old (org, platform) key could not hold this.
    expect(sessions().filter((r) => r.organization_id === ORG_A)).toHaveLength(2);

    const a1 = await store.restoreRpaSession(K(ORG_A, ACCT_1));
    const a2 = await store.restoreRpaSession(K(ORG_A, ACCT_2));
    expect(a1).toMatchObject({ ok: true, state: stateWith(SECRET_1) });
    expect(a2).toMatchObject({ ok: true, state: stateWith(SECRET_2) });
    // Another tenant using the same provider account id finds nothing.
    expect(await store.restoreRpaSession(K(ORG_B, ACCT_1))).toEqual({ ok: false, reason: 'not_found' });
    // Another platform for the same tenant + account finds nothing.
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1, 'twitter'))).toEqual({ ok: false, reason: 'not_found' });
  });

  it('a ciphertext copied onto another account\'s row is refused (binding_mismatch)', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    await store.saveRpaSession(K(ORG_A, ACCT_2), stateWith(SECRET_2), undefined, ACTOR);
    const r1 = findRow(ORG_A, ACCT_1)!;
    const r2 = findRow(ORG_A, ACCT_2)!;
    // Control first: before the copy, account 2 restores fine.
    expect((await store.restoreRpaSession(K(ORG_A, ACCT_2))).ok).toBe(true);
    r2.storage_state = JSON.parse(JSON.stringify(r1.storage_state));
    const r = await store.restoreRpaSession(K(ORG_A, ACCT_2));
    expect(r).toEqual({ ok: false, reason: 'binding_mismatch' });
    expect(JSON.stringify(r)).not.toContain(SECRET_1);
  });

  it('a ciphertext copied onto another tenant\'s row is refused (binding_mismatch)', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    // Review2 S3-4: the store refuses binding ACCT_1 to a second organization, so org B's
    // own (validly sealed) row is seeded directly - the attack under test is the copy.
    const sealedB = store.sealRpaSession(K(ORG_B, ACCT_1), stateWith(SECRET_2));
    sessions().push({ id: 'row-b', organization_id: ORG_B, platform: 'linkedin', provider_account_id: ACCT_1,
      storage_state: sealedB.envelope, encryption_key_id: sealedB.keyId, session_state: 'active', expires_at: null });
    expect((await store.restoreRpaSession(K(ORG_B, ACCT_1))).ok).toBe(true);
    findRow(ORG_B, ACCT_1)!.storage_state = JSON.parse(JSON.stringify(findRow(ORG_A, ACCT_1)!.storage_state));
    findRow(ORG_B, ACCT_1)!.encryption_key_id = findRow(ORG_A, ACCT_1)!.encryption_key_id;
    expect(await store.restoreRpaSession(K(ORG_B, ACCT_1))).toEqual({ ok: false, reason: 'binding_mismatch' });
  });

  it('a row whose columns name another identity than the caller asked for is refused', () => {
    const sealed = store.sealRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1));
    const row = { storage_state: sealed.envelope, encryption_key_id: sealed.keyId, session_state: 'active',
      organization_id: ORG_A, platform: 'linkedin', provider_account_id: ACCT_1 };
    expect(store.checkRpaSessionRow(row, K(ORG_A, ACCT_1))).toEqual({ status: 'connected' });
    expect(store.checkRpaSessionRow({ ...row, organization_id: ORG_B }, K(ORG_A, ACCT_1)))
      .toEqual({ status: 'reauth_required', reason: 'binding_mismatch' });
    expect(store.checkRpaSessionRow({ ...row, provider_account_id: ACCT_2 }, K(ORG_A, ACCT_1)))
      .toEqual({ status: 'reauth_required', reason: 'binding_mismatch' });
  });

  it('every read selects by all three key columns', async () => {
    const seen: string[][] = [];
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    const wo = jest.requireMock('../../db/writeOwner');
    const orig = wo.ownedDbTable;
    wo.ownedDbTable = (t: string) => {
      const q = orig(t);
      const keys: string[] = [];
      const eq = q.eq;
      q.eq = (k: string, v: unknown) => { keys.push(k); return eq(k, v); };
      seen.push(keys);
      return q;
    };
    try {
      await store.restoreRpaSession(K(ORG_A, ACCT_1));
    } finally { wo.ownedDbTable = orig; }
    expect(seen[0].sort()).toEqual(['organization_id', 'platform', 'provider_account_id']);
  });

  it('a missing or blank provider account is refused, never "any account"', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    expect((await store.restoreRpaSession(K(ORG_A, ACCT_1))).ok).toBe(true);
    expect(await store.restoreRpaSession(K(ORG_A, ''))).toEqual({ ok: false, reason: 'account_unspecified' });
    expect(await store.restoreRpaSession(K(ORG_A, '   '))).toEqual({ ok: false, reason: 'account_unspecified' });
    await expect(store.saveRpaSession(K(ORG_A, ''), stateWith(SECRET_1), undefined, ACTOR)).rejects.toThrow('RPA_SESSION_KEY_INVALID');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R2 no plaintext at rest; key id recorded; rotation', () => {
  it('the stored row holds only the envelope and the sealing key id', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    const row = findRow(ORG_A, ACCT_1)!;
    expect(JSON.stringify(row)).not.toContain(SECRET_1);
    expect(JSON.stringify(row)).not.toContain('fake_sess');
    expect(Object.keys(row.storage_state).sort()).toEqual(['account_tier_verified', 'alg', 'ciphertext', 'format']);
    expect(store.isEncryptedSessionEnvelope(row.storage_state)).toBe(true);
    expect(row.encryption_key_id).toBe(encryptionKeyId(Buffer.from(KEY_A, 'hex')));
    expect(row.session_state).toBe('active');
    expect(row.account_tier).toBeNull();
    expect(row.last_verified_at).toBeNull();
  });

  it('rotation: a session sealed under the previous key still restores; the row names that key', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    const oldId = encryptionKeyId(Buffer.from(KEY_A, 'hex'));
    mockConfig.ENCRYPTION_KEY = KEY_B;
    // Scenario: KEY_A is no longer configured at all → unreadable.
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toEqual({ ok: false, reason: 'undecryptable' });
    mockConfig.ENCRYPTION_KEY_PREVIOUS = KEY_A;
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toMatchObject({ ok: true, keyId: oldId });
    // A re-save seals under the new current key and records it.
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    expect(findRow(ORG_A, ACCT_1)!.encryption_key_id).toBe(encryptionKeyId(Buffer.from(KEY_B, 'hex')));
  });

  it('a row whose recorded key id is not the key that opens it is refused (key_id_mismatch)', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    expect((await store.restoreRpaSession(K(ORG_A, ACCT_1))).ok).toBe(true);
    findRow(ORG_A, ACCT_1)!.encryption_key_id = '00000000';
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toEqual({ ok: false, reason: 'key_id_mismatch' });
  });

  it('a legacy plaintext row is never handed out', async () => {
    sessions().push({ organization_id: ORG_A, platform: 'linkedin', provider_account_id: ACCT_1, session_state: 'active',
      encryption_key_id: null, storage_state: stateWith(SECRET_1), expires_at: null });
    const r = await store.restoreRpaSession(K(ORG_A, ACCT_1));
    expect(r).toEqual({ ok: false, reason: 'legacy_plaintext' });
    expect(loggedText()).not.toContain(SECRET_1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R3 fail closed: no local-file fallback, no write without encryption', () => {
  const filesIn = (d: string) => fs.readdirSync(d);

  it('DB write failure throws; nothing is written to disk', async () => {
    mockFail.upsert = true;
    const writeSpy = jest.spyOn(fs.promises, 'writeFile');
    await expect(store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR))
      .rejects.toThrow(/^RPA_SESSION_PERSIST_FAILED/);
    expect(filesIn(sessionDir)).toEqual([]);
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  it('a successful save writes nothing to disk either', async () => {
    const writeSpy = jest.spyOn(fs.promises, 'writeFile');
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    expect(sessions()).toHaveLength(1);
    expect(filesIn(sessionDir)).toEqual([]);
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();
  });

  it('missing ENCRYPTION_KEY: save throws before any DB or file write', async () => {
    mockConfig.ENCRYPTION_KEY = undefined;
    await expect(store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR))
      .rejects.toThrow('RPA_SESSION_ENCRYPTION_FAILED');
    expect(mockWrites.filter((w) => w.table === 'rpa_sessions')).toHaveLength(0);
    expect(filesIn(sessionDir)).toEqual([]);
  });

  it('DB read failure is read_failed; a legacy plaintext file on disk is never read', async () => {
    const legacy = path.join(sessionDir, `${ORG_A}__linkedin.json`);
    fs.writeFileSync(legacy, JSON.stringify(stateWith(SECRET_1)));
    const readSpy = jest.spyOn(fs.promises, 'readFile');
    mockFail.select = true;
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toEqual({ ok: false, reason: 'read_failed' });
    mockFail.select = false;
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toEqual({ ok: false, reason: 'not_found' });
    expect(await store.loadRpaSession(K(ORG_A, ACCT_1))).toBeNull();
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
  });

  it('a save deletes a legacy plaintext copy left on disk', async () => {
    const legacy = path.join(sessionDir, `${ORG_A}__linkedin.json`);
    fs.writeFileSync(legacy, JSON.stringify(stateWith(SECRET_1)));
    expect(fs.existsSync(legacy)).toBe(true);
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_2), undefined, ACTOR);
    expect(fs.existsSync(legacy)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R4 restoration verifies identity before Playwright', () => {
  const page = (url: string) => ({
    goto: jest.fn(async () => undefined),
    waitForTimeout: jest.fn(async () => undefined),
    url: () => url,
    screenshot: jest.fn(async () => Buffer.from('')),
    close: jest.fn(async () => undefined),
  });
  const browserWith = (p: ReturnType<typeof page>, contexts: unknown[]) => ({
    // Agent E: the secure-context double (browserSecurity/createSecureContext surfaces); every newContext is recorded
    ...secureBrowserDouble(p, { onNewContext: (opts) => contexts.push(opts) }).browser,
  });
  const task = (account?: string) => ({
    tenant_id: ORG_A, organization_id: ORG_A, platform: 'linkedin', action_type: 'like' as const,
    target_url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', action_id: 'act-1',
    ...(account !== undefined ? { provider_account_id: account } : {}),
  });
  const SCRIPT = { targetUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', steps: [] };

  it('the runner hands Playwright exactly the state of the task\'s own tenant + account', async () => {
    await store.saveRpaSession(KA(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    await store.saveRpaSession(KA(ORG_A, ACCT_2), stateWith(SECRET_2), undefined, ACTOR);
    const contexts: unknown[] = [];
    mockLaunch.mockResolvedValue(browserWith(page('https://www.linkedin.com/feed/'), contexts));
    const r = await runRpaScript(task(ACCT_2), SCRIPT);
    expect(r.success).toBe(true);
    // exactly that state, in ONE policy-enforced context (no downloads, no permissions; service workers 'allow' so the
    // route guard SEES and aborts every worker script - 'block' let it bypass routing, review LOW-MEDIUM 4)
    expect(contexts).toEqual([{ storageState: stateWith(SECRET_2), serviceWorkers: 'allow', acceptDownloads: false, permissions: [], bypassCSP: false, ignoreHTTPSErrors: false }]);
  });

  it('a task that names no provider account is refused before any browser launch (review2 S3-3: own code + metric)', async () => {
    await store.saveRpaSession(KA(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    const r = await runRpaScript(task(), SCRIPT);
    expect(r).toMatchObject({ success: false, error: 'RPA_SESSION_ACCOUNT_UNBOUND' });
    expect(mockLaunch).not.toHaveBeenCalled();
    expect(loggedText()).toContain('RPA_SESSION_ACCOUNT_UNBOUND');
    expect(mockTables.system_health_metrics).toEqual([
      expect.objectContaining({ component: 'rpa_worker', metric_name: 'rpa_session_account_unbound', metric_value: 1 }),
    ]);
  });

  it('review2 S3-3 CONTROL: a task with an account but no stored session stays RPA_NO_SESSION (no unbound metric)', async () => {
    const r = await runRpaScript(task(ACCT_2), SCRIPT);
    expect(r).toMatchObject({ success: false, error: 'RPA_NO_SESSION' });
    expect(mockTables.system_health_metrics ?? []).toEqual([]);
  });

  it('a mis-bound session is refused before any browser launch', async () => {
    await store.saveRpaSession(KA(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    await store.saveRpaSession(KA(ORG_A, ACCT_2), stateWith(SECRET_2), undefined, ACTOR);
    findRow(ORG_A, ACCT_2)!.storage_state = JSON.parse(JSON.stringify(findRow(ORG_A, ACCT_1)!.storage_state));
    const r = await runRpaScript(task(ACCT_2), SCRIPT);
    expect(r).toMatchObject({ success: false, error: 'RPA_NO_SESSION' });
    expect(mockLaunch).not.toHaveBeenCalled();
    expect(loggedText()).toContain('RPA_SESSION_BINDING_MISMATCH');
    expect(loggedText()).not.toContain(SECRET_1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R5 expiry, reauthentication-required and login wall', () => {
  it('an expired session is refused (expired) and is not handed out', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), { expires_at: FUTURE() }, ACTOR);
    expect((await store.restoreRpaSession(K(ORG_A, ACCT_1))).ok).toBe(true);
    findRow(ORG_A, ACCT_1)!.expires_at = PAST();
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toEqual({ ok: false, reason: 'expired' });
  });

  it('markRpaSessionReauthRequired wipes the ciphertext, proves it, audits it; restore then refuses', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    const out = await store.markRpaSessionReauthRequired(K(ORG_A, ACCT_1), 'expired', ACTOR);
    expect(out).toEqual({ credentials_deleted: true, session_state: 'reauth_required' });
    const row = findRow(ORG_A, ACCT_1)!;
    expect(row.storage_state).toMatchObject({ format: store.RPA_SESSION_INVALIDATED_FORMAT, reason: 'expired' });
    expect(row.storage_state.ciphertext).toBeUndefined();
    expect(row.encryption_key_id).toBeNull();
    expect(row.session_state).toBe('reauth_required');
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toEqual({ ok: false, reason: 'invalidated' });
    const audit = mockTables.audit_events.find((a) => a.action === 'rpa_session.reauth_required');
    expect(audit).toMatchObject({ resource_type: 'rpa_session', metadata: { reason: 'expired', credentials_deleted: true } });
  });

  it('a new login replaces a reauth marker with a fresh envelope', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    await store.markRpaSessionReauthRequired(K(ORG_A, ACCT_1), 'login_wall', ACTOR);
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_2), undefined, ACTOR);
    expect(sessions()).toHaveLength(1);
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toMatchObject({ ok: true, state: stateWith(SECRET_2) });
  });

  describe('detectLoginWall (pure)', () => {
    it.each([
      ['https://www.linkedin.com/checkpoint/lg/login-submit', 'login_path'],
      ['https://www.linkedin.com/authwall?trk=x', 'login_path'],
      ['https://www.linkedin.com/uas/login?session_redirect=y', 'login_path'],
      ['https://www.linkedin.com/sales/login', 'login_path'],
      ['https://www.linkedin.com/login', 'login_path'],
    ])('%s → login wall', (url, cause) => {
      expect(detectLoginWall('linkedin', { url })).toEqual({ loginWall: true, cause });
    });
    it.each([
      'https://www.linkedin.com/feed/',
      'https://www.linkedin.com/feed/?next=/login',
      'https://www.linkedin.com/in/someone-login/',
      'not a url',
      '',
    ])('%s → not a login wall', (url) => {
      expect(detectLoginWall('linkedin', { url })).toEqual({ loginWall: false });
    });
    it('title and caller markers', () => {
      expect(detectLoginWall('linkedin', { title: 'Sign In | LinkedIn' })).toEqual({ loginWall: true, cause: 'login_title' });
      expect(detectLoginWall('linkedin', { markers: ['password_field'] })).toEqual({ loginWall: true, cause: 'login_marker' });
      expect(detectLoginWall('linkedin', { title: 'Feed | LinkedIn', markers: ['feed'] })).toEqual({ loginWall: false });
      expect(detectLoginWall('linkedin', null)).toEqual({ loginWall: false });
    });
    it('platform specific paths apply only to their platform', () => {
      expect(detectLoginWall('instagram', { url: 'https://www.instagram.com/accounts/login/' }).loginWall).toBe(true);
      expect(detectLoginWall('x', { url: 'https://x.com/i/flow/login' }).loginWall).toBe(true);
      expect(detectLoginWall('reddit', { url: 'https://www.reddit.com/checkpoint/abc' }).loginWall).toBe(false);
    });
  });

  it('runner: a login wall after navigation fails definitely, touches nothing and wipes the session', async () => {
    await store.saveRpaSession(KA(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    const p = {
      goto: jest.fn(async () => undefined), waitForTimeout: jest.fn(async () => undefined),
      url: () => 'https://www.linkedin.com/authwall?trk=fake', screenshot: jest.fn(), close: jest.fn(async () => undefined),
    };
    mockLaunch.mockResolvedValue(secureBrowserDouble(p).browser);
    const r = await runRpaScript(
      { tenant_id: ORG_A, organization_id: ORG_A, platform: 'linkedin', action_type: 'like', target_url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', action_id: 'act-1', provider_account_id: ACCT_1 },
      { targetUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', steps: [{ kind: 'click', selectors: [{ css: 'button.like' }] }] },
    );
    // Agent E: terminal (a retry cannot succeed on a wiped session); the target was requested here (identity mocked)
    expect(r).toEqual({ success: false, terminal: true, target_visited: true, error: 'RPA_SESSION_LOGIN_WALL' });
    expect(mockResolveSelector).not.toHaveBeenCalled();
    expect(findRow(ORG_A, ACCT_1)!.session_state).toBe('reauth_required');
    expect(findRow(ORG_A, ACCT_1)!.reauth_reason).toBe('login_wall');
    expect(findRow(ORG_A, ACCT_1)!.storage_state.ciphertext).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R6 revocation: wipe → prove → audit', () => {
  it('revoke wipes the ciphertext, proves it from the updated row, audits without the secret', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    await store.saveRpaSession(K(ORG_A, ACCT_2), stateWith(SECRET_2), undefined, ACTOR);
    const out = await store.revokeRpaSession(K(ORG_A, ACCT_1), ACTOR);
    expect(out).toEqual({ credentials_deleted: true, session_state: 'revoked' });
    const row = findRow(ORG_A, ACCT_1)!;
    expect(Object.keys(row.storage_state).sort()).toEqual(['format', 'reason', 'revoked_at']);
    expect(row.session_state).toBe('revoked');
    expect(row.revoked_at).toEqual(expect.any(String));
    expect(await store.restoreRpaSession(K(ORG_A, ACCT_1))).toEqual({ ok: false, reason: 'revoked' });
    // Only that account: the other account of the same tenant still works.
    expect((await store.restoreRpaSession(K(ORG_A, ACCT_2))).ok).toBe(true);
    const audit = mockTables.audit_events.find((a) => a.action === 'rpa_session.revoked');
    expect(audit).toMatchObject({
      actor_user_id: ACTOR.actorUserId, actor_type: 'user', severity: 'info', resource_type: 'rpa_session',
      metadata: { source: 'unit_test', organization_id: ORG_A, provider_account_id: ACCT_1, credentials_deleted: true },
    });
  });

  it('an update that leaves session material behind is NOT reported as deleted (critical audit)', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    mockFail.updateFlaw = true;
    const out = await store.revokeRpaSession(K(ORG_A, ACCT_1), ACTOR);
    expect(out).toMatchObject({ credentials_deleted: false, credentials_reason: 'storage_state_holds_material' });
    const audit = mockTables.audit_events.find((a) => a.action === 'rpa_session.revoked');
    expect(audit).toMatchObject({ severity: 'critical', metadata: { credentials_deleted: false } });
  });

  it('an update error or a missing row is NOT reported as deleted', async () => {
    expect(await store.revokeRpaSession(K(ORG_A, ACCT_1), ACTOR))
      .toMatchObject({ credentials_deleted: false, credentials_reason: 'row_not_updated' });
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    mockFail.update = true;
    expect(await store.revokeRpaSession(K(ORG_A, ACCT_1), ACTOR))
      .toMatchObject({ credentials_deleted: false, credentials_reason: expect.stringMatching(/^update_failed:/) });
  });

  it('revoke also deletes a legacy plaintext file for the tenant + platform', async () => {
    const legacy = path.join(sessionDir, `${ORG_A}__linkedin.json`);
    fs.writeFileSync(legacy, JSON.stringify(stateWith(SECRET_1)));
    await store.revokeRpaSession(K(ORG_A, ACCT_1), ACTOR);
    expect(fs.existsSync(legacy)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('R7 audit: who / when / what, never the secret', () => {
  it('save, reauth and revoke each audit once; no audit or log carries a cookie or ciphertext', async () => {
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    const ciphertext = findRow(ORG_A, ACCT_1)!.storage_state.ciphertext as string;
    await store.markRpaSessionReauthRequired(K(ORG_A, ACCT_1), 'login_wall', { source: 'rpa_runner' });
    await store.saveRpaSession(K(ORG_A, ACCT_1), stateWith(SECRET_1), undefined, ACTOR);
    await store.revokeRpaSession(K(ORG_A, ACCT_1), ACTOR);
    expect(mockTables.audit_events.map((a) => a.action)).toEqual([
      'rpa_session.saved', 'rpa_session.reauth_required', 'rpa_session.saved', 'rpa_session.revoked',
    ]);
    const saved = mockTables.audit_events[0];
    expect(saved).toMatchObject({
      company_id: ORG_A, actor_user_id: ACTOR.actorUserId, resource_id: `linkedin:${ACCT_1}`,
      metadata: { encryption_key_id: encryptionKeyId(Buffer.from(KEY_A, 'hex')), cookie_count: 1, origin_count: 0 },
    });
    expect(mockTables.audit_events[1]).toMatchObject({ actor_type: 'system', actor_user_id: null, metadata: { source: 'rpa_runner' } });
    const everything = JSON.stringify(mockTables.audit_events) + loggedText();
    expect(everything).not.toContain(SECRET_1);
    expect(everything).not.toContain('fake_sess');
    expect(everything).not.toContain(ciphertext.split(':')[2]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('C1: purpose-scoped sessions (sealed inside the ciphertext)', () => {
  const KP = (purpose?: 'salesnav_read' | 'rpa_linkedin_action' | 'any') => ({ ...K(ORG_A, ACCT_1), ...(purpose ? { purpose } : {}) });

  it('a Sales Navigator session restores only for salesnav_read; for LinkedIn actions it is purpose_mismatch and NOT wiped', async () => {
    await store.saveRpaSession(KP('salesnav_read'), stateWith(SECRET_1), undefined, ACTOR);
    expect(await store.restoreRpaSession(KP('rpa_linkedin_action'))).toEqual({ ok: false, reason: 'purpose_mismatch' });
    expect(await store.restoreRpaSession(KP())).toEqual({ ok: false, reason: 'purpose_mismatch' });            // unscoped caller
    expect(findRow(ORG_A, ACCT_1)!.session_state).toBe('active');                                              // nothing wiped
    expect(await store.restoreRpaSession(KP('salesnav_read'))).toMatchObject({ ok: true, state: stateWith(SECRET_1) }); // control
    expect(loggedText()).toContain('RPA_SESSION_PURPOSE_MISMATCH');
    expect(loggedText()).not.toContain(SECRET_1);
  });

  it('the purpose is inside the ciphertext: no column, no plaintext field carries it', async () => {
    await store.saveRpaSession(KP('salesnav_read'), stateWith(SECRET_1), undefined, ACTOR);
    const row = findRow(ORG_A, ACCT_1)!;
    expect(Object.keys(row.storage_state).sort()).toEqual(['account_tier_verified', 'alg', 'ciphertext', 'format']);
    expect(row).not.toHaveProperty('purpose');
    expect(JSON.stringify(row)).not.toContain('salesnav_read');
    // the save is audited with the purpose (never the secret)
    expect(mockTables.audit_events.at(-1)).toMatchObject({ action: 'rpa_session.saved', metadata: expect.objectContaining({ purpose: 'salesnav_read' }) });
  });

  it("'any' is status-only: checkRpaSessionRow says connected, restoreRpaSession refuses (never hands out state)", async () => {
    await store.saveRpaSession(KP('salesnav_read'), stateWith(SECRET_1), undefined, ACTOR);
    const row = findRow(ORG_A, ACCT_1)!;
    expect(store.checkRpaSessionRow(row, KP('any'))).toEqual({ status: 'connected' });
    expect(store.checkRpaSessionRow(row, KP('rpa_linkedin_action'))).toEqual({ status: 'reauth_required', reason: 'purpose_mismatch' });
    expect(await store.restoreRpaSession(KP('any'))).toEqual({ ok: false, reason: 'purpose_mismatch' });
    expect(() => store.sealRpaSession(KP('any'), stateWith(SECRET_1))).toThrow();
    expect(() => store.sealRpaSession({ ...K(ORG_A, ACCT_1), purpose: 'bogus' }, stateWith(SECRET_1))).toThrow('RPA_SESSION_KEY_INVALID');
  });

  it('the REAL runner refuses a Sales Navigator session before any browser launch; control: an action session launches', async () => {
    await store.saveRpaSession(KP('salesnav_read'), stateWith(SECRET_1), undefined, ACTOR);
    const task = {
      tenant_id: ORG_A, organization_id: ORG_A, platform: 'linkedin', action_type: 'like' as const,
      target_url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', action_id: 'act-1', provider_account_id: ACCT_1,
    };
    const script = { targetUrl: task.target_url, steps: [] };
    expect(await runRpaScript(task, script)).toMatchObject({ success: false, error: 'RPA_NO_SESSION' });
    expect(mockLaunch).not.toHaveBeenCalled();
    expect(findRow(ORG_A, ACCT_1)!.session_state).toBe('active');
    // CONTROL: the same account sealed for LinkedIn actions reaches the launcher
    await store.saveRpaSession(KP('rpa_linkedin_action'), stateWith(SECRET_1), undefined, ACTOR);
    mockLaunch.mockResolvedValue(secureBrowserDouble({
      goto: jest.fn(async () => undefined), waitForTimeout: jest.fn(async () => undefined),
      url: () => 'https://www.linkedin.com/feed/', screenshot: jest.fn(async () => Buffer.from('')), close: jest.fn(async () => undefined),
    }).browser);
    expect(await runRpaScript(task, script)).toMatchObject({ success: true });
    expect(mockLaunch).toHaveBeenCalledTimes(1);
  });
});
