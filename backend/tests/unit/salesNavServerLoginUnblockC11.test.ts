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
  it('G-SEC (8a0025835 review): the set of production files IMPORTING the session-store module is pinned (a renamed import cannot evade the writer pin)', () => {
    const importers = [...walk(path.join(ROOT, 'backend')), ...walk(path.join(ROOT, 'pages')), ...walk(path.join(ROOT, 'lib'))]
      .filter((f) => /(from\s+|require\(\s*)['"][^'"]*rpaSessionStore['"]/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
      .sort();
    expect(importers).toEqual([
      'backend/apiHandlers/salesNav/remoteLoginDisconnect.ts',
      'backend/services/browserSecurity/remoteLoginSession.ts',
      'backend/services/platformHealth/platformHealthService.ts',
      'backend/services/rpaWorker/rpaAccountTier.ts',
      'backend/services/rpaWorker/rpaLegacySessionFilePurge.ts',
      'backend/services/rpaWorker/rpaPlaywrightRunner.ts',
      'backend/services/rpaWorker/rpaSessionImporter.ts',
      'backend/services/rpaWorker/tenantSessionEligibility.ts',
      // SN decision F (SN-82 OK 12-11): imports revokeRpaSession + storedEnvelopePurpose only - it never seals or saves
      // (pin :33) and never writes rpa_sessions directly (pin :69); it reads active rows and wipes via revokeRpaSession
      'backend/services/salesNav/agreementWithdrawalRevoke.ts',
      'backend/services/workerDispatch/salesNavReaderSessionPort.ts',
      'backend/workers/remoteLoginWiring.ts',
      'pages/api/rpa/auth/callback.ts',
      'pages/api/rpa/auth/complete.ts',
      'pages/api/rpa/auth/save-session.ts',
    ]);
  });
  it('G-SEC (8a0025835 review): ONLY the session store WRITES rpa_sessions directly (table(\'rpa_sessions\') ... upsert / insert / update / delete)', () => {
    const writers: string[] = [];
    for (const f of [...walk(path.join(ROOT, 'backend')), ...walk(path.join(ROOT, 'pages')), ...walk(path.join(ROOT, 'lib'))]) {
      const s = fs.readFileSync(f, 'utf8');
      const re = /['"]rpa_sessions['"]\s*\)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(s))) {
        const stmt = s.slice(m.index, m.index + 600).split(';')[0];
        if (/\.(upsert|insert|update|delete)\s*\(/.test(stmt)) { writers.push(path.relative(ROOT, f).split(path.sep).join('/')); break; }
      }
    }
    expect(writers.sort()).toEqual(['backend/services/rpaWorker/rpaSessionStore.ts']);
    // CONTROL: the detector sees a multi-line write chain
    const probe = "await table('rpa_sessions')\n  .update({ x: 1 })\n  .eq('a', 1);";
    expect(/\.(upsert|insert|update|delete)\s*\(/.test(probe.slice(probe.indexOf("'rpa_sessions'")).split(';')[0])).toBe(true);
  });
});
