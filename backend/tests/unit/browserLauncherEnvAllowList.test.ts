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
  buildLaunchOptions, launchBrowser, __setBrowserRuntimeEnvForTests, __resetBrowserRegistryForTests, __setLauncherDepsForTests,
} from '../../services/browserRuntime/browserLauncher';

/**
 * Merge condition with BROWSER-ROOT-1 (fix/browser-nonroot-sandbox-20261205): there, buildLaunchOptions REFUSES on a
 * non-root Linux process whose user-namespace capability was not probed, so with the host's real uid this file would
 * fail on a non-root Linux CI runner once both branches land. This file tests the ENV, not the sandbox, so it pins the
 * launcher's uid to 0 (ROOT-1: legacy root -> sandbox off, launch allowed; its own suite covers that decision).
 * On this branch LauncherDeps has no getuid yet: the extra key is spread into the deps and ignored (no behaviour
 * change). The cast is only because the field arrives with ROOT-1; nothing that does not exist here is imported.
 */
const PIN_ROOT_UID = { getuid: () => 0 } as unknown as Parameters<typeof __setLauncherDepsForTests>[0];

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
/**
 * G F5: secret-shaped vars whose NAMES match neither SECRETISH above nor the production secret-name regex in
 * scrubbedBrowserEnv. Only the exact allow-list keeps these out, so the tests below that use them make the allow-list
 * (not a name regex) the guard under test.
 */
const NEUTRAL: Record<string, string> = {
  DB_PASS: 'neutral-db-pass-planted',
  PGPASS: 'neutral-pgpass-planted',
  // a JWT-shaped literal here tripped the secret gates (CI 12-09); the scrub matches KEY NAMES only, so any distinct value tests the same thing
  SERVICE_ROLE_JWT: 'neutral-service-role-placeholder-not-a-jwt',
  STRIPE_SK: 'sk_live_neutral_planted',
  WEBHOOK_SIGNING: 'whsec_neutral_planted',
};
const PRODUCTION_SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|KEY|CREDENTIAL|SUPABASE|REDIS|DATABASE|ENCRYPTION|PRIVATE|SESSION|COOKIE|AUTH)/i;
const KEEP: Record<string, string> = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root', TMPDIR: '/tmp', LANG: 'C.UTF-8' };
/** The exact allow-list for this host (an independent oracle, not read from the module under test). */
const ALLOWED = new Set([
  'PATH', 'HOME', 'TMPDIR', 'LANG',
  ...(process.platform === 'win32' ? ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMDATA'] : []),
]);
const envOf = (o: unknown) => (o as { env: Record<string, string> }).env;

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  __setLauncherDepsForTests(PIN_ROOT_UID);
  for (const k of [...Object.keys(PLANTED), ...Object.keys(NEUTRAL), ...Object.keys(KEEP)]) saved[k] = process.env[k];
  Object.assign(process.env, PLANTED, NEUTRAL, KEEP);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  __setBrowserRuntimeEnvForTests(null);
  __resetBrowserRegistryForTests();
  __setLauncherDepsForTests(null);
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
    expect(Object.keys(passed.env as object).filter((k) => !ALLOWED.has(k))).toEqual([]); // G F5
  });
  it('(G F5) CONTROL: the neutral secret-shaped vars are really set and really escape both name regexes', () => {
    for (const [k, v] of Object.entries(NEUTRAL)) {
      expect(process.env[k]).toBe(v);
      expect(SECRETISH.test(k)).toBe(false);
      expect(PRODUCTION_SECRET_NAME.test(k)).toBe(false);
    }
  });
  it('(G F5) the exact allow-list is the guard: only allow-listed keys, no neutral-named secret key or value', () => {
    const env = envOf(buildLaunchOptions('env-5'));
    expect(Object.keys(env).filter((k) => !ALLOWED.has(k))).toEqual([]);
    for (const k of Object.keys(NEUTRAL)) expect(env).not.toHaveProperty(k);
    const values = Object.values(env);
    for (const v of Object.values(NEUTRAL)) expect(values).not.toContain(v);
  });
  it('(G F5) a caller cannot widen it: with extraArgs and a proxy the env is EXACTLY the one built without them', () => {
    const plain = envOf(buildLaunchOptions('env-4a'));
    const env = envOf(buildLaunchOptions('env-4b', { extraArgs: ['--foo', '--env=DB_PASS'], proxy: { server: 'http://127.0.0.1:9' } }));
    expect(env).toEqual(plain);
    expect(Object.keys(env).filter((k) => !ALLOWED.has(k))).toEqual([]);
  });
});
