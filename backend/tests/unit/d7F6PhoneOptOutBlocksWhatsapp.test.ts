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
  seq: 0,
};

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const st = { op: 'select' as 'select' | 'update' | 'insert' | 'upsert', patch: null as Row | null, conflict: [] as string[], ignoreDup: false, filters: [] as Filter[], order: null as string | null, limit: null as number | null };
    const rows = (): Row[] => (db.tables[table] ??= []);
    const match = (r: Row) => st.filters.every(([k, c, v]) => {
      if (k === 'eq') return r[c] === v;
      if (k === 'is') return (r[c] ?? null) === v;
      if (k === 'in') return Array.isArray(v) && (v as unknown[]).includes(r[c] ?? null);
      if (k === 'gt') return db.ignoreGt || String(r[c]) > String(v);
      if (k === 'like') {
        // SQL LIKE: '%' is any run, every other character literal (the patterns here use no '_').
        const re = new RegExp(`^${String(v).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, (m) => `\\${m}`)).join('.*')}$`);
        return re.test(String(r[c] ?? ''));
      }
      return true;
    });
    const run = async () => {
      await Promise.resolve();
      if (st.op === 'update') {
        // Like PostgREST with a representation: the rows the update MOVED (the claim CAS reads this count).
        const moved = rows().filter(match);
        moved.forEach((r) => Object.assign(r, st.patch));
        return { data: moved.map((r) => ({ ...r })), error: null };
      }
      if (st.op === 'insert') {
        const row = { id: `ins-${++db.seq}`, ...st.patch };
        rows().push(row);
        return { data: [row], error: null };
      }
      if (st.op === 'upsert') {
        const hit = rows().find((r) => st.conflict.every((c) => r[c] === st.patch![c]));
        if (hit) { if (!st.ignoreDup) Object.assign(hit, st.patch); return { data: st.ignoreDup ? [] : [hit], error: null }; }
        const row = { id: `ups-${++db.seq}`, ...st.patch };
        rows().push(row);
        return { data: [row], error: null };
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
      insert: (p: Row) => { st.op = 'insert'; st.patch = p; return api; },
      upsert: (p: Row, o?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        st.op = 'upsert'; st.patch = p; st.conflict = String(o?.onConflict ?? 'id').split(','); st.ignoreDup = o?.ignoreDuplicates === true; return api;
      },
      eq: (c: string, v: unknown) => { st.filters.push(['eq', c, v]); return api; },
      is: (c: string, v: unknown) => { st.filters.push(['is', c, v]); return api; },
      in: (c: string, v: unknown[]) => { st.filters.push(['in', c, v]); return api; },
      gt: (c: string, v: unknown) => { st.filters.push(['gt', c, v]); return api; },
      like: (c: string, v: unknown) => { st.filters.push(['like', c, v]); return api; },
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
// G-S NO on b0fbc4dae: a held run schedules its re-check through this queue; here it is absent (no enqueueOrThrow),
// so scheduling fails and the held run throws WhatsAppGovernanceHeldError (the BullMQ-retry path these tests pin).
// The scheduled path is pinned in gsB0fbc4daeReleaseProbe.test.ts.
jest.mock('../../queue/contentGenerationQueues', () => ({ getContentQueue: () => ({}) }));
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


import { processBatch, WhatsAppGovernanceHeldError } from '../../services/whatsappBroadcastService';
// G-C fix3 item 2: the held-alert dedupe is module state; every case starts clean.
import { resetHeldAlertDedupe } from '../../services/whatsappBroadcastService';
import { logger } from '../../services/logger';
import { isSuppressed, releaseSuppression, addSuppression, normalizeSuppressionChannel, phoneDigitsKey, loadLegacyPhoneSuppressions, legacyPhoneRefusal, LEGACY_BATCH_MAX_PAGES } from '../../services/execution/suppressionService';
import { checkCommunityActionContactGovernance } from '../../services/communityAiContactGovernanceGate';
import { evaluateCanonicalGovernance } from '../../services/prospectIdentity/contactGovernanceEvaluation';
import { governingChannels, mayContact, restrictionGoverns, governanceTargetsMatch, phoneMatchKey } from '../../services/prospectIdentity/contactGovernance';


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
  resetHeldAlertDedupe?.();   // optional call: lets this file also run against a base without the export (red-first control)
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

  // RETARGETED (owner decision 2026-12-06): a legacy read failure is RETRY LATER (held, non-terminal), no longer
  // a terminal blocked_governance. The property kept: the recipient is NOT sent.
  it('a legacy READ FAILURE -> the recipient is NOT sent: HELD (still pending, governance_held marker), the job throws to retry', async () => {
    seed();
    db.failOn.suppression_entries = 0;
    await expect(processBatch('b1', ['r1'])).rejects.toMatchObject({ code: 'WHATSAPP_GOVERNANCE_HELD', held: 1 });
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('pending');
    expect(String(recipient().error_message)).toMatch(/^governance_held: legacy suppression unreadable/);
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
    expect(r.stillGovernedBy).toEqual([{ channel: 'phone', governanceType: 'unsubscribe', store: 'canonical' }]);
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

// ── G-S delta on 2abd02313 ─────────────────────────────────────────────────────────────────────────────────────────
describe('G-S BLOCKING - any community platform channel is accepted and then governs that platform', () => {
  it('a THREADS-only opt-out is stored (not refused) and the community gate then blocks a Threads action', async () => {
    const added = await addSuppression({ companyId: ORG, channel: 'Threads', target: '@dana', reason: 'unsubscribe' });
    expect(added.complete).toBe(true);
    expect(db.tables.contact_governance_records.map((r) => r.channel)).toEqual(['threads']);
    const r = await checkCommunityActionContactGovernance({
      organization_id: ORG, platform: 'threads', action_type: 'dm', target_id: '@dana', metadata: { recipient_handle: '@dana' },
    } as never);
    expect(r).toMatchObject({ allowed: false, code: 'CONTACT_SUPPRESSED' });
  });

  it('CONTROL: the same handle on a DIFFERENT platform is not blocked', async () => {
    await addSuppression({ companyId: ORG, channel: 'threads', target: '@dana', reason: 'unsubscribe' });
    const r = await checkCommunityActionContactGovernance({
      organization_id: ORG, platform: 'reddit', action_type: 'dm', target_id: '@dana', metadata: { recipient_handle: '@dana' },
    } as never);
    expect(r).toMatchObject({ allowed: true });
  });

  it.each(['threads', 'pinterest', 'quora', 'slack', 'discord', 'github', 'stackoverflow', 'producthunt', 'ig', 'X'])(
    'normalizeSuppressionChannel(%p) is accepted', (c) => {
      expect(normalizeSuppressionChannel(c)).not.toBeNull();
    },
  );
  it.each(['sms', 'SMS', 'mobile', '', '   ', 'two words', 'a/b', 'x'.repeat(41), 'drop table;'])(
    'normalizeSuppressionChannel(%p) is refused', (c) => {
      expect(normalizeSuppressionChannel(c)).toBeNull();
    },
  );
});

describe('G-S MED - a national-format legacy number matches the E.164 recipient', () => {
  it.each([['+447700900123', '07700 900123'], ['+447700900123', '447700900123'], ['+15550100001', '(555) 010-0001']])(
    'recipient %p, stored legacy %p -> blocked', async (recipientPhone, stored) => {
      db.tables.whatsapp_broadcasts.push({ id: 'b1', company_id: ORG, social_account_id: 'sa1', status: 'running', template_name: 'tpl', language: 'en', body_params: [] });
      db.tables.social_accounts.push({ id: 'sa1', company_id: ORG, phone_number_id: 'pn1' });
      db.tables.whatsapp_broadcast_recipients.push({ id: 'r1', encrypted_phone: encrypt(recipientPhone), contact_name: 'A', status: 'pending', retry_count: 0 });
      db.tables.suppression_entries = [legacyPhoneRow({ target: stored })];
      await processBatch('b1', ['r1']);
      expect(fetchCalls).toHaveLength(0);
    },
  );

  it('both ways: the key of a national spelling equals the key of the E.164 spelling', () => {
    expect(phoneDigitsKey('07700 900123')).toBe(phoneDigitsKey('+447700900123'));
    expect(phoneDigitsKey('+447700900123')).toBe(phoneDigitsKey('07700 900123'));
  });

  it('CONTROL: unrelated numbers do not collide (one digit apart, and a different subscriber number)', async () => {
    expect(phoneDigitsKey('+447700900124')).not.toBe(phoneDigitsKey('+447700900123'));
    expect(phoneDigitsKey('+15550100001')).not.toBe(phoneDigitsKey('+447700900123'));
    seed();
    db.tables.suppression_entries = [legacyPhoneRow({ target: '+15550100002' })];
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
  });
});

describe('G-S LOW - loadLegacyPhoneSuppressions paging', () => {
  const filler = (n: number) => Array.from({ length: n }, (_, i) => legacyPhoneRow({ id: `l-${String(i).padStart(4, '0')}`, target: `+4420790000${String(i).padStart(2, '0')}` }));

  it('MULTI-PAGE: a matching row on page 3 (server max_rows 2) is found', async () => {
    db.maxRows = 2;
    db.tables.suppression_entries = [...filler(4), legacyPhoneRow({ id: 'l-9999' })];
    const loaded = await loadLegacyPhoneSuppressions(ORG, 'whatsapp');
    expect(loaded.ok).toBe(true);
    expect(db.selects.suppression_entries).toBe(4);             // 3 pages with rows + the empty page that ends it
    expect(legacyPhoneRefusal(loaded, PHONE)).toMatch(/unsubscribe/);
  });

  it('a failure on PAGE 2 makes the WHOLE batch unreadable (never page 1 only)', async () => {
    db.maxRows = 2;
    db.tables.suppression_entries = filler(5);
    db.failOn.suppression_entries = 2;
    const loaded = await loadLegacyPhoneSuppressions(ORG, 'whatsapp');
    expect(loaded).toEqual({ ok: false, error: 'legacy_suppression_read_failed' });
    expect(db.selects.suppression_entries).toBe(2);              // scenario: page 1 DID succeed first
  });

  it('the page CAP: more than LEGACY_BATCH_MAX_PAGES pages -> fail closed', async () => {
    db.maxRows = 1;
    db.tables.suppression_entries = filler(LEGACY_BATCH_MAX_PAGES + 1);
    const loaded = await loadLegacyPhoneSuppressions(ORG, 'whatsapp');
    expect(loaded).toEqual({ ok: false, error: 'legacy_suppression_page_limit_exceeded' });
    expect(db.selects.suppression_entries).toBe(LEGACY_BATCH_MAX_PAGES);
  });

  it('CONTROL: exactly LEGACY_BATCH_MAX_PAGES - 1 pages of rows still completes', async () => {
    db.maxRows = 1;
    db.tables.suppression_entries = filler(LEGACY_BATCH_MAX_PAGES - 1);
    expect((await loadLegacyPhoneSuppressions(ORG, 'whatsapp')).ok).toBe(true);
  });
});

describe('G-S LOW - stillGovernedBy also names a LEGACY restriction that still blocks', () => {
  it('legacy-only "*" (global) still blocks after a whatsapp release -> named, store legacy', async () => {
    db.tables.suppression_entries = [legacyPhoneRow({ company_id: '__global__', scope: 'global', channel: '*' })];
    const r = await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(r.stillGovernedBy).toEqual([{ channel: '*', governanceType: 'unsubscribe', store: 'legacy' }]);
  });

  it('legacy phone objection -> named for a whatsapp release; a legacy phone BOUNCE is not', async () => {
    db.tables.suppression_entries = [legacyPhoneRow()];
    expect((await releaseSuppression(ORG, 'whatsapp', PHONE)).stillGovernedBy).toEqual([{ channel: 'phone', governanceType: 'unsubscribe', store: 'legacy' }]);
    db.tables.suppression_entries = [legacyPhoneRow({ reason: 'bounce' })];
    expect((await releaseSuppression(ORG, 'whatsapp', PHONE)).stillGovernedBy).toEqual([]);
  });

  it('the legacy read fails -> reported as unknown, never as "nothing else applies"', async () => {
    db.failOn.suppression_entries = 1;
    const r = await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(r.stillGovernedBy).toEqual([{ channel: 'unknown', governanceType: 'legacy_state_unreadable', store: 'legacy' }]);
  });
});

describe('OWNER DECISION - a legacy read failure HOLDS the broadcast (retry later), bounded, no double send', () => {
  it('(1) held -> non-terminal; the next run re-evaluates BOTH stores: a canonical opt-out recorded meanwhile wins', async () => {
    seed();
    db.failOn.suppression_entries = 0;
    await expect(processBatch('b1', ['r1'])).rejects.toMatchObject({ code: 'WHATSAPP_GOVERNANCE_HELD' });
    expect(recipient().status).toBe('pending');
    expect(db.tables.whatsapp_broadcasts[0].status).toBe('governance_held');
    db.failOn = {};
    db.tables.contact_governance_records.push(phoneOptOut());   // recorded while the batch was held
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('blocked_governance');
  });

  it('(1) CONTROL: held, then the legacy store is readable again and nothing restricts -> sent; broadcast back to running', async () => {
    seed();
    db.failOn.suppression_entries = 0;
    await expect(processBatch('b1', ['r1'])).rejects.toBeTruthy();
    db.failOn = {};
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
    expect(recipient().status).toBe('sent');
    expect(db.tables.whatsapp_broadcasts[0].status).toBe('running');
  });

  it('(2) NO DOUBLE SEND: two workers run the same batch concurrently -> exactly one fetch; the loser skips', async () => {
    seed();
    await Promise.all([processBatch('b1', ['r1']), processBatch('b1', ['r1'])]);
    expect(fetchCalls).toHaveLength(1);
    expect(recipient().status).toBe('sent');
  });

  it('(2) a recipient already being sent ("sending") or sent is never selected or re-sent', async () => {
    seed();
    recipient().status = 'sending';
    await processBatch('b1', ['r1']);
    recipient().status = 'sent';
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
  });

  it('(3) surfaced: ERROR log, CRITICAL alert, broadcast status governance_held; the job throws (BullMQ attempts are the cap)', async () => {
    seed();
    db.failOn.suppression_entries = 0;
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined as never);
    await expect(processBatch('b1', ['r1'])).rejects.toBeInstanceOf(WhatsAppGovernanceHeldError);
    expect(errSpy).toHaveBeenCalledWith('whatsapp_broadcast_governance_held', expect.objectContaining({ broadcastId: 'b1', held: 1 }));
    expect(sendAlertSpy).toHaveBeenCalledWith(expect.anything(), 'CRITICAL', expect.stringMatching(/held/), expect.any(String), expect.objectContaining({ code: 'whatsapp_broadcast_governance_held' }));
    errSpy.mockRestore();
  });

  it('(4) a page-2 failure holds the whole batch', async () => {
    seed();
    db.maxRows = 1;
    db.tables.suppression_entries = [legacyPhoneRow({ id: 'l-a', target: '+442079000001' }), legacyPhoneRow({ id: 'l-b', target: '+442079000002' })];
    db.failOn.suppression_entries = 2;
    await expect(processBatch('b1', ['r1'])).rejects.toMatchObject({ code: 'WHATSAPP_GOVERNANCE_HELD' });
    expect(fetchCalls).toHaveLength(0);
  });
});

// ── CT/G: ONE shared phone match on every governance read (old typed format vs new E.164 format) ─────────────────
describe('CT/G - an old-format restriction governs a new-format contact and the reverse (phone and whatsapp)', () => {
  const OLD = '07700900123';        // what an older import stored (typed digits)
  const NEW = '+447700900123';      // what the country-code feature stores now (E.164)
  const canonical = (target: string, channel = 'phone') => gov({ id: `g-${channel}-${target}`, channel, target_normalized: target });

  it.each([
    ['canonical old -> new contact, phone', OLD, NEW, 'phone'],
    ['canonical new -> old contact, phone', NEW, OLD, 'phone'],
    ['canonical old -> new contact, whatsapp', OLD, NEW, 'whatsapp'],
    ['canonical new -> old contact, whatsapp', NEW, OLD, 'whatsapp'],
  ])('%s -> suppressed (isSuppressed: loadGovernanceRecords + mayContact)', async (_l, stored, contact, channel) => {
    db.tables.contact_governance_records.push(canonical(stored));
    expect(await isSuppressed(ORG, channel, contact)).toMatchObject({ suppressed: true, store: 'canonical' });
  });

  it.each([
    ['legacy old -> new contact', '07700 900123', NEW],
    ['legacy new -> old contact', NEW, OLD],
  ])('%s, whatsapp -> suppressed (isSuppressed legacy read)', async (_l, stored, contact) => {
    db.tables.suppression_entries = [legacyPhoneRow({ target: stored })];
    expect(await isSuppressed(ORG, 'whatsapp', contact)).toMatchObject({ suppressed: true, store: 'legacy' });
    expect(await isSuppressed(ORG, 'phone', contact)).toMatchObject({ suppressed: true, store: 'legacy' });
  });

  it('broadcast (loadTenantGovernanceRecords + mayContact): an OLD-format canonical opt-out blocks a NEW-format recipient', async () => {
    db.tables.whatsapp_broadcasts.push({ id: 'b1', company_id: ORG, social_account_id: 'sa1', status: 'running', template_name: 'tpl', language: 'en', body_params: [] });
    db.tables.social_accounts.push({ id: 'sa1', company_id: ORG, phone_number_id: 'pn1' });
    db.tables.whatsapp_broadcast_recipients.push({ id: 'r1', encrypted_phone: encrypt(NEW), contact_name: 'A', status: 'pending', retry_count: 0 });
    db.tables.contact_governance_records.push(canonical(OLD));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
  });

  it('(3) an opt-out recorded at import in the NEW combined form governs a contact stored in the OLD form', async () => {
    const added = await addSuppression({ companyId: ORG, channel: 'phone', target: NEW, reason: 'unsubscribe' });
    expect(added.complete).toBe(true);
    expect(await isSuppressed(ORG, 'phone', OLD)).toMatchObject({ suppressed: true });
    expect(await isSuppressed(ORG, 'whatsapp', OLD)).toMatchObject({ suppressed: true });
  });

  it('CONTROL: unrelated numbers do not collide (a neighbour number, a different subscriber, an email, a profile URL)', async () => {
    db.tables.contact_governance_records.push(canonical(NEW));
    db.tables.suppression_entries = [legacyPhoneRow({ target: NEW })];
    expect(await isSuppressed(ORG, 'phone', '+447700900124')).toMatchObject({ suppressed: false });
    expect(await isSuppressed(ORG, 'whatsapp', '+15550100001')).toMatchObject({ suppressed: false });
    expect(governanceTargetsMatch('dana@example.com', NEW)).toBe(false);
    expect(phoneMatchKey('https://linkedin.com/in/dana-447700900123')).toBeNull();
    expect(governanceTargetsMatch('+447700900124', NEW)).toBe(false);
  });

  it('mayContact (pure) uses the same match: old record vs new contact, and the reverse', () => {
    const rec = (t: string) => [{ id: 'g', organizationId: ORG, personId: null, targetNormalized: t, channel: 'phone',
      governanceType: 'unsubscribe' as const, effectiveFrom: '2020-01-01T00:00:00.000Z', effectiveUntil: null, revokedAt: null, purposeScope: null }];
    const now = '2026-12-06T00:00:00.000Z';
    expect(mayContact({ organizationId: ORG, personId: null, targetNormalized: NEW, channel: 'whatsapp', now, records: rec(OLD) }).decision).toBe('blocked');
    expect(mayContact({ organizationId: ORG, personId: null, targetNormalized: OLD, channel: 'phone', now, records: rec(NEW) }).decision).toBe('blocked');
  });
});
