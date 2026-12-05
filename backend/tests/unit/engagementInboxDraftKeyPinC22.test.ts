/**
 * G D9 C-22: pages/engagement-inbox.tsx sent no idempotency key, so it stayed exposed to G's states (a) the
 * PERSIST_FAILED leftover and (b) a silently executed prior. It now uses the SHARED draft key (hooks/useReplyDraftKey)
 * and the SHARED disposition (replyDraftDisposition) exactly as ReplyComposer and the WhatsApp page (the latter is
 * pinned by a rendered test). The page is too large to mount, so this is a source pin with failing controls on mutated
 * copies.
 */
import fs from 'fs';
import path from 'path';

const SRC = fs.readFileSync(path.resolve(__dirname, '../../../pages/engagement-inbox.tsx'), 'utf8');
const wired = (src: string) =>
  /const draftKey = useReplyDraftKey\(/.test(src)
  && /idempotency_key: draftKey\.keyFor\(/.test(src)
  && /replyDraftDisposition\(sent\.kind\)/.test(src)
  && /if \(disposition\.renewKey\) draftKey\.renew\(/.test(src);

it('engagement-inbox mints / reuses / renews the shared draft key', () => {
  expect(wired(SRC)).toBe(true);
});
it('CONTROL: the pin fails when the key is not sent, not reused (no hook) or never renewed', () => {
  expect(wired(SRC.replace(/idempotency_key: draftKey\.keyFor\(/, 'idempotency_key_unused: draftKey.keyFor('))).toBe(false);
  expect(wired(SRC.replace(/const draftKey = useReplyDraftKey\(/, 'const draftKey = makeKeys('))).toBe(false);
  expect(wired(SRC.replace(/if \(disposition\.renewKey\) draftKey\.renew\(/, 'if (false) draftKey.renew('))).toBe(false);
});
