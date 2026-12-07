/**
 * DNC S1 (owner-approved build 2026-12-04, DNC-PREFERENCES-PLAN-20261204 G6-1 / C-A).
 *
 * G6-1. `whatsappBroadcastService.processBatch` evaluated `mayContact` with `personId: null`, so a restriction
 * anchored to the PERSON only (feedbackIngestion's "unsubscribe from all", W1 unsubscribe person anchors) never
 * matched a WhatsApp broadcast to that person's number. The recipient's person is now resolved in the tenant
 * through the shared `resolveRecipientOwner` (identity_claims), with three outcomes:
 *   resolved      -> person + target are both evaluated;
 *   no claim      -> the table answered with no person: target-only, exactly as before;
 *   ambiguous / read failure -> FAIL CLOSED: not sent, `blocked_governance` with the reason.
 *
 * C-A. `loadTenantGovernanceRecords` read every record in ONE request; PostgREST caps a response at max_rows (1000
 * in production), so restrictions past the cap were silently dropped. It now pages by id until an EMPTY page, and
 * fails closed on a page error or an inconsistent page.
 *
 * Real: processBatch, mayContact, the repository loader, resolveRecipientOwner. Doubled: the table layer (a
 * PostgREST-like double that honours eq / is / in / order / gt / limit and caps every response at MAX_ROWS), Meta
 * auth, the rate limiter, the template service, and `fetch` (a spy: a refusal is proven by the absence of a call).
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
      // G-S NO on b0fbc4dae: the code under test now issues LIKE (phone-shaped claim / held-marker reads) and NEQ; the double honours them.
      if (k === 'like') return new RegExp(`^${String(v).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, (m) => `\\${m}`)).join('.*')}$`).test(String(r[c] ?? ''));
      return true;
    });
    const run = async () => {
      await Promise.resolve();
      if (st.op === 'update') {
        // Like PostgREST with a representation: the rows the update moved (the send CLAIM reads this - 2026-12-06).
        const moved = rows().filter(match);
        moved.forEach((r) => Object.assign(r, st.patch));
        return { data: moved.map((r) => ({ ...r })), error: null };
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
// so scheduling fails and the run throws WhatsAppGovernanceHeldError - the BullMQ-retry path.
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

import { processBatch } from '../../services/whatsappBroadcastService';
// G-C fix3 item 2: the held-alert dedupe is module state; every case starts clean.
import { resetHeldAlertDedupe } from '../../services/whatsappBroadcastService';
import { loadTenantGovernanceRecords } from '../../services/prospectIdentity/contactGovernanceRepository';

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

describe('G6-1: a PERSON-anchored opt-out blocks a WhatsApp broadcast to that person\'s number', () => {
  it('person-only "*" unsubscribe + the number is that person\'s claim -> blocked, nothing reaches fetch', async () => {
    seed();
    db.tables.identity_claims.push(claim());
    db.tables.contact_governance_records.push(personOnlyOptOut());
    expect(db.tables.contact_governance_records[0]).toMatchObject({ person_id: PERSON, target_normalized: null });   // scenario
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('blocked_governance');
    expect(String(recipient().error_message)).toContain('unsubscribe');
  });

  it('a person-only "whatsapp" restriction blocks too', async () => {
    seed();
    db.tables.identity_claims.push(claim());
    db.tables.contact_governance_records.push(personOnlyOptOut({ channel: 'whatsapp', governance_type: 'dnc_channel' }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
  });

  it('CONTROL: the number belongs to an UNRELATED person -> sent', async () => {
    seed();
    db.tables.identity_claims.push(claim({ person_id: PERSON_2 }));
    db.tables.contact_governance_records.push(personOnlyOptOut());
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
    expect(recipient().status).toBe('sent');
  });

  it('CONTROL: a person-only restriction on ANOTHER channel (email) does not block WhatsApp', async () => {
    seed();
    db.tables.identity_claims.push(claim());
    db.tables.contact_governance_records.push(personOnlyOptOut({ channel: 'email' }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
  });

  it('NO claim for the number (the table answered empty) -> target-only, as before: sent when no target record', async () => {
    seed();
    db.tables.contact_governance_records.push(personOnlyOptOut());
    await processBatch('b1', ['r1']);
    expect(db.queries.some((q) => q.table === 'identity_claims')).toBe(true);           // the lookup ran
    expect(fetchCalls).toHaveLength(1);
  });

  it('NO claim, but a TARGET record for the number -> still blocked (target matching unchanged)', async () => {
    seed();
    db.tables.contact_governance_records.push(gov({ target_normalized: PHONE, channel: 'whatsapp', governance_type: 'dnc_channel' }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
  });

  // RETARGETED (G-C fix3 item 1): an ambiguous identity is HELD for an operator (no automatic re-check), no longer a
  // terminal block with no recovery. Kept: FAIL CLOSED - not sent - and the reason recorded.
  it('AMBIGUOUS: two persons claim the number in this tenant -> HELD (not sent), reason recorded, no fetch', async () => {
    seed();
    db.tables.identity_claims.push(claim(), claim({ person_id: PERSON_2 }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('pending');
    expect(String(recipient().error_message)).toMatch(/^governance_held: recipient identity ambiguous \(ambiguous_contact_point/);
  });

  it('AMBIGUOUS, and one of the candidate persons opted out -> terminal blocked_governance (an attributable opt-out wins)', async () => {
    seed();
    db.tables.identity_claims.push(claim(), claim({ person_id: PERSON_2 }));
    db.tables.contact_governance_records.push(gov({ person_id: PERSON_2 }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('blocked_governance');
    expect(String(recipient().error_message)).toContain('ambiguous_contact_point');
  });

  // RETARGETED (G-S NO on b0fbc4dae, item 8 decision): an identity READ failure is HELD (retry later), no longer a
  // terminal blocked_governance. Kept: nothing is sent and the reason is recorded.
  it('the identity read FAILS -> HELD (not sent, still pending), reason recorded, no fetch', async () => {
    seed();
    db.failOn.identity_claims = 0;
    await expect(processBatch('b1', ['r1'])).rejects.toMatchObject({ code: 'WHATSAPP_GOVERNANCE_HELD' });
    expect(db.queries.some((q) => q.table === 'identity_claims')).toBe(true);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('pending');
    expect(String(recipient().error_message)).toMatch(/^governance_held: .*contact_point_read_failed/);
  });

  it('G-DNC A-2: a number that cannot be normalised is BLOCKED (never evaluated with no anchor), nothing reaches fetch', async () => {
    seed();
    db.tables.whatsapp_broadcast_recipients[0].encrypted_phone = encrypt('not a number');
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('blocked_governance');
    expect(String(recipient().error_message)).toContain('recipient number not normalisable');
    expect(db.queries.some((q) => q.table === 'identity_claims')).toBe(false);   // refused before any lookup
  });

  it('CONTROL (A-2): a valid number with no claims and no record is still target-checked and sent', async () => {
    seed();
    await processBatch('b1', ['r1']);
    expect(db.queries.some((q) => q.table === 'identity_claims')).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(recipient().status).toBe('sent');
  });

  it('CROSS-TENANT: the same number claimed by a person in ANOTHER org is not used; the lookup is tenant-scoped', async () => {
    seed();
    db.tables.identity_claims.push(claim({ organization_id: ORG_B }));
    db.tables.contact_governance_records.push(personOnlyOptOut());          // ORG's record about PERSON
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);                                    // ORG_B's claim did not anchor PERSON here
    const lookups = db.queries.filter((q) => q.table === 'identity_claims');
    expect(lookups.length).toBeGreaterThan(0);
    for (const q of lookups) expect(q.filters).toContainEqual(['eq', 'organization_id', ORG]);
  });
});

describe('C-A: the tenant-wide governance read is not truncated at max_rows', () => {
  const many = (n: number, blockingAt: number): void => {
    for (let i = 0; i < n; i += 1) {
      const id = `g-${String(i).padStart(6, '0')}`;
      db.tables.contact_governance_records.push(i === blockingAt
        ? gov({ id, target_normalized: PHONE, channel: 'whatsapp', governance_type: 'dnc_channel' })
        : gov({ id, target_normalized: `+1555${String(9000000 + i)}`, channel: 'whatsapp', governance_type: 'dnc_channel' }));
    }
  };

  it('1500 records, the blocking one at row 1200 -> loaded in full, and the broadcast is blocked', async () => {
    seed();
    many(1500, 1200);
    const loaded = await loadTenantGovernanceRecords(ORG, ['whatsapp']);
    expect(loaded.ok).toBe(true);
    expect(loaded.records).toHaveLength(1500);
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('blocked_governance');
  });

  it('CONTROL: the same 1500 without the blocking record -> sent', async () => {
    seed();
    many(1500, -1);
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
  });

  it('a page error past the first page FAILS CLOSED (nothing partial is returned as complete)', async () => {
    seed();
    many(1500, 1200);
    db.failOn.contact_governance_records = 2;
    const loaded = await loadTenantGovernanceRecords(ORG, ['whatsapp']);
    expect(loaded.ok).toBe(false);
    expect(loaded.records).toEqual([]);
  });

  // RETARGETED (G-S NO on b0fbc4dae, item 8 decision): a canonical read failure is HELD, not terminal. Kept: not sent.
  it('a page error during a broadcast -> nothing is sent (held, still pending)', async () => {
    seed();
    many(1500, -1);
    db.failOn.contact_governance_records = 2;
    await expect(processBatch('b1', ['r1'])).rejects.toMatchObject({ code: 'WHATSAPP_GOVERNANCE_HELD' });
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('pending');
    expect(String(recipient().error_message)).toMatch(/^governance_held: canonical governance unreadable/);
  });

  it('an INCONSISTENT page (a row at or before the cursor, e.g. the keyset ignored) FAILS CLOSED instead of looping or truncating', async () => {
    many(1500, 1200);
    db.ignoreGt = true;
    const loaded = await loadTenantGovernanceRecords(ORG, ['whatsapp']);
    expect(loaded.ok).toBe(false);
    expect(db.queries.filter((q) => q.table === 'contact_governance_records').length).toBeLessThanOrEqual(3);
  });

  it('CONTROL: fewer than one page of records -> one data page plus the empty terminating page, all returned', async () => {
    many(10, 3);
    const loaded = await loadTenantGovernanceRecords(ORG, ['whatsapp']);
    expect(loaded).toMatchObject({ ok: true });
    expect(loaded.records).toHaveLength(10);
  });

  it('a server cap BELOW the page size (max_rows 400) still reads every record: the loop ends only on an empty page', async () => {
    db.maxRows = 400;
    many(1500, 1450);
    const loaded = await loadTenantGovernanceRecords(ORG, ['whatsapp']);
    expect(loaded.ok).toBe(true);
    expect(loaded.records).toHaveLength(1500);
  });

  it('G-DNC A-1: more than the page limit -> fails closed AND raises the platform alert with code governance_read_page_limit_exceeded', async () => {
    db.maxRows = 1;                           // one record per page, so 1001 records need 1001 data pages
    many(1001, -1);
    const loaded = await loadTenantGovernanceRecords(ORG, ['whatsapp']);
    expect(loaded).toMatchObject({ ok: false, error: 'governance_read_page_limit_exceeded' });
    expect(sendAlertSpy).toHaveBeenCalledTimes(1);
    const [, , , , context] = sendAlertSpy.mock.calls[0] as unknown[];
    expect(context).toMatchObject({ code: 'governance_read_page_limit_exceeded', organizationId: ORG });
    expect(JSON.stringify(sendAlertSpy.mock.calls[0])).not.toContain('+1555');   // never an address
  });

  it('CONTROL (A-1): just under the limit (999 one-row pages + the empty page) -> complete, no alert', async () => {
    db.maxRows = 1;
    many(999, -1);
    const loaded = await loadTenantGovernanceRecords(ORG, ['whatsapp']);
    expect(loaded.ok).toBe(true);
    expect(loaded.records).toHaveLength(999);
    expect(sendAlertSpy).not.toHaveBeenCalled();
  });

  it('the read is tenant-first on every page', async () => {
    many(1500, -1);
    db.tables.contact_governance_records.push(gov({ id: 'g-zzz-other', organization_id: ORG_B, target_normalized: PHONE, channel: 'whatsapp', governance_type: 'dnc_channel' }));
    const loaded = await loadTenantGovernanceRecords(ORG, ['whatsapp']);
    expect(loaded.records.every((r) => r.organizationId === ORG)).toBe(true);
    const pages = db.queries.filter((q) => q.table === 'contact_governance_records');
    expect(pages.length).toBeGreaterThan(1);
    for (const p of pages) expect(p.filters[0]).toEqual(['eq', 'organization_id', ORG]);
  });
});
