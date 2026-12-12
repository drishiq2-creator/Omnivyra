/**
 * SN B2 (migration 20270316000080) caller-population pins (G findings NB-6 + NB-2, CT additions 2026-12-08, G re-check
 * of e762c0c08 NB-1: the scope is the WHOLE repo).
 *
 * The database cannot know WHERE a member id or an actor came from, so the rules below live in the callers and are
 * pinned here by an explicit allow-list per entry point. Today NO production code calls any of them: every list is
 * empty except the revoke list (see below). Adding a caller means adding its file to the matching list in the same
 * change, which puts it in front of G.
 *
 * SCOPE: every source file of the repo (.ts .tsx .js .mjs .cjs), searched with `git grep --untracked` through the
 * shared helper backend/tests/helpers/sourcePopulation.ts (honours .gitignore, so node_modules / .next / dist / coverage
 * are never read; sees uncommitted callers too). Test code is excluded: ONLY backend/tests/**, __tests__/**,
 * __mocks__/** and *.test.* / *.spec.* (a directory merely named tests elsewhere IS scanned; G-080D N-3). Patterns
 * are POSIX ERE strings (the same string is a JS RegExp for extraFiles fixtures). Every pin first asserts
 * expect(found).toEqual(expected), so a red pin names the offending file (G-080D N-2).
 *
 * NOT PINNABLE (so NOT ALLOWED for these functions / tables): a dynamically built name (rpc(`salesnav_${x}`), a name
 * from config or another module's constant). Call sites must use the full literal name.
 * RAW SQL CALLERS (G-080D N-5): `SELECT * FROM f(...)`, never `SELECT (f(...)).*` (evaluates f once per output
 * column: create_salesnav_account_invitation would INSERT twice).
 * MIGRATION SQL (G-080D N-3): the seven RPC names appear in supabase/migrations/**\/*.sql ONLY in 080 and its rollback
 * (their CREATE / REVOKE / GRANT / DROP and the postcondition catalog strings), and NO migration calls them.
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
 * - Direct writes (.insert / .update / .upsert / .delete in a file naming the table, or raw INSERT / UPDATE / DELETE
 *   SQL) to either table outside tests: NONE (the database refuses them too; the pins keep the code honest).
 *   GRANTS writer pin (CT option A, 2026-12-10, after the main merge dry run): a client write counts only when it
 *   TARGETS the grants table - the same .from(<grants>) / table(<grants>) chain, or a const alias of the name - so a
 *   file that merely names the table and writes ANOTHER table is not a grant writer. Raw SQL writes as before.
 *   (G N3) The writer pin follows the table name only into the same chain or a const/let/var alias of the name. A
 *   SAVED builder (const q = db.from(<grants>); q.update(...)), a destructured name, or the name passed as a parameter
 *   is not followed here: those are caught by the READER pin instead (any mention of the table outside the one probe).
 * - GRANTS reader pin, ONE exemption (CT option A): the SN C unlink handler's existence probe (G NB-3, "is 080
 *   applied?": PGRST205 / 42P01 = missing) - EXACTLY the shape GRANT_PROBE.shape, ONCE, in GRANT_PROBE.file only, and
 *   only executed in place as `await <shape>;` (left boundary; G B1 / N2). Its answer is used only as missing / present
 *   / unreadable; no grant data is read. In that file whole-line comments and that one awaited probe are removed before
 *   the pin looks; any other mention (another select, a filter or chain on the probe, a saved or returned probe builder,
 *   a second probe) is caught.
 * - (G N4, a pre-existing limit of every pin here) a table or RPC name SPLIT across concatenated strings
 *   ('salesnav_account_' + 'usage_grants') or built at runtime is not detected anywhere in the repo; see NOT PINNABLE.
 * - NB-2: no writer sets created_at on salesnav_account_invitations (the create RPC never takes it). Heuristic: a
 *   non-test file mentioning both 'salesnav_account_invitations' and 'created_at' must be on
 *   ALLOWED_INVITATION_CREATED_AT_FILES (empty).
 *
 * Each pin has a failing control (a fixture passed via extraFiles must be detected), and G's four planted cases (a .js
 * handler under pages/api, a features/*.ts caller, a direct grant reader, a direct invitation writer) are planted as
 * untracked files at those repo paths, passed as extraFiles, and removed in a finally. The whole file runs ONE
 * full-repo git grep (see CANDIDATES).
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { filesMatching, isTestPath, repoRoot, scannedSourceCount, SOURCE_GLOBS, sqlCallMatches, sqlCode, sqlFilesMatching } from '../helpers/sourcePopulation';

const ROOT = repoRoot();   // one git rev-parse for this file (the helper itself resolves the root per call)

// Allow-lists (repo-relative, forward slashes). EMPTY today, except the revoke list (a SUBSET pin, see above).
// SN B3 (2026-12-10) added, each for G:
//   ACCESS_ADMIN = the Company Admin routes. Every actor argument (p_invited_by / p_granted_by / p_actor) is the
//     signed-in admin (tenant.userId), never request input; revoke_salesnav_usage_grants is called with p_grant_id given
//     and p_owner_user_id NULL (exactly one grant, reason admin_revoked fixed); usable() is THE rule for its list; its one
//     direct grants read is the admin's DISPLAY list (state from the row; usability only from usable()).
//   INVITED_REDEEM = the invited member's redeem: p_user_id / p_organization_id = the verified extension SESSION,
//     p_member_id = the extension's ATTESTED member of the signed /bind request, canonicalised (bindHandler).
const ACCESS_ADMIN = 'backend/apiHandlers/salesNav/accountAccessAdmin.ts';
const INVITED_REDEEM = 'backend/services/salesNav/accountInvitations.ts';
const ALLOWED_REVOKE_CALLERS: string[] = ['backend/apiHandlers/salesNav/remoteLoginDisconnect.ts', ACCESS_ADMIN];
const ALLOWED_REDEEM_CALLERS: string[] = [INVITED_REDEEM];
const ALLOWED_CREATE_GRANT_CALLERS: string[] = [ACCESS_ADMIN];
const ALLOWED_CONSENT_GRANT_CALLERS: string[] = [];
const ALLOWED_USABLE_CALLERS: string[] = [ACCESS_ADMIN];
const ALLOWED_CREATE_INVITATION_CALLERS: string[] = [ACCESS_ADMIN];
const ALLOWED_REVOKE_INVITATION_CALLERS: string[] = [ACCESS_ADMIN];
const ALLOWED_DIRECT_GRANT_READERS: string[] = [ACCESS_ADMIN];
const ALLOWED_DIRECT_GRANT_WRITERS: string[] = [];
const ALLOWED_DIRECT_INVITATION_WRITERS: string[] = [];
const ALLOWED_INVITATION_CREATED_AT_FILES: string[] = [];

// POSIX ERE strings (also valid JS RegExp sources).
const word = (name: string) => `(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`;
const GRANTS = word('salesnav_account_usage_grants');
const INVITATIONS = word('salesnav_account_invitations');
const JS_WRITE = '\\.(insert|update|upsert|delete)[ \t]*\\(';
const ci = (s: string) => s.replace(/[A-Za-z]/g, (ch) => `[${ch.toUpperCase()}${ch.toLowerCase()}]`);
const sqlWrite = (table: string) =>
  `(${ci('INSERT')}[ \t]+${ci('INTO')}|${ci('UPDATE')}|${ci('DELETE')}[ \t]+${ci('FROM')})[ \t]+(public\\.)?${table}([^A-Za-z0-9_]|$)`;

// ONE git grep for the whole file: every pin below needs at least one of these names in the file (an RPC name, or a
// table name - the SQL-write and created_at pins name the table too), so the candidate set is the files mentioning
// any of them; each pin is then decided on the candidates' text with the same pattern strings as JS RegExps. (Was one
// git grep per pattern: 14 full-repo greps.)
const NAMES = [
  'redeem_salesnav_account_invitation', 'create_salesnav_account_invitation', 'revoke_salesnav_account_invitation',
  'create_salesnav_usage_grant', 'consent_salesnav_usage_grant', 'revoke_salesnav_usage_grants',
  'salesnav_usage_grant_usable', 'salesnav_account_usage_grants', 'salesnav_account_invitations',
];
const CANDIDATES = NAMES.join('|');

type Opts = { extraFiles?: readonly string[] };
type Finder = (o?: Opts) => string[];
const textCache = new Map<string, string>();
const textOf = (rel: string) => {
  let t = textCache.get(rel);
  if (t === undefined) {
    t = fs.readFileSync(path.resolve(ROOT, rel), 'utf8');
    if (!rel.startsWith('..')) textCache.set(rel, t);   // fixtures outside the repo are re-read every time
  }
  return t;
};
const candidates = (o: Opts = {}) => filesMatching(CANDIDATES, { extraFiles: o.extraFiles });
const where = (pred: (t: string) => boolean): Finder => (o) => candidates(o).filter((rel) => pred(textOf(rel)));
const re = (ere: string) => new RegExp(ere);

const mentions = (name: string): Finder => where((t) => t.includes(name));
// any mention of the grants table outside tests is a direct read (readers must call salesnav_usage_grant_usable)
// (CT option A) except EXACTLY ONE existence probe of the allowed shape in GRANT_PROBE.file, comments removed there
const GRANT_PROBE = {
  file: 'backend/apiHandlers/salesNav/remoteLoginDisconnect.ts',
  shape: "table('salesnav_account_usage_grants').select('id').limit(1)",
  reason: 'SN C unlink: "is 080 applied?" existence probe (G NB-3); result used only as missing/present/unreadable',
} as const;
/**
 * WHOLE-LINE comments removed: a line whose first non-blank text is `//`, and a block comment that STARTS a line (`/*`
 * or `/**` first) up to its `*\/` (text after the `*\/` is kept as code). Nothing on a code line is ever removed, so a
 * `//` or `/*` inside a string or a regex literal cannot hide a read later on that line (G N1). Trailing comments stay
 * (a mention there is still caught: stricter, never looser).
 */
function stripWholeLineComments(src: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const line of src.split('\n')) {
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end < 0) { out.push(''); continue; }
      inBlock = false;
      out.push(line.slice(end + 2));
      continue;
    }
    const t = line.trimStart();
    if (t.startsWith('//')) { out.push(''); continue; }
    if (t.startsWith('/*')) {
      const start = line.indexOf('/*');
      const end = line.indexOf('*/', start + 2);
      if (end < 0) { inBlock = true; out.push(''); } else out.push(line.slice(end + 2));
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}
/**
 * The text the GRANTS reader pin decides on: unchanged, except the probe file - whole-line comments removed, and the
 * probe removed ONLY when the shape occurs exactly once AND is executed in place: `await <shape>;` with a left boundary
 * (G B1 / N2). So the probe's builder is never saved, returned or chained - any of those leaves the table name in the
 * text and the pin fails.
 */
const PROBE_STATEMENT = new RegExp(
  String.raw`(^|[^A-Za-z0-9_$.])await\s+` + GRANT_PROBE.shape.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + String.raw`\s*;`);
const grantReaderText = (rel: string, t: string): string => {
  if (rel !== GRANT_PROBE.file) return t;
  const code = stripWholeLineComments(t);
  if (code.split(GRANT_PROBE.shape).length !== 2 || !PROBE_STATEMENT.test(code)) return t;
  return code.replace(PROBE_STATEMENT, '$1;');
};
const isDirectGrantReader = (rel: string, t: string) => re(GRANTS).test(grantReaderText(rel, t));
const directGrantReader: Finder = (o) => candidates(o).filter((rel) => isDirectGrantReader(rel, textOf(rel)));
// a client write that TARGETS the grants table (same chain, or a const alias of the name), or raw SQL (CT option A)
const GRANTS_LIT = String.raw`['"${'`'}]salesnav_account_usage_grants['"${'`'}]`;
/** <from|table>( <target> ) ...chain up to the statement's ';'... .insert|.update|.upsert|.delete( */
const writeChain = (target: string) => new RegExp(
  String.raw`(^|[^A-Za-z0-9_$])(from|table)\s*\(\s*` + target + String.raw`\s*\)[^;]*?\.(insert|update|upsert|delete)\s*\(`);
const ALIAS_DECL = new RegExp(String.raw`(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(:[^=]*)?=\s*` + GRANTS_LIT, 'g');
const escapeRe = (s: string) => s.replace(/[$]/g, '\\$');
const isDirectGrantWrite = (t: string): boolean => {
  if (writeChain(GRANTS_LIT).test(t) || re(sqlWrite('salesnav_account_usage_grants')).test(t)) return true;
  const aliases = [...t.matchAll(ALIAS_DECL)].map((m) => m[2]);
  return aliases.some((a) => writeChain(escapeRe(a)).test(t));
};
const directGrantWrite: Finder = where(isDirectGrantWrite);
const directInvitationWrite: Finder = where((t) =>
  (re(INVITATIONS).test(t) && re(JS_WRITE).test(t)) || re(sqlWrite('salesnav_account_invitations')).test(t));
const invitationCreatedAt: Finder = where((t) => re(INVITATIONS).test(t) && t.includes('created_at'));

// MIGRATION SQL pins: the RPC names, and their CALL form (SELECT / PERFORM / FROM / CALL f(, or (f( as in (f(...)).*)
const RPCS = NAMES.filter((n) => !/^salesnav_account_/.test(n));
const RPC_ALT = RPCS.join('|');
const KW = ['SELECT', 'PERFORM', 'FROM', 'CALL'].map(ci).join('|');
// `public[ \t]*\.[ \t]*`: in the lexed view a quoted name public."f"( reads as `public. f (` (quotes blanked)
const SQL_CALL = `((${KW})[ \t]+|\\([ \t]*)(public[ \t]*\\.[ \t]*)?(${RPC_ALT})[ \t]*\\(`;
/** Does this SQL text CALL one of the RPCs? The shared helper's UNION count (raw + lexed runnable text; monotone). */
const callsRpc = (sql: string) => sqlCallMatches(sql, new RegExp(SQL_CALL, 'g')).length > 0;
/**
 * Migration SQL files that CALL one of the RPCs: candidates are the .sql files naming any RPC (one migrations-only git
 * grep), decided by sqlCallMatches - comments and NEVER-EXECUTED literals (RAISE / NOTICE message texts, COMMENT ON,
 * look-ups) blanked, dollar-quoted bodies AND runnable literal text (EXECUTE '...', a pg_cron job, LANGUAGE sql AS
 * '...') kept as code - so a message or comment that merely NAMES an RPC is not a call, while a call written inside
 * runnable text is (G, TPIG 100 / 100h).
 * `fresh`: a semantically identical candidate pattern with a different cache key (a planted untracked file is seen).
 */
const sqlCallers = (o: { extraFiles?: readonly string[]; fresh?: boolean } = {}) =>
  sqlFilesMatching(o.fresh ? `(${RPC_ALT})` : RPC_ALT, { extraFiles: o.extraFiles })
    .filter((rel) => callsRpc(fs.readFileSync(path.resolve(ROOT, rel), 'utf8')));
const MIGRATION_080 = 'supabase/migrations/20270316000080_salesnav_account_invitations_and_usage_grants.sql';
const ROLLBACK_080 = 'supabase/migrations/rollbacks/salesnav_account_invitations_and_usage_grants_rollback.sql';

type Mode = 'equal' | 'subset';
/** What a GREEN pin finds: the allow-list (equal), or the found files that ARE allowed (subset). */
const expectedFor = (found: string[], allowed: string[], mode: Mode = 'equal') =>
  mode === 'subset' ? found.filter((f) => allowed.includes(f)) : [...allowed].sort();
function satisfies(found: string[], allowed: string[], mode: Mode = 'equal'): boolean {
  if (mode === 'subset') return found.every((f) => allowed.includes(f));
  const a = [...allowed].sort();
  return found.length === a.length && found.every((f, i) => f === a[i]);
}

const PINS: Array<{ name: string; find: Finder; allowed: string[]; fixture: string; mode?: Mode }> = [
  { name: 'revoke_salesnav_usage_grants callers (SUBSET of the allow-list: the caller is on another branch)',
    find: mentions('revoke_salesnav_usage_grants'), allowed: ALLOWED_REVOKE_CALLERS, mode: 'subset',
    fixture: "await db.rpc('revoke_salesnav_usage_grants', { p_reason: 'admin_revoked' });\n" },
  { name: 'redeem_salesnav_account_invitation callers', find: mentions('redeem_salesnav_account_invitation'),
    allowed: ALLOWED_REDEEM_CALLERS,
    fixture: "module.exports = async (req, res) => db.rpc('redeem_salesnav_account_invitation', { p_member_id: req.body.memberId });\n" },
  { name: 'create_salesnav_usage_grant callers', find: mentions('create_salesnav_usage_grant'),
    allowed: ALLOWED_CREATE_GRANT_CALLERS, fixture: "export const g = () => db.rpc('create_salesnav_usage_grant', {});\n" },
  { name: 'consent_salesnav_usage_grant callers', find: mentions('consent_salesnav_usage_grant'),
    allowed: ALLOWED_CONSENT_GRANT_CALLERS, fixture: "export const c = () => db.rpc('consent_salesnav_usage_grant', {});\n" },
  { name: 'salesnav_usage_grant_usable callers', find: mentions('salesnav_usage_grant_usable'),
    allowed: ALLOWED_USABLE_CALLERS, fixture: "export const u = () => db.rpc('salesnav_usage_grant_usable', {});\n" },
  { name: 'create_salesnav_account_invitation callers', find: mentions('create_salesnav_account_invitation'),
    allowed: ALLOWED_CREATE_INVITATION_CALLERS, fixture: "module.exports = () => db.rpc('create_salesnav_account_invitation', {});\n" },
  { name: 'revoke_salesnav_account_invitation callers', find: mentions('revoke_salesnav_account_invitation'),
    allowed: ALLOWED_REVOKE_INVITATION_CALLERS, fixture: "module.exports = () => db.rpc('revoke_salesnav_account_invitation', {});\n" },
  { name: 'direct readers of salesnav_account_usage_grants (must call salesnav_usage_grant_usable instead)',
    find: directGrantReader, allowed: ALLOWED_DIRECT_GRANT_READERS,
    fixture: "export const r = () => db.from('salesnav_account_usage_grants').select('*').is('revoked_at', null);\n" },
  { name: 'direct writes to salesnav_account_usage_grants', find: directGrantWrite, allowed: ALLOWED_DIRECT_GRANT_WRITERS,
    fixture: "const T = 'salesnav_account_usage_grants';\nawait db.from(T).update({ revoked_at: null });\n" },
  { name: 'direct writes to salesnav_account_invitations', find: directInvitationWrite,
    allowed: ALLOWED_DIRECT_INVITATION_WRITERS,
    fixture: "module.exports = () => db.from('salesnav_account_invitations').update({ revoked_at: null, expires_at: later });\n" },
  { name: 'files mentioning salesnav_account_invitations AND created_at (NB-2: no writer sets created_at)',
    find: invitationCreatedAt, allowed: ALLOWED_INVITATION_CREATED_AT_FILES,
    fixture: "await sql`UPDATE salesnav_account_invitations SET created_at = ${future}`;\n" },
];

describe('SN B2 caller population (080)', () => {
  test('the scan scope is the whole repo (not a vacuous pass): coverage floor, every extension in scope', () => {
    expect(SOURCE_GLOBS).toEqual(expect.arrayContaining(['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs']));
    expect(scannedSourceCount()).toBeGreaterThan(1000);
    const ls = (glob: string) =>
      execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', glob], {
        cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      }).split('\0').filter((f) => f && !isTestPath(f));
    expect(ls('*.js').length).toBeGreaterThan(0);
    expect(ls('*.tsx').length).toBeGreaterThan(0);
    // test code is out of scope (this very file names every pattern); same ERE = same cached git grep
    expect(filesMatching(CANDIDATES)).not.toContain('backend/tests/unit/salesnavRedeemCallerPopulation.test.ts');
    expect(filesMatching(CANDIDATES, { includeTests: true }))
      .toContain('backend/tests/unit/salesnavRedeemCallerPopulation.test.ts');
  });

  for (const pin of PINS) {
    test(`${pin.name} ${pin.mode === 'subset' ? 'is a subset of' : '=='} the explicit allow-list`, () => {
      const found = pin.find();
      // N-2: toEqual FIRST, so a red pin names the offending file(s)
      expect(found).toEqual(expectedFor(found, pin.allowed, pin.mode));
      expect(satisfies(found, pin.allowed, pin.mode)).toBe(true);
    });
  }

  test('migration SQL: the seven RPC names appear only in 080 and its rollback', () => {
    expect(RPCS).toHaveLength(7);
    expect(sqlFilesMatching(RPC_ALT)).toEqual([MIGRATION_080, ROLLBACK_080].sort());
  });

  test('migration SQL: NO migration calls them (SELECT / PERFORM / FROM / CALL f(...), or (f(...)).*)', () => {
    expect(sqlCallers()).toEqual([]);
    // 080 itself defines, grants and drops them by name: the call-form pattern does not mistake those for calls
    const own = fs.readFileSync(path.join(ROOT, MIGRATION_080), 'utf8');
    expect(own).toMatch(/CREATE FUNCTION public\.redeem_salesnav_account_invitation\(/);
    expect(callsRpc(own)).toBe(false);
  });

  describe('failing controls', () => {
    let tmp: string;
    beforeAll(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-b2-pop-'));
    });
    afterAll(() => {
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    PINS.forEach((pin, i) => {
      test(`control: ${pin.name} detects a fixture (extraFiles)`, () => {
        const abs = path.join(tmp, `c${i}.ts`);
        fs.writeFileSync(abs, pin.fixture);
        const found = pin.find({ extraFiles: [abs] });
        const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
        expect(found).toEqual([...expectedFor(found, pin.allowed, pin.mode), rel].sort());
        // ...and the pin itself would fail against it (the file is not on the allow-list)
        expect(satisfies(found, pin.allowed, pin.mode)).toBe(false);
      });
    });

    // Planted as untracked files AT those repo paths (removed in the finally) and passed as extraFiles, so each pin
    // reports the plant under its real repo-relative path. A second full-repo git grep would only re-prove what the
    // scope test already proves (one git grep over every source dir, untracked included) and doubles the wall time
    // on a loaded machine, so the cached candidate grep is taken BEFORE planting and never sees the plants.
    test("control: G's four plants (a .js under pages/api, a features/*.ts caller, a direct grant reader, a direct invitation writer) are caught", () => {
      const root = ROOT;
      candidates();   // the cached repo grep exists before anything is planted
      const plants: Array<[string, string]> = [
        ['pages/api/__sn_pop_control__/bind.js', "export default (req) => db.rpc('redeem_salesnav_account_invitation', { p_member_id: req.query.m });\n"],
        ['features/__sn_pop_control__/consent.ts', "export const f = () => db.rpc('consent_salesnav_usage_grant', {});\n"],
        ['modules/__sn_pop_control__/grants.ts', "export const g = () => db.from('salesnav_account_usage_grants').select('id');\n"],
        ['platform/__sn_pop_control__/invites.mjs', "export const w = () => db.from('salesnav_account_invitations').insert({});\n"],
      ];
      const dirs = new Set(plants.map(([rel]) => path.join(root, path.dirname(rel))));
      try {
        for (const [rel, text] of plants) {
          fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
          fs.writeFileSync(path.join(root, rel), text);
        }
        const extraFiles = plants.map(([rel]) => rel);
        // SN B3: the real populations are no longer empty, so each pin must find EXACTLY its allow-listed real callers
        // PLUS the plant (the plant is caught; nothing else appears)
        const plus = (allowed: readonly string[], plant: string) => [...allowed, plant].sort();
        expect([...mentions('redeem_salesnav_account_invitation')({ extraFiles })].sort()).toEqual(plus(ALLOWED_REDEEM_CALLERS, plants[0][0]));
        expect([...mentions('consent_salesnav_usage_grant')({ extraFiles })].sort()).toEqual(plus(ALLOWED_CONSENT_GRANT_CALLERS, plants[1][0]));
        expect([...directGrantReader({ extraFiles })].sort()).toEqual(plus(ALLOWED_DIRECT_GRANT_READERS, plants[2][0]));
        expect([...directInvitationWrite({ extraFiles })].sort()).toEqual(plus(ALLOWED_DIRECT_INVITATION_WRITERS, plants[3][0]));
        // ...and each of those pins would now fail (none of the four paths is on its allow-list)
        expect(satisfies(mentions('redeem_salesnav_account_invitation')({ extraFiles }), ALLOWED_REDEEM_CALLERS)).toBe(false);
        expect(satisfies(mentions('consent_salesnav_usage_grant')({ extraFiles }), ALLOWED_CONSENT_GRANT_CALLERS)).toBe(false);
        expect(satisfies(directGrantReader({ extraFiles }), ALLOWED_DIRECT_GRANT_READERS)).toBe(false);
        expect(satisfies(directInvitationWrite({ extraFiles }), ALLOWED_DIRECT_INVITATION_WRITERS)).toBe(false);
      } finally {
        for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
      }
      for (const d of dirs) expect(fs.existsSync(d)).toBe(false);
    });

    test('control (SQL): a migration .sql calling an RPC is caught by both SQL pins (extraFiles + a planted untracked file)', () => {
      const a = path.join(tmp, 'caller.sql');
      const b = path.join(tmp, 'caller2.sql');
      fs.writeFileSync(a, "SELECT public.redeem_salesnav_account_invitation('00000000-0000-0000-0000-000000000000', NULL, NULL, NULL, NULL);\n");
      fs.writeFileSync(b, "select (create_salesnav_account_invitation(NULL, NULL, NULL, 'rpa', now())).*;\n");
      const relA = path.relative(ROOT, a).replace(/\\/g, '/');
      const relB = path.relative(ROOT, b).replace(/\\/g, '/');
      expect(sqlFilesMatching(RPC_ALT, { extraFiles: [a, b] })).toEqual([MIGRATION_080, ROLLBACK_080, relA, relB].sort());
      expect(sqlCallers({ extraFiles: [a, b] })).toEqual([relA, relB].sort());
      // the real git grep path over supabase/migrations sees an UNTRACKED caller (a different ERE string = a fresh,
      // cheap, migrations-only grep; the pins' cached results are not touched)
      const plantDir = path.join(ROOT, 'supabase', 'migrations', '__sn_pop_control__');
      const plantRel = 'supabase/migrations/__sn_pop_control__/9999_caller.sql';
      try {
        fs.mkdirSync(plantDir, { recursive: true });
        fs.writeFileSync(path.join(ROOT, plantRel), "PERFORM public.consent_salesnav_usage_grant(NULL, NULL, NULL);\n");
        expect(sqlCallers({ fresh: true })).toEqual([plantRel]);
      } finally {
        fs.rmSync(plantDir, { recursive: true, force: true });
      }
      expect(fs.existsSync(plantDir)).toBe(false);
    });

    test('control (SQL, G TPIG-100 regression): a message text or comment NAMING an RPC is not a call; a call in a $$ body or (f(...)).* still is', () => {
      const write = (name: string, text: string) => {
        const abs = path.join(tmp, name);
        fs.writeFileSync(abs, text);
        return [abs, path.relative(ROOT, abs).replace(/\\/g, '/')] as const;
      };
      const [nAbs, nRel] = write('names_only.sql', [
        "DO $$ BEGIN",
        "  RAISE EXCEPTION 'redeem_salesnav_account_invitation(...) failed: SELECT public.consent_salesnav_usage_grant(x)';",
        "  RAISE NOTICE E'call PERFORM revoke_salesnav_usage_grants(\\'a\\') later';",
        "END $$;",
        "-- SELECT public.create_salesnav_usage_grant(NULL, NULL, NULL, NULL);",
        "/* PERFORM public.revoke_salesnav_account_invitation(NULL, NULL, NULL, NULL); /* nested */ */",
        "COMMENT ON TABLE public.companies IS 'see FROM salesnav_usage_grant_usable(a, b, c)';",
        '',
      ].join('\n'));
      const [cAbs, cRel] = write('real_calls.sql', [
        "DO $body$ BEGIN",
        "  -- the next line is a real call inside a dollar-quoted body",
        "  PERFORM public.redeem_salesnav_account_invitation(NULL, NULL, NULL, NULL, NULL);",
        "END $body$;",
        '',
      ].join('\n'));
      const [sAbs, sRel] = write('star_call.sql', "SELECT (public.create_salesnav_account_invitation(NULL, NULL, NULL, 'rpa', now())).*;\n");
      // RED: on the RAW text the call-form pattern DOES fire on the names-only file (the bug G found)
      expect(new RegExp(SQL_CALL).test(fs.readFileSync(nAbs, 'utf8'))).toBe(true);
      // GREEN: decided on sqlCode / sqlCallMatches, it is not a call; the $$ body call and the (f(...)).* form still are
      expect(new RegExp(SQL_CALL).test(sqlCode(fs.readFileSync(nAbs, 'utf8')))).toBe(false);
      expect(callsRpc(fs.readFileSync(nAbs, 'utf8'))).toBe(false);
      // G-100 A-1 / 100h B-1: a call written INSIDE runnable text (EXECUTE, a pg_cron job, a quoted schema-qualified
      // name, a comment before "(" in ||-split dynamic SQL) IS a call
      const [rAbs, rRel] = write('runnable_text_calls.sql', [
        `DO $d$ BEGIN EXECUTE 'SELECT * FROM public."consent_salesnav_usage_grant"(''' || a || ''')'; END $d$;`,
        '',
      ].join('\n'));
      const [jAbs, jRel] = write('cron_call.sql', "SELECT cron.schedule('j', '* * * * *', '-- nightly\nSELECT public.revoke_salesnav_usage_grants/**/(NULL)');\n");
      expect(callsRpc(fs.readFileSync(rAbs, 'utf8'))).toBe(true);
      expect(callsRpc(fs.readFileSync(jAbs, 'utf8'))).toBe(true);
      const found = sqlCallers({ extraFiles: [nAbs, cAbs, sAbs, rAbs, jAbs] });
      expect(found).toEqual([cRel, sRel, rRel, jRel].sort());
      expect(found).not.toContain(nRel);
      // the names-only file still NAMES the RPCs (the name pin sees it): only the call decision changed
      expect(sqlFilesMatching(RPC_ALT, { extraFiles: [nAbs] })).toContain(nRel);
    });

    test('control (subset pin): the allow-listed revoke caller path IS accepted, an extra one is not', () => {
      const pin = PINS.find((x) => x.mode === 'subset')!;
      expect(satisfies(['backend/apiHandlers/salesNav/remoteLoginDisconnect.ts'], pin.allowed, pin.mode)).toBe(true);
      expect(satisfies(['backend/apiHandlers/salesNav/remoteLoginDisconnect.ts', 'backend/apiHandlers/salesNav/other.ts'],
        pin.allowed, pin.mode)).toBe(false);
    });

    test('control: a file without the patterns is not detected by any pin', () => {
      const abs = path.join(tmp, 'clean.ts');
      fs.writeFileSync(abs, "export const x = db.from('salesnav_member_bindings').select('member_id').order('created_at');\n");
      const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
      for (const pin of PINS) expect(pin.find({ extraFiles: [abs] })).not.toContain(rel);
    });

    // CT option A (2026-12-10). Designed before the run. The probe file's text is SYNTHETIC here (the real file is on
    // main, not on this branch); the real file is checked below once it is present.
    describe('CT option A: the one grants existence probe, and writes that TARGET the grants table', () => {
      const P = GRANT_PROBE.file;
      const PROBE_LINE = `  try { r = await ${GRANT_PROBE.shape}; } catch { return 'unreadable'; }\n`;
      const BASE = [
        '/**\n * every writer of salesnav_account_usage_grants is an 080 RPC (a comment naming the table)\n */\n',
        '// line comment: salesnav_account_usage_grants\n',
        PROBE_LINE,
        "  await db.from('salesnav_member_bindings').delete().eq('member_id', m);\n",
        "  await db.from('audit_events').insert({ action: 'salesnav_usage_grant.revoked' });\n",
      ].join('');

      test('the exact probe, once, in the probe file (comments naming the table too): neither a reader nor a writer', () => {
        expect(isDirectGrantReader(P, BASE)).toBe(false);
        expect(isDirectGrantWrite(BASE)).toBe(false);   // names the table + writes OTHER tables: not a grant write
      });
      test('a real grant READ in the probe file is caught (select *, select member_id, a filter on the probe)', () => {
        expect(isDirectGrantReader(P, BASE + "  const g = await table('salesnav_account_usage_grants').select('*');\n")).toBe(true);
        expect(isDirectGrantReader(P, BASE + "  const g = await db.from('salesnav_account_usage_grants').select('member_id');\n")).toBe(true);
        expect(isDirectGrantReader(P, BASE.replace(GRANT_PROBE.shape, GRANT_PROBE.shape + ".is('revoked_at', null)"))).toBe(true);
        expect(isDirectGrantReader(P, BASE.replace(GRANT_PROBE.shape, "table('salesnav_account_usage_grants').select('member_id').limit(1)"))).toBe(true);
      });
      test('a second probe, the probe in ANOTHER file, or a read hidden after a string with // is caught', () => {
        expect(isDirectGrantReader(P, BASE + PROBE_LINE)).toBe(true);
        expect(isDirectGrantReader('backend/apiHandlers/salesNav/other.ts', PROBE_LINE)).toBe(true);
        expect(isDirectGrantReader(P, BASE + "  const u = 'http://x'; const g = table('salesnav_account_usage_grants').select('*');\n")).toBe(true);
        expect(isDirectGrantReader(P, BASE + '  const u = "a/*b"; const g = table(\'salesnav_account_usage_grants\').select(\'*\');\n')).toBe(true);
      });
      // G on 3cbec509d (designed before the run; RED on the 3cbec509d rule, GREEN after the fix)
      test('G B1: a SAVED probe builder reused for a full read, or a helper RETURNING the builder, is caught', () => {
        const noProbe = BASE.replace(PROBE_LINE, '');
        expect(isDirectGrantReader(P, noProbe
          + `  const q = ${GRANT_PROBE.shape};\n  const rows = await q.select('*').eq('member_id', m);\n`)).toBe(true);
        expect(isDirectGrantReader(P, noProbe
          + `  function probe(table: any) { return ${GRANT_PROBE.shape}; }\n  const rows = await probe(t).select('*');\n`)).toBe(true);
      });
      test('G N1: a // inside a regex literal does not hide a grant read later on the same line', () => {
        expect(isDirectGrantReader(P, BASE
          + "  const isUrl = /https?:\\/\\//; const g = await table('salesnav_account_usage_grants').select('*');\n")).toBe(true);
      });
      test('G N2: the shape needs a left boundary (a longer identifier ending in the shape is not the probe)', () => {
        expect(isDirectGrantReader(P, BASE.replace(`await ${GRANT_PROBE.shape}`, `await x${GRANT_PROBE.shape}`))).toBe(true);
      });

      test('a real grant WRITE in the probe file is caught (same chain, multi-line chain, const alias, raw SQL)', () => {
        expect(isDirectGrantWrite(BASE + "  await db.from('salesnav_account_usage_grants').update({ revoked_at: null }).eq('id', x);\n")).toBe(true);
        expect(isDirectGrantWrite(BASE + "  await table('salesnav_account_usage_grants')\n    .delete()\n    .eq('id', x);\n")).toBe(true);
        expect(isDirectGrantWrite(BASE + "  const G: string = 'salesnav_account_usage_grants';\n  await db.from(G).upsert({});\n")).toBe(true);
        expect(isDirectGrantWrite(BASE + "  await sql`UPDATE public.salesnav_account_usage_grants SET revoked_at = NULL`;\n")).toBe(true);
        expect(isDirectGrantReader(P, BASE + "  await db.from('salesnav_account_usage_grants').insert({});\n")).toBe(true);
      });
      test('the old co-occurrence rule would have flagged the probe file; the targeted rule does not (the fix is real)', () => {
        expect(re(GRANTS).test(BASE) && re(JS_WRITE).test(BASE)).toBe(true);
        expect(isDirectGrantWrite(BASE)).toBe(false);
      });
      // G N5: a SKIP (not a pass) when the file is absent (the 080 branch before main was merged into it)
      const REAL_PRESENT = fs.existsSync(path.join(ROOT, P));
      (REAL_PRESENT ? test : test.skip)('the real SN C probe file: not a reader or writer; a planted read / write in it is', () => {
        const real = fs.readFileSync(path.join(ROOT, P), 'utf8');
        expect(real.split(GRANT_PROBE.shape)).toHaveLength(2);   // exactly one probe of the allowed shape
        expect(directGrantReader()).not.toContain(P);
        expect(directGrantWrite()).not.toContain(P);
        expect(isDirectGrantReader(P, real + "\nconst g = () => table('salesnav_account_usage_grants').select('*');\n")).toBe(true);
        expect(isDirectGrantWrite(real + "\nconst w = () => table('salesnav_account_usage_grants').update({ revoked_at: null });\n")).toBe(true);
      });
    });
  });
});

// G F4 (B3): redeemExtensionInvitation's member argument is security-relevant (it must be the extension's ATTESTED
// member of a signed /bind request), so its callers are pinned exactly: the defining module and bindHandler only.
describe('SN B3: callers of redeemExtensionInvitation (the invited redeem wrapper)', () => {
  const NAME = word('redeemExtensionInvitation');
  const DEFINER = 'backend/services/salesNav/accountInvitations.ts';
  const ALLOWED_REDEEM_WRAPPER_CALLERS = ['backend/apiHandlers/salesNav/extensionRoutes.ts'];
  test('the callers are EXACTLY bindHandler\'s file (plus the definer)', () => {
    expect(filesMatching(NAME)).toEqual([DEFINER, ...ALLOWED_REDEEM_WRAPPER_CALLERS].sort());
  });
  test('control: a new caller (fixture) is detected and would fail the pin', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-b3-redeem-'));
    try {
      const abs = path.join(dir, 'caller.ts');
      fs.writeFileSync(abs, "import { redeemExtensionInvitation } from 'x';\nexport const f = (b: any) => redeemExtensionInvitation('i', 'u', 'o', b.memberId);\n");
      const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
      const found = filesMatching(NAME, { extraFiles: [abs] });
      expect(found).toEqual([DEFINER, ...ALLOWED_REDEEM_WRAPPER_CALLERS, rel].sort());
      expect(found).not.toEqual([DEFINER, ...ALLOWED_REDEEM_WRAPPER_CALLERS].sort());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
