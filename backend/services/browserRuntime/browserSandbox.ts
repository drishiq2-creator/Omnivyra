/**
 * BROWSER-ROOT-1: may the worker's Chromium run with its own sandbox, and if not, may it start at all?
 *
 * PURE decision (given its inputs) + one injectable, ASYNC capability probe. The launcher
 * (browserLauncher.ts buildLaunchOptions / launchBrowser) is the only consumer.
 *
 * Decision table (first match wins):
 *
 *   opt-out `true` AND require `true`        -> REFUSED sandbox_config_conflict
 *   require set to anything but true/false   -> REFUSED sandbox_config_invalid (a typo never weakens)
 *   opt-out set to anything but true/false   -> REFUSED sandbox_config_invalid (a typo never passes silently)
 *   opt-out exactly `true`                   -> sandbox OFF (today's behaviour), any uid       [rollback lever]
 *   no getuid (Windows dev)                  -> sandbox ON
 *   uid unreadable                           -> REFUSED uid_unreadable
 *   uid 0, require `true`                    -> REFUSED root_sandbox_required (fail closed, never silent)
 *   uid 0                                    -> sandbox OFF, logged (the legacy root image; unchanged)
 *   non-root, not Linux                      -> sandbox ON
 *   non-root, Linux, namespaces usable       -> sandbox ON
 *   non-root, Linux, namespaces blocked      -> REFUSED sandbox_unavailable (never a silent downgrade)
 *   non-root, Linux, probe not yet answered  -> REFUSED sandbox_unprobed (buildLaunchOptions never spawns the probe)
 *
 * Why root keeps today's behaviour by default (and not the baseline's "root is refused"): a merge to main deploys
 * the Railway worker, whose image runs as root until the Dockerfile.worker USER change ships. Refusing root by default
 * would stop the live 60 s rpa-env-probe on the first deploy unless an env var had been set beforehand - a
 * deploy-ordering hazard with no security gain (root cannot sandbox either way). So this code is deployable to the
 * root image with no Railway change, and turns the sandbox ON by itself the moment the image runs non-root.
 * `OMNIVYRA_BROWSER_REQUIRE_SANDBOX=true` is the end state: set after the non-root image is promoted, it makes any
 * return to root (an old image, RAILWAY_RUN_UID=0) refuse instead of running unsandboxed.
 */

export const BROWSER_SANDBOX_REFUSED = 'BROWSER_SANDBOX_REFUSED';

/** The audited opt-out (same name as launchBaseline.UNSANDBOXED_ROOT_OPT_OUT_ENV; a unit test pins the equality). */
export const UNSANDBOXED_OPT_OUT_ENV = 'OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT';
/** Fail closed whenever the sandbox cannot be used (root included). */
export const REQUIRE_SANDBOX_ENV = 'OMNIVYRA_BROWSER_REQUIRE_SANDBOX';

/** `unprobed`: the async probe has not answered yet - refused with its own reason (sandbox_unprobed), not as "unavailable". */
export type SandboxCapability = { readonly ok: true } | { readonly ok: false; readonly detail: string; readonly unprobed?: true };

export type BrowserSandboxRefusalReason =
  | 'sandbox_config_conflict'
  | 'sandbox_config_invalid'
  | 'uid_unreadable'
  | 'root_sandbox_required'
  | 'sandbox_unavailable'
  | 'sandbox_unprobed';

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

export function readUid(getuid: () => number): number | null {
  let uid: unknown;
  try { uid = getuid(); } catch { return null; }
  return typeof uid === 'number' && Number.isInteger(uid) && uid >= 0 ? uid : null;
}

/** A boolean switch may be unset, empty, `true` or `false` - anything else is a typo and is refused. */
function malformedSwitch(raw: string | undefined): boolean {
  return raw !== undefined && raw !== '' && raw !== 'true' && raw !== 'false';
}

export function launcherSandboxDecision(input: LauncherSandboxInput): LauncherSandboxDecision {
  const optOutRaw = input.env[UNSANDBOXED_OPT_OUT_ENV];
  const requireRaw = input.env[REQUIRE_SANDBOX_ENV];
  const optOut = optOutRaw === 'true';
  const required = requireRaw === 'true';
  if (optOut && required) {
    return { kind: 'refused', reason: 'sandbox_config_conflict', detail: `${UNSANDBOXED_OPT_OUT_ENV} and ${REQUIRE_SANDBOX_ENV} are both true; unset one` };
  }
  if (malformedSwitch(requireRaw)) {
    return { kind: 'refused', reason: 'sandbox_config_invalid', detail: `${REQUIRE_SANDBOX_ENV} must be exactly true or false` };
  }
  if (malformedSwitch(optOutRaw)) {
    return { kind: 'refused', reason: 'sandbox_config_invalid', detail: `${UNSANDBOXED_OPT_OUT_ENV} must be exactly true or false` };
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
  if (cap && (cap as { unprobed?: true }).unprobed === true) {
    return {
      kind: 'refused',
      reason: 'sandbox_unprobed',
      detail: 'the namespace probe has not run yet in this process; await prepareBrowserSandbox() (launchBrowser does) before buildLaunchOptions',
    };
  }
  return {
    kind: 'refused',
    reason: 'sandbox_unavailable',
    detail: `the Chromium namespace sandbox is not usable here (${(cap as { detail?: string })?.detail ?? 'unknown'}); `
      + `the rollback is ${UNSANDBOXED_OPT_OUT_ENV}=true`,
  };
}

/**
 * Would this process need the Linux user-namespace probe at all? Only a non-root Linux process without the opt-out.
 * Root (today's image) and the opt-out never spawn it.
 */
export function needsNamespaceProbe(input: Omit<LauncherSandboxInput, 'capability'>): boolean {
  if (input.platform !== 'linux' || typeof input.getuid !== 'function') return false;
  if (input.env[UNSANDBOXED_OPT_OUT_ENV] === 'true') return false;
  const uid = readUid(input.getuid);
  return uid !== null && uid !== 0;
}

/**
 * The probe mirrors what Chromium's namespace sandbox does (sandbox/linux/services/namespace_utils + credentials):
 * a new USER namespace with the caller mapped to root inside it (the uid_map/gid_map write - blocked by e.g. the
 * Ubuntu AppArmor userns restriction even where a bare `unshare -U` succeeds), plus new PID and NET namespaces.
 * The SAME command is run by the CI job (stock_userns) and the Railway staging runbook (step 3).
 */
export const USERNS_PROBE_CMD = 'unshare';
export const USERNS_PROBE_ARGS: readonly string[] = Object.freeze(['--user', '--map-root-user', '--pid', '--net', '--fork', 'true']);
export const USERNS_PROBE_COMMAND_LINE = `${USERNS_PROBE_CMD} ${USERNS_PROBE_ARGS.join(' ')}`;
export const USERNS_PROBE_TIMEOUT_MS = 5_000;
/** A failed probe is retried after this long (a transient failure must not disable the sandbox for the process lifetime). */
export const SANDBOX_PROBE_RETRY_MS = 60_000;

type ExecFileError = Error & { code?: unknown; killed?: boolean; signal?: string | null };
export type ExecFileLike = (
  cmd: string,
  args: readonly string[],
  opts: { timeout: number; windowsHide: boolean; encoding: 'utf8' },
  cb: (err: ExecFileError | null, stdout: string, stderr: string) => void,
) => unknown;

/**
 * Can this (non-root, Linux) process create the namespaces Chromium's sandbox needs? ASYNC (execFile, bounded by
 * USERNS_PROBE_TIMEOUT_MS): the event loop is never blocked. Any failure, including a missing binary, a timeout or a
 * throwing spawn, is "not usable". Never rejects. Chromium remains the final authority: a launch that still fails with
 * "No usable sandbox" is mapped by the launcher to the same refusal (browserLauncher.ts).
 */
export function probeUserNamespaceCapability(execFile: ExecFileLike): Promise<SandboxCapability> {
  return new Promise<SandboxCapability>((resolve) => {
    try {
      execFile(USERNS_PROBE_CMD, USERNS_PROBE_ARGS, { timeout: USERNS_PROBE_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' }, (err, _stdout, stderr) => {
        if (!err) { resolve({ ok: true }); return; }
        const tail = String(stderr ?? '').trim().slice(0, 200);
        if (err.killed === true) { resolve({ ok: false, detail: `${USERNS_PROBE_COMMAND_LINE} timed out after ${USERNS_PROBE_TIMEOUT_MS} ms` }); return; }
        if (typeof err.code === 'number') { resolve({ ok: false, detail: `${USERNS_PROBE_COMMAND_LINE} exited ${err.code}${tail ? `: ${tail}` : ''}` }); return; }
        if (err.signal) { resolve({ ok: false, detail: `${USERNS_PROBE_COMMAND_LINE} killed by ${err.signal}` }); return; }
        resolve({ ok: false, detail: `unshare could not run: ${err.message}` });
      });
    } catch (e) {
      resolve({ ok: false, detail: `unshare could not run: ${(e as Error)?.message ?? String(e)}` });
    }
  });
}

/**
 * Chromium's own FATAL "my sandbox cannot start" signatures - nothing broader (G R2-2): a non-fatal zygote ERROR or
 * WARNING line (e.g. "Failed to adjust OOM score") inside some other failure, an EAGAIN clone() (pid/thread
 * exhaustion, not a sandbox problem) or generic "setuid sandbox" wording must keep the ORIGINAL error. The launcher maps
 * these - only for a launch it asked to be sandboxed - to BROWSER_SANDBOX_REFUSED: sandbox_unavailable, so a host
 * that passes the probe but still cannot sandbox fails with the same coded, documented refusal.
 */
// G D3-1: the AppArmor / uid_map failure is often logged ONLY as "[FATAL:credentials.cc(N)] Check failed: ..." (no
// clone() line). Case-sensitive and anchored on FATAL: an ERROR / WARNING credentials.cc line is not the signature.
// PL-251 bump (G pw165 F5, CI 48857441916): chrome-headless-shell 1255 logs FATAL:<path>/<file>.cc:<line>] instead
// of 1217's FATAL:<file>.cc(<line>)], so both forms are accepted; a path prefix must end at '/', so a file merely
// ending in "credentials.cc" is not the signature.
const CHROMIUM_SANDBOX_START_FAILURE = /No usable sandbox|Failed to move to new namespace|The SUID sandbox helper binary|clone\(\) failed: Operation not permitted|FATAL:(?:[\w./-]*\/)?credentials\.cc(?:\(\d+\)|:\d+)\] Check failed/;
export function isChromiumSandboxStartFailure(message: string): boolean {
  return CHROMIUM_SANDBOX_START_FAILURE.test(String(message ?? ''));
}

/**
 * G R2-1 (CT decision): the sandbox state as ONE posture-gauge series for the token-gated /metrics
 * (backend/workers/healthServer.ts WORKER_POSTURE_GAUGES) - never the public /health. Labels from CLOSED sets only:
 * an unknown kind or reason becomes "unknown"; reason is "none" unless refused. Never detail text, a uid or env.
 */
export const BROWSER_SANDBOX_GAUGE_KINDS: readonly string[] = Object.freeze([
  'sandboxed', 'unsandboxed_opt_out', 'unsandboxed_legacy_root', 'refused', 'unprobed', 'unknown',
]);
export const BROWSER_SANDBOX_GAUGE_REASONS: readonly BrowserSandboxRefusalReason[] = Object.freeze([
  'sandbox_config_conflict', 'sandbox_config_invalid', 'uid_unreadable', 'root_sandbox_required', 'sandbox_unavailable', 'sandbox_unprobed',
] as BrowserSandboxRefusalReason[]);

export function browserSandboxGaugeSeries(status: { kind: string; reason?: string } | null | undefined): Array<{ labels: Record<string, string>; value: number }> {
  const kind = status && BROWSER_SANDBOX_GAUGE_KINDS.includes(status.kind) ? status.kind : 'unknown';
  const reason = kind !== 'refused'
    ? 'none'
    : ((BROWSER_SANDBOX_GAUGE_REASONS as readonly string[]).includes(String(status?.reason)) ? String(status?.reason) : 'unknown');
  return [{ labels: { kind, reason }, value: 1 }];
}
