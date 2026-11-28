/**
 * Agent E - the page-read result schema + validator (backend/services/browserSecurity/pageReadResult.ts;
 * RESULT-REPORTING.md section 4; register E-Q2). PURE: no browser.
 *
 * Every refusal is paired with a CONTROL that differs in the one attacked property and IS accepted, so a test cannot
 * pass because the validator refuses everything.
 */
import {
  parseUntrustedJson, validatePageEnvelope, validateReaderResultJson, validateReaderResultValue, validateWorkerReadJson,
  PAGE_READ_RESULT_MAX_CHARS,
} from '../../services/browserSecurity/pageReadResult';

const KEY = (i: number) => `ACwAAA${String(i).padStart(4, '0')}syntheticleadkey0000000`;
const lead = (i: number, extra: Record<string, unknown> = {}) => ({ lead_key: KEY(i), raw_urn: `urn:li:fs_salesProfile:(${KEY(i)},NAME_SEARCH,tok)`, full_name: `Lead ${i}`, ...extra });
const read = (leads: unknown[], extra: Record<string, unknown> = {}) => ({
  ok: true, outcome: 'read', leads, skipped: 0, source: { url_kind: 'lead_list', page_index: 0 }, has_next_page: true, list_total: 50, reader_version: 'snr-1', ...extra,
});
const CTX = { maxLeads: 25, pageIndex: 0 };
const URN = 'urn:li:fsd_profile:ACoAAAsyntheticMem01';

describe('parseUntrustedJson', () => {
  it('CONTROL: plain JSON parses', () => {
    expect(parseUntrustedJson(JSON.stringify(read([lead(1)])))).toMatchObject({ ok: true });
  });
  it.each([
    ['__proto__ at the top', '{"__proto__":{"ok":true},"a":1}'],
    ['__proto__ deep in a lead', JSON.stringify(read([lead(1)])).replace('"full_name"', '"__proto__":{"polluted":true},"full_name"')],
    ['constructor key', '{"constructor":{"prototype":{"x":1}}}'],
    ['prototype key', '{"a":{"prototype":1}}'],
  ])('a prototype key (%s) refuses the whole value - and pollutes nothing', (_n, json) => {
    expect(parseUntrustedJson(json)).toEqual({ ok: false, reason: 'forbidden_key' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).ok).toBeUndefined();
  });
  it('size cap (and control just under it), depth cap, non-strings', () => {
    const under = JSON.stringify({ s: 'x'.repeat(PAGE_READ_RESULT_MAX_CHARS - 20) });
    expect(parseUntrustedJson(under)).toMatchObject({ ok: true });
    expect(parseUntrustedJson(JSON.stringify({ s: 'x'.repeat(PAGE_READ_RESULT_MAX_CHARS) }))).toEqual({ ok: false, reason: 'size' });
    const deep = '['.repeat(50) + ']'.repeat(50);
    expect(parseUntrustedJson(deep)).toEqual({ ok: false, reason: 'too_deep' });
    expect(parseUntrustedJson('[[[]]]')).toMatchObject({ ok: true });
    expect(parseUntrustedJson({ ok: true })).toEqual({ ok: false, reason: 'not_string' });
    expect(parseUntrustedJson('not json')).toEqual({ ok: false, reason: 'not_json' });
  });
});

describe('validateReaderResultValue: the reader envelope', () => {
  it('CONTROL: the reader\'s own read result is accepted with its leads UNCHANGED (per-lead rules are fromWire\'s)', () => {
    const leads = [lead(1), lead(2), { lead_key: 'bad key with spaces', full_name: 'x' }];
    const v = validateReaderResultValue(read(leads), CTX);
    expect(v).toEqual({ kind: 'read', leads, hasNextPage: true, listTotal: 50, readerVersion: 'snr-1' });
  });
  it.each([
    ['leads above the reservation', read([lead(1), lead(2), lead(3)]), { maxLeads: 2, pageIndex: 0 }, 'leads_over_reservation'],
    ['leads not an array', read({ 0: lead(1) } as never), CTX, 'leads_not_array'],
    ['an extra top-level key', read([], { injected: 1 }), CTX, 'unexpected_key'],
    ['an unaccepted reader version', read([], { reader_version: 'snr-999' }), CTX, 'reader_version'],
    ['ok not a boolean', read([], { ok: 'true' }), CTX, 'ok_not_boolean'],
    ['has_next_page a string', read([], { has_next_page: 'yes' }), CTX, 'has_next_page'],
    ['list_total negative', read([], { list_total: -1 }), CTX, 'list_total'],
    ['list_total huge', read([], { list_total: 1e12 }), CTX, 'list_total'],
    ['source for another page', read([], { source: { url_kind: 'lead_list', page_index: 3 } }), CTX, 'source_page_index'],
    ['source with an extra key', read([], { source: { url_kind: 'lead_list', page_index: 0, x: 1 } }), CTX, 'source_key'],
    ['a read carrying an outcome code', read([], { outcome_code: 'MEMBER_MISMATCH' }), CTX, 'read_with_code'],
    ['an array instead of an object', [read([])], CTX, 'not_object'],
  ])('%s -> unknown/page_unconfirmed (%s)', (_n, r, ctx, reason) => {
    expect(validateReaderResultValue(r, ctx)).toMatchObject({ kind: 'unknown', unknownCode: 'page_unconfirmed', reason });
  });
  it('CONTROL for the reservation: exactly maxLeads is accepted', () => {
    expect(validateReaderResultValue(read([lead(1), lead(2)]), { maxLeads: 2, pageIndex: 0 })).toMatchObject({ kind: 'read' });
  });
  it('closed outcome/code pairs: the reader\'s own stops map; anything else is unconfirmed', () => {
    const stop = (outcome: string, code: string) => ({ ok: true, outcome, outcome_code: code, leads: [], has_next_page: null, list_total: null, reader_version: 'snr-1' });
    expect(validateReaderResultValue(stop('refused', 'MEMBER_MISMATCH'), CTX)).toEqual({ kind: 'stop', outcome: 'refused', code: 'MEMBER_MISMATCH', readerVersion: 'snr-1' });
    expect(validateReaderResultValue(stop('unknown', 'PAGE_NOT_RECOGNISED'), CTX)).toMatchObject({ kind: 'unknown', unknownCode: 'structure_unrecognised' });
    expect(validateReaderResultValue(stop('refused', 'NOT_A_CODE'), CTX)).toMatchObject({ kind: 'unknown', reason: 'outcome_code_pair' });
    expect(validateReaderResultValue(stop('completed', 'LOGIN_OR_CHECKPOINT'), CTX)).toMatchObject({ kind: 'unknown', reason: 'outcome_code_pair' });
    expect(validateReaderResultValue({ ...stop('rate_limited', 'LINKEDIN_RATE_NOTICE'), leads: [lead(1)] }, CTX)).toMatchObject({ kind: 'unknown', reason: 'stop_with_leads' });
  });
});

describe('validateWorkerReadJson: the isolated world\'s ONE string, member re-checked in Node', () => {
  const wrap = (r: unknown, m: unknown = URN) => JSON.stringify({ r, m });
  it('CONTROL: a read for the acting member is accepted', () => {
    expect(validateWorkerReadJson(wrap(read([lead(1)])), { ...CTX, actingMemberUrn: URN })).toMatchObject({ kind: 'read' });
  });
  it('a read whose page shows ANOTHER member -> MEMBER_MISMATCH stop (even if the reader said read)', () => {
    expect(validateWorkerReadJson(wrap(read([lead(1)]), 'urn:li:fsd_profile:ACoAAAintruderMem01'), { ...CTX, actingMemberUrn: URN }))
      .toEqual({ kind: 'stop', outcome: 'refused', code: 'MEMBER_MISMATCH', readerVersion: 'snr-1' });
    expect(validateWorkerReadJson(wrap(read([lead(1)]), null), { ...CTX, actingMemberUrn: URN })).toMatchObject({ kind: 'stop', code: 'MEMBER_MISMATCH' });
  });
  it.each([
    ['an extra wrapper key', JSON.stringify({ r: read([]), m: URN, x: 1 })],
    ['the member as an object', JSON.stringify({ r: read([]), m: { id: URN } })],
    ['not JSON', 'OMNIVYRA_RESULT_OVERSIZED'],
    ['null', 'null'],
  ])('%s -> unconfirmed', (_n, json) => {
    expect(validateWorkerReadJson(json, { ...CTX, actingMemberUrn: URN })).toMatchObject({ kind: 'unknown', unknownCode: 'page_unconfirmed' });
  });
  it('validateReaderResultJson parses then validates (control + a prototype key)', () => {
    expect(validateReaderResultJson(JSON.stringify(read([])), CTX)).toMatchObject({ kind: 'read' });
    expect(validateReaderResultJson('{"__proto__":{}}', CTX)).toMatchObject({ kind: 'unknown', reason: 'forbidden_key' });
  });
});

describe('validatePageEnvelope: THE submitPage envelope rule for BOTH engines (for B to call)', () => {
  it('CONTROL: the extension\'s /pages body and the worker page are accepted; per-lead garbage is NOT refused here', () => {
    expect(validatePageEnvelope({ outcome: 'ok', leads: [lead(1), { not: 'a lead' }, 42], hasNextPage: false, listTotal: 3 }, { maxLeads: 25 })).toEqual({ ok: true });
    expect(validatePageEnvelope({ outcome: 'unknown', leads: [] }, { maxLeads: 0 })).toEqual({ ok: true });
  });
  it.each([
    ['an outcome that is neither ok nor unknown', { outcome: 'read', leads: [] }, 25, 'outcome'],
    ['an unknown page that carries leads', { outcome: 'unknown', leads: [lead(1)] }, 25, 'unknown_with_leads'],
    ['leads above the reservation', { outcome: 'ok', leads: [lead(1), lead(2)] }, 1, 'leads_over_reservation'],
    ['leads above MAX_SALESNAV_PAGE even with a larger reservation', { outcome: 'ok', leads: Array.from({ length: 26 }, (_x, i) => lead(i)) }, 100, 'leads_over_reservation'],
    ['leads not an array', { outcome: 'ok', leads: 'x' }, 25, 'leads_not_array'],
    ['a __proto__ own key (HTTP JSON body)', { outcome: 'ok', leads: [JSON.parse('{"__proto__":{"x":1},"lead_key":"k"}')] }, 25, 'forbidden_key'],
    ['hasNextPage a string', { outcome: 'ok', leads: [], hasNextPage: 'true' }, 25, 'has_next_page'],
    ['listTotal a float', { outcome: 'ok', leads: [], listTotal: 1.5 }, 25, 'list_total'],
    ['an oversized payload', { outcome: 'ok', leads: [{ lead_key: KEY(1), full_name: 'x'.repeat(PAGE_READ_RESULT_MAX_CHARS) }] }, 25, 'size'],
  ])('%s -> refused (%s)', (_n, input, maxLeads, reason) => {
    expect(validatePageEnvelope(input as never, { maxLeads })).toEqual({ ok: false, reason });
  });
});
