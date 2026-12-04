/**
 * DNC S1 / C-F (G-DNC, 2026-12-04) - the browser DM chain steps `continue_thread` and `start_new_dm` SEND a message
 * to a person (communityAiActionExecutorContracts.ts: "the extension's start_new_dm opens AND sends";
 * `continue_thread(text, ...)` with `autoSubmit: true`). A row or step carrying either action type must be judged by
 * the contact gate like a `dm`, never answered `not_contacting`.
 *
 * Real: checkCommunityActionContactGovernance, isSuppressed, mayContact. Doubled: the table layer only.
 */

type Row = Record<string, unknown>;
type Filter = [kind: string, column: string, value: unknown];

const db = {
  tables: {} as Record<string, Row[]>,
  failures: {} as Record<string, { code: string; message: string }>,
};

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const st = { filters: [] as Filter[] };
    const match = (r: Row): boolean => st.filters.every(([k, c, v]) => {
      if (k === 'eq') return r[c] === v;
      if (k === 'is') return (r[c] ?? null) === v;
      if (k === 'in') return Array.isArray(v) && (v as unknown[]).includes(r[c] ?? null);
      if (k === 'gt') return String(r[c]) > String(v);
      return true;
    });
    const exec = async (mode: 'many' | 'maybe') => {
      await Promise.resolve();
      const failure = db.failures[table];
      if (failure) return { data: null, error: failure };
      const found = (db.tables[table] ?? []).filter(match);
      return mode === 'many' ? { data: found, error: null } : { data: found[0] ?? null, error: null };
    };
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (c: string, v: unknown) => { st.filters.push(['eq', c, v]); return b; },
      is: (c: string, v: unknown) => { st.filters.push(['is', c, v]); return b; },
      in: (c: string, v: unknown) => { st.filters.push(['in', c, v]); return b; },
      gt: (c: string, v: unknown) => { st.filters.push(['gt', c, v]); return b; },
      or: () => b,
      order: () => b,
      limit: () => exec('many'),
      maybeSingle: () => exec('maybe'),
      single: () => exec('maybe'),
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => exec('many').then(res, rej),
    };
    return b;
  },
}));

import { checkCommunityActionContactGovernance, isContactingAction } from '../../services/communityAiContactGovernanceGate';

const ORG = '00000000-0000-4000-8000-00000000000a';
const PROFILE = 'https://www.linkedin.com/in/Jane-Doe';

const suppress = () => db.tables.contact_governance_records.push({
  id: 'g-1', organization_id: ORG, person_id: null, target_normalized: PROFILE.toLowerCase(),
  channel: 'linkedin', governance_type: 'dnc_channel',
  effective_from: '2026-01-01T00:00:00.000Z', effective_until: null, revoked_at: null, purpose_scope: null,
});

const step = (actionType: string) => ({
  id: 'act-1', organization_id: ORG, platform: 'linkedin', action_type: actionType, target_id: PROFILE, metadata: null,
});

beforeEach(() => {
  db.tables = { contact_governance_records: [], suppression_entries: [], identity_claims: [], engagement_messages: [], engagement_threads: [], engagement_authors: [] };
  db.failures = {};
});

describe.each(['continue_thread', 'start_new_dm'])('C-F: %s is a contacting action', (actionType) => {
  it('is classified as contacting', () => {
    expect(isContactingAction(actionType)).toBe(true);
    expect(isContactingAction(actionType.toUpperCase())).toBe(true);
  });

  it('a suppressed recipient -> CONTACT_SUPPRESSED, never not_contacting', async () => {
    suppress();
    const r = await checkCommunityActionContactGovernance(step(actionType));
    expect(r).toMatchObject({ allowed: false, code: 'CONTACT_SUPPRESSED' });
  });

  it('CONTROL: the same recipient with no restriction -> allowed AFTER a real check (checked > 0)', async () => {
    const r = await checkCommunityActionContactGovernance(step(actionType));
    expect(r.allowed).toBe(true);
    expect(r.reason).not.toBe('not_contacting');
    expect(r.checked).toBeGreaterThan(0);
  });

  it('the person named in DM metadata is the one checked (resolved like a dm): suppressed -> CONTACT_SUPPRESSED', async () => {
    suppress();
    const r = await checkCommunityActionContactGovernance({
      ...step(actionType), target_id: 'https://www.linkedin.com/messaging/thread/2-abc/', metadata: { recipient_profile_url: PROFILE },
    });
    expect(r).toMatchObject({ allowed: false, code: 'CONTACT_SUPPRESSED' });
  });

  it('an unreadable governance store -> CONTACT_GOVERNANCE_UNAVAILABLE (fail closed)', async () => {
    db.failures.contact_governance_records = { code: '08006', message: 'connection failure' };
    const r = await checkCommunityActionContactGovernance(step(actionType));
    expect(r).toMatchObject({ allowed: false, code: 'CONTACT_GOVERNANCE_UNAVAILABLE' });
  });
});

describe('CONTROL: the existing classification is unchanged', () => {
  it.each(['dm', 'reply', 'follow'])('%s is contacting', (t) => expect(isContactingAction(t)).toBe(true));
  it.each(['like', 'share', 'open_thread', 'read'])('%s is not (owner question G6-3 for like/share)', (t) => expect(isContactingAction(t)).toBe(false));
});
