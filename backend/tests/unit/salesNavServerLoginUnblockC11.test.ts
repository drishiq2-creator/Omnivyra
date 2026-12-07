/**
 * C11: RPA_LOGIN_DISABLED is split. The three SESSION HAND-OVER routes stay 410 (rpaLoginBlock410.test.ts, run with
 * this change); SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED is false so the tenant session eligibility accepts a session - ONLY one
 * sealed with purpose 'salesnav_read', which ONLY the server-browser sign-in seals (source pin below).
 */
import fs from 'fs';
import path from 'path';
import { RPA_LOGIN_DISABLED, SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED } from '../../services/rpaWorker/rpaLoginBlock';

const ROOT = path.resolve(__dirname, '../../..');
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'tests' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('C11: the narrow un-block', () => {
  it('hand-over block stays (true); the Playwright Sales Navigator block is lifted (false)', () => {
    expect(RPA_LOGIN_DISABLED).toBe(true);
    expect(SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED).toBe(false);
  });
  it('the three hand-over routes still guard on RPA_LOGIN_DISABLED first (source)', () => {
    for (const r of ['start', 'save-session', 'complete']) {
      const src = fs.readFileSync(path.join(ROOT, 'pages/api/rpa/auth', `${r}.ts`), 'utf8');
      expect(src).toMatch(/if \(RPA_LOGIN_DISABLED\) return rejectRpaLogin\(res\);/);
      expect(src).not.toMatch(/SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED/);
    }
  });
  it('G-SEC F5: the FULL SET of production files that call saveRpaSession( / sealRpaSession( is pinned, whatever the purpose form', () => {
    // a new writer (any purpose spelling: a constant, double quotes, a spread) fails here and must be reviewed. Of
    // these, only remoteLoginSession seals 'salesnav_read'; the two hand-over routes answer 410 before any save
    // (RPA_LOGIN_DISABLED, pinned above) and seal unscoped; rpaSessionStore defines both functions.
    const writers = [...walk(path.join(ROOT, 'backend')), ...walk(path.join(ROOT, 'pages')), ...walk(path.join(ROOT, 'lib'))]
      .filter((f) => /saveRpaSession\(|sealRpaSession\(/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
      .sort();
    expect(writers).toEqual([
      'backend/services/browserSecurity/remoteLoginSession.ts',
      'backend/services/rpaWorker/rpaSessionStore.ts',
      'pages/api/rpa/auth/complete.ts',
      'pages/api/rpa/auth/save-session.ts',
    ]);
  });
});
