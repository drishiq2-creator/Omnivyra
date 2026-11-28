import fs from 'fs/promises';
import path from 'path';
import { markRpaSessionReauthRequired, restoreRpaSession, type RpaSessionKey } from './rpaSessionStore';
import { recordMetric } from '../systemHealthMetricsService';

/**
 * Review2 S3-3: nothing sets RpaTask.provider_account_id yet (login stays disabled,
 * owner #17), so EVERY RPA task is refused before a browser starts. That refusal is
 * its own code - never the generic RPA_NO_SESSION - plus a log line and a
 * system_health_metrics counter, so it is visible. Wiring it is an activation
 * prerequisite: docs/automation-control-plane/SESSION-STORE-ACTIVATION.md.
 */
export const RPA_SESSION_ACCOUNT_UNBOUND = 'RPA_SESSION_ACCOUNT_UNBOUND';
import { detectLoginWall } from './rpaLoginWall';
import { verifyRpaSessionIdentity } from './rpaSessionIdentity';
import { resolveSelector, waitForAny, type ResolverCandidate } from './selectorResolver';
import { makeCancellationChecker, RpaCancelledError, type CancellationChecker } from './rpaCancellationChecker';
import { saveRpaArtifact } from './rpaArtifactStore';
import { isProbeFailure, rpaEnvReady, loadPlaywrightModule } from './rpaEnv';
import type { RpaTask, RpaResult } from './rpaWorkerService';
import { launchBrowser, releaseBrowserResources } from '../browserRuntime/browserLauncher';

/**
 * Playwright-backed RPA runner. Single place that knows how to drive a
 * real browser. Runner lifecycle:
 *
 *   - readiness probe (refuses if Playwright runtime is missing)
 *   - launch chromium headless
 *   - inject storageState (per-org session)
 *   - navigate to target
 *   - execute platform script steps
 *     · selectors go through the resilient resolver
 *     · cancel signal polled before every step → RpaCancelledError
 *   - probe post-condition
 *   - upload screenshot + index in rpa_artifacts
 *   - close browser
 *
 * Errors are returned as structured RpaResult; RpaCancelledError → a
 * failed result with error='RPA_CANCELLED' (the executor maps this to
 * `failed` via the central pipeline).
 */

export type RpaStep =
  | { kind: 'wait_for_selector'; selectors: ResolverCandidate[]; timeout?: number }
  | { kind: 'click'; selectors: ResolverCandidate[]; timeout?: number }
  | { kind: 'fill'; selectors: ResolverCandidate[]; text: string; timeout?: number }
  | { kind: 'press'; selectors: ResolverCandidate[]; key: string; timeout?: number }
  | { kind: 'type_contenteditable'; selectors: ResolverCandidate[]; text: string; timeout?: number }
  | { kind: 'wait_for_any'; selectors: ResolverCandidate[]; timeout?: number; textHeuristics?: string[] }
  | { kind: 'wait'; ms: number }
  | { kind: 'extract_platform_id'; selectors: ResolverCandidate[]; attribute?: string };

export type RpaScript = {
  targetUrl: string;
  steps: RpaStep[];
  postCondition?: {
    kind: 'selector_visible';
    selectors: ResolverCandidate[];
    timeout?: number;
    textHeuristics?: string[];
  };
};

async function loadPlaywright(): Promise<any | null> {
  // Same loader as the readiness probe (rpaEnv), so both see one module.
  return loadPlaywrightModule();
}

async function checkpoint(cancelled: CancellationChecker) {
  if (await cancelled()) throw new RpaCancelledError();
}

/**
 * `interacted` is called immediately BEFORE the first call that can change
 * state on the platform (click / fill / key press / text insertion). From
 * that point a thrown error or a missed post-condition no longer proves the
 * action did not happen, so the runner reports `outcome_unknown` instead of
 * a definite failure. A selector that was never resolved is still a definite
 * failure (nothing was touched).
 */
async function runStep(
  page: any,
  step: RpaStep,
  cancelled: CancellationChecker,
  interacted: () => void = () => undefined,
): Promise<void> {
  await checkpoint(cancelled);

  switch (step.kind) {
    case 'wait_for_selector': {
      const ok = await waitForAny(page, step.selectors, { perAttemptMs: step.timeout ?? 8_000 });
      if (!ok) throw new Error(`SELECTOR_NOT_FOUND`);
      return;
    }
    case 'wait_for_any': {
      const ok = await waitForAny(page, step.selectors, {
        perAttemptMs: step.timeout ?? 8_000,
        textHeuristics: step.textHeuristics,
      });
      if (!ok) throw new Error(`SELECTOR_NOT_FOUND`);
      return;
    }
    case 'click': {
      const handle = await resolveSelector(page, step.selectors, { perAttemptMs: step.timeout ?? 8_000 });
      if (!handle) throw new Error(`SELECTOR_NOT_FOUND`);
      interacted();
      await handle.click({ timeout: step.timeout ?? 8_000 });
      return;
    }
    case 'fill': {
      const handle = await resolveSelector(page, step.selectors, { perAttemptMs: step.timeout ?? 8_000 });
      if (!handle) throw new Error(`SELECTOR_NOT_FOUND`);
      interacted();
      await handle.fill(step.text, { timeout: step.timeout ?? 8_000 });
      return;
    }
    case 'type_contenteditable': {
      const handle = await resolveSelector(page, step.selectors, { perAttemptMs: step.timeout ?? 8_000 });
      if (!handle) throw new Error(`SELECTOR_NOT_FOUND`);
      interacted();
      await handle.click();
      await page.keyboard.insertText(step.text);
      return;
    }
    case 'press': {
      const handle = await resolveSelector(page, step.selectors, { perAttemptMs: step.timeout ?? 8_000 });
      if (!handle) throw new Error(`SELECTOR_NOT_FOUND`);
      interacted();
      await handle.press(step.key);
      return;
    }
    case 'wait': {
      await page.waitForTimeout(step.ms);
      return;
    }
    case 'extract_platform_id': {
      const handle = await resolveSelector(page, step.selectors, { perAttemptMs: 4_000 });
      if (!handle) return; // extraction is best-effort; absence is not a failure
      const value = step.attribute
        ? await handle.getAttribute(step.attribute)
        : await handle.textContent();
      (page as any).__extractedPlatformId = value ?? null;
      return;
    }
  }
}

export async function runRpaScript(task: RpaTask, script: RpaScript): Promise<RpaResult> {
  const ready = await rpaEnvReady();
  if (isProbeFailure(ready)) {
    return { success: false, error: `RPA_ENV_NOT_READY:${ready.reason}` };
  }
  const pw = await loadPlaywright();
  if (!pw || !pw.chromium) {
    return { success: false, error: 'RPA_PLAYWRIGHT_NOT_INSTALLED' };
  }

  // The session of exactly this tenant + provider account. loadRpaSession selects by all
  // three key columns and verifies the decrypted identity before returning anything;
  // a missing account, a non-active row or any mismatch is "no session" (fail closed).
  const sessionKey: RpaSessionKey = {
    organizationId: task.organization_id,
    platform: task.platform,
    providerAccountId: task.provider_account_id ?? '',
  };
  if (!sessionKey.providerAccountId.trim()) {
    console.warn(`[rpaPlaywrightRunner] ${RPA_SESSION_ACCOUNT_UNBOUND}: task names no provider account (activation prerequisite)`, {
      organizationId: task.organization_id, platform: task.platform, actionId: task.action_id,
    });
    await recordMetric('rpa_worker', 'rpa_session_account_unbound', 1, 'count', {
      organization_id: task.organization_id, platform: task.platform, action_id: task.action_id,
    }).catch(() => undefined);
    return { success: false, error: RPA_SESSION_ACCOUNT_UNBOUND };
  }
  // Review2 S3-5: keep the version restored, so a login-wall wipe is fenced on it.
  const restored = await restoreRpaSession(sessionKey);
  if (restored.ok === false) {
    return { success: false, error: 'RPA_NO_SESSION' };
  }
  const storageState = restored.state;

  const cancelled = makeCancellationChecker(task.action_id);

  let browser: any = null;
  let context: any = null;
  let page: any = null;
  let platformId: string | null = null;
  // Set just before the first state-changing interaction (see runStep).
  let interacted = false;
  const markInteracted = () => { interacted = true; };
  const unknownOutcome = (cause: string): RpaResult => ({
    success: false,
    outcome_unknown: true,
    error: `RPA_OUTCOME_UNKNOWN:${cause.split(/\r?\n/)[0].slice(0, 300)}`,
  });
  try {
    await checkpoint(cancelled);
    browser = await launchBrowser({ purpose: 'rpa-script', playwright: pw });
    context = await browser.newContext({ storageState });
    page = await context.newPage();

    await checkpoint(cancelled);
    await page.goto(script.targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(500);

    // Login wall: the restored session is no longer authenticated. Nothing has been
    // touched yet, so this is a definite failure; the stored session is wiped and the
    // account needs a new login (reauth_required).
    const landedUrl = typeof page.url === 'function' ? page.url() : null;
    if (detectLoginWall(task.platform, { url: landedUrl }).loginWall) {
      await markRpaSessionReauthRequired(sessionKey, 'login_wall', { source: 'rpa_runner' }, restored.version);
      return { success: false, error: 'RPA_SESSION_LOGIN_WALL' };
    }

    // Workstream B (activation prerequisite 1, worker side): the account logged in on the page must BE the bound
    // provider account before anything is touched. A different account -> the session is wiped (fenced on the
    // restored version, reauth_required) and the task refused; no readable identity, or no identity probe for the
    // platform -> refused, nothing wiped. All definite failures: nothing was interacted with.
    const identity = await verifyRpaSessionIdentity(task.platform, sessionKey.providerAccountId, page);
    if (identity.verdict === 'mismatch') {
      await markRpaSessionReauthRequired(sessionKey, 'account_mismatch', { source: 'rpa_runner' }, restored.version);
      return { success: false, error: identity.code };
    }
    if (identity.verdict !== 'match') {
      console.warn(`[rpaPlaywrightRunner] ${identity.code}: restored session not used`, {
        organizationId: task.organization_id, platform: task.platform, actionId: task.action_id,
      });
      return { success: false, error: identity.code };
    }

    for (const step of script.steps) {
      await runStep(page, step, cancelled, markInteracted);
    }
    platformId = (page as any).__extractedPlatformId ?? null;

    // Post-condition
    let confirmed = true;
    if (script.postCondition?.kind === 'selector_visible') {
      await checkpoint(cancelled);
      const ok = await waitForAny(page, script.postCondition.selectors, {
        perAttemptMs: script.postCondition.timeout ?? 5_000,
        textHeuristics: script.postCondition.textHeuristics,
      });
      confirmed = ok;
    }

    // Screenshot → durable storage
    let screenshotPath: string | undefined;
    let screenshotUrl: string | null = null;
    try {
      const buf: Buffer = await page.screenshot({ fullPage: false });
      const saved = await saveRpaArtifact({
        action_id: task.action_id,
        organization_id: task.organization_id,
        platform: task.platform,
        action_type: task.action_type,
        buffer: buf,
        kind: 'screenshot',
        ext: 'png',
      });
      if (saved) {
        screenshotPath = saved.object_path;
        screenshotUrl = saved.public_url ?? null;
      }
      // Best-effort local mirror for offline debugging
      try {
        const dir = process.env.RPA_SCREENSHOT_DIR || path.join(process.cwd(), 'tmp', 'rpa-screenshots');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, `${task.action_id}.png`), buf);
      } catch { /* mirror is optional */ }
    } catch { /* screenshots are audit-only */ }

    if (!confirmed) {
      // After an interaction a missed confirmation does not prove the action
      // failed (the reply may be posted, the like toggled): unknown, never
      // retried. Without any interaction it stays a definite failure.
      return {
        ...(interacted ? unknownOutcome('RPA_POST_CONDITION_FAILED') : { success: false, error: 'RPA_POST_CONDITION_FAILED' }),
        screenshot_path: screenshotPath,
        screenshot_url: screenshotUrl ?? undefined,
      };
    }
    return {
      success: true,
      screenshot_path: screenshotPath,
      screenshot_url: screenshotUrl ?? undefined,
      platform_id: platformId ?? undefined,
    };
  } catch (err: any) {
    if (err instanceof RpaCancelledError) {
      return interacted ? unknownOutcome('RPA_CANCELLED') : { success: false, error: 'RPA_CANCELLED' };
    }
    const msg = String(err?.message || 'RPA_SCRIPT_FAILED');
    // A crash / lost response after the first interaction is an UNKNOWN
    // outcome, not a failure: retrying it could double-post or un-like.
    if (interacted) return unknownOutcome(msg);
    return { success: false, error: msg };
  } finally {
    // Bounded and never throws: a close that throws or hangs cannot skip the
    // browser close, and a browser that will not close is force-killed.
    await releaseBrowserResources({ page, context, browser });
  }
}
