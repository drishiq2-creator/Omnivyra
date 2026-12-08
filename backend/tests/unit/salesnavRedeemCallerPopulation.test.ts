/**
 * SN B2 (migration 20270316000080) caller-population pins (G findings NB-6 + NB-2, CT additions 2026-12-08).
 *
 * The database cannot know WHERE a member id came from, so the rules below live in the callers and are pinned here by
 * an explicit allow-list per entry point. Today NO production code calls any of them: every list is empty. Adding a
 * caller means adding its file to the matching list in the same change, which puts it in front of G.
 *
 * - redeem_salesnav_account_invitation: each future caller MUST pass a member id derived from the VERIFIED sign-in
 *   (the server-login bytes, or the extension's attested member), NEVER from request input (body, query, header).
 *   G checks this in B3 for every file added to ALLOWED_REDEEM_CALLERS.
 * - create_salesnav_usage_grant / consent_salesnav_usage_grant: the ONLY ways to create a grant or record the owner's
 *   consent (SECURITY DEFINER; service_role has no INSERT and no table-level UPDATE on the grants table). Consent's
 *   p_owner_user_id must be the signed-in account owner, never request input.
 * - salesnav_usage_grant_usable: THE usability rule. Every B3 / D reader (run account selection, the operational
 *   account picker) MUST call it and must not re-derive usability from the grant columns.
 * - revoke_salesnav_usage_grants: the ONLY way to revoke (SECURITY DEFINER; service_role holds SELECT only on the
 *   grants table, so nothing can clear revoked_at). Its one allowed caller is the SN C unlink handler
 *   backend/apiHandlers/salesNav/remoteLoginDisconnect.ts, which lives on ANOTHER branch (not in this worktree), so
 *   this pin asserts the found set is a SUBSET of ALLOWED_REVOKE_CALLERS (empty here, exactly that file once merged).
 * - Direct writes to salesnav_account_usage_grants (.insert / .update / .upsert, or raw INSERT / UPDATE SQL) outside
 *   tests: NONE, anywhere (the revoke goes through the RPC above). ALLOWED_DIRECT_GRANT_WRITERS stays empty.
 * - NB-2: no writer sets created_at on salesnav_account_invitations (the expiry CHECK is anchored to created_at; the
 *   redeem CAS also requires created_at <= now()). Heuristic: a non-test file mentioning both
 *   'salesnav_account_invitations' and 'created_at' must be on ALLOWED_INVITATION_CREATED_AT_FILES (empty).
 *
 * Each scanner has a failing control: it is run on a temp fixture containing the pattern and must detect it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCOPE = ['backend', 'pages', 'lib'];

// Allow-lists (repo-relative, forward slashes). EMPTY today, except the revoke list (a SUBSET pin, see above).
const ALLOWED_REVOKE_CALLERS: string[] = ['backend/apiHandlers/salesNav/remoteLoginDisconnect.ts'];
const ALLOWED_REDEEM_CALLERS: string[] = [];
const ALLOWED_CREATE_GRANT_CALLERS: string[] = [];
const ALLOWED_CONSENT_GRANT_CALLERS: string[] = [];
const ALLOWED_USABLE_CALLERS: string[] = [];
const ALLOWED_DIRECT_GRANT_WRITERS: string[] = [];
const ALLOWED_INVITATION_CREATED_AT_FILES: string[] = [];

function isTestPath(rel: string): boolean {
  return /(^|\/)(tests?|__tests__|__mocks__)(\/|$)/.test(rel) || /\.(test|spec)\.tsx?$/.test(rel);
}

/** Every non-test .ts / .tsx file under the scope directories of `root`, repo-relative with forward slashes. */
function listSourceFiles(root: string, scope: string[] = SCOPE): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      // a read failure is never "no files": surface it
      throw new Error(`cannot read ${dir}: ${(e as Error).message}`);
    }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.next' || ent.name === 'dist' || ent.name.startsWith('.')) continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ent.isDirectory()) {
        if (!isTestPath(rel + '/')) walk(abs);
      } else if (ent.isFile() && /\.tsx?$/.test(ent.name) && !isTestPath(rel)) {
        out.push(rel);
      }
    }
  };
  for (const s of scope) {
    const d = path.join(root, s);
    if (fs.existsSync(d)) walk(d);
  }
  return out.sort();
}

type Matcher = (text: string) => boolean;

// file list + contents read once per root (the repo scan is ~9k files; every pin reuses it)
const corpusCache = new Map<string, Array<[string, string]>>();
function corpus(root: string, scope: string[]): Array<[string, string]> {
  const key = root + '|' + scope.join(',');
  let c = corpusCache.get(key);
  if (!c) {
    c = listSourceFiles(root, scope).map((rel) => [rel, fs.readFileSync(path.join(root, rel), 'utf8')] as [string, string]);
    corpusCache.set(key, c);
  }
  return c;
}

function scan(root: string, matcher: Matcher, scope: string[] = SCOPE): string[] {
  return corpus(root, scope).filter(([, text]) => matcher(text)).map(([rel]) => rel);
}

function satisfies(found: string[], allowed: string[], mode: Mode = 'equal'): boolean {
  if (mode === 'subset') return found.every((f) => allowed.includes(f));
  const a = [...allowed].sort();
  return found.length === a.length && found.every((f, i) => f === a[i]);
}

const mentions = (needle: string): Matcher => (t) => t.includes(needle);
const directGrantWrite: Matcher = (t) =>
  /from\(\s*['"`]salesnav_account_usage_grants['"`]\s*\)[\s\S]{0,400}?\.(insert|update|upsert)\s*\(/.test(t) ||
  /\b(INSERT\s+INTO|UPDATE)\s+(public\.)?salesnav_account_usage_grants\b/i.test(t);
const invitationCreatedAt: Matcher = (t) => t.includes('salesnav_account_invitations') && t.includes('created_at');

type Mode = 'equal' | 'subset';
const PINS: Array<{ name: string; matcher: Matcher; allowed: string[]; fixture: string; mode?: Mode }> = [
  { name: 'revoke_salesnav_usage_grants callers (SUBSET of the allow-list: the caller is on another branch)',
    matcher: mentions('revoke_salesnav_usage_grants'), allowed: ALLOWED_REVOKE_CALLERS, mode: 'subset',
    fixture: "await db.rpc('revoke_salesnav_usage_grants', { p_reason: 'admin_revoked' });\n" },
  { name: 'redeem_salesnav_account_invitation callers', matcher: mentions('redeem_salesnav_account_invitation'),
    allowed: ALLOWED_REDEEM_CALLERS,
    fixture: "await db.rpc('redeem_salesnav_account_invitation', { p_member_id: req.body.memberId });\n" },
  { name: 'create_salesnav_usage_grant callers', matcher: mentions('create_salesnav_usage_grant'),
    allowed: ALLOWED_CREATE_GRANT_CALLERS, fixture: "await db.rpc('create_salesnav_usage_grant', {});\n" },
  { name: 'consent_salesnav_usage_grant callers', matcher: mentions('consent_salesnav_usage_grant'),
    allowed: ALLOWED_CONSENT_GRANT_CALLERS, fixture: "await db.rpc('consent_salesnav_usage_grant', {});\n" },
  { name: 'salesnav_usage_grant_usable callers', matcher: mentions('salesnav_usage_grant_usable'),
    allowed: ALLOWED_USABLE_CALLERS, fixture: "await db.rpc('salesnav_usage_grant_usable', {});\n" },
  { name: 'direct writes to salesnav_account_usage_grants', matcher: directGrantWrite,
    allowed: ALLOWED_DIRECT_GRANT_WRITERS,
    fixture: "await db.from('salesnav_account_usage_grants').insert({ owner_user_id: x });\n" },
  { name: 'files mentioning salesnav_account_invitations AND created_at (NB-2: no writer sets created_at)',
    matcher: invitationCreatedAt, allowed: ALLOWED_INVITATION_CREATED_AT_FILES,
    fixture: "await db.from('salesnav_account_invitations').insert({ created_at: future });\n" },
];

describe('SN B2 caller population (080)', () => {
  test('the scan scope is real (not a vacuous pass): backend/, pages/ and lib/ exist and hold many source files', () => {
    for (const s of SCOPE) expect(fs.existsSync(path.join(REPO_ROOT, s))).toBe(true);
    expect(listSourceFiles(REPO_ROOT).length).toBeGreaterThan(1000);
    // and test files are excluded from it
    expect(listSourceFiles(REPO_ROOT).some((f) => f.endsWith('salesnavRedeemCallerPopulation.test.ts'))).toBe(false);
  });

  for (const pin of PINS) {
    test(`${pin.name} ${pin.mode === 'subset' ? 'is a subset of' : '=='} the explicit allow-list`, () => {
      expect(satisfies(scan(REPO_ROOT, pin.matcher), pin.allowed, pin.mode)).toBe(true);
      if (pin.mode !== 'subset') expect(scan(REPO_ROOT, pin.matcher)).toEqual([...pin.allowed].sort());
    });
  }

  describe('failing controls: each scanner detects its pattern in a temp fixture', () => {
    let tmp: string;
    beforeAll(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-b2-pop-'));
    });
    afterAll(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    PINS.forEach((pin, i) => {
      test(`control: ${pin.name}`, () => {
        const root = path.join(tmp, `c${i}`);
        fs.mkdirSync(path.join(root, 'backend', 'services'), { recursive: true });
        fs.mkdirSync(path.join(root, 'backend', 'tests', 'unit'), { recursive: true });
        fs.writeFileSync(path.join(root, 'backend', 'services', 'fixture.ts'), pin.fixture);
        // the same text under tests/ must NOT be counted (tests are out of scope)
        fs.writeFileSync(path.join(root, 'backend', 'tests', 'unit', 'fixture.test.ts'), pin.fixture);
        const found = scan(root, pin.matcher);
        expect(found).toEqual(['backend/services/fixture.ts']);
        // ...and the pin itself would fail against it (the file is not on the allow-list)
        expect(satisfies(found, pin.allowed, pin.mode)).toBe(false);
      });
    });

    test('control (subset pin): the allow-listed revoke caller path IS accepted, an extra one is not', () => {
      const root = path.join(tmp, 'subset');
      fs.mkdirSync(path.join(root, 'backend', 'apiHandlers', 'salesNav'), { recursive: true });
      fs.writeFileSync(path.join(root, 'backend', 'apiHandlers', 'salesNav', 'remoteLoginDisconnect.ts'),
        "await db.rpc('revoke_salesnav_usage_grants', {});\n");
      const pin = PINS.find((x) => x.mode === 'subset')!;
      expect(scan(root, pin.matcher)).toEqual(['backend/apiHandlers/salesNav/remoteLoginDisconnect.ts']);
      expect(satisfies(scan(root, pin.matcher), pin.allowed, pin.mode)).toBe(true);
      fs.writeFileSync(path.join(root, 'backend', 'apiHandlers', 'salesNav', 'other.ts'), "db.rpc('revoke_salesnav_usage_grants')\n");
      // a fresh scope key so the corpus cache re-reads the directory
      const withExtra = scan(root, pin.matcher, ['backend']);
      expect(withExtra).toEqual(['backend/apiHandlers/salesNav/other.ts', 'backend/apiHandlers/salesNav/remoteLoginDisconnect.ts']);
      expect(satisfies(withExtra, pin.allowed, pin.mode)).toBe(false);
    });

    test('control: a file without the patterns is not detected by any scanner', () => {
      const root = path.join(tmp, 'neg');
      fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(root, 'lib', 'clean.ts'), "export const x = db.from('salesnav_member_bindings').select('member_id');\n");
      for (const pin of PINS) expect(scan(root, pin.matcher)).toEqual([]);
    });
  });
});
