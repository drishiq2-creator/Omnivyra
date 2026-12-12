/**
 * CT B/D/E gap B-2 (2026-12-05): scripts/salesnav/run-synthetic-acceptance.sh must not overwrite the signed-off
 * round32 report (148/148) or its source data (C:/tmp/sn-accept-out) by default. A run without overrides writes a NEW
 * timestamped output directory and puts the report inside it; SN_ACCEPT_OUT / SN_ACCEPT_REPORT still override.
 *
 * The script is only ever asked to PRINT its resolved configuration (SN_ACCEPT_PRINT_CONFIG=1) and exit. Safety for
 * the RED run (before that switch existed): PostgreSQL is removed from PATH and SN_ACCEPT_PG_BIN points nowhere, so
 * the script stops at its "binaries not found" check, before it deletes or starts anything.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = 'scripts/salesnav/run-synthetic-acceptance.sh';
const SIGNED_OFF = 'C:/omnivyra-archive/programme-20261103/completion-20261108/final-20261108/salesnav-golive/round32/SN-SYNTHETIC-ACCEPTANCE-REPORT.md';

function printConfig(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(DATABASE_URL|SUPABASE_DB_URL|SUPABASE_URL|PGHOST|PGPASSWORD|W6_DB_URL|NEXT_PUBLIC_SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY|SUPABASE_SECRET_KEY|NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY|SN_ACCEPT_.*)$/.test(k)) continue;
    env[k] = v;
  }
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = (env[pathKey] ?? '').split(path.delimiter).filter((p) => !/postgres/i.test(p)).join(path.delimiter);
  Object.assign(env, { SN_ACCEPT_PG_BIN: '/nonexistent-ct-bde-pg', SN_ACCEPT_PRINT_CONFIG: '1' }, extra);
  const r = spawnSync('bash', [SCRIPT], { cwd: ROOT, env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60_000 });
  const cfg: Record<string, string> = {};
  for (const line of (r.stdout ?? '').split(/\r?\n/)) {
    const m = /^config (\w+)=(.*)$/.exec(line);
    if (m) cfg[m[1]] = m[2];
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, cfg };
}

describe('run-synthetic-acceptance.sh outputs', () => {
  it('default: a NEW timestamped output directory, the report inside it - never the signed-off round32 report', () => {
    const r = printConfig();
    expect(r.status).toBe(0);
    expect(r.cfg.REPORT).toBeDefined();
    expect(r.cfg.REPORT).not.toBe(SIGNED_OFF);
    expect(r.cfg.OUT).toMatch(/^C:\/tmp\/sn-accept-out-\d{8}T\d{6}Z-\d+$/);   // G finding 4: stamp + a per-run suffix
    expect(r.cfg.OUT).not.toBe('C:/tmp/sn-accept-out');            // the round32 report's source data
    expect(r.cfg.REPORT).toBe(`${r.cfg.OUT}/SN-SYNTHETIC-ACCEPTANCE-REPORT.md`);
  });
  it('explicit overrides are kept', () => {
    const r = printConfig({ SN_ACCEPT_OUT: 'C:/tmp/sn-accept-out-mine', SN_ACCEPT_REPORT: 'C:/tmp/my-report.md' });
    expect(r.status).toBe(0);
    expect(r.cfg).toMatchObject({ OUT: 'C:/tmp/sn-accept-out-mine', REPORT: 'C:/tmp/my-report.md' });
  });
  it('the database-variable refusal still comes first (CONTROL: it refuses before printing anything)', () => {
    const r = printConfig({ PGHOST: 'example.invalid' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('refusing to run with PGHOST set');
    expect(r.cfg.REPORT).toBeUndefined();
  });
  // G F11 (de2a75cf5): all four real Supabase values are refused (the runner then exports only unroutable placeholders)
  it.each(['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY'])(
    'a real %s in the shell is refused before anything is printed', (name) => {
      const r = printConfig({ [name]: 'real-looking-value' });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(`refusing to run with ${name} set`);
      expect(r.cfg.REPORT).toBeUndefined();
    });
});

// G finding 4 (review of 8bb492c23): the runner rm -rf's $OUT at start. An explicit SN_ACCEPT_OUT that already exists, or
// the signed-off round32 source folder itself, must be refused BEFORE anything is deleted; two default runs in the same
// second must not share a folder.
describe('the output folder is never one that already exists', () => {
  it('an explicit SN_ACCEPT_OUT that exists -> refused, and the folder and its file are untouched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-accept-out-exists-'));
    const marker = path.join(dir, 'keep.txt');
    fs.writeFileSync(marker, 'evidence');
    try {
      const r = printConfig({ SN_ACCEPT_OUT: dir.replace(/\\/g, '/') });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/already exists/);
      expect(r.cfg.OUT).toBeUndefined();
      expect(fs.readFileSync(marker, 'utf8')).toBe('evidence');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it.each(['C:/tmp/sn-accept-out', 'C:/tmp/sn-accept-out/', 'c:/tmp/SN-ACCEPT-OUT'])('the signed-off source folder %p is refused by name', (out) => {
    const r = printConfig({ SN_ACCEPT_OUT: out });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/signed-off/);
  });
  it('two default runs (same second) get DIFFERENT folders', () => {
    const a = printConfig(); const b = printConfig();
    expect(a.cfg.OUT).toBeDefined();
    expect(a.cfg.OUT).not.toBe(b.cfg.OUT);
  });
  it('CONTROL: an explicit SN_ACCEPT_OUT that does not exist yet is accepted', () => {
    const out = `C:/tmp/sn-accept-out-ctbde-new-${process.pid}-${Date.now()}`;
    expect(fs.existsSync(out)).toBe(false);
    const r = printConfig({ SN_ACCEPT_OUT: out });
    expect(r.status).toBe(0);
    expect(r.cfg.OUT).toBe(out);
  });
});
