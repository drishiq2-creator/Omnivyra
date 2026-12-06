/**
 * D7 F-6 (owner decision 2026-12-06): a PHONE opt-out must also block WHATSAPP to that number. CT: on the READ side,
 * so every phone restriction already stored is honoured (no backfill). governingChannels('whatsapp') =
 * [whatsapp, phone, *] is used by the evaluator (mayContact), both repository loaders and the legacy read in
 * isSuppressed. One red-first test per WhatsApp entry point that reads suppression, each with a control.
 *
 * Harness copied from dncS1WhatsappPersonOptOut.test.ts (PostgREST-like table double; Meta, rate limiter, template
 * service and fetch doubled; fetch is a spy, a refusal is proven by the absence of a call).
 */
import crypto from 'crypto';

const KEY = Buffer.from('11'.repeat(32), 'hex');   // test-only
const MAX_ROWS = 1000;                             // production PostgREST max_rows

type Row = Record<string, unknown>;
type Filter = [kind: string, column: string, value: unknown];

const db = {
  tables: {} as Record<string, Row[]>,
  /** table -> error returned on the Nth select of that table (1-based); 0 = every select. */
  failOn: {} as Record<string, number>,
  selects: {} as Record<string, number>,
  queries: [] as Array<{ table: string; filters: Filter[] }>,
  /** A server that ignores the keyset predicate (returns the same first page every time). */
  ignoreGt: false,
  /** The server's max_rows for this test (production: 1000). */
  maxRows: MAX_ROWS,
};

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const st = { op: 'select' as 'select' | 'update', patch: null as Row | null, filters: [] as Filter[], order: null as string | null, limit: null as number | null };
    const rows = (): Row[] => (db.tables[table] ??= []);
    const match = (r: Row) => st.filters.every(([k, c, v]) => {
      if (k === 'eq') return r[c] === v;
      if (k === 'is') return (r[c] ?? null) === v;
      if (k === 'in') return Array.isArray(v) && (v as unknown[]).includes(r[c] ?? null);
      if (k === 'gt') return db.ignoreGt || String(r[c]) > String(v);
      return true;
    });
    const run = async () => {
      await Promise.resolve();
      if (st.op === 'update') {
        rows().filter(match).forEach((r) => Object.assign(r, st.patch));
        return { data: null, error: null };
      }
      db.selects[table] = (db.selects[table] ?? 0) + 1;
      db.queries.push({ table, filters: st.filters });
      const failAt = db.failOn[table];
      if (failAt !== undefined && (failAt === 0 || failAt === db.selects[table])) {
        return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
      }
      let found = rows().filter(match);
      if (st.order) found = [...found].sort((a, b) => (String(a[st.order!]) < String(b[st.order!]) ? -1 : 1));
      // PostgREST: an explicit limit, never more than max_rows.
      found = found.slice(0, Math.min(st.limit ?? Infinity, db.maxRows));
      return { data: found, error: null };
    };
    const api: Record<string, unknown> = {
      select: () => api,
      update: (p: Row) => { st.op = 'update'; st.patch = p; return api; },
      eq: (c: string, v: unknown) => { st.filters.push(['eq', c, v]); return api; },
      is: (c: string, v: unknown) => { st.filters.push(['is', c, v]); return api; },
      in: (c: string, v: unknown[]) => { st.filters.push(['in', c, v]); return api; },
      gt: (c: string, v: unknown) => { st.filters.push(['gt', c, v]); return api; },
      order: (c: string) => { st.order = c; return api; },
      limit: (n: number) => { st.limit = n; return api; },
      single: async () => { const r = await run(); return { data: Array.isArray(r.data) ? (r.data as Row[])[0] ?? null : r.data, error: r.error }; },
      maybeSingle: async () => { const r = await run(); return { data: Array.isArray(r.data) ? (r.data as Row[])[0] ?? null : r.data, error: r.error }; },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
    };
    return api;
  },
}));

jest.mock('../../db/supabaseClient', () => ({ supabase: { rpc: async () => ({ data: null, error: null }) } }));
jest.mock('../../auth/metaAuthService', () => ({ getValidAccessToken: async () => 'test-token' }));
jest.mock('../../auth/credentialEncryption', () => ({ requireEncryptionKey: () => Buffer.from('11'.repeat(32), 'hex') }));
jest.mock('../../middleware/queueBackpressure', () => ({ safeEnqueue: async () => undefined }));
jest.mock('../../services/whatsappTemplateService', () => ({ getActiveTemplate: async () => ({ name: 'tpl', language: 'en' }) }));
jest.mock('../../services/whatsappRateLimiter', () => ({
  checkAndConsume: async () => ({ allowed: true }),
  getBroadcastChunkStrategy: () => ({ chunkSize: 10, delayMs: 0 }),
}));

// G-DNC A-1: the page-limit trip must raise the existing platform alert (lib/observability/alerts `sendAlert`).
const sendAlertSpy = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('../../../lib/observability/alerts', () => ({
  ...(jest.requireActual('../../../lib/observability/alerts') as object),
  sendAlert: (...args: unknown[]) => sendAlertSpy(...args),
}));


import { processBatch } from '../../services/whatsappBroadcastService';
import { isSuppressed, releaseSuppression, addSuppression, normalizeSuppressionChannel } from '../../services/execution/suppressionService';
import { checkCommunityActionContactGovernance } from '../../services/communityAiContactGovernanceGate';
import { evaluateCanonicalGovernance } from '../../services/prospectIdentity/contactGovernanceEvaluation';
import { governingChannels, mayContact, restrictionGoverns } from '../../services/prospectIdentity/contactGovernance';


const ORG = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';
const PERSON = '00000000-0000-4000-8000-000000000001';
const PERSON_2 = '00000000-0000-4000-8000-000000000002';
const PHONE = '+15550100001';

const encrypt = (e164: string): string => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = c.update(e164, 'utf8', 'hex') + c.final('hex');
  return `${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${enc}`;
};

const fetchCalls: string[] = [];
const recipient = (): Row => db.tables.whatsapp_broadcast_recipients.find((r) => r.id === 'r1')!;

const seed = () => {
  db.tables.whatsapp_broadcasts.push({ id: 'b1', company_id: ORG, social_account_id: 'sa1', status: 'running', template_name: 'tpl', language: 'en', body_params: [] });
  db.tables.social_accounts.push({ id: 'sa1', company_id: ORG, phone_number_id: 'pn1' });
  db.tables.whatsapp_broadcast_recipients.push({ id: 'r1', encrypted_phone: encrypt(PHONE), contact_name: 'A', status: 'pending', retry_count: 0 });
};
const claim = (over: Row = {}): Row => ({
  id: `c-${Math.random()}`, organization_id: ORG, person_id: PERSON, claim_type: 'phone', platform: null,
  normalized_value: PHONE, revoked_at: null, ...over,
});
const gov = (over: Row = {}): Row => ({
  id: `g-${String(Math.random()).slice(2)}`, organization_id: ORG, person_id: null, target_normalized: null,
  channel: '*', governance_type: 'unsubscribe', effective_from: '2020-01-01T00:00:00.000Z', effective_until: null,
  revoked_at: null, purpose_scope: null, ...over,
});
/** The restriction under test: the PERSON's own all-channel unsubscribe, no target (feedbackIngestion's shape). */
const personOnlyOptOut = (over: Row = {}) => gov({ id: 'g-person', person_id: PERSON, ...over });

beforeEach(() => {
  db.tables = { whatsapp_broadcasts: [], social_accounts: [], whatsapp_broadcast_recipients: [], contact_governance_records: [], identity_claims: [] };
  db.failOn = {};
  db.selects = {};
  db.queries = [];
  db.ignoreGt = false;
  db.maxRows = MAX_ROWS;
  sendAlertSpy.mockClear();
  fetchCalls.length = 0;
  (global as unknown as { fetch: unknown }).fetch = async (url: string) => {
    fetchCalls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.1' }] }) };
  };
});

const PRIOR_WA_GATE = process.env.WHATSAPP_CONNECT_ENABLED;
beforeAll(() => { process.env.WHATSAPP_CONNECT_ENABLED = 'true'; });
afterAll(() => {
  if (PRIOR_WA_GATE === undefined) delete process.env.WHATSAPP_CONNECT_ENABLED;
  else process.env.WHATSAPP_CONNECT_ENABLED = PRIOR_WA_GATE;
});

// ── D7 F-6 (owner decision 2026-12-06; CT: READ side) ───────────────────────────────────────────────────────────
// The record an import's phoneOptOut writes (orchestrator.ts recordSourceRestrictions: add('phone', phone, 'unsubscribe')
// -> addSuppression -> canonical { channel: 'phone', governance_type: 'unsubscribe', target_normalized: <E.164> }).
const phoneOptOut = (over: Row = {}) => gov({ id: 'g-phone', channel: 'phone', target_normalized: PHONE, ...over });
/** The same opt-out as the legacy store holds it (suppression_entries). */
const legacyPhoneRow = (over: Row = {}): Row => ({
  id: 'l-1', company_id: ORG, scope: 'tenant', channel: 'phone', target: PHONE, reason: 'unsubscribe', active: true, ...over,
});

describe('D7 F-6 entry point 1 - whatsappBroadcastService.processBatch (the live WhatsApp egress)', () => {
  it('a PHONE opt-out for the number -> blocked_governance, nothing reaches fetch', async () => {
    seed();
    db.tables.contact_governance_records.push(phoneOptOut());
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('blocked_governance');
    expect(String(recipient().error_message)).toContain('unsubscribe');
  });

  it('the batch read asks for phone records too (whatsapp, phone, *)', async () => {
    seed();
    await processBatch('b1', ['r1']);
    const govQuery = db.queries.find((q) => q.table === 'contact_governance_records')!;
    const channels = govQuery.filters.find(([k, c]) => k === 'in' && c === 'channel')![2] as string[];
    expect([...channels].sort()).toEqual(['*', 'phone', 'whatsapp']);
  });

  it('CONTROL: an EMAIL-channel restriction on the same target does not block WhatsApp -> sent', async () => {
    seed();
    db.tables.contact_governance_records.push(phoneOptOut({ channel: 'email' }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
    expect(recipient().status).toBe('sent');
  });
});

describe('D7 F-6 entry point 2 - isSuppressed (communityAiContactGovernanceGate, lead-intelligence check_suppression)', () => {
  it('canonical store: a PHONE opt-out suppresses channel whatsapp', async () => {
    db.tables.contact_governance_records.push(phoneOptOut());
    const r = await isSuppressed(ORG, 'whatsapp', PHONE);
    expect(r).toMatchObject({ suppressed: true, reason: 'unsubscribe', store: 'canonical' });
  });

  it('legacy store: a PHONE suppression_entries row suppresses channel whatsapp', async () => {
    db.tables.suppression_entries = [legacyPhoneRow()];
    const r = await isSuppressed(ORG, 'whatsapp', PHONE);
    expect(r).toMatchObject({ suppressed: true, reason: 'unsubscribe', store: 'legacy' });
  });

  it('community action gate (a WhatsApp dm to the number) -> CONTACT_SUPPRESSED', async () => {
    db.tables.contact_governance_records.push(phoneOptOut());
    const r = await checkCommunityActionContactGovernance({
      organization_id: ORG, platform: 'whatsapp', action_type: 'dm', target_id: PHONE,
      metadata: { recipient_handle: PHONE },
    } as never);
    expect(r).toMatchObject({ allowed: false, code: 'CONTACT_SUPPRESSED' });
  });

  it('CONTROL: the community gate with no restriction -> allowed (so the refusal above is the phone record)', async () => {
    db.tables.suppression_entries = [];
    const r = await checkCommunityActionContactGovernance({
      organization_id: ORG, platform: 'whatsapp', action_type: 'dm', target_id: PHONE,
      metadata: { recipient_handle: PHONE },
    } as never);
    expect(r).toMatchObject({ allowed: true });
  });

  it('CONTROL: the EMAIL channel is unaffected - a phone opt-out does not suppress email, an email one still does', async () => {
    db.tables.suppression_entries = [];
    db.tables.contact_governance_records.push(phoneOptOut());
    expect(await isSuppressed(ORG, 'email', 'dana@example.com')).toMatchObject({ suppressed: false });
    db.tables.contact_governance_records.push(gov({ id: 'g-email', channel: 'email', target_normalized: 'dana@example.com' }));
    expect(await isSuppressed(ORG, 'email', 'dana@example.com')).toMatchObject({ suppressed: true, store: 'canonical' });
  });

  it('CONTROL: one direction only - a whatsapp-only restriction does not suppress the PHONE channel', async () => {
    db.tables.suppression_entries = [];
    db.tables.contact_governance_records.push(phoneOptOut({ channel: 'whatsapp', governance_type: 'dnc_channel' }));
    expect(await isSuppressed(ORG, 'phone', PHONE)).toMatchObject({ suppressed: false });
  });
});

describe('D7 F-6 entry point 3 - evaluateCanonicalGovernance (lead outreach Path B, governanceService.ts)', () => {
  const ask = (channel: string, target: string) =>
    evaluateCanonicalGovernance({ organizationId: ORG, channel, personId: null, target, now: '2026-12-06T00:00:00.000Z' });

  it('a PHONE opt-out blocks a whatsapp evaluation', async () => {
    db.tables.contact_governance_records.push(phoneOptOut());
    const r = await ask('whatsapp', PHONE);
    expect(r.ok).toBe(true);
    expect(r.ok && r.verdict.decision).toBe('blocked');
  });

  it('CONTROL: the same records, an EMAIL evaluation -> allowed', async () => {
    db.tables.contact_governance_records.push(phoneOptOut());
    const r = await ask('email', 'dana@example.com');
    expect(r.ok && r.verdict.decision).toBe('allowed');
  });
});

describe('D7 F-6 - the evaluator and the channel list', () => {
  it('governingChannels: whatsapp <- phone; nothing else gains a channel', () => {
    expect(governingChannels('whatsapp').sort()).toEqual(['*', 'phone', 'whatsapp']);
    expect(governingChannels('phone').sort()).toEqual(['*', 'phone']);
    expect(governingChannels('email').sort()).toEqual(['*', 'email']);
    expect(governingChannels('*')).toEqual(['*']);
    expect(governingChannels('constructor').sort()).toEqual(['*', 'constructor']);
  });

  it('mayContact (pure): a phone record blocks whatsapp; CONTROL: it does not block email', () => {
    const records = [{
      id: 'g', organizationId: ORG, personId: null, targetNormalized: PHONE, channel: 'phone',
      governanceType: 'unsubscribe' as const, effectiveFrom: '2020-01-01T00:00:00.000Z', effectiveUntil: null,
      revokedAt: null, purposeScope: null,
    }];
    const base = { organizationId: ORG, personId: null, targetNormalized: PHONE, now: '2026-12-06T00:00:00.000Z', records };
    expect(mayContact({ ...base, channel: 'whatsapp' }).decision).toBe('blocked');
    expect(mayContact({ ...base, channel: 'email' }).decision).toBe('allowed');
  });
});

// ── G review (csv-int @4d57a6404) item 1 (MED): the broadcast also reads the LEGACY store, batched ───────────────
describe('G item 1 - processBatch consults legacy suppression_entries (one batched read, fail closed)', () => {
  const sent = () => recipient().status === 'sent';

  it('a LEGACY-ONLY tenant phone unsubscribe -> blocked, nothing reaches fetch', async () => {
    seed();
    db.tables.suppression_entries = [legacyPhoneRow()];
    expect(db.tables.contact_governance_records).toHaveLength(0);                 // scenario: canonical is empty
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('blocked_governance');
    expect(String(recipient().error_message)).toContain('legacy tenant phone suppression');
  });

  it('a __global__ row (legacy-only by design) -> blocked, exactly as isSuppressed honours it', async () => {
    seed();
    db.tables.suppression_entries = [legacyPhoneRow({ company_id: '__global__', scope: 'global', channel: '*' })];
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(String(recipient().error_message)).toContain('legacy global * suppression');
  });

  it.each(['+1 555 010 0001', '15550100001', '+1-555-010-0001'])(
    'a stored number spelled %p (legacy target is trim+lowercase only) still matches the E.164 recipient -> blocked',
    async (stored) => {
      seed();
      db.tables.suppression_entries = [legacyPhoneRow({ target: stored })];
      await processBatch('b1', ['r1']);
      expect(fetchCalls).toHaveLength(0);
    },
  );

  it('a legacy READ FAILURE -> the recipient is NOT sent (held as blocked_governance with the reason)', async () => {
    seed();
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('blocked_governance');
    expect(String(recipient().error_message)).toContain('legacy suppression unreadable');
  });

  it('CONTROL: no restriction in either store -> sent', async () => {
    seed();
    await processBatch('b1', ['r1']);
    expect(sent()).toBe(true);
    expect(db.queries.some((q) => q.table === 'suppression_entries')).toBe(true);    // scenario: legacy WAS read
  });

  it('CONTROL: another tenant\'s legacy row does not block', async () => {
    seed();
    db.tables.suppression_entries = [legacyPhoneRow({ company_id: ORG_B })];
    await processBatch('b1', ['r1']);
    expect(sent()).toBe(true);
  });

  it('ONE bounded read per batch: 3 recipients cost the same suppression_entries reads as 1, filtered by tenant + global + governing channels', async () => {
    seed();
    await processBatch('b1', ['r1']);
    const one = db.queries.filter((q) => q.table === 'suppression_entries').length;
    db.queries = [];
    for (const id of ['r2', 'r3', 'r4']) {
      db.tables.whatsapp_broadcast_recipients.push({ id, encrypted_phone: encrypt(`+1555010000${id.slice(1)}`), contact_name: 'B', status: 'pending', retry_count: 0 });
    }
    await processBatch('b1', ['r2', 'r3', 'r4']);
    const reads = db.queries.filter((q) => q.table === 'suppression_entries');
    expect(reads).toHaveLength(one);
    const f = reads[0].filters;
    expect(f).toContainEqual(['in', 'company_id', ['__global__', ORG]]);
    expect([...(f.find(([k, c]) => k === 'in' && c === 'channel')![2] as string[])].sort()).toEqual(['*', 'phone', 'whatsapp']);
    expect(f).toContainEqual(['eq', 'active', true]);
  });
});

// ── G review item 4: OWNER DECISION "opt-outs only" - a PHONE restriction governs WhatsApp only when it is an objection
describe('G item 4 - a phone restriction governs WhatsApp ONLY when it is an objection; "*" still applies fully', () => {
  it.each(['unsubscribe', 'dnc_channel', 'consent_withdrawn', 'complaint'])('canonical phone %s -> blocks a broadcast', async (t) => {
    seed();
    db.tables.contact_governance_records.push(phoneOptOut({ governance_type: t }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
  });

  it.each(['bounce_hard', 'invalid_contact', 'deferred'])('canonical phone %s -> does NOT block WhatsApp (sent; isSuppressed false)', async (t) => {
    seed();
    db.tables.contact_governance_records.push(phoneOptOut({ governance_type: t }));
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: false });
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
    // CONTROL: the same record still governs the PHONE channel itself.
    expect((await isSuppressed(ORG, 'phone', PHONE)).suppressed).toBe(true);
  });

  it.each(['bounce_hard', 'invalid_contact'])('"*" %s still blocks WhatsApp (unchanged)', async (t) => {
    seed();
    db.tables.contact_governance_records.push(phoneOptOut({ channel: '*', governance_type: t }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
  });

  it('legacy phone "bounce" -> does NOT block WhatsApp; legacy phone "dsar" does (same rule on legacy rows)', async () => {
    db.tables.suppression_entries = [legacyPhoneRow({ reason: 'bounce' })];
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: false });
    seed();
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
    db.tables.suppression_entries = [legacyPhoneRow({ reason: 'dsar' })];
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: true, store: 'legacy' });
  });

  it('a non-governing legacy row cannot hide a governing one (phone bounce + "*" unsubscribe -> suppressed)', async () => {
    db.tables.suppression_entries = [
      legacyPhoneRow({ id: 'l-a', reason: 'bounce' }),
      legacyPhoneRow({ id: 'l-b', channel: '*', reason: 'unsubscribe' }),
    ];
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: true, reason: 'unsubscribe' });
  });

  it('a legacy reason the service does not recognise counts as an objection (safe direction)', async () => {
    db.tables.suppression_entries = [legacyPhoneRow({ reason: 'something_new' })];
    expect((await isSuppressed(ORG, 'whatsapp', PHONE)).suppressed).toBe(true);
  });

  it('restrictionGoverns: the rule in one table', () => {
    expect(restrictionGoverns('phone', 'unsubscribe', 'whatsapp')).toBe(true);
    expect(restrictionGoverns('phone', 'bounce_hard', 'whatsapp')).toBe(false);
    expect(restrictionGoverns('phone', null, 'whatsapp')).toBe(true);
    expect(restrictionGoverns('*', 'bounce_hard', 'whatsapp')).toBe(true);
    expect(restrictionGoverns('whatsapp', 'bounce_hard', 'whatsapp')).toBe(true);
    expect(restrictionGoverns('whatsapp', 'unsubscribe', 'phone')).toBe(false);
    expect(restrictionGoverns('phone', 'unsubscribe', 'email')).toBe(false);
  });
});

describe('G review items 2 and 3 - service level', () => {
  it('item 3: releasing WHATSAPP while a phone opt-out stands -> stillGovernedBy names the phone record', async () => {
    db.tables.contact_governance_records.push(phoneOptOut());
    const r = await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(r.stillGovernedBy).toEqual([{ channel: 'phone', governanceType: 'unsubscribe' }]);
  });

  it('item 3 CONTROL: a phone BOUNCE does not govern whatsapp, so it is not reported; nothing else -> []', async () => {
    db.tables.contact_governance_records.push(phoneOptOut({ governance_type: 'bounce_hard' }));
    expect((await releaseSuppression(ORG, 'whatsapp', PHONE)).stillGovernedBy).toEqual([]);
  });

  it('item 2: addSuppression refuses a channel no reader consults, before either store is written', async () => {
    await expect(addSuppression({ companyId: ORG, channel: 'sms', target: PHONE, reason: 'unsubscribe' })).rejects.toThrow(/unsupported channel/);
    expect(db.tables.contact_governance_records ?? []).toHaveLength(0);
    expect(db.tables.suppression_entries ?? []).toHaveLength(0);
  });

  it('item 2: normaliseSuppressionChannel - lower-case, platform aliases, no invented phone aliases', () => {
    expect(normalizeSuppressionChannel(' Phone ')).toBe('phone');
    expect(normalizeSuppressionChannel('ig')).toBe('instagram');
    expect(normalizeSuppressionChannel('*')).toBe('*');
    expect(normalizeSuppressionChannel('sms')).toBeNull();
    expect(normalizeSuppressionChannel('mobile')).toBeNull();
    expect(normalizeSuppressionChannel(7)).toBeNull();
  });
});
