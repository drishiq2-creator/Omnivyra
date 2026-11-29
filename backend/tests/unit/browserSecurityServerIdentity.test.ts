/**
 * Agent E (security review MEDIUM 2) - the member read from the SERVER's bytes in Node (browserSecurity/serverIdentity)
 * and its reconciliation with the untrusted DOM-derived member. PURE. Every refusal has an accepted CONTROL.
 */
import { codeBlocksOf, decodeHtmlEntities, IDENTITY_BLOCK_MAX_CHARS, memberFromServerBytes, reconcileMember } from '../../services/browserSecurity/serverIdentity';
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

describe('re-review LOW 4: the identity work is bounded before parsing and in time', () => {
  it('a block over the per-block cap is ignored before JSON.parse; control: the same record under the cap is read', () => {
    const padded = (n: number) => JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: A }, pad: 'x'.repeat(n) });
    expect(memberFromServerBytes({ documentHtml: null, meJson: [padded(IDENTITY_BLOCK_MAX_CHARS)] })).toBeNull();
    expect(memberFromServerBytes({ documentHtml: null, meJson: [padded(1_000)] })).toBe(A);
  });
  it('blocks that never mention fsd_profile are skipped before parsing (thousands of large decoys cost no parse)', () => {
    const decoy = JSON.stringify({ data: { $type: 'x', blob: 'y'.repeat(1_000_000) } });
    const t = Date.now();
    expect(memberFromServerBytes({ documentHtml: null, meJson: Array.from({ length: 50 }, () => decoy).concat([me(A)]) })).toBe(A);
    expect(Date.now() - t).toBeLessThan(2_000);
  });
  it('a pathological body is bounded in TIME (the vm timeout): worst case well under the drive budget, answer null or a member, never a hang', () => {
    // many deep candidate records, each mentioning fsd_profile, up to the total cap
    const deep = (i: number) => `{"data":{"$type":"com.linkedin.voyager.common.Me","dashEntityUrn":"urn:li:fsd_profile:ACoAAAx${i}"},"included":[${'{"a":1},'.repeat(150_000)}{"a":1}]}`;
    const t = Date.now();
    const out = memberFromServerBytes({ documentHtml: null, meJson: Array.from({ length: 6 }, (_x, i) => deep(i)) });
    expect(Date.now() - t).toBeLessThan(3_000);
    expect(out === null || typeof out === 'string').toBe(true);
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
