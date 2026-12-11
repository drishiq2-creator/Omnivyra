/**
 * NP-3 (native-post engagement, design v2.5 §2 G3): public.merge_engagement_message, against real PostgreSQL.
 *
 * Two writers reach the same engagement_messages row: the scheduled poll (syncFromPostComments, which knows the
 * post_comments link and the counts) and, from package 4 on, the native poll / webhooks (which know other facts). Until
 * this migration insertMessage was a PostgREST upsert that SET every column it sent, so the second writer erased the
 * first one's facts. `today()` below is that upsert, column for column (the row insertMessage built:
 * like_count ?? 0, reply_count ?? 0, raw_payload ?? null, post_comment_id ?? null, ...). Each scenario runs it as a
 * CONTROL (the loss is real in this schema) and then runs the merge function (the loss is gone).
 *
 * The concurrent cases use two genuinely separate sessions: A holds its transaction open, B is issued and blocks on
 * the unique index, A commits, B completes. Deterministic, not timing-based. Their rows are committed, so they are
 * namespaced 'np3-' and deleted in afterAll.
 *
 * Not covered here: MERGE_ENGAGEMENT_MESSAGE_RACE (the ENG-004 row vanishing between the conflict and the lookup) has
 * no deterministic two-session reproduction without instrumenting the function; it is a reviewed code path.
 */
import { Client } from 'pg';
import { db, inRollback, ORG_A, ORG_B } from './setup';

const url = process.env.W6_DB_URL as string;
const FN = 'public.merge_engagement_message(jsonb)';

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

async function merge(c: Q, p: Record<string, unknown>): Promise<{ id: string; thread_id: string }> {
  const { rows } = await c.query('SELECT * FROM public.merge_engagement_message($1::jsonb)', [JSON.stringify(p)]);
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** insertMessage BEFORE this package: the PostgREST upsert of the full row it built (no E-10 follow-up). */
async function today(c: Q, input: Record<string, any>): Promise<string> {
  const row: Record<string, unknown> = {
    thread_id: input.thread_id,
    source_id: input.source_id ?? null,
    author_id: input.author_id ?? null,
    platform: input.platform,
    platform_message_id: input.platform_message_id,
    message_type: input.message_type || 'comment',
    parent_message_id: input.parent_message_id ?? null,
    content: input.content ?? '',
    raw_payload: input.raw_payload ?? null,
    like_count: input.like_count ?? 0,
    reply_count: input.reply_count ?? 0,
    sentiment_score: input.sentiment_score ?? null,
    platform_created_at: input.platform_created_at ?? null,
    post_comment_id: input.post_comment_id ?? null,
    ...(input.direction ? { direction: input.direction } : {}),
  };
  const cols = Object.keys(row);
  const vals = cols.map((k) => (k === 'raw_payload' && row[k] !== null ? JSON.stringify(row[k]) : row[k]));
  const { rows } = await c.query(
    `INSERT INTO public.engagement_messages (${cols.join(', ')})
     VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
     ON CONFLICT (thread_id, platform_message_id) DO UPDATE SET ${cols.map((k) => `${k} = EXCLUDED.${k}`).join(', ')}
     RETURNING id`,
    vals,
  );
  return rows[0].id;
}

async function row(c: Q, id: string): Promise<any> {
  const { rows } = await c.query(
    `SELECT id, thread_id, organization_id, post_comment_id, author_id, parent_message_id, platform_parent_id,
            platform_created_at, content, like_count, reply_count, direction, actor_type, raw_payload, message_type,
            source_id
       FROM public.engagement_messages WHERE id = $1`, [id]);
  return rows[0];
}

type World = { threadA: string; threadA2: string; threadB: string; postComment: string; author: string };

/** Companies, two threads of tenant A (a post thread and a mention thread), one of tenant B, a post_comments row. */
async function seed(c: Q, tag: string): Promise<World> {
  for (const [id, name] of [[ORG_A, 'W6 Tenant A'], [ORG_B, 'W6 Tenant B']]) {
    await c.query('INSERT INTO public.companies (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [id, name]);
  }
  const thread = async (org: string, key: string) => (await c.query(
    `INSERT INTO public.engagement_threads (organization_id, platform, platform_thread_id)
     VALUES ($1, 'facebook', $2) RETURNING id`, [org, `np3-${tag}-${key}`])).rows[0].id as string;
  const threadA = await thread(ORG_A, 'post');
  const threadA2 = await thread(ORG_A, 'mention');
  const threadB = await thread(ORG_B, 'post');
  const sp = (await c.query(
    `INSERT INTO public.scheduled_posts (user_id, platform, content_type, content, scheduled_for)
     VALUES ('00000000-0000-4000-8000-0000000000aa', 'facebook', 'post', 'np3 ${tag}', now()) RETURNING id`)).rows[0].id;
  const postComment = (await c.query(
    `INSERT INTO public.post_comments (scheduled_post_id, platform_comment_id, platform, author_name, content)
     VALUES ($1, $2, 'facebook', 'Ann', 'hello') RETURNING id`, [sp, `np3-${tag}-c1`])).rows[0].id;
  const author = (await c.query(
    `INSERT INTO public.engagement_authors (platform, platform_user_id) VALUES ('facebook', $1) RETURNING id`,
    [`np3-${tag}-ann`])).rows[0].id;
  return { threadA, threadA2, threadB, postComment, author };
}

const scheduled = (w: World, pmid: string) => ({
  thread_id: w.threadA, platform: 'facebook', platform_message_id: pmid, message_type: 'comment',
  content: 'hello', post_comment_id: w.postComment, author_id: w.author, like_count: 5, reply_count: 2,
  platform_created_at: '2026-12-01T10:00:00Z', raw_payload: { scheduled_post_id: 'sp-1', ingest_path: 'scheduled_poll' },
});
// The native poll knows neither the post_comments link nor (here) the counts.
const native = (w: World, pmid: string) => ({
  thread_id: w.threadA, platform: 'facebook', platform_message_id: pmid, message_type: 'comment',
  content: 'hello', raw_payload: { fb_comment_id: pmid, ingest_path: 'native_poll' },
});

describe('NP-3 merge_engagement_message: the function exists as designed', () => {
  it('is SECURITY INVOKER, search_path pinned, EXECUTE service_role only', async () => {
    const { rows } = await db.query(
      `SELECT prosecdef, proconfig, (SELECT array_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                                                      || ':' || a.privilege_type ORDER BY 1)
                                        FROM aclexplode(proacl) a WHERE a.grantee <> proowner) AS acl
         FROM pg_proc WHERE oid = $1::regprocedure`, [FN]);
    expect(rows).toHaveLength(1);
    expect(rows[0].prosecdef).toBe(false);
    expect(rows[0].proconfig).toEqual(['search_path=public, pg_temp']);
    expect(rows[0].acl).toEqual(['service_role:EXECUTE']);
    for (const r of ['anon', 'authenticated']) {
      const { rows: p } = await db.query('SELECT has_function_privilege($1, $2::regprocedure, \'EXECUTE\') AS x', [r, FN]);
      expect({ role: r, execute: p[0].x }).toEqual({ role: r, execute: false });
    }
  });

  it('service_role can call it (INVOKER: its own table grants and the ENG-004 trigger suffice)', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'role');
      await db.query('SET LOCAL ROLE service_role');
      const r = await merge(db, native(w, 'np3-role-1'));
      expect(r.thread_id).toBe(w.threadA);
    });
  });

  it('refuses malformed input with 22023 (never a silent NULL)', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'bad');
      for (const p of [{ ...native(w, 'np3-bad-1'), raw_payload: ['x'] }, { platform: 'facebook', platform_message_id: 'x' }]) {
        await db.query('SAVEPOINT s');
        const code = await db.query('SELECT * FROM public.merge_engagement_message($1::jsonb)', [JSON.stringify(p)])
          .then(() => 'ok', (e: any) => e.code);
        await db.query('ROLLBACK TO SAVEPOINT s');
        expect(code).toBe('22023');
      }
    });
  });
});

describe('NP-3: scheduled-then-native', () => {
  it('CONTROL (today): the native write erases the link, zeroes the counts and drops the scheduled payload', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'sn0');
      const id = await today(db, scheduled(w, 'np3-sn0'));
      await today(db, native(w, 'np3-sn0'));
      const r = await row(db, id);
      expect(r.post_comment_id).toBeNull();
      expect(r.author_id).toBeNull();
      expect([r.like_count, r.reply_count]).toEqual([0, 0]);
      expect(r.raw_payload.scheduled_post_id).toBeUndefined();
    });
  });

  it('merge: post_comment_id, author and counts stay; both payloads present; one row', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'sn1');
      const a = await merge(db, scheduled(w, 'np3-sn1'));
      const b = await merge(db, native(w, 'np3-sn1'));
      expect(b.id).toBe(a.id);
      const r = await row(db, a.id);
      expect(r.post_comment_id).toBe(w.postComment);
      expect(r.author_id).toBe(w.author);
      expect([r.like_count, r.reply_count]).toEqual([5, 2]);
      expect(r.raw_payload).toMatchObject({ scheduled_post_id: 'sp-1', fb_comment_id: 'np3-sn1', ingest_path: 'native_poll' });
      expect(r.platform_created_at.toISOString()).toBe('2026-12-01T10:00:00.000Z');
    });
  });
});

describe('NP-3: native-then-scheduled', () => {
  it('CONTROL (today): the scheduled write replaces the native payload', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'ns0');
      const id = await today(db, native(w, 'np3-ns0'));
      await today(db, scheduled(w, 'np3-ns0'));
      expect((await row(db, id)).raw_payload.fb_comment_id).toBeUndefined();
    });
  });

  it('merge: the scheduled write adds the link and counts; the native payload key stays', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'ns1');
      const a = await merge(db, native(w, 'np3-ns1'));
      const r0 = await row(db, a.id);
      expect([r0.like_count, r0.reply_count]).toEqual([0, 0]); // a NEW row with unknown counts stores the default 0
      await merge(db, scheduled(w, 'np3-ns1'));
      const r = await row(db, a.id);
      expect(r.post_comment_id).toBe(w.postComment);
      expect([r.like_count, r.reply_count]).toEqual([5, 2]);
      expect(r.raw_payload).toMatchObject({ fb_comment_id: 'np3-ns1', scheduled_post_id: 'sp-1', ingest_path: 'scheduled_poll' });
    });
  });
});

describe('NP-3: column rules', () => {
  it('content: an edit updates, a blank never erases', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'ct');
      const a = await merge(db, { ...native(w, 'np3-ct'), content: 'first' });
      await merge(db, { ...native(w, 'np3-ct'), content: 'edited' });
      expect((await row(db, a.id)).content).toBe('edited');
      await merge(db, { ...native(w, 'np3-ct'), content: '' });
      expect((await row(db, a.id)).content).toBe('edited');
    });
  });

  it('counts: absent or JSON null = unknown (kept); an explicit 0 is a real count (written)', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'cn');
      const a = await merge(db, scheduled(w, 'np3-cn'));
      await merge(db, { ...native(w, 'np3-cn'), like_count: null, reply_count: null });
      expect([(await row(db, a.id)).like_count, (await row(db, a.id)).reply_count]).toEqual([5, 2]);
      await merge(db, { ...native(w, 'np3-cn'), like_count: 0 });
      expect([(await row(db, a.id)).like_count, (await row(db, a.id)).reply_count]).toEqual([0, 2]);
    });
  });

  it('a legacy row with a NULL raw_payload still receives the merged keys (NULL || jsonb would be NULL)', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'np');
      const { rows: n } = await db.query(`SELECT (NULL::jsonb || '{"k":1}'::jsonb) IS NULL AS lost`);
      expect(n[0].lost).toBe(true); // CONTROL: the naive concatenation loses everything
      const id = (await db.query(
        `INSERT INTO public.engagement_messages (thread_id, platform, platform_message_id, content, raw_payload)
         VALUES ($1, 'facebook', 'np3-np', 'x', NULL) RETURNING id`, [w.threadA])).rows[0].id;
      await merge(db, { ...native(w, 'np3-np'), raw_payload: { k: 1 } });
      expect((await row(db, id)).raw_payload).toEqual({ k: 1 });
    });
  });

  it('CONTROL (today): a re-sync stating incoming downgrades an outgoing row', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'og0');
      const id = await today(db, { ...native(w, 'np3-og0'), direction: 'outgoing' });
      await today(db, { ...native(w, 'np3-og0'), direction: 'incoming' });
      expect((await row(db, id)).direction).toBe('incoming');
    });
  });

  it('merge: outgoing / company is never downgraded, with or without a stated direction', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'og1');
      const a = await merge(db, { ...native(w, 'np3-og1'), direction: 'outgoing', actor_type: 'company' });
      await merge(db, { ...native(w, 'np3-og1'), direction: 'incoming', actor_type: 'user' });
      await merge(db, native(w, 'np3-og1'));
      const r = await row(db, a.id);
      expect([r.direction, r.actor_type]).toEqual(['outgoing', 'company']);
    });
  });

  it('E-10 inside the statement: a new social row is incoming, WhatsApp inbound, a legacy inbound row is normalised', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'e10');
      const a = await merge(db, native(w, 'np3-e10-a'));
      expect((await row(db, a.id)).direction).toBe('incoming');
      const wa = await merge(db, { ...native(w, 'np3-e10-wa'), platform: 'whatsapp' });
      expect((await row(db, wa.id)).direction).toBe('inbound');
      const legacy = (await db.query(
        `INSERT INTO public.engagement_messages (thread_id, platform, platform_message_id, content)
         VALUES ($1, 'facebook', 'np3-e10-l', 'x') RETURNING id, direction`, [w.threadA])).rows[0];
      expect(legacy.direction).toBe('inbound'); // scenario exists: the column default
      await merge(db, native(w, 'np3-e10-l'));
      expect((await row(db, legacy.id)).direction).toBe('incoming');
      await merge(db, { ...native(w, 'np3-e10-wa'), platform: 'whatsapp' });
      expect((await row(db, wa.id)).direction).toBe('inbound');
    });
  });
});

describe('NP-3: ENG-004 cross-thread conflict (same tenant, same platform message, another thread)', () => {
  it('CONTROL (today): the upsert under the second thread raises unique_violation', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'x0');
      await today(db, scheduled(w, 'np3-x0'));
      await db.query('SAVEPOINT s');
      const code = await today(db, { ...native(w, 'np3-x0'), thread_id: w.threadA2 }).then(() => 'ok', (e: any) => e.code);
      await db.query('ROLLBACK TO SAVEPOINT s');
      expect(code).toBe('23505');
    });
  });

  it('merge: merges into the existing row and returns ITS thread; still one row for the tenant', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'x1');
      // G F4: tenant B already holds a row with the SAME platform message id. The ENG-004 merge must stay inside
      // tenant A (the `organization_id = v_org` filter): B's row untouched, A's id returned.
      const other = await merge(db, { ...native(w, 'np3-x1'), thread_id: w.threadB, content: 'tenant B text' });
      const otherBefore = await row(db, other.id);
      expect(otherBefore.organization_id).toBe(ORG_B); // scenario exists: the other tenant's row is there first
      const a = await merge(db, scheduled(w, 'np3-x1'));
      const b = await merge(db, { ...native(w, 'np3-x1'), thread_id: w.threadA2 });
      expect(b).toEqual({ id: a.id, thread_id: w.threadA });
      expect(b.id).not.toBe(other.id);
      expect(await row(db, other.id)).toEqual(otherBefore);
      const r = await row(db, a.id);
      expect(r.post_comment_id).toBe(w.postComment);
      expect(r.raw_payload).toMatchObject({ scheduled_post_id: 'sp-1', fb_comment_id: 'np3-x1' });
      const { rows } = await db.query(
        `SELECT count(*)::int AS n FROM public.engagement_messages WHERE organization_id = $1 AND platform_message_id = 'np3-x1'`, [ORG_A]);
      expect(rows[0].n).toBe(1);
    });
  });

  it('another TENANT with the same platform message gets its own row (identity is tenant-scoped)', async () => {
    await inRollback(async () => {
      const w = await seed(db, 'x2');
      const a = await merge(db, scheduled(w, 'np3-x2'));
      const b = await merge(db, { ...native(w, 'np3-x2'), thread_id: w.threadB });
      expect(b.id).not.toBe(a.id);
      expect((await row(db, b.id)).organization_id).toBe(ORG_B);
      expect((await row(db, a.id)).organization_id).toBe(ORG_A);
    });
  });
});

describe('NP-3: two concurrent sessions (committed; cleaned up in afterAll)', () => {
  const created: World[] = [];
  let tenantsPreexisted: string[] = [];
  beforeAll(async () => {
    const { rows } = await db.query('SELECT id FROM public.companies WHERE id = ANY($1::uuid[])', [[ORG_A, ORG_B]]);
    tenantsPreexisted = rows.map((r: any) => r.id);
  });
  afterAll(async () => {
    await db.query(`DELETE FROM public.engagement_threads WHERE platform_thread_id LIKE 'np3-cc%'`);
    await db.query(`DELETE FROM public.engagement_authors WHERE platform_user_id LIKE 'np3-cc%'`);
    await db.query(`DELETE FROM public.scheduled_posts WHERE content LIKE 'np3 cc%'`);
    const mine = [ORG_A, ORG_B].filter((id) => !tenantsPreexisted.includes(id));
    if (mine.length) await db.query('DELETE FROM public.companies WHERE id = ANY($1::uuid[])', [mine]);
  });

  /** A writes and holds; B is issued (it must block on the index); A commits; B completes and commits. */
  async function pair(aWrite: (c: Client) => Promise<unknown>, bWrite: (c: Client) => Promise<unknown>) {
    const a = new Client({ connectionString: url });
    const b = new Client({ connectionString: url });
    await Promise.all([a.connect(), b.connect()]);
    try {
      await a.query('BEGIN');
      await aWrite(a);
      await b.query('BEGIN');
      let settled = false;
      const bDone = bWrite(b).then((v) => { settled = true; return v; }, (e) => { settled = true; throw e; });
      await new Promise((r) => setTimeout(r, 300));
      const blocked = !settled;
      await a.query('COMMIT');
      const bResult = await bDone;
      await b.query('COMMIT');
      return { blocked, bResult };
    } finally {
      await Promise.all([a.end(), b.end()]);
    }
  }

  async function seedCommitted(tag: string): Promise<World> {
    const w = await seed(db, tag);
    created.push(w);
    return w;
  }

  it('CONTROL (today): two writers of the same message, different payload keys - the first one is lost', async () => {
    const w = await seedCommitted('cc0');
    const p = { ...native(w, 'np3-cc0') };
    const { blocked } = await pair(
      (c) => today(c, { ...p, raw_payload: { from_a: 1 } }),
      (c) => today(c, { ...p, raw_payload: { from_b: 2 } }),
    );
    expect(blocked).toBe(true);
    const { rows } = await db.query(`SELECT raw_payload FROM public.engagement_messages WHERE platform_message_id = 'np3-cc0'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].raw_payload).toEqual({ from_b: 2 });
  });

  it('merge: same key, different payload keys - one row, both keys, link and counts intact', async () => {
    const w = await seedCommitted('cc1');
    const { blocked } = await pair(
      (c) => merge(c, { ...scheduled(w, 'np3-cc1'), raw_payload: { from_a: 1 } }),
      (c) => merge(c, { ...native(w, 'np3-cc1'), raw_payload: { from_b: 2 } }),
    );
    expect(blocked).toBe(true);
    const { rows } = await db.query(
      `SELECT post_comment_id, like_count, reply_count, raw_payload FROM public.engagement_messages WHERE platform_message_id = 'np3-cc1'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].raw_payload).toEqual({ from_a: 1, from_b: 2 });
    expect(rows[0].post_comment_id).toBe(w.postComment);
    expect([rows[0].like_count, rows[0].reply_count]).toEqual([5, 2]);
  });

  it('merge: ENG-004 under concurrency - B (other thread, same tenant) waits, then merges into A\'s row', async () => {
    const w = await seedCommitted('cc2');
    const { blocked, bResult } = await pair(
      (c) => merge(c, { ...scheduled(w, 'np3-cc2'), raw_payload: { from_a: 1 } }),
      (c) => merge(c, { ...native(w, 'np3-cc2'), thread_id: w.threadA2, raw_payload: { from_b: 2 } }),
    );
    expect(blocked).toBe(true);
    expect((bResult as any).thread_id).toBe(w.threadA);
    const { rows } = await db.query(
      `SELECT thread_id, post_comment_id, raw_payload FROM public.engagement_messages WHERE platform_message_id = 'np3-cc2'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].thread_id).toBe(w.threadA);
    expect(rows[0].post_comment_id).toBe(w.postComment);
    expect(rows[0].raw_payload).toEqual({ from_a: 1, from_b: 2 });
  });

  it('scenario guard: the concurrent worlds were really created', () => {
    expect(created.length).toBe(3);
  });
});
