/**
 * G D4 C-9 ("check every other consumer of reply.ts's answers"): besides useReply and ReplyComposer, two pages POST
 * /api/engagement/reply themselves - pages/engagement-inbox.tsx and pages/whatsapp/inbox.tsx. Both did
 *   if (!res.ok) throw new Error(data.error ?? 'Reply failed');  ...  setReplySuccess(true)
 * so an OUTCOME_UNKNOWN answer became a red "OUTCOME_UNKNOWN" error with the text kept (resend invitation), and a 202
 * QUEUED answer became "sent" (status collapse). Both now classify the answer with ONE shared function.
 * The pages are too large to mount here, so their use of it is a source pin with a failing control on mutated copies.
 * No server / bulk consumer reads reply.ts's codes (grep: PLATFORM_EXECUTION_FAILED appears only in reply.ts and
 * like.ts's own answer; the bulk paths call the executor directly).
 */
import fs from 'fs';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const outcome = require('../../../lib/engagement/replyOutcome');

describe('classifyReplyResponse: one reading of /api/engagement/reply answers', () => {
  it('200 executed -> sent', () => {
    expect(outcome.classifyReplyResponse(200, { success: true, status: 'executed' })).toBe('sent');
  });
  it('202 / queued / browser mode -> queued (never "sent")', () => {
    expect(outcome.classifyReplyResponse(202, { success: true, status: 'queued', mode: 'browser' })).toBe('queued');
    expect(outcome.classifyReplyResponse(200, { success: true, status: 'queued' })).toBe('queued');
  });
  it('non-2xx with code OUTCOME_UNKNOWN (or outcome_unknown: true) -> outcome_unknown (never "failed")', () => {
    expect(outcome.classifyReplyResponse(502, { error: 'OUTCOME_UNKNOWN', code: 'OUTCOME_UNKNOWN', outcome_unknown: true })).toBe('outcome_unknown');
    expect(outcome.classifyReplyResponse(502, { outcome_unknown: true })).toBe('outcome_unknown');
  });
  it('CONTROL: a real failure -> failed; a 2xx that is not executed / queued -> unknown, never sent', () => {
    expect(outcome.classifyReplyResponse(502, { code: 'PLATFORM_EXECUTION_FAILED', error: 'x' })).toBe('failed');
    expect(outcome.classifyReplyResponse(400, { error: 'bad' })).toBe('failed');
    expect(outcome.classifyReplyResponse(200, { success: true, status: 'something_else' })).toBe('outcome_unknown');
  });
  it('the messages say "may already have been sent" / "queued" and point to a check before resending', () => {
    expect(outcome.REPLY_MAY_HAVE_BEEN_SENT_MESSAGE).toMatch(/may already have been sent/i);
    expect(outcome.REPLY_MAY_HAVE_BEEN_SENT_MESSAGE).toMatch(/before sending it again/i);
    expect(outcome.REPLY_QUEUED_MESSAGE).toMatch(/queued/i);
  });
});

// ---- G D5 C-13 (lost-response class): only 4xx and the NAMED pre-execution codes are 'failed' ----------------------
describe('C-13: any other 5xx, an unparsable body or a rejected fetch is outcome_unknown', () => {
  it.each([
    ['the route catch-all 500', 500, { error: 'boom' }],
    ['a gateway 502 with an HTML body (unparsable -> null)', 502, null],
    ['a 504 timeout with an empty body', 504, null],
    ['a 503 with no named pre-execution code', 503, { error: 'Service Unavailable' }],
    ['a 2xx with an unparsable body', 200, null],
  ])('%s -> outcome_unknown', (_n, status, body) => {
    expect(outcome.classifyReplyResponse(status, body)).toBe('outcome_unknown');
  });
  it.each([
    ['400 (any 4xx)', 400, { error: 'reply_text required' }],
    ['400 with an unparsable body', 400, null],
    ['400 ACTION_NOT_SUPPORTED', 400, { code: 'ACTION_NOT_SUPPORTED' }],
    ['403 CONTACT_SUPPRESSED', 403, { code: 'CONTACT_SUPPRESSED' }],
    ['409 THREAD_NOT_ACTIONABLE', 409, { code: 'THREAD_NOT_ACTIONABLE' }],
    ['502 PLATFORM_EXECUTION_FAILED', 502, { code: 'PLATFORM_EXECUTION_FAILED', error: 'x' }],
    ['503 CONTACT_GOVERNANCE_UNAVAILABLE (code)', 503, { code: 'CONTACT_GOVERNANCE_UNAVAILABLE' }],
    ['503 CONTACT_GOVERNANCE_UNAVAILABLE (error only, l.460/467)', 503, { error: 'CONTACT_GOVERNANCE_UNAVAILABLE', retryable: true }],
    ['503 SIGNAL_LOOKUP_FAILED', 503, { code: 'SIGNAL_LOOKUP_FAILED' }],
    ['503 CAMPAIGN_LOOKUP_ERROR', 503, { code: 'CAMPAIGN_LOOKUP_ERROR' }],
    ['503 AI_DRAFT_LOOKUP_ERROR', 503, { code: 'AI_DRAFT_LOOKUP_ERROR' }],
    ['500 AI_DRAFT_APPROVE_FAILED (before execution)', 500, { code: 'AI_DRAFT_APPROVE_FAILED' }],
  ])('CONTROL: %s -> failed', (_n, status, body) => {
    expect(outcome.classifyReplyResponse(status, body)).toBe('failed');
  });
  it('CONTROL: the route\'s 200 executed -> sent', () => {
    expect(outcome.classifyReplyResponse(200, { success: true, status: 'executed', confirmed: true })).toBe('sent');
  });
});

describe('sendReplyRequest: the network layer never turns a lost response into "failed"', () => {
  const body = { organization_id: 'o', message_id: 'm', reply_text: 'hi', platform: 'linkedin' };
  it('a rejected fetch (network drop) -> outcome_unknown', async () => {
    const r = await outcome.sendReplyRequest(body, async () => { throw new TypeError('Failed to fetch'); });
    expect(r).toMatchObject({ kind: 'outcome_unknown', status: null });
  });
  it('a 502 whose body is HTML -> outcome_unknown (the parse failure is caught)', async () => {
    const r = await outcome.sendReplyRequest(body, async () => ({ status: 502, ok: false, json: async () => { throw new SyntaxError('Unexpected token <'); } }) as any);
    expect(r).toMatchObject({ kind: 'outcome_unknown', status: 502 });
  });
  it('CONTROL: 200 executed -> sent; 400 -> failed (with the body)', async () => {
    const ok = await outcome.sendReplyRequest(body, async () => ({ status: 200, ok: true, json: async () => ({ success: true, status: 'executed' }) }) as any);
    expect(ok.kind).toBe('sent');
    const bad = await outcome.sendReplyRequest(body, async () => ({ status: 400, ok: false, json: async () => ({ error: 'nope' }) }) as any);
    expect(bad).toMatchObject({ kind: 'failed', json: { error: 'nope' } });
  });
  it('POSTs the body as JSON to /api/engagement/reply with credentials', async () => {
    const f = jest.fn(async () => ({ status: 200, ok: true, json: async () => ({ success: true, status: 'executed' }) }) as any);
    await outcome.sendReplyRequest(body, f);
    expect(f).toHaveBeenCalledWith('/api/engagement/reply', expect.objectContaining({ method: 'POST', credentials: 'include', body: JSON.stringify(body) }));
  });
});

// ---- G D5 C-12: the page branch is ONE helper both pages call ------------------------------------------------------
describe('replyPageOutcome: kind -> success / amber notice / red error', () => {
  it('sent -> success', () => {
    expect(outcome.replyPageOutcome({ kind: 'sent', status: 200, json: {} })).toEqual({ kind: 'sent' });
  });
  it('queued -> amber notice (never success)', () => {
    expect(outcome.replyPageOutcome({ kind: 'queued', status: 202, json: {} })).toEqual({ kind: 'notice', message: outcome.REPLY_QUEUED_MESSAGE });
  });
  it('outcome_unknown -> amber notice (never a red failure)', () => {
    expect(outcome.replyPageOutcome({ kind: 'outcome_unknown', status: null, json: null })).toEqual({ kind: 'notice', message: outcome.REPLY_MAY_HAVE_BEEN_SENT_MESSAGE });
  });
  it('failed -> red error with the server\'s words (fallback "Reply failed")', () => {
    expect(outcome.replyPageOutcome({ kind: 'failed', status: 400, json: { error: 'not supported' } })).toEqual({ kind: 'error', message: 'not supported' });
    expect(outcome.replyPageOutcome({ kind: 'failed', status: 400, json: null })).toEqual({ kind: 'error', message: 'Reply failed' });
  });
});

const ROOT = path.resolve(__dirname, '../../..');
const PAGES = ['pages/engagement-inbox.tsx', 'pages/whatsapp/inbox.tsx'];
// Wired: the request goes through sendReplyRequest, the branch through replyPageOutcome, a notice is shown amber from
// its own state, and no bare res.json() / res.ok reading of the reply answer remains.
const wired = (src: string) =>
  /const \{ sent, disposition \} = await sendDraftReply\(/.test(src) && /replyPageOutcome\(sent\)/.test(src)
  // G D6 C-15 (K12b): the notice line's RENDER CONDITION is exactly the notice state (a `false && ...` cannot hide it)
  && /\{replyNotice && !replyError && \(\s*\n\s*<p className="text-xs text-amber-[0-9]+[^"]*" role="alert" data-testid="reply-notice">\{replyNotice\}/.test(src)
  && /if \(outcome\.kind === 'notice'\) \{\s*setReplyNotice\(outcome\.message\);/.test(src)
  && /text-amber-[0-9]+[^>]*>\{replyNotice\}/.test(src)
  && !/fetch\('\/api\/engagement\/reply'/.test(src);

describe('the two pages use sendReplyRequest + replyPageOutcome, and show a notice amber', () => {
  it.each(PAGES)('%s', (p) => {
    expect(wired(fs.readFileSync(path.join(ROOT, p), 'utf8'))).toBe(true);
  });
  it('CONTROL: the pin fails on mutated copies (notice shown red; notice ignored; a bare fetch)', () => {
    const good = fs.readFileSync(path.join(ROOT, PAGES[0]), 'utf8');
    expect(wired(good.replace(/text-amber-([0-9]+)([^>]*>\{replyNotice\})/, 'text-red-$1$2'))).toBe(false);
    expect(wired(good.replace(/if \(outcome\.kind === 'notice'\) \{\s*setReplyNotice\(outcome\.message\);/, "if (false) {"))).toBe(false);
    expect(wired(good + "\nfetch('/api/engagement/reply', {});")).toBe(false);
    // C-15: K12b - the render condition short-circuited
    expect(wired(good.replace('{replyNotice && !replyError && (', '{false && replyNotice && !replyError && ('))).toBe(false);
  });
});

// G D6 C-14: an accepted-but-unconfirmed post is its own kind - never sent, never failed
describe('C-14: sent_unverified -> sent_unconfirmed (amber "posted but not confirmed")', () => {
  it('200 { success, status: sent_unverified, confirmed: false } -> sent_unconfirmed', () => {
    expect(outcome.classifyReplyResponse(200, { success: true, status: 'sent_unverified', confirmed: false })).toBe('sent_unconfirmed');
  });
  it('the page outcome is an amber notice saying it was posted but not confirmed - check before resending', () => {
    const o = outcome.replyPageOutcome({ kind: 'sent_unconfirmed', status: 200, json: {} });
    expect(o.kind).toBe('notice');
    expect(o.message).toMatch(/posted but not confirmed/i);
    expect(o.message).toMatch(/before sending it again/i);
  });
  it('REVERSE-ERROR CONTROLS: a definite failure is never sent; only executed + success is sent', () => {
    expect(outcome.classifyReplyResponse(502, { code: 'PLATFORM_EXECUTION_FAILED' })).toBe('failed');
    expect(outcome.classifyReplyResponse(200, { success: true, status: 'executed' })).toBe('sent');
    expect(outcome.classifyReplyResponse(200, { success: false, status: 'sent_unverified' })).toBe('outcome_unknown');
  });
});

// G D11 C-27 / K4 + C-26: the client classification of 409 IDEMPOTENCY_KEY_REUSED
describe('K4: 409 IDEMPOTENCY_KEY_REUSED is never outcome_unknown (which would keep the key and 409 forever)', () => {
  it('prior_posted:true -> already_posted (amber, renew + clear: the reply exists)', () => {
    expect(outcome.classifyReplyResponse(409, { code: 'IDEMPOTENCY_KEY_REUSED', prior_posted: true })).toBe('already_posted');
    expect(outcome.replyDraftDisposition('already_posted')).toEqual({ renewKey: true, clearText: true });
  });
  it('prior_posted:false / absent -> failed (red, renew: nothing was sent under the new text)', () => {
    expect(outcome.classifyReplyResponse(409, { code: 'IDEMPOTENCY_KEY_REUSED', prior_posted: false })).toBe('failed');
    expect(outcome.classifyReplyResponse(409, { code: 'IDEMPOTENCY_KEY_REUSED' })).toBe('failed');
  });
  it('neither is ever outcome_unknown', () => {
    for (const b of [{ code: 'IDEMPOTENCY_KEY_REUSED' }, { code: 'IDEMPOTENCY_KEY_REUSED', prior_posted: true }]) {
      expect(outcome.classifyReplyResponse(409, b)).not.toBe('outcome_unknown');
    }
  });
});
