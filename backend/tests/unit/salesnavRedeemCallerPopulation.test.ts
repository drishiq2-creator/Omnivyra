/**
 * SN B2 (migration 20270316000080) caller-population pins (G findings NB-6 + NB-2, CT additions 2026-12-08, G re-check
 * of e762c0c08 NB-1: the scope is now the WHOLE repo).
 *
 * The database cannot know WHERE a member id or an actor came from, so the rules below live in the callers and are
 * pinned here by an explicit allow-list per entry point. Today NO production code calls any of them: every list is
 * empty except the revoke list (see below). Adding a caller means adding its file to the matching list in the same
 * change, which puts it in front of G.
 *
 * SCOPE: every source file of the repo (.ts .tsx .js .mjs .cjs), in every directory, excluding only node_modules,
 * .next, dist, coverage, dot-directories and test code (tests/ test/ __tests__/ __mocks__/ dirs, *.test.* / *.spec.*).
 *
 * - redeem_salesnav_account_invitation: each future caller MUST pass a member id derived from the VERIFIED sign-in
 *   (the server-login bytes, or the extension's attested member), NEVER from request input (body, query, header).
 *   G checks this in B3 for every file added to ALLOWED_REDEEM_CALLERS.
 * - create_salesnav_usage_grant / consent_salesnav_usage_grant: the ONLY ways to create a grant or record the owner's
 *   consent (SECURITY DEFINER; service_role holds SELECT only on the grants table). Consent's p_owner_user_id must be
 *   the server-derived actor (the signed-in account owner), never request input.
 * - salesnav_usage_grant_usable: THE usability rule. Every B3 / D reader (run account selection, the operational
 *   account picker) MUST call it and must not re-derive usability from the grant columns; hence any DIRECT read of
 *   salesnav_account_usage_grants (any mention of the table outside tests) is pinned too (empty allow-list).
 * - revoke_salesnav_usage_grants: the ONLY way to revoke a grant. Its one allowed caller is the SN C unlink handler
 *   backend/apiHandlers/salesNav/remoteLoginDisconnect.ts, which lives on ANOTHER branch (not in this worktree), so
 *   this pin asserts the found set is a SUBSET of ALLOWED_REVOKE_CALLERS.
 * - create_salesnav_account_invitation / revoke_salesnav_account_invitation: the ONLY ways to create / revoke an
 *   invitation (service_role holds SELECT only on the invitations table). Empty allow-lists today.
 * - Direct writes (.insert / .update / .upsert / .delete, or raw INSERT / UPDATE / DELETE SQL) to either table outside
 *   tests: NONE (the database refuses them too; the pins keep the code honest).
 * - NB-2: no writer sets created_at on salesnav_account_invitations (the create RPC never takes it). Heuristic: a
 *   non-test file mentioning both 'salesnav_account_invitations' and 'created_at' must be on
 *   ALLOWED_INVITATION_CREATED_AT_FILES (empty).
 *
 * Each pin has a failing control: it is run on a temp fixture containing the pattern (including a .js handler under
 * pages/api and a features/*.ts caller) and must detect it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SOURCE_EXT = /\.(ts|tsx|js|mjs|cjs)$/;
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'coverage']);

// Allow-lists (repo-relative, forward slashes). EMPTY today, except the revoke list (a SUBSET pin, see above).
const ALLOWED_REVOKE_CALLERS: string[] = ['backend/apiHandlers/salesNav/remoteLoginDisconnect.ts'];
const ALLOWED_REDEEM_CALLERS: string[] = [];
const ALLOWED_CREATE_GRANT_CALLERS: string[] = [];
const ALLOWED_CONSENT_GRANT_CALLERS: string[] = [];
const ALLOWED_USABLE_CALLERS: string[] = [];
const ALLOWED_CREATE_INVITATION_CALLERS: string[] = [];
const ALLOWED_REVOKE_INVITATION_CALLERS: string[] = [];
const ALLOWED_DIRECT_GRANT_READERS: string[] = [];
const ALLOWED_DIRECT_GRANT_WRITERS: string[] = [];
const ALLOWED_DIRECT_INVITATION_WRITERS: string[] = [];
const ALLOWED_INVITATION_CREATED_AT_FILES: string[] = [];

function isTestPath(rel: string): boolean {
  return /(^|\/)(tests?|__tests__|__mocks__)(\/|$)/.test(rel) || /\.(test|spec)\.(ts|tsx|js|mjs|cjs)$/.test(rel);
}

/** Every non-test source file under `root` (the whole tree), repo-relative with forward slashes. */
function listSourceFiles(root: string): string[] {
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
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (ent.isDirectory()) {
        if (!isTestPath(rel + '/')) walk(abs);
      } else if (ent.isFile() && SOURCE_EXT.test(ent.name) && !isTestPath(rel)) {
        out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

type Matcher = (text: string) => boolean;

// file list + contents read once per root (the repo scan is large; every pin reuses it)
const corpusCache = new Map<string, Array<[string, string]>>();
function corpus(root: string): Array<[string, string]> {
  let c = corpusCache.get(root);
  if (!c) {
    c = listSourceFiles(root).map((rel) => [rel, fs.readFileSync(path.join(root, rel), 'utf8')] as [string, string]);
    corpusCache.set(root, c);
  }
  return c;
}

function scan(root: string, matcher: Matcher): string[] {
  return corpus(root).filter(([, text]) => matcher(text)).map(([rel]) => rel);
}

type Mode = 'equal' | 'subset';
function satisfies(found: string[], allowed: string[], mode: Mode = 'equal'): boolean {
  if (mode === 'subset') return found.every((f) => allowed.includes(f));
  const a = [...allowed].sort();
  return found.length === a.length && found.every((f, i) => f === a[i]);
}

const mentions = (needle: string): Matcher => (t) => t.includes(needle);
const GRANTS = /\bsalesnav_account_usage_grants\b/;
const INVITATIONS = /\bsalesnav_account_invitations\b/;
const JS_WRITE = /\.(insert|update|upsert|delete)\s*\(/;
const sqlWrite = (table: string) => new RegExp(`\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+(public\\.)?${table}\\b`, 'i');
// any mention of the grants table outside tests is a direct read (readers must call salesnav_usage_grant_usable)
const directGrantReader: Matcher = (t) => GRANTS.test(t);
// a file that names the table AND writes through the client (any .insert/.update/.upsert/.delete), or raw SQL
const directGrantWrite: Matcher = (t) => (GRANTS.test(t) && JS_WRITE.test(t)) || sqlWrite('salesnav_account_usage_grants').test(t);
const directInvitationWrite: Matcher = (t) =>
  (INVITATIONS.test(t) && JS_WRITE.test(t)) || sqlWrite('salesnav_account_invitations').test(t);
const invitationCreatedAt: Matcher = (t) => INVITATIONS.test(t) && t.includes('created_at');

const PINS: Array<{ name: string; matcher: Matcher; allowed: string[]; fixturePath: string; fixture: string; mode?: Mode }> = [
  { name: 'revoke_salesnav_usage_grants callers (SUBSET of the allow-list: the caller is on another branch)',
    matcher: mentions('revoke_salesnav_usage_grants'), allowed: ALLOWED_REVOKE_CALLERS, mode: 'subset',
    fixturePath: 'backend/apiHandlers/salesNav/otherHandler.ts',
    fixture: "await db.rpc('revoke_salesnav_usage_grants', { p_reason: 'admin_revoked' });\n" },
  { name: 'redeem_salesnav_account_invitation callers', matcher: mentions('redeem_salesnav_account_invitation'),
    allowed: ALLOWED_REDEEM_CALLERS, fixturePath: 'pages/api/salesnav/redeem.js',
    fixture: "module.exports = async (req, res) => db.rpc('redeem_salesnav_account_invitation', { p_member_id: req.body.memberId });\n" },
  { name: 'create_salesnav_usage_grant callers', matcher: mentions('create_salesnav_usage_grant'),
    allowed: ALLOWED_CREATE_GRANT_CALLERS, fixturePath: 'features/salesnav/grants.ts',
    fixture: "export const g = () => db.rpc('create_salesnav_usage_grant', {});\n" },
  { name: 'consent_salesnav_usage_grant callers', matcher: mentions('consent_salesnav_usage_grant'),
    allowed: ALLOWED_CONSENT_GRANT_CALLERS, fixturePath: 'lib/salesnav/consent.mjs',
    fixture: "export const c = () => db.rpc('consent_salesnav_usage_grant', {});\n" },
  { name: 'salesnav_usage_grant_usable callers', matcher: mentions('salesnav_usage_grant_usable'),
    allowed: ALLOWED_USABLE_CALLERS, fixturePath: 'components/salesnav/Picker.tsx',
    fixture: "export const u = () => db.rpc('salesnav_usage_grant_usable', {});\n" },
  { name: 'create_salesnav_account_invitation callers', matcher: mentions('create_salesnav_account_invitation'),
    allowed: ALLOWED_CREATE_INVITATION_CALLERS, fixturePath: 'scripts/salesnav/invite.cjs',
    fixture: "module.exports = () => db.rpc('create_salesnav_account_invitation', {});\n" },
  { name: 'revoke_salesnav_account_invitation callers', matcher: mentions('revoke_salesnav_account_invitation'),
    allowed: ALLOWED_REVOKE_INVITATION_CALLERS, fixturePath: 'pages/api/salesnav/revoke-invite.js',
    fixture: "module.exports = () => db.rpc('revoke_salesnav_account_invitation', {});\n" },
  { name: 'direct readers of salesnav_account_usage_grants (must call salesnav_usage_grant_usable instead)',
    matcher: directGrantReader, allowed: ALLOWED_DIRECT_GRANT_READERS, fixturePath: 'features/salesnav/accountPicker.ts',
    fixture: "export const r = () => db.from('salesnav_account_usage_grants').select('*').is('revoked_at', null);\n" },
  { name: 'direct writes to salesnav_account_usage_grants', matcher: directGrantWrite,
    allowed: ALLOWED_DIRECT_GRANT_WRITERS, fixturePath: 'backend/services/salesNav/grantWriter.ts',
    fixture: "const T = 'salesnav_account_usage_grants';\nawait db.from(T).update({ revoked_at: null });\n" },
  { name: 'direct writes to salesnav_account_invitations', matcher: directInvitationWrite,
    allowed: ALLOWED_DIRECT_INVITATION_WRITERS, fixturePath: 'pages/api/salesnav/invite.js',
    fixture: "module.exports = () => db.from('salesnav_account_invitations').update({ revoked_at: null, expires_at: later });\n" },
  { name: 'files mentioning salesnav_account_invitations AND created_at (NB-2: no writer sets created_at)',
    matcher: invitationCreatedAt, allowed: ALLOWED_INVITATION_CREATED_AT_FILES, fixturePath: 'lib/salesnav/backdate.ts',
    fixture: "await sql`UPDATE salesnav_account_invitations SET created_at = ${future}`;\n" },
];

describe('SN B2 caller population (080)', () => {
  test('the scan scope is the whole repo (not a vacuous pass): many files, many directories, every extension', () => {
    const files = listSourceFiles(REPO_ROOT);
    expect(files.length).toBeGreaterThan(1000);
    const topDirs = new Set(files.filter((f) => f.includes('/')).map((f) => f.split('/')[0]));
    for (const d of ['backend', 'pages', 'lib', 'components', 'features', 'scripts']) {
      if (fs.existsSync(path.join(REPO_ROOT, d))) expect(topDirs.has(d)).toBe(true);
    }
    expect(topDirs.size).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith('.js'))).toBe(true);
    expect(files.some((f) => f.endsWith('.tsx'))).toBe(true);
    // test code and the excluded build / dependency trees are out of scope
    expect(files.some((f) => f.endsWith('salesnavRedeemCallerPopulation.test.ts'))).toBe(false);
    expect(files.some((f) => /(^|\/)(node_modules|\.next|dist|coverage)\//.test(f))).toBe(false);
  });

  for (const pin of PINS) {
    test(`${pin.name} ${pin.mode === 'subset' ? 'is a subset of' : '=='} the explicit allow-list`, () => {
      const found = scan(REPO_ROOT, pin.matcher);
      expect(satisfies(found, pin.allowed, pin.mode)).toBe(true);
      if (pin.mode !== 'subset') expect(found).toEqual([...pin.allowed].sort());
    });
  }

  describe('failing controls: each pin detects its pattern in a temp fixture', () => {
    let tmp: string;
    beforeAll(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-b2-pop-'));
    });
    afterAll(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    PINS.forEach((pin, i) => {
      test(`control: ${pin.name} (fixture ${pin.fixturePath})`, () => {
        const root = path.join(tmp, `c${i}`);
        const abs = path.join(root, ...pin.fixturePath.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, pin.fixture);
        // the same text under tests/ and under node_modules must NOT be counted
        fs.mkdirSync(path.join(root, 'backend', 'tests', 'unit'), { recursive: true });
        fs.writeFileSync(path.join(root, 'backend', 'tests', 'unit', 'fixture.test.ts'), pin.fixture);
        fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), pin.fixture);
        const found = scan(root, pin.matcher);
        expect(found).toEqual([pin.fixturePath]);
        // ...and the pin itself would fail against it (the file is not on the allow-list)
        expect(satisfies(found, pin.allowed, pin.mode)).toBe(false);
      });
    });

    test("control: G's four plants (a .js under pages/api, a features/*.ts caller, a direct grant reader, a direct invitation writer) are all caught", () => {
      const root = path.join(tmp, 'g-plants');
      const plant = (rel: string, text: string) => {
        const abs = path.join(root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
      };
      plant('pages/api/sn/bind.js', "export default (req) => db.rpc('redeem_salesnav_account_invitation', { p_member_id: req.query.m });\n");
      plant('features/sn/consent.ts', "export const f = () => db.rpc('consent_salesnav_usage_grant', {});\n");
      plant('modules/sn/grants.ts', "export const g = () => db.from('salesnav_account_usage_grants').select('id');\n");
      plant('platform/sn/invites.mjs', "export const w = () => db.from('salesnav_account_invitations').insert({});\n");
      expect(scan(root, mentions('redeem_salesnav_account_invitation'))).toEqual(['pages/api/sn/bind.js']);
      expect(scan(root, mentions('consent_salesnav_usage_grant'))).toEqual(['features/sn/consent.ts']);
      expect(scan(root, directGrantReader)).toEqual(['modules/sn/grants.ts']);
      expect(scan(root, directInvitationWrite)).toEqual(['platform/sn/invites.mjs']);
    });

    test('control (subset pin): the allow-listed revoke caller path IS accepted, an extra one is not', () => {
      const pin = PINS.find((x) => x.mode === 'subset')!;
      const ok = path.join(tmp, 'subset-ok');
      fs.mkdirSync(path.join(ok, 'backend', 'apiHandlers', 'salesNav'), { recursive: true });
      fs.writeFileSync(path.join(ok, 'backend', 'apiHandlers', 'salesNav', 'remoteLoginDisconnect.ts'),
        "await db.rpc('revoke_salesnav_usage_grants', {});\n");
      expect(scan(ok, pin.matcher)).toEqual(['backend/apiHandlers/salesNav/remoteLoginDisconnect.ts']);
      expect(satisfies(scan(ok, pin.matcher), pin.allowed, pin.mode)).toBe(true);
    });

    test('control: a file without the patterns is not detected by any pin', () => {
      const root = path.join(tmp, 'neg');
      fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(root, 'lib', 'clean.ts'),
        "export const x = db.from('salesnav_member_bindings').select('member_id').order('created_at');\n");
      for (const pin of PINS) expect(scan(root, pin.matcher)).toEqual([]);
    });
  });
});
