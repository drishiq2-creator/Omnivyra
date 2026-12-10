/**
 * BROWSER-ENV-1 ON THE SIGN-IN PATH (virality-3e, SANDBOX-ASSESSMENT.md section 3, gap 2): the Chromium that
 * startRemoteLogin launches - the browser that receives the user's LinkedIn password and MFA code - gets ONLY the
 * allow-listed environment, never the worker's secrets.
 *
 * The REAL path: startRemoteLogin -> launchBrowser (gate, C10, registry) -> buildLaunchOptions -> chromium.launch.
 * Only chromium.launch itself is a capture double (no real browser, no network); nothing is injected into the
 * launcher (deps.launch is NOT used).
 *
 * The allow-list here is an INDEPENDENT literal (G F5: never the production constant), so a widened production list
 * fails this test:
 *   PATH, HOME, TMPDIR, LANG  - Linux (the worker): executable lookup, profile / temp dirs, locale. Nothing else.
 *   + on win32 ONLY (local development; never on the Linux worker): SYSTEMROOT, WINDIR, TEMP, TMP, LOCALAPPDATA,
 *     USERPROFILE, PROGRAMDATA - the Windows loader keys Chromium cannot start without; none carries a secret.
 *   The launcher asks for no OPTIONAL key (FONTCONFIG_* is the PDF renderer's), so none may appear.
 * FAILING CONTROL: secret-named AND innocuously named canaries are planted in the PARENT env (asserted present there)
 * and must not reach the child env. Mutation (env removed from buildLaunchOptions): this suite goes RED.
 */
import {
  __resetBrowserRegistryForTests, __setBrowserRuntimeEnvForTests, __setLauncherDepsForTests, __setProcessHealthReaderForTests,
} from '../../services/browserRuntime/browserLauncher';
import { createRemoteLoginRegistry, startRemoteLogin } from '../../services/browserSecurity/remoteLoginSession';
import { secureBrowserDouble } from '../helpers/secureBrowserDouble';

const LINUX_ALLOWED = ['PATH', 'HOME', 'TMPDIR', 'LANG'];
const WIN32_ALLOWED = ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMDATA'];
const ALLOWED = new Set([...LINUX_ALLOWED, ...(process.platform === 'win32' ? WIN32_ALLOWED : [])]);

const CANARIES: Record<string, string> = {
  SUPABASE_SERVICE_ROLE_KEY: 'SYNTHETIC-SERVICE-ROLE-CANARY-4a1f',
  ENCRYPTION_KEY: 'SYNTHETIC-ENCRYPTION-CANARY-7c2e',
  RPA_AUTH_SECRET: 'SYNTHETIC-RPA-AUTH-CANARY-0b9d',
  // a name no secret regex matches: only an exact allow-list stops it
  OMNIVYRA_PLAIN_CANARY: 'SYNTHETIC-PLAIN-CANARY-91ee',
};

let saved: Record<string, string | undefined> = {};
let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  saved = {};
  for (const [k, v] of Object.entries(CANARIES)) { saved[k] = process.env[k]; process.env[k] = v; }
  __setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' });
  __setProcessHealthReaderForTests(() => ({ zombies: 0, pidsCurrent: 10, pidsMax: 10_000 }));
  // the 9f553bfc8 pattern: pin uid 0 so a later BROWSER-ROOT-1 merge (non-root refusal) does not change what this tests
  __setLauncherDepsForTests({ getuid: () => 0 } as never);
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => {
  for (const k of Object.keys(CANARIES)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  __setBrowserRuntimeEnvForTests(null);
  __setProcessHealthReaderForTests(null);
  __setLauncherDepsForTests(null);
  __resetBrowserRegistryForTests();
  spies.forEach((s) => s.mockRestore());
});

async function signInLaunchOptions(): Promise<Record<string, unknown>> {
  let url = 'about:blank';
  const page = { url: () => url, goto: jest.fn(async (u: string) => { url = u; }), content: async () => '<html></html>' };
  const d = secureBrowserDouble(page, {
    cdpMethods: { 'Page.startScreencast': () => ({}), 'Page.stopScreencast': () => ({}), 'Page.screencastFrameAck': () => ({}) },
  });
  const launched: Array<Record<string, unknown>> = [];
  const playwright = { chromium: { launch: jest.fn(async (o: unknown) => { launched.push(o as Record<string, unknown>); return d.browser as never; }) } };
  const r = await startRemoteLogin({
    organizationId: 'org-env1', userId: 'user-env1', loginSessionId: 'login-env1',
    onFrame: () => undefined, playwright: playwright as never, pollMs: 5,
    hooks: { audit: async () => undefined },
  }, createRemoteLoginRegistry(1));
  if (!r.ok) throw new Error(`sign-in did not start: ${String((r as { code?: unknown }).code)}`);
  await r.handle.close();
  expect(launched).toHaveLength(1);                            // exactly the sign-in browser, through the real launcher
  expect(String((launched[0].args as string[]).join(' '))).toContain('--omnivyra-browser-id=');
  return launched[0];
}

describe('BROWSER-ENV-1 on the remote sign-in path', () => {
  it('CONTROL: every canary is present in the PARENT (worker) environment', () => {
    for (const [k, v] of Object.entries(CANARIES)) expect(process.env[k]).toBe(v);
  });

  it('the sign-in browser gets an EXPLICIT env (never Playwright\'s default: the whole process.env)', async () => {
    const o = await signInLaunchOptions();
    expect(o.env).toBeDefined();
    expect(typeof o.env).toBe('object');
    expect(o.env).not.toBe(process.env);
  });

  it('its key names are a SUBSET of the exact allow-list; no planted canary (name or value) reaches it', async () => {
    const env = (await signInLaunchOptions()).env as Record<string, string>;
    const extra = Object.keys(env).filter((k) => !ALLOWED.has(k.toUpperCase()));
    expect(extra).toEqual([]);
    for (const k of Object.keys(CANARIES)) expect(Object.keys(env)).not.toContain(k);
    const values = JSON.stringify(env);
    for (const v of Object.values(CANARIES)) expect(values).not.toContain(v);
  });

  it('CONTROL: the allow-list is not empty-by-accident - PATH passes through unchanged', async () => {
    const env = (await signInLaunchOptions()).env as Record<string, string>;
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH');
    expect(pathKey).toBeDefined();
    expect(Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1]).toBe(process.env[pathKey!]);
  });
});
