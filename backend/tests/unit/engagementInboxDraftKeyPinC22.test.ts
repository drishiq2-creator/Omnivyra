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
// G D10 C-24: the page's send step is the shared, unit-tested sendDraftReply; the page itself never touches the key
// (no keyFor / renew of its own - a renew before the send or an extra renew, J5 / J5b, cannot be added unseen).
const wired = (src: string) =>
  /const draftKey = useReplyDraftKey\(/.test(src)
  && /await sendDraftReply\(\{ draftKey, text: [^}]*body/.test(src)
  && !/draftKey\.renew\(/.test(src)
  && !/draftKey\.keyFor\(/.test(src)
  && !/sendReplyRequest\(/.test(src);

it('engagement-inbox sends through sendDraftReply with the shared draft key, and never handles the key itself', () => {
  expect(wired(SRC)).toBe(true);
});
it('CONTROL: J5 (a renew before the send), J5b (an extra renew after it) and a direct request all fail the pin', () => {
  expect(wired(SRC.replace('await sendDraftReply({', 'draftKey.renew(replyText.trim());\n      await sendDraftReply({'))).toBe(false);
  expect(wired(SRC + "\n// draftKey.renew(replyText.trim());")).toBe(false);
  expect(wired(SRC + "\nconst x = sendReplyRequest({});")).toBe(false);
  expect(wired(SRC.replace(/const draftKey = useReplyDraftKey\(/, 'const draftKey = makeKeys('))).toBe(false);
});
