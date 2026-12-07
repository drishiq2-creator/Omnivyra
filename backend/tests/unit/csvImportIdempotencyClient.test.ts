/**
 * CSV GA (B-2 / B-6, 2026-12-07) - the client's handling of the idempotent CSV POST.
 *
 *   409 IDEMPOTENCY_IN_PROGRESS  -> the chunk's outcome is UNKNOWN (it may be running), never a refusal; no re-send loop.
 *   401 (incl. IDEMPOTENCY_PRINCIPAL_REQUIRED) -> nothing ran; NOT a failure and NOT a refusal: `authRequired`, and
 *                                    the run stops so the wizard can ask for sign-in and resume.
 *   a replayed first answer for a re-sent chunk counts ONCE.
 *   CONTROLS: an ordinary 400, and 409 IDEMPOTENCY_CONFLICT, are still refusals.
 */
import { mergeRetryOutcomes, retryPositions, submitChunks } from '../../../lib/prospects/import/submitChunks';
import type { ImportOutcome } from '../../../lib/prospects/import/types';

type Body = { records: ReadonlyArray<Record<string, unknown>>; ingestionRunId: string };
type Answer = { ok: boolean; status: number; json: unknown };

const records = (n: number) => Array.from({ length: n }, (_, i) => ({ email: `p${i}@x.example` }));
const okAnswer = (body: Body): Answer => ({
  ok: true, status: 200,
  json: { succeeded: body.records.length, failed: 0, outcomes: body.records.map((r) => ({ externalId: String(r.email), ok: true })) },
});

function scripted(answers: Array<(body: Body) => Answer | Promise<Answer>>) {
  const calls: Body[] = [];
  const post = jest.fn(async (_c: string, body: Body) => {
    calls.push(body);
    const next = answers[calls.length - 1];
    if (!next) throw new Error('unexpected extra request');
    return next(body);
  });
  return { post, calls };
}

describe('409 IDEMPOTENCY_IN_PROGRESS', () => {
  it('RED-FIRST: the chunk is outcome-unknown, never failed or refused, and is not re-sent', async () => {
    const { post } = scripted([
      okAnswer,
      () => ({ ok: false, status: 409, json: { error: 'still running', code: 'IDEMPOTENCY_IN_PROGRESS' } }),
    ]);
    const r = await submitChunks({ companyId: 'c', records: records(4), ingestionRunId: 'run-1', chunkSize: 2, post: post as never });
    expect(post).toHaveBeenCalledTimes(2);
    expect(r.transportError).toBeNull();
    expect(r.failed).toBe(0);
    expect(r.succeeded).toBe(2);
    expect(r.unknownCount).toBe(2);
    expect(r.outcomes.slice(2)).toEqual([
      { externalId: null, ok: false, outcomeUnknown: true },
      { externalId: null, ok: false, outcomeUnknown: true },
    ]);
    expect(r.authRequired).toBe(false);
  });

  it('CONTROL: 409 IDEMPOTENCY_CONFLICT (same key, different payload) is a refusal', async () => {
    const { post } = scripted([() => ({ ok: false, status: 409, json: { error: 'conflict', code: 'IDEMPOTENCY_CONFLICT' } })]);
    const r = await submitChunks({ companyId: 'c', records: records(2), ingestionRunId: 'run-1', post: post as never });
    expect(r.transportError).toBe('conflict (IDEMPOTENCY_CONFLICT)');
    expect(r.unknownCount).toBe(0);
  });
});

describe('401: sign-in required, nothing ran', () => {
  it.each([
    ['IDEMPOTENCY_PRINCIPAL_REQUIRED', { error: 'sign in', code: 'IDEMPOTENCY_PRINCIPAL_REQUIRED' }],
    ['a plain 401', { error: 'Unauthorized' }],
  ])('RED-FIRST: %s -> authRequired, no failure, no refusal, no unknown, stops', async (_l, json) => {
    const { post } = scripted([okAnswer, () => ({ ok: false, status: 401, json })]);
    const r = await submitChunks({ companyId: 'c', records: records(6), ingestionRunId: 'run-1', chunkSize: 2, post: post as never });
    expect(post).toHaveBeenCalledTimes(2);
    expect(r.authRequired).toBe(true);
    expect(r.transportError).toBeNull();
    expect(r.failed).toBe(0);
    expect(r.unknownCount).toBe(0);
    // chunk 1 landed; nothing after it has an outcome (it was not run), so a resume sends exactly those
    expect(r.outcomes).toHaveLength(2);
    expect(r.recordsSent).toBe(2);
  });

  it('CONTROL: an ordinary 400 refusal is still a refusal, not a sign-in request', async () => {
    const { post } = scripted([() => ({ ok: false, status: 400, json: { error: 'records must be an array' } })]);
    const r = await submitChunks({ companyId: 'c', records: records(2), ingestionRunId: 'run-1', post: post as never });
    expect(r.transportError).toBe('records must be an array');
    expect(r.authRequired).toBe(false);
  });
});

describe('a replayed first answer counts once', () => {
  it('a lost chunk, re-sent and answered with the replay of its first answer, is counted once in the merged results', async () => {
    const first = scripted([() => { throw new Error('network'); }]);
    const r1 = await submitChunks({ companyId: 'c', records: records(2), ingestionRunId: 'run-1', post: first.post as never });
    expect(r1.unknownCount).toBe(2);

    const positions = retryPositions(2, r1.outcomes);
    expect(positions).toEqual([0, 1]);
    const replay = scripted([okAnswer]); // the server replays the first (successful) answer
    const r2 = await submitChunks({ companyId: 'c', records: positions.map((i) => records(2)[i]), ingestionRunId: 'run-1', post: replay.post as never });
    // the re-send is byte-identical, so the server-derived key (run id + records digest) is the same
    expect(replay.calls[0]).toEqual(first.calls[0]);
    const merged: ImportOutcome[] = mergeRetryOutcomes(r1.outcomes, positions, r2.outcomes);
    expect(merged.filter((o) => o.ok).length).toBe(2);
    expect(merged).toHaveLength(2);
  });
});
