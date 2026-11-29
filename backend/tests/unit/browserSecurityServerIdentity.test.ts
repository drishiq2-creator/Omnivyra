/**
 * Agent E (security review MEDIUM 2) - the member read from the SERVER's bytes in Node (browserSecurity/serverIdentity)
 * and its reconciliation with the untrusted DOM-derived member. PURE. Every refusal has an accepted CONTROL.
 */
import { codeBlocksOf, decodeHtmlEntities, memberFromServerBytes, reconcileMember } from '../../services/browserSecurity/serverIdentity';
import { validateWorkerReadJson } from '../../services/browserSecurity/pageReadResult';

const A = 'urn:li:fsd_profile:ACoAAAboundMember0001';
const B = 'urn:li:fsd_profile:ACoAAAotherMember0002';
const me = (u: string) => JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u }, included: [] });
const escaped = (t: string) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const page = (codes: string[]) => `<!doctype html><html><body>${codes.map((c) => `<code style="display:none">${escaped(c)}</code>`).join('')}</body></html>`;

describe('memberFromServerBytes: THE reader rule over the server bytes', () => {
  it('CONTROL: the entity-escaped bootstrap of the document names the member', () => {
    expect(memberFromServerBytes({ documentHtml: page([me(A)]), meJson: [] })).toBe(A);
  });
  it('a captured voyager "me" JSON body names the member (no document identity needed)', () => {
    expect(memberFromServerBytes({ documentHtml: '<html></html>', meJson: [me(A)] })).toBe(A);
  });
  it.each([
    ['no bytes', null],
    ['no code block', { documentHtml: '<html><body>nothing</body></html>', meJson: [] }],
    ['two different members (no single identity)', { documentHtml: page([me(A), me(B)]), meJson: [] }],
    ['a Me record with a malformed urn', { documentHtml: page([me('urn:li:fsd_profile:x y')]), meJson: [] }],
    ['a non-Me record', { documentHtml: page([JSON.stringify({ data: { $type: 'com.linkedin.Other', dashEntityUrn: A } })]), meJson: [] }],
  ])('%s -> null', (_n, bytes) => {
    expect(memberFromServerBytes(bytes as never)).toBeNull();
  });
  it('a script in the served bytes is NEVER executed (it cannot change the reading); control: the same bytes read A', () => {
    const html = page([me(A)]).replace('<body>', `<body><script>globalThis.__ran = true; document.querySelector('code').textContent = ${JSON.stringify(me(B))};</script>`);
    expect(memberFromServerBytes({ documentHtml: html, meJson: [] })).toBe(A);
    expect((globalThis as Record<string, unknown>).__ran).toBeUndefined();
  });
  it('codeBlocksOf / decodeHtmlEntities', () => {
    expect(codeBlocksOf('<code a="1">&quot;x&quot;</code><CODE>&#x41;&#66;</CODE>')).toEqual(['"x"', 'AB']);
    expect(decodeHtmlEntities('&lt;&gt;&amp;&apos;&#39;&bogus;')).toBe("<>&''&bogus;");
  });
});

describe('reconcileMember: the server is trusted, the DOM can only refuse', () => {
  it('CONTROL: server A + DOM A or DOM absent -> A', () => {
    expect(reconcileMember(A, A)).toEqual({ member: A, conflict: false });
    expect(reconcileMember(A, null)).toEqual({ member: A, conflict: false });
  });
  it('server absent -> unreadable even when the DOM claims a member; server A + DOM B -> unreadable (conflict)', () => {
    expect(reconcileMember(null, A)).toEqual({ member: null, conflict: false });
    expect(reconcileMember(A, B)).toEqual({ member: null, conflict: true });
  });
});

describe('validateWorkerReadJson with the server member', () => {
  const read = { ok: true, outcome: 'read', leads: [], skipped: 0, source: { url_kind: 'lead_list', page_index: 0 }, has_next_page: false, list_total: 0, reader_version: 'snr-1' };
  const ctx = { maxLeads: 25, pageIndex: 0, actingMemberUrn: A };
  it('CONTROL: server A, DOM A -> read', () => {
    expect(validateWorkerReadJson(JSON.stringify({ r: read, m: A }), { ...ctx, serverMember: A })).toMatchObject({ kind: 'read' });
  });
  it('the DOM FORGED to the acting member while the server says another member -> MEMBER_MISMATCH (re-review LOW 1: mismatch BEFORE conflict), never read', () => {
    expect(validateWorkerReadJson(JSON.stringify({ r: read, m: A }), { ...ctx, serverMember: B })).toEqual({ kind: 'stop', outcome: 'refused', code: 'MEMBER_MISMATCH', readerVersion: 'snr-1' });
    // the conflict outcome still exists where it belongs: the server IS the acting member but the DOM claims another
    expect(validateWorkerReadJson(JSON.stringify({ r: read, m: B }), { ...ctx, serverMember: A })).toMatchObject({ kind: 'unknown', reason: 'member_conflict' });
    expect(validateWorkerReadJson(JSON.stringify({ r: read, m: B }), { ...ctx, serverMember: B })).toMatchObject({ kind: 'stop', code: 'MEMBER_MISMATCH' });
    // failing control: WITHOUT the server member, the forged DOM member alone would have been accepted
    expect(validateWorkerReadJson(JSON.stringify({ r: read, m: A }), ctx)).toMatchObject({ kind: 'read' });
  });
});
