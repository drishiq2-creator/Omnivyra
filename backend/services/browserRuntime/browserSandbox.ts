/**
 * BROWSER-ROOT-1: may the worker's Chromium run with its own sandbox, and if not, may it start at all?
 *
 * PURE decision (given its inputs) + one injectable capability probe. The launcher
 * (browserLauncher.ts buildLaunchOptions / launchBrowser) is the only consumer.
 *
 * Decision table (first match wins):
 *
 *   opt-out `true` AND require `true`        -> REFUSED sandbox_config_conflict
 *   require set to anything but true/false   -> REFUSED sandbox_config_invalid (a typo never weakens)
 *   opt-out exactly `true`                   -> sandbox OFF (today's behaviour), any uid       [rollback lever]
 *   no getuid (Windows dev)                  -> sandbox ON
 *   uid unreadable                           -> REFUSED uid_unreadable
 *   uid 0, require `true`                    -> REFUSED root_sandbox_required (fail closed, never silent)
 *   uid 0                                    -> sandbox OFF, logged (the legacy root image; unchanged)
 *   non-root, not Linux                      -> sandbox ON
 *   non-root, Linux, user namespaces usable  -> sandbox ON
 *   non-root, Linux, user namespaces blocked -> REFUSED sandbox_unavailable (never a silent downgrade)
 *
 * Why root keeps today's behaviour by default (and not the baseline's "root is refused"): a merge to main deploys
 * the Railway worker, whose image runs as root until the Dockerfile.worker USER change ships. Refusing root by default
 * would stop the live 60 s rpa-env-probe on the first deploy unless an env var had been set beforehand - a
 * deploy-ordering hazard with no security gain (root cannot sandbox either way). So this code is deployable to the
 * root image with no Railway change, and turns the sandbox ON by itself the moment the image runs non-root.
 * `OMNIVYRA_BROWSER_REQUIRE_SANDBOX=true` is the end state: set after the non-root image is promoted, it makes any
 * return to root (an old image, RAILWAY_RUN_UID=0) refuse instead of running unsandboxed.
 */
import type { SpawnSyncReturns } from 'child_process';

export const BROWSER_SANDBOX_REFUSED = 'BROWSER_SANDBOX_REFUSED';

/** The audited opt-out (same name as launchBaseline.UNSANDBOXED_ROOT_OPT_OUT_ENV; a unit test pins the equality). */
export const UNSANDBOXED_OPT_OUT_ENV = 'OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT';
/** Fail closed whenever the sandbox cannot be used (root included). */
export const REQUIRE_SANDBOX_ENV = 'OMNIVYRA_BROWSER_REQUIRE_SANDBOX';

export type SandboxCapability = { readonly ok: true } | { readonly ok: false; readonly detail: string };

export type BrowserSandboxRefusalReason =
  | 'sandbox_config_conflict'
  | 'sandbox_config_invalid'
  | 'uid_unreadable'
  | 'root_sandbox_required'
  | 'sandbox_unavailable';

export type LauncherSandboxDecision =
  | { readonly kind: 'sandboxed'; readonly chromiumSandbox: true; readonly uid: number | null }
  | { readonly kind: 'unsandboxed_opt_out'; readonly chromiumSandbox: false; readonly uid: number | null }
  | { readonly kind: 'unsandboxed_legacy_root'; readonly chromiumSandbox: false; readonly uid: 0 }
  | { readonly kind: 'refused'; readonly reason: BrowserSandboxRefusalReason; readonly detail: string };

export interface LauncherSandboxInput {
  /** process.getuid, or null where it does not exist (Windows). */
  readonly getuid: (() => number) | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  /** Called only for a non-root Linux process (and at most once per decision). */
  readonly capability: () => SandboxCapability;
}

function readUid(getuid: () => number): number | null {
  let uid: unknown;
  try { uid = getuid(); } catch { return null; }
  return typeof uid === 'number' && Number.isInteger(uid) && uid >= 0 ? uid : null;
}

export function launcherSandboxDecision(input: LauncherSandboxInput): LauncherSandboxDecision {
  const optOut = input.env[UNSANDBOXED_OPT_OUT_ENV] === 'true';
  const requireRaw = input.env[REQUIRE_SANDBOX_ENV];
  const required = requireRaw === 'true';
  if (optOut && required) {
    return { kind: 'refused', reason: 'sandbox_config_conflict', detail: `${UNSANDBOXED_OPT_OUT_ENV} and ${REQUIRE_SANDBOX_ENV} are both true; unset one` };
  }
  if (requireRaw !== undefined && requireRaw !== '' && requireRaw !== 'true' && requireRaw !== 'false') {
    return { kind: 'refused', reason: 'sandbox_config_invalid', detail: `${REQUIRE_SANDBOX_ENV} must be exactly true or false` };
  }
  const getuid = typeof input.getuid === 'function' ? input.getuid : null;
  if (optOut) return { kind: 'unsandboxed_opt_out', chromiumSandbox: false, uid: getuid ? readUid(getuid) : null };
  if (!getuid) return { kind: 'sandboxed', chromiumSandbox: true, uid: null };
  const uid = readUid(getuid);
  if (uid === null) return { kind: 'refused', reason: 'uid_unreadable', detail: 'process.getuid() did not return a uid' };
  if (uid === 0) {
    if (required) {
      return {
        kind: 'refused',
        reason: 'root_sandbox_required',
        detail: `Chromium cannot run its sandbox as uid 0; run the worker as the non-root user (Dockerfile.worker USER) or unset ${REQUIRE_SANDBOX_ENV}`,
      };
    }
    return { kind: 'unsandboxed_legacy_root', chromiumSandbox: false, uid: 0 };
  }
  if (input.platform !== 'linux') return { kind: 'sandboxed', chromiumSandbox: true, uid };
  const cap = input.capability();
  if (cap && cap.ok === true) return { kind: 'sandboxed', chromiumSandbox: true, uid };
  return {
    kind: 'refused',
    reason: 'sandbox_unavailable',
    detail: `unprivileged user namespaces are not usable here (${(cap as { detail?: string })?.detail ?? 'unknown'}); `
      + `the rollback is ${UNSANDBOXED_OPT_OUT_ENV}=true`,
  };
}

export type SpawnSyncLike = (cmd: string, args: readonly string[], opts: { timeout: number; stdio: ['ignore', 'ignore', 'pipe']; encoding: 'utf8' }) =>
  Pick<SpawnSyncReturns<string>, 'status' | 'signal' | 'error' | 'stderr'>;

/** The exact command the staging runbook also runs (BROWSER-ROOT-1-ROLLOUT-AND-SOAK.md step 3). */
export const USERNS_PROBE_CMD = 'unshare';
export const USERNS_PROBE_ARGS: readonly string[] = Object.freeze(['-U', 'true']);
export const USERNS_PROBE_TIMEOUT_MS = 5_000;

/**
 * Can this (non-root, Linux) process create an unprivileged user namespace - what Chromium's namespace sandbox needs
 * (Playwright's headless shell ships no setuid chrome-sandbox helper)? Runs `unshare -U true` (util-linux; Essential
 * in Debian, so present in node:22-bookworm-slim). Any failure, including a missing binary, is "not usable".
 * Chromium remains the final authority: a launch that still fails ("No usable sandbox!") errors, it never downgrades.
 */
export function probeUserNamespaceCapability(spawn: SpawnSyncLike): SandboxCapability {
  let r: ReturnType<SpawnSyncLike>;
  try {
    r = spawn(USERNS_PROBE_CMD, USERNS_PROBE_ARGS, { timeout: USERNS_PROBE_TIMEOUT_MS, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  } catch (e) {
    return { ok: false, detail: `unshare could not run: ${(e as Error)?.message ?? String(e)}` };
  }
  if (r.error) return { ok: false, detail: `unshare could not run: ${r.error.message}` };
  if (r.status === 0) return { ok: true };
  const err = String(r.stderr ?? '').trim().slice(0, 200);
  return { ok: false, detail: `unshare -U true ${r.signal ? `killed by ${r.signal}` : `exited ${r.status}`}${err ? `: ${err}` : ''}` };
}
