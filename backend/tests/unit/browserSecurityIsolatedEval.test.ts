/**
 * Agent E - the isolated-world evaluator's own contract (browserSecurity/isolatedPageEval.ts), over CDP doubles.
 * PURE (no browser): every failure mode is a reason, never a value; each has an accepted CONTROL.
 * The isolation itself is proven against real Chromium in browserSecurityAdversarial.test.ts.
 */
import {
  acceptIsolatedValue, createIsolatedEvaluator, isolatedExpression, ISOLATED_OVERSIZED, type CdpLike,
} from '../../services/browserSecurity/isolatedPageEval';

/** A CDP double that evaluates the wrapped expression with the real JS engine (no page). */
function cdpEval(over: Partial<Record<string, (p: any) => any>> = {}): CdpLike & { calls: Array<{ method: string; params: any }> } {
  const calls: Array<{ method: string; params: any }> = [];
  return {
    calls,
    async send(method: string, params: any = {}) {
      calls.push({ method, params });
      if (over[method]) return over[method]!(params);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 11 };
      if (method === 'Runtime.evaluate') {
        // eslint-disable-next-line no-eval
        try { return { result: { type: 'string', value: (0, eval)(params.expression) } }; } catch { return { exceptionDetails: {} }; }
      }
      throw new Error(method);
    },
  };
}

describe('createIsolatedEvaluator', () => {
  it('CONTROL: a value comes back as ONE JSON string, from a FRESH world with universal access OFF, bounded by a timeout', async () => {
    const cdp = cdpEval();
    const ev = createIsolatedEvaluator(cdp, { deadlineMs: 2_000 });
    expect(await ev.evaluateJson('({ a: 1, b: [2] })')).toEqual({ ok: true, json: '{"a":1,"b":[2]}' });
    await ev.evaluateJson('1');
    const worlds = cdp.calls.filter((c) => c.method === 'Page.createIsolatedWorld');
    expect(worlds).toHaveLength(2);
    expect(worlds[0].params).toMatchObject({ frameId: 'F1', grantUniveralAccess: false });
    expect(worlds[0].params.worldName).not.toBe(worlds[1].params.worldName);
    const evals = cdp.calls.filter((c) => c.method === 'Runtime.evaluate');
    expect(evals[0].params).toMatchObject({ contextId: 11, returnByValue: true, awaitPromise: false, userGesture: false, timeout: 2_000 });
  });
  it.each([
    ['no CDP session (a raw page)', null, 'isolation_unavailable'],
    ['the frame tree is unreadable', cdpEval({ 'Page.getFrameTree': () => { throw new Error('x'); } }), 'world_failed'],
    ['no world id', cdpEval({ 'Page.createIsolatedWorld': () => ({}) }), 'world_failed'],
    ['the world was destroyed by a navigation', cdpEval({ 'Runtime.evaluate': () => { throw new Error('Execution context was destroyed'); } }), 'exception'],
    ['an exception in the world', cdpEval({ 'Runtime.evaluate': () => ({ exceptionDetails: { text: 'boom' } }) }), 'exception'],
    ['a non-string value', cdpEval({ 'Runtime.evaluate': () => ({ result: { type: 'object', value: { a: 1 } } }) }), 'not_string'],
  ])('%s -> { ok: false, %s }', async (_n, cdp, reason) => {
    expect(await createIsolatedEvaluator(cdp as never).evaluateJson('1')).toEqual({ ok: false, reason });
  });
  it('an oversized result is refused in the world (sentinel) and again in Node; control: just under the cap', async () => {
    const ev = createIsolatedEvaluator(cdpEval(), { maxChars: 1_000 });
    expect(await ev.evaluateJson("'x'.repeat(2000)")).toEqual({ ok: false, reason: 'oversized' });
    expect(await ev.evaluateJson("'x'.repeat(990)")).toMatchObject({ ok: true });
    expect(acceptIsolatedValue('y'.repeat(1_001), 1_000)).toEqual({ ok: false, reason: 'oversized' });
    expect(acceptIsolatedValue(ISOLATED_OVERSIZED, 1_000)).toEqual({ ok: false, reason: 'oversized' });
  });
  it('a hung page: the Node deadline answers "deadline" and calls onDeadline once; control: a prompt answer', async () => {
    const onDeadline = jest.fn();
    const hung = cdpEval({ 'Runtime.evaluate': () => new Promise(() => undefined) });
    const t = Date.now();
    expect(await createIsolatedEvaluator(hung, { deadlineMs: 200, onDeadline }).evaluateJson('1')).toEqual({ ok: false, reason: 'deadline' });
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(onDeadline).toHaveBeenCalledTimes(1);
    expect(await createIsolatedEvaluator(cdpEval(), { deadlineMs: 200, onDeadline }).evaluateJson('1')).toEqual({ ok: true, json: '1' });
  });
  it('isolatedExpression stringifies INSIDE the world and maps undefined to null', () => {
    // eslint-disable-next-line no-eval
    expect((0, eval)(isolatedExpression('undefined'))).toBe('null');
    // eslint-disable-next-line no-eval
    expect((0, eval)(isolatedExpression('({ k: "v" })'))).toBe('{"k":"v"}');
  });
});
