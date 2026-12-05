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

const ROOT = path.resolve(__dirname, '../../..');
const PAGES = ['pages/engagement-inbox.tsx', 'pages/whatsapp/inbox.tsx'];
// A page is wired when it classifies the answer and never treats a bare res.ok as sent.
const wired = (src: string) =>
  /classifyReplyResponse\(res\.status,\s*data\)/.test(src)
  && !/if \(!res\.ok\) throw new Error\(data\.error \?\? 'Reply failed'\);\s*\n\s*setReplyText\(''\);/.test(src);

describe('the two pages that POST /api/engagement/reply themselves use the shared classification', () => {
  it.each(PAGES)('%s', (p) => {
    expect(wired(fs.readFileSync(path.join(ROOT, p), 'utf8'))).toBe(true);
  });
  it('CONTROL: the pin fails on the pre-fix shape', () => {
    const before = "      const data = await res.json();\n      if (!res.ok) throw new Error(data.error ?? 'Reply failed');\n      setReplyText('');\n";
    expect(wired(before)).toBe(false);
  });
});
