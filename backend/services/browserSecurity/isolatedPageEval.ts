import { randomUUID } from 'crypto';

/**
 * Agent E (RESULT-REPORTING.md section 2): evaluate OUR page script in a CDP ISOLATED WORLD, never in the page's main
 * world.
 *
 * Why: page.evaluate runs in the page's main world, where any page script can override built-ins (JSON, Array, Set,
 * RegExp, querySelectorAll...), define accessor traps on our globals or poison DOM prototypes, and so forge what the
 * reader returns. An isolated world (Page.createIsolatedWorld - the mechanism behind the extension's content scripts)
 * has its own JS heap and its own DOM wrappers over the SAME document: page expandos, prototype overrides and fake
 * globals are invisible to it.
 *
 *   1. Page.getFrameTree                   -> the main frame id
 *   2. Page.createIsolatedWorld            a FRESH world per call (a random name), grantUniveralAccess FALSE
 *   3. Runtime.evaluate(contextId)         the expression wrapped by isolatedExpression(): JSON.stringify runs INSIDE
 *                                          the world (pristine) and the world returns ONE string, size-checked there
 *                                          and again here; returnByValue, silent, no user gesture, a timeout
 *   4. a Node-side deadline (Runtime.evaluate's timeout cannot fire while a page busy-loop holds the renderer thread):
 *      on expiry the result is 'deadline' and onDeadline runs (the caller closes the page: it is never reused).
 *
 * Never throws. Every failure is a reason; the caller maps EVERY failure to "page unconfirmed" (fail closed).
 * LIMITS (stated): Chromium only (CDP); the DOM itself is page-controlled; a navigation during evaluation destroys the
 * world (-> 'exception' / 'world_failed').
 */

/** The CDP session surface used (a structural subset of Playwright's CDPSession). */
export interface CdpLike {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  detach?(): Promise<void>;
}

export const ISOLATED_RESULT_MAX_CHARS = 262_144;
export const ISOLATED_EVAL_DEADLINE_MS = 10_000;
/** The in-world sentinel for "the result was larger than the cap" (never valid JSON, so it can never parse as data). */
export const ISOLATED_OVERSIZED = 'OMNIVYRA_RESULT_OVERSIZED';

export type IsolatedEvalFailure = 'isolation_unavailable' | 'world_failed' | 'deadline' | 'exception' | 'not_string' | 'oversized';
export type IsolatedEvalResult =
  | { readonly ok: true; readonly json: string }
  | { readonly ok: false; readonly reason: IsolatedEvalFailure };

export interface IsolatedEvaluator {
  /** Evaluate `expression` in a fresh isolated world; the value comes back as ONE JSON string, or a failure reason. */
  evaluateJson(expression: string): Promise<IsolatedEvalResult>;
}

export interface IsolatedEvaluatorOptions {
  readonly deadlineMs?: number;
  readonly maxChars?: number;
  /** Called once when a deadline expires (the page is considered hung: the caller closes it). */
  readonly onDeadline?: () => void;
}

const boundedInt = (v: unknown, dflt: number, max: number) =>
  (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max ? v : dflt);

/** PURE: the expression evaluated in the world. JSON.stringify and the size check run INSIDE the world. */
export function isolatedExpression(expression: string, maxChars: number = ISOLATED_RESULT_MAX_CHARS): string {
  const max = boundedInt(maxChars, ISOLATED_RESULT_MAX_CHARS, ISOLATED_RESULT_MAX_CHARS);
  return '(function () {\n'
    + `  var __omnivyraValue = (${expression}\n);\n`
    + '  var __omnivyraJson = JSON.stringify(__omnivyraValue === undefined ? null : __omnivyraValue);\n'
    + '  if (typeof __omnivyraJson !== "string") return null;\n'
    + `  return __omnivyraJson.length <= ${max} ? __omnivyraJson : ${JSON.stringify(ISOLATED_OVERSIZED)};\n`
    + '})()';
}

/** PURE: the Node-side acceptance of what the world returned. */
export function acceptIsolatedValue(value: unknown, maxChars: number = ISOLATED_RESULT_MAX_CHARS): IsolatedEvalResult {
  const max = boundedInt(maxChars, ISOLATED_RESULT_MAX_CHARS, ISOLATED_RESULT_MAX_CHARS);
  if (typeof value !== 'string') return { ok: false, reason: 'not_string' };
  if (value === ISOLATED_OVERSIZED || value.length > max) return { ok: false, reason: 'oversized' };
  return { ok: true, json: value };
}

/** An evaluator over a CDP session of ONE page. A null session is "isolation unavailable" (fail closed). */
export function createIsolatedEvaluator(cdp: CdpLike | null | undefined, opts: IsolatedEvaluatorOptions = {}): IsolatedEvaluator {
  const deadlineMs = boundedInt(opts.deadlineMs, ISOLATED_EVAL_DEADLINE_MS, 120_000);
  const maxChars = boundedInt(opts.maxChars, ISOLATED_RESULT_MAX_CHARS, ISOLATED_RESULT_MAX_CHARS);
  let deadlineFired = false;

  const run = async (expression: string): Promise<IsolatedEvalResult> => {
    if (!cdp || typeof cdp.send !== 'function') return { ok: false, reason: 'isolation_unavailable' };
    let frameId: unknown;
    try {
      const tree = await cdp.send('Page.getFrameTree');
      frameId = tree?.frameTree?.frame?.id;
    } catch { return { ok: false, reason: 'world_failed' }; }
    if (typeof frameId !== 'string' || !frameId) return { ok: false, reason: 'world_failed' };
    let contextId: unknown;
    try {
      const w = await cdp.send('Page.createIsolatedWorld', {
        frameId, worldName: `omnivyra-reader-${randomUUID()}`, grantUniveralAccess: false,
      });
      contextId = w?.executionContextId;
    } catch { return { ok: false, reason: 'world_failed' }; }
    if (typeof contextId !== 'number' || !Number.isInteger(contextId)) return { ok: false, reason: 'world_failed' };
    let r: any;
    try {
      r = await cdp.send('Runtime.evaluate', {
        expression: isolatedExpression(expression, maxChars), contextId, returnByValue: true, awaitPromise: false,
        silent: true, userGesture: false, timeout: deadlineMs,
      });
    } catch { return { ok: false, reason: 'exception' }; }
    if (!r || r.exceptionDetails) return { ok: false, reason: 'exception' };
    return acceptIsolatedValue(r.result?.value, maxChars);
  };

  return {
    async evaluateJson(expression: string): Promise<IsolatedEvalResult> {
      if (typeof expression !== 'string' || !expression) return { ok: false, reason: 'exception' };
      let timer: ReturnType<typeof setTimeout> | null = null;
      const deadline = new Promise<IsolatedEvalResult>((resolve) => {
        timer = setTimeout(() => {
          if (!deadlineFired) { deadlineFired = true; try { opts.onDeadline?.(); } catch { /* never throws */ } }
          resolve({ ok: false, reason: 'deadline' });
        }, deadlineMs);
      });
      try {
        return await Promise.race([run(expression).catch((): IsolatedEvalResult => ({ ok: false, reason: 'exception' })), deadline]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
