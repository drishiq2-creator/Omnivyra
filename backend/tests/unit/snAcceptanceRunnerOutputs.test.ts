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
import path from 'path';

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = 'scripts/salesnav/run-synthetic-acceptance.sh';
const SIGNED_OFF = 'C:/omnivyra-archive/programme-20261103/completion-20261108/final-20261108/salesnav-golive/round32/SN-SYNTHETIC-ACCEPTANCE-REPORT.md';

function printConfig(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(DATABASE_URL|SUPABASE_DB_URL|SUPABASE_URL|PGHOST|PGPASSWORD|W6_DB_URL|NEXT_PUBLIC_SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY|SN_ACCEPT_.*)$/.test(k)) continue;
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
    expect(r.cfg.OUT).toMatch(/^C:\/tmp\/sn-accept-out-\d{8}T\d{6}Z$/);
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
});
