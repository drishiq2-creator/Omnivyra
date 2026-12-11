import { startEgressProxy, type EgressProxyHandle, type EgressProxyOptions } from './egressProxy';
import { isAllowedSubresourceHost, isIpLiteralHost, parseSafeHttpsUrl } from './navigationPolicy';
import { SECURE_BROWSER_ARGS } from './secureBrowserContext';

/**
 * Agent C (round 4, BROWSER-SECURITY-BASELINE.md): the SHARED launch baseline every automation / render Chromium
 * must meet, as ONE reusable decision. It never launches anything: it returns the launch-option values an owner's
 * launch site passes, or a refusal. It is not wired into any launch site (those files are owned by virality-38);
 * the owners adopt it with the diffs in BROWSER-SECURITY-BASELINE.md section 7.
 *
 *   browserSandboxDecision()   non-root -> Chromium's own sandbox ON; root -> REFUSED, unless the audited opt-out
 *                              OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT === 'true' (exact) is set.
 *   scrubbedBrowserEnv()       the browser child gets PATH, HOME, TMPDIR, LANG only (plus, on a Windows dev machine,
 *                              the OS keys Chromium cannot start without). Never a secret.
 *   BROWSER_LAUNCH_PROFILES    every known launch purpose -> its network class. An unknown purpose is REFUSED.
 *   buildBrowserLaunchBaseline(purpose)
 *                              sandbox + env + MANDATORY egress proxy (an allow-list proxy for third-party content,
 *                              a deny-all proxy for render / probe paths) + the WebRTC/QUIC switches + the worker's
 *                              signal ownership. Never throws; fails closed.
 *   assessLaunchConformance()  PURE: the exact gaps of a launch-options object against this baseline, so an owner's
 *                              test can assert `[]` on what its launch site really passes.
 */

/** The only environment keys a browser child may inherit on the Linux worker. */
export const BROWSER_ENV_KEYS: readonly string[] = Object.freeze(['PATH', 'HOME', 'TMPDIR', 'LANG']);
/**
 * Windows only (local development; the worker is Linux): keys the Windows loader / Chromium need to start at all.
 * None carries a secret. Never added on Linux.
 */
export const WIN32_BROWSER_ENV_KEYS: readonly string[] = Object.freeze([
  'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMDATA',
]);
/** Optional non-secret keys a caller may ask for by name (the PDF renderer's font configuration). Nothing else. */
export const OPTIONAL_BROWSER_ENV_KEYS: readonly string[] = Object.freeze(['FONTCONFIG_FILE', 'FONTCONFIG_PATH']);
/** A value or key that looks like a secret is never passed, whatever the key list says. */
const SECRET_KEY = /(SECRET|TOKEN|PASSWORD|PASSWD|KEY|CREDENTIAL|SUPABASE|REDIS|DATABASE|ENCRYPTION|PRIVATE|SESSION|COOKIE|AUTH)/i;

export const UNSANDBOXED_ROOT_OPT_OUT_ENV = 'OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT';

export type SandboxDecision =
  | { readonly kind: 'sandboxed'; readonly chromiumSandbox: true; readonly uid: number | null }
  | { readonly kind: 'unsandboxed_root_opt_out'; readonly chromiumSandbox: false; readonly uid: 0 }
  | { readonly kind: 'refused'; readonly reason: 'unsandboxed_root' | 'uid_unreadable' };

export interface SandboxDecisionInput {
  /** Default: process.getuid (absent on Windows). */
  readonly getuid?: (() => number) | null;
  /** Default: process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * PURE (given its inputs): may a Chromium start here, and with its sandbox? Chromium refuses its own sandbox as root,
 * so root means "unsandboxed", which this baseline refuses unless the owner's audited opt-out is set exactly.
 * A platform without getuid (Windows) has no root/sandbox conflict: sandbox ON.
 */
export function browserSandboxDecision(input: SandboxDecisionInput = {}): SandboxDecision {
  const getuid = input.getuid === undefined
    ? (typeof process.getuid === 'function' ? process.getuid.bind(process) : null)
    : input.getuid;
  const env = input.env ?? process.env;
  if (typeof getuid !== 'function') return { kind: 'sandboxed', chromiumSandbox: true, uid: null };
  let uid: number;
  try { uid = getuid(); } catch { return { kind: 'refused', reason: 'uid_unreadable' }; }
  if (typeof uid !== 'number' || !Number.isInteger(uid) || uid < 0) return { kind: 'refused', reason: 'uid_unreadable' };
  if (uid !== 0) return { kind: 'sandboxed', chromiumSandbox: true, uid };
  if (env[UNSANDBOXED_ROOT_OPT_OUT_ENV] === 'true') return { kind: 'unsandboxed_root_opt_out', chromiumSandbox: false, uid: 0 };
  return { kind: 'refused', reason: 'unsandboxed_root' };
}

export interface ScrubbedEnvInput {
  readonly source?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  /** Names from OPTIONAL_BROWSER_ENV_KEYS only; anything else is ignored. */
  readonly optional?: readonly string[];
  /** Explicit values for optional keys (e.g. a font config path computed by the caller). */
  readonly values?: Readonly<Record<string, string>>;
}

/** The environment for a browser child: an allow-list copy, never process.env itself. */
export function scrubbedBrowserEnv(input: ScrubbedEnvInput = {}): Record<string, string> {
  const source = input.source ?? process.env;
  const platform = input.platform ?? process.platform;
  const keys = [...BROWSER_ENV_KEYS, ...(platform === 'win32' ? WIN32_BROWSER_ENV_KEYS : [])];
  const out: Record<string, string> = {};
  const lookup = (k: string): string | undefined => {
    if (platform !== 'win32') return source[k];
    // Windows env names are case-insensitive (Path, SystemRoot).
    const hit = Object.keys(source).find((s) => s.toUpperCase() === k);
    return hit === undefined ? undefined : source[hit];
  };
  for (const k of keys) {
    const v = lookup(k);
    if (typeof v === 'string') out[k] = v;
  }
  for (const k of input.optional ?? []) {
    if (!OPTIONAL_BROWSER_ENV_KEYS.includes(k)) continue;
    const v = input.values?.[k] ?? lookup(k);
    if (typeof v === 'string') out[k] = v;
  }
  for (const k of Object.keys(out)) if (SECRET_KEY.test(k)) delete out[k];
  return out;
}

/** May the browser reach the network at all, and where? */
export type BrowserNetworkClass =
  /** Navigates third-party (provider / attacker-influenced) content: an allow-list egress proxy is mandatory. */
  | 'third_party_content'
  /** Renders HTML the server built (setContent): no network is needed; a deny-all proxy is mandatory. */
  | 'local_content'
  /** Launches and closes (probe) or about:blank (soak): no network; a deny-all proxy is mandatory. */
  | 'no_network';

export interface BrowserLaunchProfile {
  readonly purpose: string;
  readonly networkClass: BrowserNetworkClass;
  /** For third_party_content: the CONNECT host allow-list. null = no allow-list exists yet = the launch is REFUSED. */
  readonly allowHost: ((host: string) => boolean) | null;
  /** Who owns the launch site (register round 4). */
  readonly owner: string;
}

/**
 * Ads Transparency (PO-3) hosts. Navigation: adstransparency.google.com only. Sub-resources: UNVERIFIED against the
 * live site (activation check for the owner; no live site was contacted). A host missing here makes the page fail
 * to render, which the ads client already records as an access state ("could not look"), never as "no ads".
 * Ad creatives (tpc.googlesyndication.com, *.googleusercontent.com) are ADVERTISER-CONTROLLED content: exactly why
 * this path is third_party_content.
 */
export const ADS_TRANSPARENCY_NAV_HOST = 'adstransparency.google.com';
const ADS_TRANSPARENCY_SUBRESOURCE_HOSTS: ReadonlySet<string> = new Set([
  ADS_TRANSPARENCY_NAV_HOST, 'www.gstatic.com', 'fonts.gstatic.com', 'fonts.googleapis.com', 'ssl.gstatic.com',
  'tpc.googlesyndication.com', 'www.google.com',
]);
const ADS_TRANSPARENCY_SUBRESOURCE_SUFFIXES: readonly string[] = ['.googleusercontent.com'];

const normHost = (host: string) => String(host ?? '').toLowerCase().replace(/\.$/, '');

export function isAllowedAdsTransparencyHost(host: string): boolean {
  const h = normHost(host);
  if (!h || isIpLiteralHost(h)) return false;
  if (ADS_TRANSPARENCY_SUBRESOURCE_HOSTS.has(h)) return true;
  return ADS_TRANSPARENCY_SUBRESOURCE_SUFFIXES.some((s) => h.endsWith(s) && h.length > s.length);
}

/** A main-frame URL (commanded or a redirect hop) the ads client may be on: https, the one host, no credentials/port. */
export function isAllowedAdsTransparencyNavigation(url: unknown): boolean {
  const u = parseSafeHttpsUrl(url);
  return Boolean(u) && normHost(u!.hostname) === ADS_TRANSPARENCY_NAV_HOST;
}

/** Every launch purpose in the candidate (BROWSER-SECURITY-BASELINE.md section 2). An unknown purpose is refused. */
export const BROWSER_LAUNCH_PROFILES: Readonly<Record<string, BrowserLaunchProfile>> = Object.freeze({
  'salesnav-reader': { purpose: 'salesnav-reader', networkClass: 'third_party_content', allowHost: (h: string) => isAllowedSubresourceHost('salesnav_read', h), owner: 'Agent E (browserSecurity)' },
  // C5: the server-browser SIGN-IN (remoteLoginSession.ts): the linkedin_login allow-list (incl. the UNVERIFIED challenge hosts)
  'salesnav-login': { purpose: 'salesnav-login', networkClass: 'third_party_content', allowHost: (h: string) => isAllowedSubresourceHost('linkedin_login', h), owner: 'C5 (browserSecurity/remoteLoginSession.ts)' },
  'rpa-script': { purpose: 'rpa-script', networkClass: 'third_party_content', allowHost: (h: string) => isAllowedSubresourceHost('rpa_linkedin_action', h), owner: 'virality-38 (rpaPlaywrightRunner.ts)' },
  'ads-acquisition': { purpose: 'ads-acquisition', networkClass: 'third_party_content', allowHost: isAllowedAdsTransparencyHost, owner: 'virality-38 (adsAcquisitionRunner.ts)' },
  // No allow-list exists for reddit (no identity probe, no target list): refused until one is designed (BROWSER-NAV-2/3).
  'reddit-discovery': { purpose: 'reddit-discovery', networkClass: 'third_party_content', allowHost: null, owner: 'virality-38 (redditDiscoveryRpa.ts)' },
  'reddit-rpa': { purpose: 'reddit-rpa', networkClass: 'third_party_content', allowHost: null, owner: 'virality-38 (redditRpaHandler.ts)' },
  'html-to-pdf': { purpose: 'html-to-pdf', networkClass: 'local_content', allowHost: null, owner: 'virality-38 (htmlToPdfRenderer.ts)' },
  'rpa-env-probe': { purpose: 'rpa-env-probe', networkClass: 'no_network', allowHost: null, owner: 'virality-38 (rpaEnv.ts)' },
  'creator-render-soak': { purpose: 'creator-render-soak', networkClass: 'no_network', allowHost: null, owner: 'virality-38 (creatorRenderDurableQueue.ts)' },
});

/** The worker owns SIGTERM/SIGINT/SIGHUP (backend/workers/main.ts drain; PR #480 GI-NEW-1). Same values as #480. */
export const BASELINE_SIGNAL_OWNERSHIP = Object.freeze({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false } as const);

export const BASELINE_PROXY_BYPASS = '<-loopback>';

export interface BaselineLaunchValues {
  readonly chromiumSandbox: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly proxy: { readonly server: string; readonly bypass: string };
  readonly extraArgs: readonly string[];
  readonly handleSIGINT: false;
  readonly handleSIGTERM: false;
  readonly handleSIGHUP: false;
}

export type BaselineRefusal =
  | 'BROWSER_BASELINE_UNKNOWN_PURPOSE'
  | 'BROWSER_BASELINE_UNSANDBOXED_ROOT'
  | 'BROWSER_BASELINE_UID_UNREADABLE'
  | 'BROWSER_BASELINE_NO_ALLOWLIST'
  | 'BROWSER_BASELINE_EGRESS_UNAVAILABLE'
  | 'BROWSER_BASELINE_PROXY_NOT_CONFORMANT';

export type BrowserLaunchBaseline =
  | {
    readonly ok: true;
    readonly profile: BrowserLaunchProfile;
    readonly sandbox: SandboxDecision;
    readonly launch: BaselineLaunchValues;
    /** The proxy this baseline started; null when the caller brought its own (callerProxy). */
    readonly egress: EgressProxyHandle | null;
    /** Close the egress proxy (call in `finally`, after the browser is released). Never throws. */
    close(): Promise<void>;
  }
  | { readonly ok: false; readonly code: BaselineRefusal; readonly purpose: string };

export interface BuildBaselineInput extends SandboxDecisionInput {
  readonly purpose: string;
  readonly platform?: NodeJS.Platform;
  readonly optionalEnv?: readonly string[];
  readonly envValues?: Readonly<Record<string, string>>;
  /**
   * A proxy the caller already started (secureLaunchOptions). Accepted only for a third-party purpose and only when
   * conformant (loopback server, bypass exactly '<-loopback>'); the baseline then starts no proxy of its own.
   */
  readonly callerProxy?: { readonly server?: unknown; readonly bypass?: unknown } | null;
  /** Tests only: proxy overrides (resolver / address rule / connect). */
  readonly proxyOverrides?: Partial<EgressProxyOptions>;
  /** Tests only: the profile table. */
  readonly profiles?: Readonly<Record<string, BrowserLaunchProfile>>;
}

/**
 * The launch values for `purpose`, or a refusal BEFORE anything is spawned. Every class gets a proxy: an allow-list
 * proxy for third-party content, a deny-all proxy otherwise (a render or probe that tries the network is refused
 * at the proxy, not trusted to "never fetch"). Never throws.
 */
export async function buildBrowserLaunchBaseline(input: BuildBaselineInput): Promise<BrowserLaunchBaseline> {
  const refuse = (code: BaselineRefusal) => ({ ok: false as const, code, purpose: String(input.purpose) });
  const profiles = input.profiles ?? BROWSER_LAUNCH_PROFILES;
  const profile = Object.prototype.hasOwnProperty.call(profiles, input.purpose) ? profiles[input.purpose] : undefined;
  if (!profile) return refuse('BROWSER_BASELINE_UNKNOWN_PURPOSE');
  const sandbox = browserSandboxDecision(input);
  if (sandbox.kind === 'refused') {
    return refuse(sandbox.reason === 'unsandboxed_root' ? 'BROWSER_BASELINE_UNSANDBOXED_ROOT' : 'BROWSER_BASELINE_UID_UNREADABLE');
  }
  let allowHost: (host: string) => boolean;
  if (profile.networkClass === 'third_party_content') {
    if (typeof profile.allowHost !== 'function') return refuse('BROWSER_BASELINE_NO_ALLOWLIST');
    allowHost = profile.allowHost;
  } else {
    allowHost = () => false;
  }
  const env = scrubbedBrowserEnv({ source: input.env, platform: input.platform, optional: input.optionalEnv, values: input.envValues });
  const values = (server: string) => Object.freeze({
    chromiumSandbox: sandbox.chromiumSandbox,
    env: Object.freeze(env),
    proxy: Object.freeze({ server, bypass: BASELINE_PROXY_BYPASS }),
    extraArgs: SECURE_BROWSER_ARGS,
    ...BASELINE_SIGNAL_OWNERSHIP,
  });
  if (input.callerProxy !== undefined && input.callerProxy !== null) {
    // The caller already runs its own egress proxy (Agent E's secureLaunchOptions). Only a third-party purpose may
    // bring one, and only a loopback proxy without the loopback bypass; a deny-all class always gets ours.
    if (profile.networkClass !== 'third_party_content') return refuse('BROWSER_BASELINE_PROXY_NOT_CONFORMANT');
    const p = input.callerProxy;
    const gaps = assessLaunchConformance({
      options: { chromiumSandbox: true, env: {}, proxy: p, args: [...SECURE_BROWSER_ARGS], ...BASELINE_SIGNAL_OWNERSHIP },
      platform: input.platform, sandbox,
    });
    if (gaps.length > 0) return refuse('BROWSER_BASELINE_PROXY_NOT_CONFORMANT');
    return { ok: true, profile, sandbox, egress: null, launch: values(String(p.server)), close: async () => undefined };
  }
  let egress: EgressProxyHandle;
  try {
    egress = await startEgressProxy({ allowHost, ...(input.proxyOverrides ?? {}) });
  } catch {
    return refuse('BROWSER_BASELINE_EGRESS_UNAVAILABLE');
  }
  return {
    ok: true,
    profile,
    sandbox,
    egress,
    launch: values(egress.server),
    close: async () => { try { await egress.close(); } catch { /* gone */ } },
  };
}

export type ConformanceGap =
  | 'sandbox_off'
  | 'sandbox_off_root_opt_out'
  | 'env_inherited'
  | 'env_key_not_allowed'
  | 'no_proxy'
  | 'proxy_not_loopback'
  | 'loopback_bypassed'
  | 'webrtc_udp_not_disabled'
  | 'quic_not_disabled'
  | 'playwright_owns_signals'
  | 'no_sandbox_switch';

export interface ConformanceInput {
  /** What the launch site passes to Playwright's Chromium launch call (LaunchOptions shape). */
  readonly options: Readonly<Record<string, unknown>> | null | undefined;
  readonly platform?: NodeJS.Platform;
  /** The sandbox decision of this process (default: computed). An audited root opt-out downgrades sandbox_off. */
  readonly sandbox?: SandboxDecision;
}

/**
 * PURE: every way `options` falls short of the baseline. `[]` means conformant. Playwright's defaults are applied
 * the way Playwright applies them (chromiumSandbox default false; env default process.env; handleSIG* default true).
 */
export function assessLaunchConformance(input: ConformanceInput): ConformanceGap[] {
  const o = input.options ?? {};
  const gaps: ConformanceGap[] = [];
  const platform = input.platform ?? process.platform;
  const sandbox = input.sandbox ?? browserSandboxDecision();
  if (o.chromiumSandbox !== true) gaps.push(sandbox.kind === 'unsandboxed_root_opt_out' ? 'sandbox_off_root_opt_out' : 'sandbox_off');
  const args = Array.isArray(o.args) ? (o.args as unknown[]).map(String) : [];
  if (args.includes('--no-sandbox')) gaps.push('no_sandbox_switch');
  const env = o.env;
  if (!env || typeof env !== 'object') gaps.push('env_inherited');
  else {
    const allowed = new Set([...BROWSER_ENV_KEYS, ...OPTIONAL_BROWSER_ENV_KEYS, ...(platform === 'win32' ? WIN32_BROWSER_ENV_KEYS : [])]);
    if (Object.keys(env as object).some((k) => !allowed.has(platform === 'win32' ? k.toUpperCase() : k) || SECRET_KEY.test(k))) gaps.push('env_key_not_allowed');
  }
  const proxy = o.proxy as { server?: unknown; bypass?: unknown } | undefined;
  if (!proxy || typeof proxy.server !== 'string' || proxy.server.length === 0) gaps.push('no_proxy');
  else {
    let host = '';
    try { host = new URL(proxy.server).hostname; } catch { host = ''; }
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') gaps.push('proxy_not_loopback');
    const bypass = typeof proxy.bypass === 'string' ? proxy.bypass.split(/[,;]\s*/).map((s) => s.trim()) : [];
    if (!bypass.includes(BASELINE_PROXY_BYPASS) || bypass.some((b) => b !== BASELINE_PROXY_BYPASS && b !== '')) gaps.push('loopback_bypassed');
  }
  if (!args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')) gaps.push('webrtc_udp_not_disabled');
  if (!args.includes('--disable-quic')) gaps.push('quic_not_disabled');
  if (o.handleSIGINT !== false || o.handleSIGTERM !== false || o.handleSIGHUP !== false) gaps.push('playwright_owns_signals');
  return gaps;
}
