/**
 * D-1 (owner option (a), 2026-12-08) - the FIRST AI mapping answer a company gets for a file SHAPE is stored in
 * api_idempotency_keys (scope 'csv_mapping_first_answer', caller_id 'company:<id>') and reused for free.
 *
 * Unit level: the caching proposer around an INNER proposer double (the inner is the observed gateway proposer in
 * production, i.e. the only path to runBilledAiCompletion = model call + credit reserve/confirm + usage metering).
 * Storage is the shared in-memory PostgREST double (CsvGaFakeDb), which evaluates the filters the code sends, so a
 * dropped `caller_id` filter or TTL check changes which row is returned.
 *
 * Every outcome assertion is preceded by an assertion that the scenario exists (a row is there, it is old, it
 * belongs to another company, the read really failed), and paired with a control.
 */
import { CsvGaFakeDb } from '../helpers/csvGaFakeDb';
import {
  CSV_MAPPING_FIRST_ANSWER_FORMAT,
  CSV_MAPPING_FIRST_ANSWER_SCOPE,
  CSV_MAPPING_FIRST_ANSWER_TTL_DAYS,
  createFirstAnswerCachingProposer,
  deriveFirstAnswerKey,
  firstAnswerCallerId,
  purgeExpiredCsvMappingFirstAnswers,
} from '../../services/leadMapping/mappingFirstAnswerCache';
import { LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY } from '../../services/leadMapping/gatewayProposer';
import type { ProposalFromModel, ProposerRequest } from '../../services/leadMapping/mappingTypes';
import { allowedTargets } from '../../services/leadMapping/canonicalFieldRegistry';

const TABLE = 'api_idempotency_keys';
const COMPANY_A = '00000000-0000-4000-8000-0000000000aa';
const COMPANY_B = '00000000-0000-4000-8000-0000000000bb';
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-08T10:00:00.000Z');

// Distinctive sample strings: if any of them reaches the stored row, the no-samples test sees it.
const SAMPLE_EMAIL = 'zq-sample-7781@xx.example';
const SAMPLE_COMPANY = 'ZQ Sample Holdings 7781';

const TARGETS = allowedTargets();
const request = (over: Partial<ProposerRequest> = {}): ProposerRequest => ({
  headers: ['Email', 'Company'],
  samples: { Email: [SAMPLE_EMAIL], Company: [SAMPLE_COMPANY] },
  allowedTargets: TARGETS,
  ...over,
});

const ANSWER: readonly ProposalFromModel[] = [
  { sourceField: 'Email', target: 'email', alternatives: undefined, reasoning: 'Heading names an email address.', selfReportedConfidence: 0.9, uncertain: false },
  { sourceField: 'Company', target: 'companyName', alternatives: ['companyDomain'], reasoning: 'Heading names the employer.', selfReportedConfidence: 0.7, uncertain: true },
];
// G N-1 (owner decision): reasoning is NEVER stored, so a hit returns the answer without it (engine echo -> null).
const HIT_ANSWER: readonly ProposalFromModel[] = ANSWER.map(({ reasoning: _dropped, ...rest }) => rest);

let db: CsvGaFakeDb;
let clock: number;
let logs: Array<[string, Record<string, unknown>]>;
const deps = () => ({ table: (t: string) => db.table(t), now: () => clock, log: (l: string, p: Record<string, unknown>) => { logs.push([l, p]); } });

beforeEach(() => {
  db = new CsvGaFakeDb();
  clock = T0;
  logs = [];
});

const make = (companyId: string, inner: jest.Mock) => createFirstAnswerCachingProposer({ companyId }, inner, deps());

describe('key derivation (file SHAPE only)', () => {
  it('the same headers in another order, with different samples, give the SAME key (samples are not in the key)', () => {
    const a = deriveFirstAnswerKey(request());
    const b = deriveFirstAnswerKey(request({ headers: ['Company', 'Email'], samples: { Email: ['other@x.y'] } }));
    expect(a).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it('CONTROL: a different header set gives a different key; a heading differing only in case is a different shape', () => {
    const a = deriveFirstAnswerKey(request());
    expect(deriveFirstAnswerKey(request({ headers: ['Email', 'Company', 'Title'] }))).not.toBe(a);
    expect(deriveFirstAnswerKey(request({ headers: ['email', 'Company'] }))).not.toBe(a);
  });

  it('non-Latin headings do not collapse onto one key (the lossy normaliseHeader is deliberately NOT used)', () => {
    expect(deriveFirstAnswerKey(request({ headers: ['名前', '会社'] }))).not.toBe(deriveFirstAnswerKey(request({ headers: ['電話', 'メール'] })));
  });

  it('a change to the target catalogue the model sees (a new target, a relabel) makes a new key', () => {
    const a = deriveFirstAnswerKey(request());
    const extra = [...TARGETS, { ...TARGETS[0], key: 'zz_new_target' as never }];
    expect(extra.length).toBe(TARGETS.length + 1);
    expect(deriveFirstAnswerKey(request({ allowedTargets: extra }))).not.toBe(a);
    const relabelled = TARGETS.map((t, i) => (i === 0 ? { ...t, label: `${t.label} (renamed)` } : t));
    expect(deriveFirstAnswerKey(request({ allowedTargets: relabelled }))).not.toBe(a);
    // CONTROL: `description` is NOT sent to the model (gatewayProposer drops it), so it is not in the key.
    const redescribed = TARGETS.map((t, i) => (i === 0 ? { ...t, description: 'changed' } : t));
    expect(deriveFirstAnswerKey(request({ allowedTargets: redescribed }))).toBe(a);
  });

  it('a new model, provider, system prompt or prompt format makes a new key', () => {
    const a = deriveFirstAnswerKey(request());
    const id = LEAD_ATTRIBUTE_MAPPING_PROMPT_IDENTITY;
    expect(deriveFirstAnswerKey(request(), id)).toBe(a);
    expect(deriveFirstAnswerKey(request(), { ...id, model: 'gpt-4o' })).not.toBe(a);
    expect(deriveFirstAnswerKey(request(), { ...id, provider: 'anthropic' })).not.toBe(a);
    expect(deriveFirstAnswerKey(request(), { ...id, systemPromptSha256: '0'.repeat(64) })).not.toBe(a);
    expect(deriveFirstAnswerKey(request(), { ...id, userPromptFormat: 'next' })).not.toBe(a);
  });

  it('field descriptions are part of the question, so they are in the key', () => {
    expect(deriveFirstAnswerKey(request({ fieldDescriptions: { Email: 'work email' } }))).not.toBe(deriveFirstAnswerKey(request()));
    expect(deriveFirstAnswerKey(request({ fieldDescriptions: {} }))).toBe(deriveFirstAnswerKey(request()));
  });
});

describe('miss -> model called once and the answer stored; same shape again -> hit, model NOT called', () => {
  it('replay returns the same answer WITHOUT reasoning (never stored) and the second call does not reach the inner (billed) proposer', async () => {
    const inner = jest.fn(async () => ANSWER);
    const p = make(COMPANY_A, inner);
    const first = await p.proposer(request());
    expect(inner).toHaveBeenCalledTimes(1);
    expect(p.outcome()).toBe('miss');
    expect(db.rows(TABLE)).toHaveLength(1); // the scenario: a row now exists

    const p2 = make(COMPANY_A, inner);
    const second = await p2.proposer(request({ samples: { Email: ['different@x.y'] } }));
    expect(inner).toHaveBeenCalledTimes(1); // NOT called again
    expect(p2.outcome()).toBe('hit');
    expect(first.some((a) => typeof a.reasoning === 'string')).toBe(true); // the miss carried reasoning (scenario)
    expect(second).toEqual(HIT_ANSWER);
    expect(second.every((a) => !('reasoning' in a))).toBe(true);
  });

  it('CONTROL: a different shape is a miss and calls the model', async () => {
    const inner = jest.fn(async (r: ProposerRequest) => ANSWER.filter((a) => r.headers.includes(a.sourceField)));
    await make(COMPANY_A, inner).proposer(request());
    await make(COMPANY_A, inner).proposer(request({ headers: ['Email', 'Company', 'Title'] }));
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it('the stored row has the agreed address: scope, company caller id, shape key, completed', async () => {
    await make(COMPANY_A, jest.fn(async () => ANSWER)).proposer(request());
    const [row] = db.rows(TABLE);
    expect(row).toMatchObject({
      scope: CSV_MAPPING_FIRST_ANSWER_SCOPE,
      caller_id: firstAnswerCallerId(COMPANY_A),
      idempotency_key: deriveFirstAnswerKey(request()),
      status: 'completed',
      created_at: new Date(T0).toISOString(),
    });
    expect(CSV_MAPPING_FIRST_ANSWER_SCOPE).toBe('csv_mapping_first_answer');
    expect(firstAnswerCallerId(COMPANY_A)).toBe(`company:${COMPANY_A}`);
    expect(db.writes.find((w) => w.op === 'upsert')?.onConflict).toBe('scope,caller_id,idempotency_key');
  });
});

describe('the stored value is mapping fields only - never a sample value', () => {
  it('the stored JSON contains none of the sample strings, and only the whitelisted answer fields', async () => {
    // The scenario: the samples really were in the request the proposer received.
    const req = request();
    expect(JSON.stringify(req)).toContain(SAMPLE_EMAIL);
    expect(JSON.stringify(req)).toContain(SAMPLE_COMPANY);
    // A model that (against its instructions) echoes a sample in its reasoning, plus an unknown extra field.
    const leaky = [
      { ...ANSWER[0], reasoning: `Values like ${SAMPLE_EMAIL} are emails.`, rawRow: SAMPLE_COMPANY } as unknown as ProposalFromModel,
      ANSWER[1],
    ];
    await make(COMPANY_A, jest.fn(async () => leaky)).proposer(req);
    const stored = JSON.stringify(db.rows(TABLE)[0]);
    expect(stored).not.toContain(SAMPLE_EMAIL);
    expect(stored).not.toContain(SAMPLE_COMPANY);
    expect(stored).not.toContain('rawRow');
    const body = db.rows(TABLE)[0].response_body as { answers: Array<Record<string, unknown>> };
    for (const a of body.answers) {
      expect(Object.keys(a).every((k) => ['sourceField', 'target', 'alternatives', 'selfReportedConfidence', 'uncertain'].includes(k))).toBe(true);
    }
    // G N-1: no reasoning at all, not even a clean one.
    expect(stored).not.toContain('reasoning');
    expect(stored).not.toContain('Heading names the employer.');
    // CONTROL: the clean answer's fields ARE stored (not "store nothing").
    expect(body.answers[1]).toEqual({ sourceField: 'Company', target: 'companyName', alternatives: ['companyDomain'], selfReportedConfidence: 0.7, uncertain: true });
  });
});

describe("G N-1 / P5 INVERTED: no reasoning is stored for any of G's echo cases", () => {
  // G's probe cases (g-csvd1-a72860504-probe.test.ts P5): the old scrub stored the partial, whitespace and short
  // echoes. Now nothing of the reasoning is stored, whatever it contains.
  const run = async (sample: string, reasoning: string) => {
    const inner = jest.fn(async () => [{ sourceField: 'a', target: 'companyDomain', reasoning, selfReportedConfidence: 0.5 }]);
    await make(COMPANY_A, inner).proposer({ headers: ['a'], samples: { a: [sample] }, allowedTargets: TARGETS });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(db.rows(TABLE)).toHaveLength(1); // the scenario: a row WAS stored
    return JSON.stringify(db.rows(TABLE)[0]);
  };
  it.each([
    ['exact (case-different) echo', 'https://www.linkedin.com/in/jane-doe-4412', 'like HTTPS://WWW.LINKEDIN.COM/IN/JANE-DOE-4412', 'jane-doe'],
    ['partial echo of a URL sample', 'https://www.linkedin.com/in/jane-doe-4412', 'profile URLs such as linkedin.com/in/jane-doe-4412', 'jane-doe-4412'],
    ['internal-whitespace difference', 'Acme  Holdings  Ltd', 'values like Acme Holdings Ltd', 'Acme Holdings Ltd'],
    ['a sample under 4 chars', 'Bob', 'values such as Bob', 'Bob'],
    ['CONTROL: a reasoning with no echo at all', 'Bob', 'A company website.', 'A company website.'],
  ])('%s -> neither the echo nor any reasoning is stored', async (_name, sample, reasoning, echoed) => {
    const stored = await run(sample, reasoning);
    expect(stored).not.toContain(echoed);
    expect(stored).not.toContain('reasoning');
    expect(stored).toContain('"target":"companyDomain"'); // CONTROL: the answer itself is stored
  });
});

describe('tenant isolation', () => {
  it("company A's cached answer is never returned to company B for the same shape", async () => {
    const inner = jest.fn(async () => ANSWER);
    await make(COMPANY_A, inner).proposer(request());
    // The scenario: A's row exists for exactly this shape key.
    expect(db.rows(TABLE).some((r) => r.caller_id === firstAnswerCallerId(COMPANY_A) && r.idempotency_key === deriveFirstAnswerKey(request()))).toBe(true);

    const innerB = jest.fn(async () => [ANSWER[0]]);
    const pB = make(COMPANY_B, innerB);
    const outB = await pB.proposer(request());
    expect(innerB).toHaveBeenCalledTimes(1); // B pays for its own first answer
    expect(pB.outcome()).toBe('miss');
    expect(outB).toEqual([ANSWER[0]]);
    // CONTROL: A still hits its own row.
    const pA = make(COMPANY_A, jest.fn(async () => []));
    expect(await pA.proposer(request())).toEqual(HIT_ANSWER);
    expect(pA.outcome()).toBe('hit');
  });
});

describe('read-time expiry (CSV_MAPPING_FIRST_ANSWER_TTL_DAYS)', () => {
  it('is one named constant of 30 days', () => {
    expect(CSV_MAPPING_FIRST_ANSWER_TTL_DAYS).toBe(30);
  });

  it('a row older than 30 days is a miss: the model is called again and the new answer REPLACES the row', async () => {
    const inner = jest.fn(async () => ANSWER);
    await make(COMPANY_A, inner).proposer(request());
    clock = T0 + 30 * DAY + 1;
    // The scenario: the row exists and is older than the TTL.
    expect(db.rows(TABLE)).toHaveLength(1);
    expect(clock - Date.parse(String(db.rows(TABLE)[0].created_at))).toBeGreaterThan(30 * DAY);

    const NEW: ProposalFromModel[] = [{ sourceField: 'Email', target: 'email', uncertain: false }];
    const inner2 = jest.fn(async () => NEW);
    const p = make(COMPANY_A, inner2);
    expect(await p.proposer(request())).toEqual(NEW);
    expect(inner2).toHaveBeenCalledTimes(1);
    expect(p.outcome()).toBe('expired');
    expect(db.rows(TABLE)).toHaveLength(1); // upserted, not duplicated
    expect(db.rows(TABLE)[0].created_at).toBe(new Date(clock).toISOString());
    expect((db.rows(TABLE)[0].response_body as { answers: unknown[] }).answers).toEqual([{ sourceField: 'Email', target: 'email', uncertain: false }]);
  });

  it('CONTROL: a row just inside 30 days is still a hit', async () => {
    await make(COMPANY_A, jest.fn(async () => ANSWER)).proposer(request());
    clock = T0 + 30 * DAY - 1000;
    const inner = jest.fn(async () => []);
    const p = make(COMPANY_A, inner);
    expect(await p.proposer(request())).toEqual(HIT_ANSWER);
    expect(inner).not.toHaveBeenCalled();
  });
});

describe('what is NOT cached', () => {
  it('a model call that failed is not cached (and the failure still reaches the engine)', async () => {
    const inner = jest.fn(async () => { throw new Error('gateway down'); });
    await expect(make(COMPANY_A, inner).proposer(request())).rejects.toThrow('gateway down');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(db.rows(TABLE)).toHaveLength(0);
  });

  it('a model answer with no usable entries is not cached; CONTROL: a usable one is', async () => {
    await make(COMPANY_A, jest.fn(async () => [])).proposer(request());
    expect(db.rows(TABLE)).toHaveLength(0);
    await make(COMPANY_A, jest.fn(async () => ANSWER)).proposer(request());
    expect(db.rows(TABLE)).toHaveLength(1);
  });
});

describe('cache failures never fail the import', () => {
  it('a READ error is a miss: the model is called and its answer returned', async () => {
    db.failOp = { table: TABLE, op: 'select' };
    const inner = jest.fn(async () => ANSWER);
    const p = make(COMPANY_A, inner);
    await expect(p.proposer(request())).resolves.toEqual(ANSWER);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(db.reads.filter((r) => r.table === TABLE)).toHaveLength(1); // the read was really attempted
    expect(logs.map((l) => l[0])).toContain('[lead-mapping] csv_mapping_first_answer_read_failed');
  });

  it('a WRITE error after a successful model call still returns the answer, and the log carries no sample data', async () => {
    db.failOp = { table: TABLE, op: 'upsert', error: { code: '42501', message: `Failing row contains (${SAMPLE_EMAIL})` } };
    const inner = jest.fn(async () => ANSWER);
    await expect(make(COMPANY_A, inner).proposer(request())).resolves.toEqual(ANSWER);
    expect(db.writes.some((w) => w.op === 'upsert')).toBe(true); // the write was really attempted
    const line = logs.find((l) => l[0] === '[lead-mapping] csv_mapping_first_answer_write_failed');
    expect(line).toBeDefined();
    expect(line![1]).toMatchObject({ organizationId: COMPANY_A, errorCode: '42501' });
    const logged = JSON.stringify(logs);
    expect(logged).not.toContain(SAMPLE_EMAIL);
    expect(logged).not.toContain(SAMPLE_COMPANY);
  });

  it('CONTROL: with no failure nothing is logged', async () => {
    await make(COMPANY_A, jest.fn(async () => ANSWER)).proposer(request());
    expect(logs).toEqual([]);
  });

  it('a stored row whose body is malformed is a miss (never returned)', async () => {
    db.rows(TABLE).push({
      id: 'x', scope: CSV_MAPPING_FIRST_ANSWER_SCOPE, caller_id: firstAnswerCallerId(COMPANY_A),
      idempotency_key: deriveFirstAnswerKey(request()), status: 'completed', created_at: new Date(T0).toISOString(),
      response_body: { format: 'csv-mapping-first-answer.v1', answers: [{ sourceField: 'Email', target: 'users.password_hash' }] },
    });
    const inner = jest.fn(async () => ANSWER);
    expect(await make(COMPANY_A, inner).proposer(request())).toEqual(ANSWER);
    expect(inner).toHaveBeenCalledTimes(1);
  });
});

describe('G N-1: a stored body that carries reasoning is never read back', () => {
  const seed = (answers: unknown[]) => db.rows(TABLE).push({
    id: 'r', scope: CSV_MAPPING_FIRST_ANSWER_SCOPE, caller_id: firstAnswerCallerId(COMPANY_A),
    idempotency_key: deriveFirstAnswerKey(request()), status: 'completed', created_at: new Date(T0).toISOString(),
    response_body: { format: CSV_MAPPING_FIRST_ANSWER_FORMAT, answers },
  });
  it('with reasoning -> miss (model called); CONTROL: the same body without reasoning -> hit', async () => {
    seed([{ sourceField: 'Email', target: 'email', reasoning: 'old prose' }]);
    const inner = jest.fn(async () => ANSWER);
    const p = make(COMPANY_A, inner);
    await p.proposer(request());
    expect(inner).toHaveBeenCalledTimes(1);
    expect(p.outcome()).toBe('miss');

    db = new CsvGaFakeDb();
    seed([{ sourceField: 'Email', target: 'email' }]);
    const inner2 = jest.fn(async () => ANSWER);
    const p2 = make(COMPANY_A, inner2);
    expect(await p2.proposer(request())).toEqual([{ sourceField: 'Email', target: 'email' }]);
    expect(inner2).not.toHaveBeenCalled();
  });
});

describe('G NB-2: the stored body format is checked on its own', () => {
  it('a reasoning-free v1-format body under the CURRENT key is a MISS: the model is billed exactly once; CONTROL: the same body as the current format is a hit', async () => {
    const plant = (format: string) => db.rows(TABLE).push({
      id: 'f', scope: CSV_MAPPING_FIRST_ANSWER_SCOPE, caller_id: firstAnswerCallerId(COMPANY_A),
      idempotency_key: deriveFirstAnswerKey(request()), status: 'completed', created_at: new Date(T0).toISOString(),
      response_body: { format, answers: [{ sourceField: 'Email', target: 'email', selfReportedConfidence: 0.9, uncertain: false }] },
    });
    // The scenario: v1 is not the current format, and the planted body is otherwise valid (no reasoning, known target).
    expect(CSV_MAPPING_FIRST_ANSWER_FORMAT).not.toBe('csv-mapping-first-answer.v1');
    plant('csv-mapping-first-answer.v1');
    const inner = jest.fn(async () => ANSWER);
    const p = make(COMPANY_A, inner);
    expect(await p.proposer(request())).toEqual(ANSWER);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(p.outcome()).toBe('miss');

    db = new CsvGaFakeDb();
    plant(CSV_MAPPING_FIRST_ANSWER_FORMAT);
    const inner2 = jest.fn(async () => ANSWER);
    const p2 = make(COMPANY_A, inner2);
    expect(await p2.proposer(request())).toEqual([{ sourceField: 'Email', target: 'email', selfReportedConfidence: 0.9, uncertain: false }]);
    expect(inner2).not.toHaveBeenCalled();
  });
});

describe('purge: only expired rows of this scope', () => {
  it('deletes csv_mapping_first_answer rows older than the TTL and nothing else', async () => {
    const old = new Date(T0 - 31 * DAY).toISOString();
    const fresh = new Date(T0 - 29 * DAY).toISOString();
    db.rows(TABLE).push(
      { id: 'old-csv', scope: CSV_MAPPING_FIRST_ANSWER_SCOPE, caller_id: 'company:a', idempotency_key: 'k1', status: 'completed', created_at: old },
      { id: 'fresh-csv', scope: CSV_MAPPING_FIRST_ANSWER_SCOPE, caller_id: 'company:a', idempotency_key: 'k2', status: 'completed', created_at: fresh },
      { id: 'old-other', scope: 'lead_ingestion_csv', caller_id: 'user-1', idempotency_key: 'k3', status: 'completed', created_at: old },
    );
    const out = await purgeExpiredCsvMappingFirstAnswers({ table: (t: string) => db.table(t), now: () => T0 });
    expect(out).toMatchObject({ ok: true, deleted: 1 });
    expect(db.rows(TABLE).map((r) => r.id).sort()).toEqual(['fresh-csv', 'old-other']);
  });

  it('a delete error is reported, never thrown', async () => {
    db.failOp = { table: TABLE, op: 'delete' };
    const out = await purgeExpiredCsvMappingFirstAnswers({ table: (t: string) => db.table(t), now: () => T0 });
    expect(out.ok).toBe(false);
  });
});
