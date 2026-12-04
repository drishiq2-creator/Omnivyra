/**
 * SN-SYNTHETIC-ACCEPTANCE harness (round 32): shared plumbing for the synthetic acceptance suites
 *   backend/tests/acceptance/salesNavSyntheticAcceptance.chrome.test.ts
 *   backend/tests/acceptance/salesNavSyntheticAcceptance.playwright.test.ts
 *   backend/tests/acceptance/salesNavSyntheticAcceptance.productionRefuses.test.ts
 * driven by scripts/salesnav/run-synthetic-acceptance.sh, which builds a THROWAWAY local PostgreSQL 17 cluster with the
 * Sales Navigator migrations (073, 074, 20270315000020/060/080, 20270316000050) and passes its loopback URL in
 * SN_ACCEPT_PG_URL. TEST CODE ONLY - nothing here is imported by production code.
 *
 * What is REAL and what is a double (the report repeats this):
 *   REAL  the Sales Navigator store, run lease, allowance and eligibility SQL (on the throwaway PG17 cluster), every
 *         route handler and service named in the suites, THE page reader (lib/salesnav/salesNavPageReader.js) evaluated
 *         in a JSDOM window, the R3 screen (makeScreen), the source adapter (translateSalesNavLead via the registry).
 *   DOUBLE the PI store behind ingestLeadBatch (in-memory, the upsertSourceRecord rules - the same double Agent C's
 *         salesNavPiDataContract suite uses), the TPIG ledger (FakeTpigDb), the session guard, the company feature
 *         flags, the membership lookup, extension_sessions, the browser (JSDOM pages served from memory).
 * Nothing contacts LinkedIn or any network; no .env file is read; SALESNAV_*_LEGAL_CLEARED is never read from or
 * written to process.env - the legal switch is opened ONLY through the LEGAL_TEST_ENV object handed to the gate by DI.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'fs';
import path from 'path';
import { Client } from 'pg';
import { JSDOM } from 'jsdom';
import { makeSupabaseModule } from '../realschema/pgRestTranslator';
import { loadSalesNavReaderScript } from '../../services/rpaWorker/salesNavReaderScript';
import { pageUrlFor } from '../../services/salesNav/contract';
import { getLeadSourceAdapter } from '../../services/leadIngestion/registry';
import { makeScreen } from '../../services/prospectImportReview/screen';

// -- the owner's reference URL (a test literal; never a production constant; nothing is fetched) ---------------------
export const REFERENCE_URL = 'https://www.linkedin.com/sales/lists/people/7534247697860702208?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';
export const DISALLOWED_URL = `${REFERENCE_URL}&utm_source=newsletter`;

/** The legal switches, opened for THIS harness only (handed to the gate / loop by DI; never process.env). */
export const LEGAL_TEST_ENV: Readonly<Record<string, string>> = Object.freeze({
  SALESNAV_EXTENSION_LEGAL_CLEARED: 'true',
  SALESNAV_RPA_LEGAL_CLEARED: 'true',
});
export const TPIG_TEST_ENV: Readonly<Record<string, string>> = Object.freeze({ TPIG_ENFORCEMENT_MODE: 'enforce' });

// -- the database ---------------------------------------------------------------------------------------------------
export const PG_URL = process.env.SN_ACCEPT_PG_URL ?? '';
/** Set by the runner: a missing database is then a FAILURE, never a skip. */
export const PG_REQUIRED = process.env.SN_ACCEPT_REQUIRED === '1';

/** describe() when the throwaway database is available; a loud failure when the runner required it; else skipped. */
export function describePg(name: string, fn: () => void): void {
  if (PG_URL) { describe(name, fn); return; }
  if (PG_REQUIRED) {
    describe(name, () => { it('requires SN_ACCEPT_PG_URL (scripts/salesnav/run-synthetic-acceptance.sh)', () => { throw new Error('SN_ACCEPT_PG_URL is not set'); }); });
    return;
  }
  // eslint-disable-next-line no-console
  console.info(`[sn-acceptance] SKIPPED "${name}": run scripts/salesnav/run-synthetic-acceptance.sh (it builds the throwaway database)`);
  describe.skip(name, fn);
}

export async function openPg(): Promise<Client> {
  if (!/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost):\d+\/[a-z0-9_]+$/i.test(PG_URL)) {
    throw new Error(`SN_ACCEPT_PG_URL must be a loopback throwaway database: ${PG_URL.replace(/:[^:@/]+@/, ':***@')}`);
  }
  const c = new Client({ connectionString: PG_URL });
  await c.connect();
  // production runs every Sales Navigator call as service_role: so does the harness (the migrations' own grants)
  await c.query('SET ROLE service_role');
  return c;
}

const toIso = (row: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? v.toISOString() : v;
  return out;
};

/**
 * The store deps the services take ({ table, rpc, now }) over the throwaway database: the shared PostgREST translator
 * (realschema/pgRestTranslator) in AUTOCOMMIT (its per-statement savepoints are no-ops: every call is its own
 * request, as in production), wrapped - exactly as backend/tests/realschema/salesnav_page_end_to_end does - for what
 * PostgREST returns and the store requires: a status code, `count: 'exact'` on update, and set-returning RPCs as rows.
 * `extension_sessions` (not a Sales Navigator table) is served by the given in-memory double.
 */
export function pgStore(client: Client, opts: { extensionSessions: (n: string) => any; now?: () => Date }) {
  const autocommit = {
    query: (s: string, p?: unknown[]) => (/^\s*(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)\b/i.test(s)
      ? Promise.resolve({ rows: [], fields: [] }) : client.query(s, p as any[])),
  };
  const sb = makeSupabaseModule(() => autocommit, 'snacc').supabase;
  const statusFor = (op: string, selected: boolean, error: unknown) =>
    (error ? 400 : op === 'insert' || op === 'upsert' ? 201 : op === 'select' ? 200 : selected ? 200 : 204);
  const table = (name: string): any => {
    if (name === 'extension_sessions') return opts.extensionSessions(name);
    const inner: any = sb.from(name);
    let op = 'select'; let selected = false; let wantCount = false;
    const wrap: any = new Proxy(inner, {
      get(target: any, prop: string | symbol) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => target.then((r: any) => {
            const out: any = { ...r, status: statusFor(op, selected, r.error) };
            if (wantCount) { out.count = r.error ? null : (Array.isArray(r.data) ? r.data.length : 0); if (!selected) out.data = null; }
            return out;
          }).then(res, rej);
        }
        const v = target[prop];
        if (typeof v !== 'function') return v;
        return (...args: any[]) => {
          if (prop === 'update' || prop === 'delete') {
            op = String(prop);
            const o = prop === 'update' ? args[1] : args[0];
            const r = target[prop](...(prop === 'update' ? [args[0]] : []));
            if (o && o.count === 'exact') { wantCount = true; r.select('id'); }
            return wrap;
          }
          if (prop === 'insert' || prop === 'upsert') op = String(prop);
          if (prop === 'select' && op !== 'select') selected = true;
          target[prop](...args);
          return wrap;
        };
      },
    });
    return wrap;
  };
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    if (!/^salesnav_[a-z_]+$/.test(fn)) return { data: null, error: { code: 'PGRST202', message: `harness: ${fn} is not on the throwaway schema` }, status: 404 };
    const keys = Object.keys(args);
    try {
      const r = await client.query(`SELECT * FROM public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, keys.map((k) => args[k]));
      return { data: r.rows.map(toIso), error: null, status: 200 };
    } catch (e: any) {
      return { data: null, error: { code: e?.code, message: e?.message, hint: e?.hint ?? null, details: e?.detail ?? null }, status: 400 };
    }
  };
  return { table, rpc: rpc as any, now: opts.now ?? (() => new Date()) };
}

/** Synthetic tenants: the companies rows the migrations' FKs need (throwaway database only). */
export async function seedCompanies(client: Client, ids: Array<[string, string]>): Promise<void> {
  await client.query('RESET ROLE');
  try {
    for (const [id, name] of ids) await client.query('INSERT INTO public.companies (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [id, name]);
  } finally {
    await client.query('SET ROLE service_role');
  }
}

// -- the synthetic list ---------------------------------------------------------------------------------------------
export interface SyntheticLead {
  readonly n: number;
  readonly key: string;
  readonly name: string;
  readonly title?: string;
  readonly headline?: string;
  readonly company?: string;
  readonly companyId?: string;
  readonly companyUrl?: string;
  readonly profileUrl?: string;
  /** undefined = no location element; '' = an EMPTY location element. */
  readonly location?: string;
  readonly degree?: number;
  readonly savedAt?: string;
}

/** The eight sample locations the owner named, plus a control. */
export const SAMPLE_LOCATIONS = [
  'London, England, United Kingdom', 'Pittsburgh, PA', 'Toronto, Ontario, Canada', 'Atlanta, Georgia', 'Tbilisi, Georgia',
  'Bengaluru, Karnataka, India', '', 'Greater Boston Area',
] as const;
const CYCLE = [...SAMPLE_LOCATIONS.filter((l) => l), 'Austin, Texas, United States'];

export const leadKey = (n: number) => `ACwAASyntheticAcceptLead${String(n).padStart(4, '0')}`;

/**
 * 42 distinct synthetic leads. Leads 1-8 carry the eight sample locations in order (lead 7: an EMPTY location
 * element); leads 9-12 miss optional fields (9: no title, 10: no company, 11: no profile URL, 12: no location element
 * and no headline); the rest are complete. Synthetic names only.
 */
export function syntheticLeads(): SyntheticLead[] {
  const out: SyntheticLead[] = [];
  for (let n = 1; n <= 42; n += 1) {
    const co = 1 + (n % 5);
    const base: SyntheticLead = {
      n, key: leadKey(n), name: `Synthetic Person ${String(n).padStart(2, '0')}`,
      title: ['Head of Data', 'VP Engineering', 'Chief Revenue Officer', 'Procurement Lead', 'Operations Director'][n % 5],
      headline: `Synthetic headline ${n}`,
      company: `Synthetic Company ${co}`, companyId: String(424240 + co), companyUrl: `https://www.linkedin.com/company/synthetic-company-${co}/`,
      profileUrl: `https://www.linkedin.com/in/synthetic-person-${String(n).padStart(2, '0')}/`,
      location: n <= 8 ? SAMPLE_LOCATIONS[n - 1] : CYCLE[n % CYCLE.length],
      degree: 1 + (n % 3), savedAt: '2026-11-30T09:00:00.000Z',
    };
    const lead: Record<string, unknown> = { ...base };
    if (n === 9) delete lead.title;
    if (n === 10) { delete lead.company; delete lead.companyId; delete lead.companyUrl; }
    if (n === 11) delete lead.profileUrl;
    if (n === 12) { delete lead.location; delete lead.headline; }
    out.push(lead as unknown as SyntheticLead);
  }
  return out;
}

/** Page 0: leads 1-22 + one nameless row; page 1: leads 21-22 AGAIN + 23-42 + one row with a malformed key. */
export const PAGE_PLAN = { page0: Array.from({ length: 22 }, (_v, i) => i + 1), page1: [21, 22, ...Array.from({ length: 20 }, (_v, i) => i + 23)] };
export const IN_RUN_DUPLICATES = [21, 22];
export const DISTINCT_LEADS = 42;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const meCode = (urn: string) => `<code style="display:none">${esc(JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: urn, plainId: 1 }, included: [] }))}</code>`;

/** One lead row in the reader's own (synthetic, data-x--) markup. */
export function leadRow(l: SyntheticLead): string {
  const parts = [`<span data-anonymize="person-name">${esc(l.name)}</span>`];
  if (l.headline) parts.push(`<span data-anonymize="headline">${esc(l.headline)}</span>`);
  if (l.title) parts.push(`<span data-anonymize="title">${esc(l.title)}</span>`);
  if (l.company) parts.push(`<span data-anonymize="company-name">${esc(l.company)}</span>`);
  if (l.companyId) parts.push(`<a href="/sales/company/${l.companyId}">account</a>`);
  if (l.companyUrl) parts.push(`<a href="${esc(l.companyUrl)}">company page</a>`);
  if (l.profileUrl) parts.push(`<a href="${esc(l.profileUrl)}">profile</a>`);
  if (l.location !== undefined) parts.push(`<span data-anonymize="location">${esc(l.location)}</span>`);
  if (l.degree) parts.push(`<span data-x--lead-degree>${l.degree}</span>`);
  if (l.savedAt) parts.push(`<time datetime="${l.savedAt}">saved</time>`);
  return `<tr data-x--people-list--row data-x--lead--urn="urn:li:fs_salesProfile:(${l.key},NAME_SEARCH,syntok)"><td>${parts.join('')}</td></tr>`;
}
const namelessRow = `<tr data-x--people-list--row data-x--lead--urn="urn:li:fs_salesProfile:(${leadKey(900)},NAME_SEARCH,syntok)"><td><span data-anonymize="title">Nameless row</span></td></tr>`;
const badKeyRow = '<tr data-x--people-list--row data-x--lead--urn="urn:li:fs_salesProfile:(not-a-sales-id,NAME_SEARCH,syntok)"><td><span data-anonymize="person-name">Malformed Key Person</span></td></tr>';
/** Rows the reader must SKIP (no name / no valid key): counted as refused, never submitted. */
export const READER_REFUSED_ROWS = 2;

function pageHtml(memberUrn: string, pageIndex: number, pages: number, rows: string[]): string {
  const next = pageIndex + 1 < pages ? '<button data-x--pagination-next>Next</button>' : '';
  return `<!doctype html><html><body>${meCode(memberUrn)}<h1 data-x--list-name>Synthetic acceptance list</h1>`
    + `<table><tbody>${rows.join('')}</tbody></table><nav data-x--pagination><button aria-current="true">${pageIndex + 1}</button>${next}</nav></body></html>`;
}

/** The two synthetic pages, keyed by the EXACT page URLs the server commands for the reference list (pageUrlFor). */
export function scenarioPages(memberUrn: string): Map<string, string> {
  const leads = syntheticLeads();
  const by = (n: number) => leads.find((l) => l.n === n)!;
  const m = new Map<string, string>();
  m.set(new URL(pageUrlFor(REFERENCE_URL, 0)!.pageUrl).href, pageHtml(memberUrn, 0, 2, [...PAGE_PLAN.page0.map((n) => leadRow(by(n))), namelessRow]));
  m.set(new URL(pageUrlFor(REFERENCE_URL, 1)!.pageUrl).href, pageHtml(memberUrn, 1, 2, [...PAGE_PLAN.page1.map((n) => leadRow(by(n))), badKeyRow]));
  return m;
}

/** A long list (pages of 25 fresh leads) to drive an account into its daily allowance. */
export function capPages(memberUrn: string, pages: number): Map<string, string> {
  const m = new Map<string, string>();
  for (let p = 0; p < pages; p += 1) {
    const rows: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const n = 1000 + p * 25 + i;
      rows.push(leadRow({ n, key: leadKey(n), name: `Synthetic Cap Person ${n}`, title: 'Analyst', company: 'Synthetic Cap Co', location: 'Austin, Texas, United States' }));
    }
    m.set(new URL(pageUrlFor(REFERENCE_URL, p)!.pageUrl).href, pageHtml(memberUrn, p, pages, rows));
  }
  return m;
}

/** THE reader, evaluated in a JSDOM window over the page served from memory (the extension's content script). */
export function readWithReader(pages: Map<string, string>, env: { page_url: string; page_index: number; max_leads: number; position: unknown }, memberUrn: string) {
  const href = new URL(env.page_url).href;
  const html = pages.get(href);
  if (!html) throw new Error(`harness: no synthetic page for ${href} (nothing is fetched)`);
  const win = new JSDOM(html, { url: href, runScripts: 'outside-only' }).window as unknown as { eval: (s: string) => unknown };
  win.eval(loadSalesNavReaderScript()!);
  return JSON.parse(JSON.stringify(win.eval(`omnivyraSalesNavReader.readSalesNavPage(document, location.href, ${JSON.stringify({
    page_url: env.page_url, page_index: env.page_index, url_kind: 'lead_list', max_leads: env.max_leads, position: env.position, acting_member_urn: memberUrn,
  })})`)));
}

/**
 * The browser double for the managed engine: Playwright's page surface (goto / url / evaluate) over JSDOM windows
 * served from memory. A URL with no synthetic page is refused like a blocked request (nothing is fetched). Every
 * reader result is recorded so the harness can count the rows the reader skipped.
 */
export function jsdomPage(pages: Map<string, string>) {
  let win: { eval: (s: string) => unknown } | null = null;
  let current = 'about:blank';
  const visited: string[] = [];
  const results: any[] = [];
  const unmatched: string[] = [];
  return {
    visited, results, unmatched,
    async goto(url: string) {
      const href = new URL(url).href;
      visited.push(href);
      const html = pages.get(href);
      if (!html) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
      win = new JSDOM(html, { url: href, runScripts: 'outside-only' }).window as unknown as { eval: (s: string) => unknown };
      current = href;
    },
    url: () => current,
    async evaluate(expr: string) {
      if (!win) throw new Error('no page');
      const v = await win.eval(expr);
      const out = v === undefined ? v : JSON.parse(JSON.stringify(v));
      // the isolated evaluator hands back the reader's result SERIALISED (a JSON string): record either shape
      const find = (x: any, depth: number): any => {
        if (typeof x === 'string' && depth > 0) { try { return find(JSON.parse(x), depth - 1); } catch { return null; } }
        if (!x || typeof x !== 'object') return null;
        if (Array.isArray(x.leads) && 'reader_version' in x) return x;
        if (depth <= 0) return null;
        for (const v of Object.values(x)) { const f = find(v, depth - 1); if (f) return f; }
        return null;
      };
      const seen = find(out, 4);
      if (seen) results.push(seen);
      else if (out && typeof out === 'object') unmatched.push(Object.keys(out as object).join(','));
      else unmatched.push(typeof out === 'string' ? `string:${(out as string).slice(0, 80)}` : typeof out);
      return out;
    },
  };
}

// -- the PI store double (Agent C's piStore, salesNavPiDataContract.test.ts) + THE R3 screen -------------------------
export type PiPerson = { id: string; org: string; key: string };
export type PiSourceRecord = { org: string; provider: string; recordId: string; ingestionRunId: string; raw: Record<string, unknown>; normalized: any; personId: string };
export function piStore() {
  const persons: PiPerson[] = [];
  const sourceRecords: PiSourceRecord[] = [];
  const calls: Array<{ organizationId: string; source: string; ingestionRunId: string; records: Array<Record<string, unknown>> }> = [];
  let seq = 0;
  const ingest = async ({ organizationId, source, records, ingestionRunId }: any) => {
    calls.push({ organizationId, source, ingestionRunId, records });
    const adapter = getLeadSourceAdapter(source);
    const outcomes = records.map((raw: Record<string, unknown>) => {
      const { normalized, raw: evidence } = adapter.translate(raw, organizationId);
      const key = (normalized.person?.externalKeys as any)?.[source]?.external_id as string;
      let p = persons.find((x) => x.org === organizationId && x.key === key);
      const isNew = !p;
      if (!p) { p = { id: `person-${++seq}`, org: organizationId, key }; persons.push(p); }
      const existing = sourceRecords.find((r) => r.org === organizationId && r.provider === source && r.recordId === normalized.externalId);
      // upsertSourceRecord: one row per (company, provider, record id); ingestion_run_id written on INSERT only
      if (!existing) sourceRecords.push({ org: organizationId, provider: source, recordId: normalized.externalId, ingestionRunId, raw: evidence, normalized, personId: p.id });
      return { externalId: normalized.externalId, ok: true, prospectId: p.id, prospectOutcome: isNew ? 'created' : 'unchanged', provenanceOutcome: existing ? 'unchanged' : 'created' };
    });
    return { organizationId, source, total: records.length, succeeded: records.length, failed: 0, outcomes };
  };
  const screen = makeScreen({
    ports: {
      byExternalKey: async (org: string, _source: string, id: string) => ({ persons: persons.filter((p) => p.org === org && p.key === id).map((p) => ({ id: p.id })) }) as never,
      byEmail: async () => ({ persons: [] }) as never,
      byPhone: async () => ({ persons: [] }) as never,
      byNameToken: async () => ({ persons: [] }) as never,
    } as never,
    hold: (async () => ({ held: 0 })) as never,
  });
  return { persons, sourceRecords, calls, ingest, screen };
}

// -- evidence for the owner's report ----------------------------------------------------------------------------------
export interface Check { step: string; label: string; expected: unknown; actual: unknown; pass: boolean }
const canon = (v: unknown) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as any)[k]])) : x));

/** Records every expected/actual pair (so a FAIL is in the report too) and asserts it. */
export function evidence(name: string) {
  const checks: Check[] = [];
  const data: Record<string, unknown> = {};
  return {
    checks, data,
    check(step: string, label: string, expected: unknown, actual: unknown) {
      const pass = canon(expected) === canon(actual);
      checks.push({ step, label, expected, actual, pass });
      expect({ label, value: actual }).toEqual({ label, value: expected });
    },
    put(key: string, value: unknown) { data[key] = value; },
    write() {
      const dir = process.env.SN_ACCEPT_OUT;
      if (!dir) return;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `evidence-${name}.json`), JSON.stringify({ name, checks, data }, null, 2));
    },
  };
}

/** A NextApiResponse double that records status and body. */
export function call(body: unknown, query: Record<string, string> = {}, method = 'POST', headers: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => res;
  res.end = () => res;
  return { req: { method, query, body, headers } as any, res };
}
export const flush = () => new Promise((r) => setImmediate(r));

// -- the synthetic world (identities, governance by DI, stores) --------------------------------------------------------
import type { Client as PgClient } from 'pg';
import { rowsTable } from '../helpers/controlTowerDoubles';
import type { FakeTpigDb } from '../helpers/fakeTpigDb';
import { salesNavLegalCleared, salesNavRouteGate } from '../../services/salesNav/gate';
import { withAccountEligibility, type AccountGateDeps } from '../../services/salesNav/accountEligibilityGate';
import { activeExtensionBinding } from '../../services/salesNav/memberBinding';
import { readMemberSubscriptionEligibility } from '../../services/salesNav/allowancePolicy';
import { SALESNAV_ELIGIBILITY_MECHANISM } from '../../services/salesNav/contract';
import { tpigSalesNavGovernance } from '../../services/automationControlPlane/governanceTpig';
import { agreementFromReason } from '../../services/salesNav/accountEligibilityRead';

export interface Ids {
  readonly tag: string;
  readonly ORG: string; readonly ORG_NOENT: string;
  readonly SUPER: string; readonly ADMIN: string; readonly USER: string; readonly USER_FREE: string; readonly USER_CAP: string; readonly USER_NOENT: string;
  readonly M_EXT: string; readonly M_FREE: string; readonly M_CAP: string; readonly M_NOENT: string;
}
/** Synthetic identities; `tag` is one hex digit so each suite has its own tenants and members in the shared database. */
export function idsFor(tag: string): Ids {
  const u = (n: number) => `5a1e${tag}000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const m = (s: string) => `ACoAAASynthAccept${tag}${s}`;
  return {
    tag, ORG: u(1), ORG_NOENT: u(2), SUPER: u(10), ADMIN: u(11), USER: u(12), USER_FREE: u(13), USER_CAP: u(14), USER_NOENT: u(15),
    M_EXT: m('ExtBound01'), M_FREE: m('FreeAcct01'), M_CAP: m('CapAcct001'), M_NOENT: m('NoEntitle1'),
  };
}
export const urnOf = (member: string) => `urn:li:fsd_profile:${member}`;

/**
 * Everything the suites inject. Opened ONLY here and ONLY by DI: the legal switch (LEGAL_TEST_ENV), the company flags
 * (always on), TPIG enforce mode (TPIG_TEST_ENV), the membership read (the FakeTpigDb roles), and the subscription
 * port = Agent C's REAL readMemberSubscriptionEligibility over the throwaway database, with the seat-evidence
 * mechanism authorised for THIS harness (production: AUTHORISED_SUBSCRIPTION_MECHANISMS is empty).
 */
export function buildWorld(client: PgClient, tpigDb: FakeTpigDb) {
  const ext = rowsTable([]);
  const store = pgStore(client, { extensionSessions: ext.table });
  const membership = async (userId: string, orgId: string) => (tpigDb.tables.user_company_roles
    .some((r) => r.user_id === userId && r.company_id === orgId && r.status === 'active') ? 'active' as const : 'departed' as const);
  /** TEST-ONLY adapter: C's seat-evidence read -> B's subscription port (the B/C adapter is being built elsewhere). */
  const subscription = {
    readMemberSubscriptionEligibility: async (org: string, member: string) => {
      const e = await readMemberSubscriptionEligibility(org, member, store);
      return { state: e.state, mechanism: e.mechanism, verifiedAt: e.verifiedAt, expiresAt: e.expiresAt };
    },
  };
  const flagsOn = (async () => ({ enabled: true })) as any;
  const gate = ((ctx: any, t: any) => salesNavRouteGate(ctx, t, { env: LEGAL_TEST_ENV, evaluate: flagsOn })) as typeof salesNavRouteGate;
  const legalCleared = ((t: any) => salesNavLegalCleared(t, LEGAL_TEST_ENV)) as typeof salesNavLegalCleared;
  const accountDeps: AccountGateDeps = {
    membership, binding: activeExtensionBinding, store, subscription, authorisedMechanisms: [SALESNAV_ELIGIBILITY_MECHANISM],
  };
  const tpig = tpigSalesNavGovernance({ env: TPIG_TEST_ENV as Record<string, string> });
  const governance = withAccountEligibility(tpig, accountDeps) as any;
  const pi = piStore();
  const agreement = async (org: string, user: string) => agreementFromReason(await tpig({ organizationId: org, initiatedBy: user } as any, 'extension', { allowed: true, reason: 'cleared' }));
  return { ext, store, membership, subscription, gate, legalCleared, accountDeps, tpig, governance, pi, agreement, flagsOn };
}
export type World = ReturnType<typeof buildWorld>;

// -- report helpers ---------------------------------------------------------------------------------------------
import { SALESNAV_SOURCE as SN_SOURCE, salesNavSourceType as snSourceType } from '../../services/salesNav/contract';
export const pick = (row: any) => (row ? {
  id: row.id, status: row.status, status_code: row.status_code, transport: row.transport, url_kind: row.url_kind, pages_read: row.pages_read, leads_read: row.leads_read,
  accepted: row.accepted, rejected: row.rejected, created_count: row.created_count, updated_count: row.updated_count, skipped_duplicates: row.skipped_duplicates,
  held_for_review: row.held_for_review, dropped: row.dropped, quota_refused: row.quota_refused, active_route: row.active_route,
  engine_selection_reason: row.engine_selection_reason,
} : null);

/** SN-PI-DATA-CONTRACT section 2, per field: where it lands in the record and how many of the 42 carry it. */
export function fieldTable(recs: any[], run: any) {
  const has = (f: (r: any) => unknown) => recs.filter((r) => { const v = f(r); return v !== null && v !== undefined && v !== ''; }).length;
  const L = syntheticLeads();
  const missing = (k: keyof (typeof L)[number]) => L.filter((l) => l[k] === undefined || l[k] === '').length;
  return [
    { field: 'Full name', required: 'Essential', storedAs: 'person.fullName + raw.full_name', populated: has((r) => r.normalized.person?.fullName), expectedMissing: 0 },
    { field: 'Current designation (title)', required: 'Essential', storedAs: 'person.jobTitle + raw.title', populated: has((r) => r.normalized.person?.jobTitle), expectedMissing: missing('title') },
    { field: 'Company name', required: 'Essential', storedAs: 'raw.company_name (+ account.name when the SN company id anchors it)', populated: has((r) => r.raw.company_name), expectedMissing: missing('company') },
    { field: 'LinkedIn profile URL (/in/)', required: 'Essential (when shown)', storedAs: 'raw.public_profile_url', populated: has((r) => r.raw.public_profile_url), expectedMissing: missing('profileUrl') },
    { field: 'Provider profile id', required: 'Essential', storedAs: 'externalId salesnav:<lead_key> + externalKeys.linkedin_sales_navigator', populated: has((r) => r.normalized.person?.externalKeys?.[SN_SOURCE]?.external_id), expectedMissing: 0 },
    { field: 'Source platform / product', required: 'Essential', storedAs: 'source / provider', populated: has((r) => (r.normalized.source === SN_SOURCE ? 1 : null)), expectedMissing: 0 },
    { field: 'Source type', required: 'Essential', storedAs: 'run.url_kind -> salesNavSourceType (via the run id)', populated: snSourceType(run.url_kind) ? recs.length : 0, expectedMissing: 0 },
    { field: 'Source run id', required: 'Essential', storedAs: 'ingestionRunId', populated: has((r) => r.ingestionRunId), expectedMissing: 0 },
    { field: 'Extraction timestamp (server clock)', required: 'Essential', storedAs: 'observedAt', populated: has((r) => r.normalized.observedAt), expectedMissing: 0 },
    { field: 'Company profile URL', required: 'Useful', storedAs: 'raw.company_linkedin_url', populated: has((r) => r.raw.company_linkedin_url), expectedMissing: missing('companyUrl') },
    { field: 'Employer anchor (SN company id)', required: 'Useful', storedAs: 'account.externalId', populated: has((r) => r.normalized.account?.externalId), expectedMissing: missing('companyId') },
    { field: 'Headline', required: 'Useful', storedAs: 'raw.headline', populated: has((r) => r.raw.headline), expectedMissing: missing('headline') },
    { field: 'Original location text', required: 'Useful', storedAs: 'raw.location (verbatim)', populated: has((r) => r.raw.location), expectedMissing: L.filter((l) => !l.location).length },
    { field: 'Country', required: 'Useful', storedAs: 'person.countryCode (only when certain)', populated: has((r) => r.normalized.person?.countryCode), expectedMissing: null },
    { field: 'State / region', required: 'Useful', storedAs: 'person.region (only when certain)', populated: has((r) => r.normalized.person?.region), expectedMissing: null },
    { field: 'City', required: 'Useful', storedAs: 'person.city (only when certain)', populated: has((r) => r.normalized.person?.city), expectedMissing: null },
    { field: 'Industry', required: 'Useful', storedAs: 'not extracted or inferred (field policy)', populated: has((r) => r.normalized.account?.industry ?? r.raw.industry), expectedMissing: null },
    { field: 'Email / phone', required: 'Never', storedAs: 'never taken from the page', populated: has((r) => r.normalized.person?.email ?? r.normalized.person?.phone), expectedMissing: null },
  ] as Array<{ field: string; required: string; storedAs: string; populated: number; expectedMissing: number | null }>;
}

export function sampleOf(r: any, run: any) {
  const p = r.normalized.person ?? {};
  return {
    lead_key: r.raw.lead_key, full_name: p.fullName ?? null, job_title: p.jobTitle ?? null, company_name: r.raw.company_name ?? null,
    employer_anchor: r.normalized.account ?? null, profile_url: r.raw.public_profile_url ?? null, company_url: r.raw.company_linkedin_url ?? null,
    headline: r.raw.headline ?? null, location_original: r.raw.location ?? null, country: p.countryCode ?? null, state_region: p.region ?? null, city: p.city ?? null,
    external_id: r.recordId, external_key: p.externalKeys ?? null, source: r.normalized.source, source_type: snSourceType(run.url_kind),
    run_id: r.ingestionRunId, capture_transport: r.raw.capture_transport, observed_at: r.normalized.observedAt,
  };
}

/** The consent-ledger WRITE behind the REAL recordSalesNavAck (version + text-hash check), into the FakeTpigDb rows. */
export function ackLedgerDouble(tpigDb: FakeTpigDb) {
  return (async (c: any) => {
    tpigDb.tables.consent_records.push({ id: `ack-${tpigDb.tables.consent_records.length + 1}`, organization_id: c.organizationId, platform: c.platform,
      capability: c.capability, consent_version: c.consentVersion, granted_by: c.grantedBy, granted_at: c.grantedAt, revoked_at: null, revoked_by: null,
      scope_snapshot: c.scopeSnapshot, metadata: c.metadata });
    return { id: 'ack' };
  }) as any;
}
