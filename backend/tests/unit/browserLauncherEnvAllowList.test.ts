/**
 * BROWSER-ENV-1 (CT 2026-12-05): buildLaunchOptions passed no `env`, so Playwright's default handed the worker's ENTIRE
 * process.env to Chromium - encryption keys, the Supabase service key, database / Redis URLs - and every page the
 * browser renders runs in a process that holds them (readable via /proc/<pid>/environ by anything that escapes the
 * renderer; the browser runs as root with its sandbox off, see BROWSER-ROOT-1).
 *
 * Fix under test: the ONE shared options builder sets an explicit allow-list env, reusing the existing
 * scrubbedBrowserEnv (backend/services/browserSecurity/launchBaseline.ts: PATH, HOME, TMPDIR, LANG; Windows loader keys
 * on win32 only). Every launch site gets it (they all go through launchBrowser -> buildLaunchOptions).
 * The real-Chromium proof that the scrubbed env still launches is browserSecurityLaunchBaselineChromium.test.ts.
 */
import {
  buildLaunchOptions, launchBrowser, __setBrowserRuntimeEnvForTests, __resetBrowserRegistryForTests,
} from '../../services/browserRuntime/browserLauncher';

const SECRETISH = /KEY|SECRET|TOKEN|PASSWORD|SUPABASE|DATABASE|ENCRYPT/i;
const PLANTED: Record<string, string> = {
  SUPABASE_SERVICE_ROLE_KEY: 'svc-planted',
  ENCRYPTION_KEY: 'enc-planted',
  ENCRYPTION_KEY_PREVIOUS: 'enc-prev-planted',
  DATABASE_URL: 'postgres://planted',
  REDIS_URL: 'redis://planted',
  OPENAI_API_KEY: 'sk-planted',
  RAILWAY_TOKEN: 'tok-planted',
  DB_PASSWORD: 'pw-planted',
  SOME_CLIENT_SECRET: 'sec-planted',
};
const KEEP: Record<string, string> = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root', TMPDIR: '/tmp', LANG: 'C.UTF-8' };

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of [...Object.keys(PLANTED), ...Object.keys(KEEP)]) saved[k] = process.env[k];
  Object.assign(process.env, PLANTED, KEEP);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  __setBrowserRuntimeEnvForTests(null);
  __resetBrowserRegistryForTests();
});

describe('BROWSER-ENV-1: the launched Chromium never inherits the worker environment', () => {
  it('the options carry an explicit env (Playwright would otherwise default to process.env)', () => {
    const o = buildLaunchOptions('env-1') as unknown as { env?: Record<string, string> };
    expect(o.env).toBeDefined();
    expect(typeof o.env).toBe('object');
  });
  it('no key in it looks like a secret, even with such vars set in process.env; no planted value leaks', () => {
    const env = (buildLaunchOptions('env-2') as unknown as { env: Record<string, string> }).env;
    expect(Object.keys(env).filter((k) => SECRETISH.test(k))).toEqual([]);
    const values = Object.values(env);
    for (const v of Object.values(PLANTED)) expect(values).not.toContain(v);
    expect(Object.keys(env).length).toBeLessThan(Object.keys(process.env).length);
  });
  it('the allow-listed vars pass through unchanged (PATH, HOME, TMPDIR, LANG)', () => {
    const env = (buildLaunchOptions('env-3') as unknown as { env: Record<string, string> }).env;
    const pick = (k: string) => env[k] ?? env[Object.keys(env).find((x) => x.toUpperCase() === k) ?? ''];
    for (const [k, v] of Object.entries(KEEP)) expect(pick(k)).toBe(v);
  });
  it('launchBrowser hands that env to chromium.launch (every launch site goes through it)', async () => {
    __setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' });
    const launch = jest.fn(async () => ({ on: jest.fn(), close: jest.fn(async () => undefined) }));
    await launchBrowser({ purpose: 'env-test', playwright: { chromium: { launch } } as any });
    const passed = (launch.mock.calls[0] as unknown[])[0] as { env?: Record<string, string> };
    expect(passed.env).toBeDefined();
    expect(Object.keys(passed.env as object).filter((k) => SECRETISH.test(k))).toEqual([]);
    expect(Object.values(passed.env as object)).not.toContain('svc-planted');
  });
  it('a caller cannot widen it: extraArgs / proxy options leave the env allow-list as it is', () => {
    const env = (buildLaunchOptions('env-4', { extraArgs: ['--foo'], proxy: { server: 'http://127.0.0.1:9' } }) as unknown as { env: Record<string, string> }).env;
    expect(Object.keys(env).filter((k) => SECRETISH.test(k))).toEqual([]);
  });
});
