/**
 * TPIG Phase B on the real schema: 20270312000001 (consent ledger widened by the two TPIG acceptances) and
 * 20270312000002 (write-once agreement documents, admin routing, tpig_record_acceptance, private bucket).
 * Synthetic tenants only; every test runs inside a rolled-back transaction.
 */
import { db, seedTenants, ORG_A, ORG_B, inRollback, attempt, effect } from './setup';

const ADMIN_A = '00000000-0000-4000-8000-0000000000a1';
const MEMBER_A = '00000000-0000-4000-8000-0000000000a2';
const ADMIN_B = '00000000-0000-4000-8000-0000000000b1';
const SHA = 'a'.repeat(64);

async function seedPeople(): Promise<void> {
  await seedTenants();
  for (const [id, email] of [[ADMIN_A, 'admin-a@example.test'], [MEMBER_A, 'member-a@example.test'], [ADMIN_B, 'admin-b@example.test']]) {
    await db.query(`INSERT INTO public.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [id, email]);
  }
  await db.query(
    `INSERT INTO public.user_company_roles (user_id, company_id, role, status) VALUES
       ($1, $4, 'COMPANY_ADMIN', 'active'), ($2, $4, 'CONTENT_CREATOR', 'active'), ($3, $5, 'COMPANY_ADMIN', 'active')`,
    [ADMIN_A, MEMBER_A, ADMIN_B, ORG_A, ORG_B]);
}

function payload(over: Record<string, unknown> = {}) {
  return {
    organization_id: ORG_A, accepted_by: ADMIN_A, agreement_kind: 'provider', platform: 'tpig:social:linkedin',
    provider_key: 'social:linkedin', integration_name: 'LinkedIn account connection', agreement_id: 'provider-social-linkedin',
    agreement_version: 'v1', agreement_status: 'approved', accepted_text: 'Synthetic agreement text\n', text_sha256: SHA,
    accepted_scopes: ['w_member_social'], declarations: null, accepted_by_name: 'Ada Admin', legal_company_name: 'Tenant A Ltd',
    authority_declaration: 'I confirm that I am authorised to accept this agreement and bind Tenant A Ltd to its applicable terms.',
    accepted_at: '2027-03-15T12:00:00Z', accepted_timezone: 'Asia/Kolkata', idempotency_key: `${ADMIN_A}:key-0001`,
    consent_metadata: { text_sha256: SHA, agreement_id: 'provider-social-linkedin', agreement_status: 'approved' }, ...over,
  };
}
const record = async (p: Record<string, unknown>) => (await db.query(`SELECT public.tpig_record_acceptance($1::jsonb) AS r`, [JSON.stringify(p)])).rows[0].r;

describe('20270312000001: the consent ledger admits exactly the two TPIG acceptances', () => {
  it('the capability check is EXACTLY 11 values and validated', async () => {
    const { rows } = await db.query(
      `SELECT array_agg(m[1] ORDER BY m[1]) AS v, bool_and(c.convalidated) AS valid
         FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
        WHERE c.conrelid = 'public.consent_records'::regclass AND c.conname = 'consent_records_capability_check'`);
    expect(rows[0].v).toEqual(['ingest_comments', 'ingest_communities', 'ingest_dms', 'ingest_mentions', 'listen',
      'monitor_competitors', 'publish', 'salesnav_linkedin_restriction_ack', 'tenant_data_controller_ack',
      'tpig_general_agreement', 'tpig_provider_agreement']);
    expect(rows[0].valid).toBe(true);
  });

  it('the existing data-controller acknowledgement is still admitted (unaffected); a made-up value is still refused', () => inRollback(async () => {
    await seedTenants();
    // 20270316000100: a TPIG row carries metadata.text_sha256 (64 lower-case hex) - the CHECK consent_records_tpig_text_hash_chk.
    const ins = (cap: string, metadata: Record<string, unknown> = {}) => attempt(
      `INSERT INTO public.consent_records (organization_id, platform, capability, consent_version, granted_at, metadata) VALUES ($1, 'pi_data', $2, 'v', now(), $3::jsonb)`,
      [ORG_A, cap, JSON.stringify(metadata)]);
    expect(await ins('tenant_data_controller_ack')).toBe('ok');
    expect(await ins('tpig_provider_agreement', { text_sha256: SHA })).toBe('ok');
    expect(await ins('tpig_made_up')).toBe('23514');
  }));
});

describe('20270312000002: tpig_record_acceptance + write-once documents', () => {
  it('CONTROL: an active Company Admin records ONE consent row + ONE document row, atomically', () => inRollback(async () => {
    await seedPeople();
    const r = await record(payload());
    expect(r.replayed).toBe(false);
    const c = await db.query(`SELECT capability, platform, consent_version, granted_by, revoked_at FROM public.consent_records WHERE id = $1`, [r.consent_record_id]);
    expect(c.rows[0]).toMatchObject({ capability: 'tpig_provider_agreement', platform: 'tpig:social:linkedin', consent_version: 'v1', granted_by: ADMIN_A, revoked_at: null });
    const d = await db.query(`SELECT consent_record_id, accepted_text, text_sha256, legal_company_name, accepted_by_role, accepted_timezone, storage_path FROM public.integration_agreement_documents WHERE id = $1`, [r.document_id]);
    expect(d.rows[0]).toMatchObject({ consent_record_id: r.consent_record_id, accepted_text: 'Synthetic agreement text\n', text_sha256: SHA,
      legal_company_name: 'Tenant A Ltd', accepted_by_role: 'COMPANY_ADMIN', accepted_timezone: 'Asia/Kolkata', storage_path: null });
  }));

  // P1b (CT decision A): the social UMBRELLA is a provider acceptance with the pseudo provider key 'social:all'
  // (agreement 'social-platforms'). No migration: the 002/100 RPC accepts any provider key of 3..200 characters and
  // requires platform = 'tpig:' || provider_key. One live acceptance per (org, platform, capability, version, text).
  it('P1b: the social umbrella (provider social:all, agreement social-platforms) records on the real schema, once per version', () => inRollback(async () => {
    await seedPeople();
    const umbrella = (over: Record<string, unknown> = {}) => payload({
      platform: 'tpig:social:all', provider_key: 'social:all', integration_name: 'Social media and community platform connections (all platforms)',
      agreement_id: 'social-platforms', accepted_scopes: ['threads_basic', 'w_member_social'], idempotency_key: `${ADMIN_A}:umbrella-0001`,
      consent_metadata: { text_sha256: SHA, agreement_id: 'social-platforms', agreement_status: 'approved', provider_key: 'social:all' }, ...over,
    });
    const r = await record(umbrella());
    expect(r).toMatchObject({ replayed: false, agreement_id: 'social-platforms', agreement_version: 'v1' });
    const c = await db.query(`SELECT capability, platform, consent_version, revoked_at FROM public.consent_records WHERE id = $1`, [r.consent_record_id]);
    expect(c.rows[0]).toMatchObject({ capability: 'tpig_provider_agreement', platform: 'tpig:social:all', consent_version: 'v1', revoked_at: null });
    const again = await record(umbrella({ accepted_at: '2027-03-15T12:05:00Z' }));
    expect(again).toMatchObject({ replayed: true, consent_record_id: r.consent_record_id, agreement_id: 'social-platforms' });
    // CONTROL: the platform must still be 'tpig:' || provider_key (no wildcard platform accepted)
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(umbrella({ platform: 'tpig:social:threads', idempotency_key: `${ADMIN_A}:umbrella-0002` }))])).not.toBe('ok');
  }));

  it('a non-admin member is refused (42501) and NOTHING is written', () => inRollback(async () => {
    await seedPeople();
    const before = Number((await db.query(`SELECT count(*) FROM public.consent_records WHERE organization_id = $1`, [ORG_A])).rows[0].count);
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ accepted_by: MEMBER_A, idempotency_key: `${MEMBER_A}:key-0001` }))])).toBe('42501');
    const after = Number((await db.query(`SELECT count(*) FROM public.consent_records WHERE organization_id = $1`, [ORG_A])).rows[0].count);
    expect(after).toBe(before);
  }));

  it('cross-tenant: an admin of company B cannot accept for company A', () => inRollback(async () => {
    await seedPeople();
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ accepted_by: ADMIN_B, idempotency_key: `${ADMIN_B}:key-0001` }))])).toBe('42501');
  }));

  it('a retry with the same idempotency key returns the FIRST acceptance and writes nothing new', () => inRollback(async () => {
    await seedPeople();
    const first = await record(payload());
    const again = await record(payload({ accepted_at: '2027-03-15T12:05:00Z' }));
    expect(again).toEqual({ replayed: true, consent_record_id: first.consent_record_id, document_id: first.document_id, agreement_id: 'provider-social-linkedin', agreement_version: 'v1' });
    const n = await db.query(`SELECT count(*) FROM public.integration_agreement_documents WHERE organization_id = $1`, [ORG_A]);
    expect(Number(n.rows[0].count)).toBe(1);
  }));

  it('a document row is append-only: content cannot change and it cannot be deleted', () => inRollback(async () => {
    await seedPeople();
    const r = await record(payload());
    expect(await attempt(`UPDATE public.integration_agreement_documents SET accepted_text = 'forged' WHERE id = $1`, [r.document_id])).not.toBe('ok');
    expect(await attempt(`UPDATE public.integration_agreement_documents SET legal_company_name = 'Other Ltd' WHERE id = $1`, [r.document_id])).not.toBe('ok');
    expect(await attempt(`DELETE FROM public.integration_agreement_documents WHERE id = $1`, [r.document_id])).not.toBe('ok');
  }));

  it('the render reference can be set ONCE (all four together), never overwritten', () => inRollback(async () => {
    await seedPeople();
    const r = await record(payload());
    const set = (path: string) => effect(
      `UPDATE public.integration_agreement_documents SET storage_bucket = 'integration-agreements', storage_path = $2, document_sha256 = $3, rendered_at = now() WHERE id = $1`,
      [r.document_id, path, 'b'.repeat(64)]);
    expect(await attempt(`UPDATE public.integration_agreement_documents SET storage_path = 'x' WHERE id = $1`, [r.document_id])).not.toBe('ok');
    expect(await set(`${ORG_A}/${r.document_id}/one.pdf`)).toBe('ok');
    expect(await set(`${ORG_A}/${r.document_id}/two.pdf`)).not.toBe('ok');
  }));

  it('withdrawal = revoked_at on the consent row; the document survives unchanged', () => inRollback(async () => {
    await seedPeople();
    const r = await record(payload());
    expect(await effect(`UPDATE public.consent_records SET revoked_at = now(), revoked_by = $2 WHERE id = $1`, [r.consent_record_id, ADMIN_A])).toBe('ok');
    expect(await attempt(`DELETE FROM public.consent_records WHERE id = $1`, [r.consent_record_id])).not.toBe('ok');
    const d = await db.query(`SELECT accepted_text FROM public.integration_agreement_documents WHERE id = $1`, [r.document_id]);
    expect(d.rows[0].accepted_text).toBe('Synthetic agreement text\n');
  }));

  it('a new version creates a NEW document; the earlier one is still retrievable', () => inRollback(async () => {
    await seedPeople();
    const v1 = await record(payload());
    const v2 = await record(payload({ agreement_version: 'v2', accepted_text: 'Synthetic v2\n', idempotency_key: `${ADMIN_A}:key-0002` }));
    expect(v2.document_id).not.toBe(v1.document_id);
    const all = await db.query(`SELECT agreement_version FROM public.integration_agreement_documents WHERE organization_id = $1 ORDER BY agreement_version`, [ORG_A]);
    expect(all.rows.map((x: { agreement_version: string }) => x.agreement_version)).toEqual(['v1', 'v2']);
  }));

  it('shape checks: a general acceptance needs declarations; a bad fingerprint is refused', () => inRollback(async () => {
    await seedPeople();
    const call = (p: Record<string, unknown>) => attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(p)]);
    expect(await call(payload({ agreement_kind: 'general', provider_key: null, platform: 'tpig', declarations: null, idempotency_key: `${ADMIN_A}:key-g001` }))).toBe('23514');
    expect(await call(payload({ agreement_kind: 'general', provider_key: null, platform: 'tpig', declarations: { linkedin: 'connect_now' }, idempotency_key: `${ADMIN_A}:key-g002` }))).toBe('ok');
    expect(await call(payload({ text_sha256: 'not-a-sha', idempotency_key: `${ADMIN_A}:key-0009` }))).toBe('23514');
  }));

  it('requests: one pending per (company, provider); resolution states are consistent', () => inRollback(async () => {
    await seedPeople();
    const ins = () => effect(`INSERT INTO public.integration_agreement_requests (organization_id, provider_key, requested_by) VALUES ($1, 'crm:hubspot', $2)`, [ORG_A, MEMBER_A]);
    expect(await ins()).toBe('ok');
    expect(await ins()).toBe('23505');
    expect(await attempt(`UPDATE public.integration_agreement_requests SET status = 'accepted' WHERE organization_id = $1`, [ORG_A])).toBe('23514');
    // CONTROL: a different provider is its own pending request.
    expect(await effect(`INSERT INTO public.integration_agreement_requests (organization_id, provider_key, requested_by) VALUES ($1, 'cms:ghost', $2)`, [ORG_A, MEMBER_A])).toBe('ok');
  }));

  it('review B-2: TRUNCATE is refused even for the owner; service_role has no DELETE/TRUNCATE (both ways)', () => inRollback(async () => {
    await seedPeople();
    await record(payload());
    expect(await attempt(`TRUNCATE public.integration_agreement_documents`)).not.toBe('ok');
    const { rows } = await db.query(`
      SELECT has_table_privilege('service_role', 'public.integration_agreement_documents', 'DELETE') AS del,
             has_table_privilege('service_role', 'public.integration_agreement_documents', 'TRUNCATE') AS trunc,
             has_table_privilege('service_role', 'public.integration_agreement_requests', 'DELETE') AS req_del,
             has_table_privilege('service_role', 'public.integration_agreement_documents', 'INSERT') AS ins,
             has_table_privilege('service_role', 'public.integration_agreement_documents', 'UPDATE') AS upd`);
    expect(rows[0]).toEqual({ del: false, trunc: false, req_del: false, ins: true, upd: true });
    const n = await db.query(`SELECT count(*) FROM public.integration_agreement_documents WHERE organization_id = $1`, [ORG_A]);
    expect(Number(n.rows[0].count)).toBe(1);
  }));

  it('review SF-2: a draft status or a platform that does not match the kind/provider is refused (22023)', () => inRollback(async () => {
    await seedPeople();
    const call = (p: Record<string, unknown>) => attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(p)]);
    expect(await call(payload({ agreement_status: 'draft', idempotency_key: `${ADMIN_A}:key-d001` }))).toBe('22023');
    expect(await call(payload({ platform: 'tpig:crm:hubspot', idempotency_key: `${ADMIN_A}:key-d002` }))).toBe('22023');
    expect(await call(payload({ agreement_kind: 'general', idempotency_key: `${ADMIN_A}:key-d003`, declarations: { a: 'connect_now' } }))).toBe('22023');
    // CONTROL: the matching shape is accepted.
    expect(await call(payload({ idempotency_key: `${ADMIN_A}:key-d004` }))).toBe('ok');
  }));

  it('review SF-1: a reused key for a DIFFERENT acceptance is TP409; the same acceptance replays with its stored agreement', () => inRollback(async () => {
    await seedPeople();
    const first = await record(payload());
    expect(first).toMatchObject({ agreement_id: 'provider-social-linkedin', agreement_version: 'v1' });
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ agreement_version: 'v2' }))])).toBe('TP409');
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({
      provider_key: 'crm:hubspot', platform: 'tpig:crm:hubspot', agreement_id: 'provider-crm-hubspot' }))])).toBe('TP409');
    const again = await record(payload());
    expect(again).toMatchObject({ replayed: true, consent_record_id: first.consent_record_id, agreement_id: 'provider-social-linkedin', agreement_version: 'v1' });
  }));

  it('review SF-6: the database role check normalises like normalizeRole (admin aliases accepted, others refused)', () => inRollback(async () => {
    await seedPeople();
    const ALIAS = '00000000-0000-4000-8000-0000000000a5';
    await db.query(`INSERT INTO public.users (id, email) VALUES ($1, 'alias-a@example.test')`, [ALIAS]);
    await db.query(`INSERT INTO public.user_company_roles (user_id, company_id, role, status) VALUES ($1, $2, ' company admin ', 'active')`, [ALIAS, ORG_A]);
    // kept (effect, not a probe): the acceptance stays, so the next calls meet a LIVE acceptance of v1 / SHA
    expect(await effect(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ accepted_by: ALIAS, idempotency_key: `${ALIAS}:key-0001` }))])).toBe('ok');
    // re-review N-7: a tab/newline around the role is trimmed like JS trim (accepted, as by the app). The role check runs
    // BEFORE any insert, so reaching the once-per-version refusal (TP410, 20270316000100) - not 42501 - proves the alias
    // passed. The same version AND text under a NEW key is refused: TP410 (the app answers 409
    // already_accepted_current_version: unit suite tpigOncePerVersionTp410.test.ts).
    await db.query(`UPDATE public.user_company_roles SET role = E'admin	' WHERE user_id = $1`, [ALIAS]);
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ accepted_by: ALIAS, idempotency_key: `${ALIAS}:key-0003` }))])).toBe('TP410');
    // CONTROL (positive): the same version with a DIFFERENT text (text_changed) is a genuine re-accept -> recorded.
    const SHA2 = 'b'.repeat(64);
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ accepted_by: ALIAS, idempotency_key: `${ALIAS}:key-0004`,
      text_sha256: SHA2, consent_metadata: { text_sha256: SHA2, agreement_id: 'provider-social-linkedin', agreement_status: 'approved' } }))])).toBe('ok');
    await db.query(`UPDATE public.user_company_roles SET role = 'content_creator' WHERE user_id = $1`, [ALIAS]);
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ accepted_by: ALIAS, idempotency_key: `${ALIAS}:key-0002` }))])).toBe('42501');
  }));

  it('20270316000100: the same version AND text under a NEW key -> TP410 and NO row; the same key still replays', () => inRollback(async () => {
    await seedPeople();
    const first = await record(payload());
    expect(first.replayed).toBe(false);
    const counts = async () => (await db.query(
      `SELECT (SELECT count(*) FROM public.consent_records WHERE organization_id = $1 AND capability = 'tpig_provider_agreement')::int AS c,
              (SELECT count(*) FROM public.integration_agreement_documents WHERE organization_id = $1)::int AS d`, [ORG_A])).rows[0];
    expect(await counts()).toEqual({ c: 1, d: 1 });
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ idempotency_key: `${ADMIN_A}:key-0002` }))])).toBe('TP410');
    expect(await counts()).toEqual({ c: 1, d: 1 });
    // CONTROL: the same key replays the first acceptance (unchanged), and another company is independent.
    expect(await record(payload())).toMatchObject({ replayed: true, consent_record_id: first.consent_record_id });
    expect(await attempt(`SELECT public.tpig_record_acceptance($1::jsonb)`, [JSON.stringify(payload({ organization_id: ORG_B, accepted_by: ADMIN_B,
      idempotency_key: `${ADMIN_B}:key-0001`, legal_company_name: 'Tenant B Ltd' }))])).toBe('ok');
  }));

  it('20270316000100: a TPIG ledger row without a valid text hash -> 23514; a non-TPIG row is unaffected', () => inRollback(async () => {
    await seedTenants();
    const ins = (cap: string, metadata: unknown) => attempt(
      `INSERT INTO public.consent_records (organization_id, platform, capability, consent_version, granted_at, metadata) VALUES ($1, 'tpig:social:linkedin', $2, 'v1', now(), $3::jsonb)`,
      [ORG_A, cap, JSON.stringify(metadata)]);
    expect(await ins('tpig_provider_agreement', {})).toBe('23514');
    expect(await ins('tpig_general_agreement', { text_sha256: null })).toBe('23514');
    expect(await ins('tpig_provider_agreement', { text_sha256: 'A'.repeat(64) })).toBe('23514');
    // CONTROLS: a valid hash is admitted; a non-TPIG capability needs no hash.
    expect(await ins('tpig_provider_agreement', { text_sha256: SHA })).toBe('ok');
    expect(await ins('tenant_data_controller_ack', {})).toBe('ok');
    const { rows } = await db.query(
      `SELECT (SELECT convalidated FROM pg_constraint WHERE conrelid = 'public.consent_records'::regclass AND conname = 'consent_records_tpig_text_hash_chk') AS chk,
              (SELECT indisunique FROM pg_index WHERE indexrelid = to_regclass('public.uq_consent_tpig_live_version')) AS idx`);
    expect(rows[0]).toEqual({ chk: true, idx: true });
  }));

  it('client roles cannot reach any TPIG object (RLS on, no privilege, function not executable)', async () => {
    const { rows } = await db.query(`
      SELECT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.integration_agreement_documents'::regclass) AS rls_d,
             (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.integration_agreement_requests'::regclass) AS rls_r,
             has_table_privilege('authenticated', 'public.integration_agreement_documents', 'SELECT') AS auth_sel,
             has_table_privilege('anon', 'public.integration_agreement_requests', 'SELECT') AS anon_sel,
             has_function_privilege('authenticated', 'public.tpig_record_acceptance(jsonb)', 'EXECUTE') AS auth_exec,
             has_function_privilege('service_role', 'public.tpig_record_acceptance(jsonb)', 'EXECUTE') AS svc_exec,
             has_function_privilege('anon', 'public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text)', 'EXECUTE') AS anon_replay,
             has_function_privilege('authenticated', 'public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text)', 'EXECUTE') AS auth_replay`);
    expect(rows[0]).toEqual({ rls_d: true, rls_r: true, auth_sel: false, anon_sel: false, auth_exec: false, svc_exec: true, anon_replay: false, auth_replay: false });
  });
});
