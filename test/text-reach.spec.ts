/**
 * SQL text that names an encrypted column of a table it can reach only in part:
 * through a CTE, a subquery in "from", a table in between, or an alias of
 * Drizzle. Wrong text must be refused before its value is sent; the same names
 * of ordinary columns must keep working.
 */
import { PGlite } from '@electric-sql/pglite';
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEncryption, UnsupportedQueryError } from '../src/index';
import { V1 } from './support/connect';
import { rootError } from './support/twin';

const { eq, exists, sql } = orm;
const S = 'x-SECRET';
const enc = createEncryption({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 9),
});
const id = () => pg.integer('id').primaryKey();
const t = {
  people: pg.pgTable('people', {
    id: id(),
    sender: enc.text('sender', { searchable: true }),
    note: enc.text('note'),
    statId: pg.integer('stat_id'),
  }),
  // Columns with the names of encrypted tables and columns.
  stats: pg.pgTable('stats', {
    id: id(),
    message: pg.integer('message'),
    people: pg.integer('people'),
    day: pg.text('day'),
  }),
  message: pg.pgTable('message', {
    id: id(),
    message: pg.text('message'),
    sender: enc.text('sender', { searchable: true }),
    statId: pg.integer('stat_id'),
  }),
  link: pg.pgTable('link', {
    peopleId: pg.integer('people_id'),
    statId: pg.integer('stat_id'),
    note: pg.text('note'),
    sender: enc.text('sender'),
  }),
};
const { people, stats } = t;

function relations(): object {
  if (V1) {
    return {
      relations: (orm as any).defineRelations(t, (r: any) => ({
        people: {
          stat: r.one.stats({ from: r.people.statId, to: r.stats.id }),
          linked: r.many.stats({
            from: r.people.id.through(r.link.peopleId),
            to: r.stats.id.through(r.link.statId),
          }),
        },
        stats: {
          messages: r.many.message({ from: r.stats.id, to: r.message.statId }),
          persons: r.many.people({ from: r.stats.id, to: r.people.statId }),
          asText: r.many.people({
            from: r.stats.id,
            to: r.people.statId,
            where: { RAW: sql`sender::text = ${S}` },
          }),
          asFunction: r.many.people({
            from: r.stats.id,
            to: r.people.statId,
            where: { OR: [{ RAW: (_: any, { sql: s }: any) => s`sender::text = ${S}` }] },
          }),
          right: r.many.people({
            from: r.stats.id,
            to: r.people.statId,
            where: { RAW: (p: any, { eq: same }: any) => same(p.sender, S) },
          }),
        },
        message: { stat: r.one.stats({ from: r.message.statId, to: r.stats.id }) },
      })),
    };
  }
  const { relations: define } = orm as any;
  const one = (from: any) => ({
    stat: from.one(stats, { fields: [from.key], references: [stats.id] }),
  });
  return {
    schema: {
      ...t,
      a: define(people, ({ one: o }: any) => one({ one: o, key: people.statId })),
      b: define(stats, ({ many }: any) => ({ messages: many(t.message), persons: many(people) })),
      c: define(t.message, ({ one: o }: any) => one({ one: o, key: t.message.statId })),
    },
  };
}

const client = new PGlite();
const sent: unknown[] = [];
const logger = { logQuery: (_: string, params: unknown[]) => sent.push(...params) };
const db: any = drizzle({ client, logger, ...relations() } as any);

beforeAll(async () => {
  await client.exec(`create table message(id int, message text, sender json, stat_id int);
    create table stats(id int, message int, people int, day text);
    create table people(id int, sender json, note json, stat_id int);
    create table link(people_id int, stat_id int, note text, sender json);
    create schema auth; create table auth.people(id int, sender text);
    insert into auth.people values (1, 'plain');
    create schema app; create table app.people(id int, sender json); insert into app.people values (7);`);
  await db.insert(t.message).values({ id: 1, message: 'hi', sender: S, statId: 1 });
  await db.insert(stats).values({ id: 1, message: 5, people: 2, day: 'mon' });
  await db.insert(people).values({ id: 1, sender: S, note: S, statId: 1 });
  await db.insert(t.link).values({ peopleId: 1, statId: 1, note: 'l', sender: S });
});
afterAll(() => client.close());

async function refused(query: () => PromiseLike<unknown>): Promise<void> {
  sent.length = 0;
  const error = await (async () => query())().then(
    (rows) => expect.fail(`returned ${JSON.stringify(rows)}`),
    rootError,
  );
  expect(error).toBeInstanceOf(UnsupportedQueryError);
  expect(JSON.stringify(sent)).not.toContain('SECRET');
}
const only = { columns: { id: true } };
const raw = (value: orm.SQL): any => (V1 ? { RAW: value } : value);
const extra = (value: orm.SQL): any => (V1 ? value : value.as('m'));

describe('text in a subquery that sees nothing beside it', () => {
  it('is refused if it reads a CTE or the table itself', async () => {
    const w = db.$with('w').as(db.select({ id: people.id, sender: people.sender }).from(people));
    const readsCte = db
      .select({ id: stats.id })
      .from(stats)
      .where(sql`exists (select 1 from w where w.id = ${stats.id} and w.sender::text = ${S})`)
      .as('s');
    await refused(() =>
      db.with(w).select({ id: w.id }).from(w).innerJoin(readsCte, eq(readsCte.id, w.id)),
    );
    const second = db.$with('second').as(
      db
        .select({ id: stats.id })
        .from(stats)
        .where(sql`id in (select id from w where sender::text = ${S})`),
    );
    await refused(() => db.with(w, second).select().from(second));
    for (const text of [
      sql`id in (select id from people where sender::text = ${S})`,
      sql`id in (select people.id from stats, people where people.sender::text = ${S})`,
      sql.raw(`id in (select id from people where sender::text = '${S}')`),
    ]) {
      // Refused at as(), where the subquery is built.
      await refused(() => {
        const s = db.select({ id: stats.id }).from(stats).where(text).as('s');
        return db.select({ id: people.id }).from(people).innerJoin(s, eq(s.id, people.id));
      });
    }
  });
  it('is refused if the CTE is read by text only', async () => {
    const w = db.$with('w').as(db.select({ id: people.id, sender: people.sender }).from(people));
    const isThere = sql`exists (select 1 from w where sender::text = ${S})`;
    await refused(() => db.with(w).select().from(stats).where(isThere));
    const plain = sql`exists (select 1 from w where id = ${1})`;
    expect(await db.with(w).select({ id: stats.id }).from(stats).where(plain)).toEqual([{ id: 1 }]);
  });
  it('is refused if "lateral" was forgotten', async () => {
    const inner = (text: orm.SQL) => db.select({ id: stats.id }).from(stats).where(text);
    for (const text of [sql`sender::text = ${S}`, sql`people.sender::text = ${S}`]) {
      const s = inner(text).as('s');
      await refused(() =>
        db
          .select({ id: people.id })
          .from(people)
          .leftJoin(s, sql`true`),
      );
      const w = db.$with('w').as(inner(text));
      await refused(() => db.with(w).select({ id: people.id }).from(people));
      await refused(() => db.select({ id: people.id }).from(people).unionAll(inner(text)));
    }
  });
  it('but may name a column of its own tables, or an ordinary one further outside', async () => {
    const own = db
      .select({ id: t.link.statId })
      .from(t.link)
      .where(sql`note = 'l'`)
      .as('s');
    const joined = db.select({ id: people.id }).from(people).innerJoin(own, eq(own.id, people.id));
    expect(await joined).toEqual([{ id: 1 }]);
    // "note" is that of the link: the subquery does not see "people" beside it.
    const deep = db
      .select({ id: stats.id })
      .from(stats)
      .where(sql`note = 'l'`)
      .as('deep');
    const inside = db
      .select({ id: people.id })
      .from(people)
      .innerJoin(deep, sql`true`);
    const outer = db.select({ id: t.link.statId }).from(t.link).where(exists(inside));
    expect(await outer).toEqual([{ id: 1 }]);
  });
});

describe('text with a "from" that reads no table', () => {
  it('still names the column of the statement around it', async () => {
    for (const text of [
      sql`note::text = ${S} and extract(year from now()) > 1`,
      sql`note::text is not distinct from ${S}`,
      sql`note::text = ${S} and trim(both ' ' from day) = 'mon'`,
    ]) {
      const inner = db.select({ id: stats.id }).from(stats).where(text);
      await refused(() => db.select({ id: people.id }).from(people).where(exists(inner)));
      const nested = { stat: { ...only, extras: { m: extra(text) } } };
      await refused(() => db.query.people.findMany({ ...only, with: nested }));
    }
  });
});

describe('a column with the name of an encrypted table', () => {
  it('is not the row of that table', async () => {
    const join = db
      .select({ n: sql`people::int` })
      .from(people)
      .innerJoin(stats, eq(stats.id, people.statId));
    expect(await join).toEqual([{ n: 2 }]);
    const inner = db
      .select({ id: stats.id })
      .from(stats)
      .where(sql`people::int > 1`);
    const outer = db.select({ id: people.id }).from(people).where(exists(inner));
    expect(await outer).toEqual([{ id: 1 }]);
    const own = { ...only, where: raw(sql`message::text = 'hi'`) };
    expect(await db.query.message.findMany(own)).toEqual([{ id: 1 }]);
    const nested = {
      ...only,
      with: { stat: { ...only, extras: { m: extra(sql`message::int`) } } },
    };
    expect(await db.query.message.findMany(nested)).toEqual([{ id: 1, stat: { id: 1, m: 5 } }]);
  });
  it('but the row itself is refused, also in other functions and operators', async () => {
    for (const text of [sql`people::text`, sql`'' || people`, sql`concat(people)`]) {
      await refused(() => db.select({ x: text }).from(people));
    }
  });
});

describe('text in a relational query', () => {
  it('is refused with the alias that Drizzle gives the table', async () => {
    const root = V1 ? sql`d0.sender::text = ${S}` : sql`people.sender::text = ${S}`;
    await refused(() => db.query.people.findMany({ where: raw(root) }));
    const text = V1 ? sql`d1.sender::text = ${S}` : sql`stats_persons.sender::text = ${S}`;
    await refused(() => db.query.stats.findMany({ with: { persons: { where: raw(text) } } }));
  });
  if (V1)
    it('of 1.0 knows the table in between', async () => {
      const plain = { RAW: sql`note = 'l'` };
      const nested = { ...only, with: { linked: { ...only, where: plain } } };
      expect(await db.query.people.findMany(nested)).toEqual([{ id: 1, linked: [{ id: 1 }] }]);
      const filter = { ...only, where: { linked: plain } };
      expect(await db.query.people.findMany(filter)).toEqual([{ id: 1 }]);
      const wrong = { RAW: sql`sender::text = ${S}` };
      await refused(() => db.query.people.findMany({ with: { linked: { where: wrong } } }));
      await refused(() => db.query.people.findMany({ where: { linked: wrong } }));
      const alias = { RAW: sql`tr0.sender::text = ${S}` };
      await refused(() => db.query.people.findMany({ with: { linked: { where: alias } } }));
    });
  it('may name an ordinary column of a level, deep in a subquery', async () => {
    // "day" is that of stats; the subquery stands beside "people".
    const deep = db
      .select({ id: t.link.statId })
      .from(t.link)
      .where(sql`day = 'mon'`)
      .as('deep');
    const inside = db
      .select({ id: people.id })
      .from(people)
      .innerJoin(deep, sql`true`);
    const where = V1 ? { RAW: exists(inside) } : exists(inside);
    expect(await db.query.stats.findMany({ ...only, where })).toEqual([{ id: 1 }]);
    const { message } = t;
    const text = sql`people.note::text = ${S}`;
    const wrong = db.select({ id: message.id }).from(message).where(text);
    const beside = db
      .select({ id: people.id })
      .from(people)
      .innerJoin(wrong.as('w'), sql`true`);
    await refused(() => db.query.stats.findMany({ where: raw(exists(beside)) }));
  });
  if (V1)
    it('of 1.0 does not trust a table in between that Drizzle can hide', async () => {
      // With relations and "limit", Drizzle puts the tables of a level in a
      // subquery. "note" is then not that of "link", but that of "people".
      const persons = { ...only, extras: { m: sql`note::text = ${S}` } };
      const linked = { ...only, limit: 1, orderBy: { id: 'asc' }, with: { persons: only } };
      await refused(() =>
        db.query.people.findMany({ with: { linked: { ...linked, with: { persons } } } }),
      );
      const extras = { m: sql`note::text = ${S}` };
      await refused(() => db.query.people.findMany({ with: { linked: { ...linked, extras } } }));
    });
  if (V1)
    it('of 1.0 is also checked in defineRelations()', async () => {
      for (const name of ['asText', 'asFunction']) {
        await refused(() => db.query.stats.findMany({ with: { [name]: true } }));
        await refused(() => db.query.stats.findMany({ where: { [name]: true } }));
      }
      const right = await db.query.stats.findMany({ ...only, with: { right: only } });
      expect(right).toEqual([{ id: 1, right: [{ id: 1 }] }]);
      const filter = { ...only, where: { right: true } };
      expect(await db.query.stats.findMany(filter)).toEqual([{ id: 1 }]);
    });
  if (V1)
    it('of 1.0 may sort by a field with the name of an outer column', async () => {
      const stat = { ...only, extras: { note: sql`upper(day)` }, orderBy: () => sql`note desc` };
      const rows = await db.query.people.findMany({ ...only, with: { stat } });
      expect(rows).toEqual([{ id: 1, stat: { id: 1, note: 'MON' } }]);
    });
});

describe('statements that are only text', () => {
  it('are refused in more forms', async () => {
    const secret = sql`to_json(${S}::text)`;
    for (const query of [
      sql`merge into people p using (select 9 as i) s on p.id = s.i
        when not matched then insert values (9, ${secret}, null, 1)`,
      sql`select 1 from ((people p join stats s on true)) where sender::text = ${S}`,
      sql`select 1 from (select * from people) x where x.sender::text = ${S}`,
      sql`select 1 from (select id, sender from people) as x where x.sender::text = ${S}`,
    ]) {
      await refused(() => db.execute(query));
    }
  });
  it('but not if the names are those of ordinary columns', async () => {
    const query = sql`select x.sender from (select id, 'a' as sender from people) x where x.sender = ${'a'}`;
    expect((await db.execute(query)).rows).toEqual([{ sender: 'a' }]);
  });
});

describe('the whole row in text', () => {
  const select = (text: orm.SQL): any => db.select({ id: people.id }).from(people).where(text);
  it('is refused as "people.*", also if a column is called like the table', async () => {
    // "message" has a column "message", and "stats" a column "people".
    await refused(() =>
      db
        .select({ id: t.message.id })
        .from(t.message)
        .where(sql`to_json(message.*)::text like ${S}`),
    );
    const text = sql`(people.*)::text like ${S}`;
    await refused(() => select(text).innerJoin(stats, eq(stats.id, people.statId)));
    await refused(() => select(exists(db.select({ id: stats.id }).from(stats).where(text))));
  });
  it('is refused as any argument of a function that makes text', async () => {
    for (const text of [
      sql`concat_ws(' ', people) like ${S}`,
      sql`format('%s', people) like ${S}`,
      sql`concat('x', lower('y'), people) like ${S}`,
      sql`jsonb_build_object('p', people)::text like ${S}`,
    ]) {
      await refused(() => select(text));
    }
  });
  it('is refused with an order, a filter or a comment behind it', async () => {
    const having = (text: orm.SQL): any => db.select({ n: orm.count() }).from(people).having(text);
    await refused(() => having(sql`json_agg(people order by people.id)::text like ${S}`));
    await refused(() => having(sql`substr(json_agg(people order by id)::text, 1, 60) = ${S}`));
    for (const text of [
      sql`to_json(people /* c */)::text like ${S}`,
      sql`people /* c */ ::text like ${S}`,
      sql`people /* c */ . /* c */ sender::text like ${S}`,
      sql`/* c */ (people -- c\n .*)::text like ${S}`,
    ]) {
      await refused(() => select(text));
    }
  });
  it('but the column of that name can be used', async () => {
    const query = db
      .select({
        a: sql`concat('x', people)`,
        b: sql`people || ''`,
        c: sql`concat(count(people), 1)`,
      })
      .from(stats)
      .groupBy(stats.people);
    expect(await query).toEqual([{ a: 'x2', b: '2', c: '11' }]);
    const counted = db.select({ n: sql`concat('n', count(people))` }).from(people);
    expect(await counted).toEqual([{ n: 'n1' }]);
  });
});

describe('a relational query inside another query', () => {
  it('cannot name an encrypted column of the query around it in text', async () => {
    const around = (inner: any): any =>
      db.select({ id: people.id }).from(people).where(exists(inner));
    for (const text of [sql`sender::text <> ${S}`, sql`people.sender::text <> ${S}`]) {
      await refused(() => around(db.query.stats.findMany({ ...only, where: raw(text) })));
      const extras = { m: extra(text) };
      await refused(() => around(db.query.stats.findMany({ ...only, extras })));
    }
    // Ordinary columns, of the relational query and of the one around it.
    const right = sql`day = 'mon' and people.stat_id = 1`;
    expect(await around(db.query.stats.findMany({ ...only, where: raw(right) }))).toEqual([
      { id: 1 },
    ]);
  });
  if (V1)
    it('is checked in the conditions of relations that it sorts by', async () => {
      for (const order of [{ asText: 'desc(count)' }, { asFunction: { id: 'min' } }]) {
        await refused(() => db.query.stats.findMany({ ...only, orderBy: order }));
      }
      const rows = await db.query.stats.findMany({ ...only, orderBy: { right: 'desc(count)' } });
      expect(rows).toEqual([{ id: 1 }]);
    });
});

it('a CTE under another name in text is still checked', async () => {
  const w = db.$with('w').as(db.select({ id: people.id, sender: people.sender }).from(people));
  const text = (value: orm.SQL): any =>
    db.with(w).select({ id: stats.id }).from(stats).where(value);
  await refused(() => text(sql`exists (select 1 from w z where z.sender::text = ${S})`));
  await refused(() => text(sql`exists (select 1 from w as z where z.sender::text = ${S})`));
  expect(await text(sql`exists (select 1 from w z where z.id = ${1})`)).toEqual([{ id: 1 }]);
});

describe('a table of the same name in another schema', () => {
  const where = (text: orm.SQL): any => db.select({ id: people.id }).from(people).where(text);
  it('can be read in text, with and without another name', async () => {
    for (const text of [
      sql`exists (select 1 from auth.people p where p.sender = ${'plain'} and p.id = ${people.id})`,
      sql`${people.id} in (select p.id from stats join auth.people as p on true where p.sender = 'plain')`,
      sql`exists (select 1 from auth.people where auth.people.sender = ${'plain'})`,
    ]) {
      expect(await where(text)).toEqual([{ id: 1 }]);
    }
  });
  it('does not hide the encrypted one', async () => {
    for (const text of [
      sql`exists (select 1 from public.people p where p.sender::text = ${S})`,
      sql`exists (select 1 from auth.people a, people p where p.sender::text = ${S})`,
      sql`exists (select 1 from auth.people where public.people.sender::text = ${S})`,
      sql`exists (select 1 from auth.people p where people.sender::text = ${S})`,
      // Not read here: it can be this table, found through the search_path.
      sql`other.people.sender::text = ${S}`,
    ]) {
      await refused(() => where(text));
    }
  });
  it('is told apart if the encrypted one has a schema', async () => {
    const own = pg.pgSchema('app').table('people', { id: id(), sender: enc.text('sender') });
    const of = (text: orm.SQL): any => db.select({ id: own.id }).from(own).where(text);
    for (const text of [
      sql`app.people.sender::text = ${S}`,
      sql`people.sender::text = ${S}`,
      sql`exists (select 1 from app.people p where p.sender::text = ${S})`,
    ]) {
      await refused(() => of(text));
    }
    const other = sql`exists (select 1 from auth.people p where p.sender = ${'plain'})`;
    expect(await of(other)).toEqual([{ id: 7 }]);
    await refused(() => db.execute(sql`select id from app.people where app.people.sender = ${S}`));
  });
});

it('a new name for a table counts in its own subquery only', async () => {
  const where = (text: orm.SQL): any => db.select({ id: people.id }).from(people).where(text);
  const twice = sql`id in (select x.id from people x) and id in (select x.id from auth.people x where x.sender = 'plain')`;
  expect(await where(twice)).toEqual([{ id: 1 }]);
  await refused(() =>
    where(sql`exists (select 1 from (people x join stats on true) where x.sender::text = ${S})`),
  );
});

it('a plain column named like its table works in the text of a relational query', async () => {
  const { message } = t;
  for (const text of [
    sql`concat_ws(' ', id, message)`,
    sql`concat(message, ' 1')`,
    sql`format('%s 1', message)`,
  ]) {
    const [row] = await db.query.message.findMany({ ...only, extras: { m: extra(text) } });
    expect(row.m).toMatch(/hi/);
    expect((await db.select({ m: text }).from(message))[0].m).toMatch(/hi/);
  }
  const row = sql`to_json(${V1 ? sql.raw('d0') : sql.raw('"message"')}.*)::text like ${S}`;
  await refused(() => db.query.message.findMany({ ...only, where: raw(row) }));
});

it('order by does not take the item of an array for a field', async () => {
  const inner = (order: orm.SQL): any =>
    db
      .select({ sender: sql`${stats.day}`.as('sender') })
      .from(stats)
      .orderBy(order);
  for (const order of [
    sql`array[lower(day), sender, ${S}]`,
    sql`array[day, sender, ${S}]`,
    sql`sender, array[lower(day), sender, ${S}]`,
  ]) {
    await refused(() =>
      db
        .select({ id: people.id })
        .from(people)
        .where(exists(inner(order))),
    );
  }
});

it('order by can use the name of a field beside a function', async () => {
  const s = db
    .select({ id: stats.id, sender: sql`people + 1`.as('sender') })
    .from(stats)
    .orderBy(sql`sender, coalesce(people, 0) desc`)
    .as('s');
  const query = db.select({ id: people.id }).from(people).innerJoin(s, eq(s.id, people.id));
  expect(await query).toEqual([{ id: 1 }]);
});

it('a list of encrypted texts in a jsonb[] column is an error', async () => {
  const [stored] = (await client.query<any>(`select sender #>> '{}' as v from people`)).rows;
  const column: any = pg.pgTable('log', { list: pg.jsonb('list').array() }).list;
  expect(() => column.mapFromDriverValue([stored.v])).toThrow(/still encrypted/);
  const row = { sender: stored.v };
  if (V1) expect(column.mapFromDriverValue([row])).toEqual([row]);
});

it('a deeply nested condition does not keep the server busy', () => {
  const [a, b] = [stats.id, stats.day];
  let where: any = eq(a, 1);
  for (let i = 0; i < 400; i++) where = orm.and(where, orm.or(eq(a, i), eq(b, 'x')));
  const started = process.cpuUsage();
  db.select().from(stats).where(where).toSQL();
  // Processor time: a busy computer must not fail this. About 0.1 s. With the time growing by the cube of the depth: 4 s and more.
  expect(process.cpuUsage(started).user / 1000).toBeLessThan(2000);
});

describe('comments are read as PostgreSQL reads them', () => {
  it('text behind a nested comment, or behind a carriage return, is not hidden', async () => {
    const where = (text: orm.SQL): any => db.select({ id: people.id }).from(people).where(text);
    for (const text of [
      sql`/* /* */ ' */ people.sender::text = ${S} or 'a' = 'b'`,
      sql`/* /* */ -- */ people.sender::text = ${S}`,
      sql`/*/* */ /* */ $$ */ people.sender::text = ${S} -- $$`,
      sql`id = 5 -- c\r or people.sender::text = ${S}`,
    ]) {
      await refused(() => where(text));
    }
    for (const text of [
      sql`select count(*) from ${people} /* /* */ where */ u where u.sender::text = ${S}`,
      sql`select count(*) from ${people} /* /* */ where */ "u" where u.sender::text = ${S}`,
      sql`select count(*) from ${people} -- where\r u where u.sender::text = ${S}`,
      sql`select count(*) from ${people} U&"where" where "where".sender::text = ${S}`,
      sql`select count(*) from ${people} /* c */ -- c\n "where" where "where".sender::text = ${S}`,
    ]) {
      await refused(() => db.execute(text));
    }
  });
  it('random comments, quotes and line ends hide a column only if they do for PostgreSQL', async () => {
    // Without the column, PostgreSQL's own error tells whether it reads the name.
    const judge = new PGlite();
    await judge.exec('create table people (id int)');
    let state = 7;
    const pick = (list: string[]): string => {
      state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5;
      return list[((state ^ (state >>> 12)) >>> 0) % list.length]!;
    };
    const bits = ['/*', '*/', '/*/', '--', '\n', '\r', "'", '"', '$$', "e'", '\\', ' ', 'x', '-'];
    const found = { read: 0, hidden: 0 };
    for (let i = 0; i < 4000; i++) {
      const junk = Array.from({ length: 1 + (i % 7) }, () => pick(bits)).join('');
      const start = pick(['', '--', '/*', '/* /*']);
      const end = pick(['', "'", '*/', '*/ */', '\n', '\r', '$$']);
      const text = `id = 1 ${start}${junk}${end} or people.sender::text = 'x'`;
      const answer = await judge.query(`select id from people where ${text}`).then(
        () => 'hidden' as const,
        (error) => /people\.sender does not exist/.test(error.message) && ('read' as const),
      );
      if (!answer) continue; // not valid SQL
      found[answer]++;
      const query = () => db.select({ id: people.id }).from(people).where(sql.raw(text)).toSQL();
      if (answer === 'read') expect(query, text).toThrow(UnsupportedQueryError);
      else expect(query, text).not.toThrow();
    }
    await judge.close();
    expect(Math.min(found.read, found.hidden)).toBeGreaterThan(50);
  });
  it('a comment that names the column changes nothing', async () => {
    const text = sql`/* a /* people.sender */ people.sender */ ${people.id} = 1 -- people.sender`;
    expect(await db.select({ id: people.id }).from(people).where(text)).toEqual([{ id: 1 }]);
    const count = sql`select count(*)::int as n from ${people} /* a /* b */ u */ where ${people.id} = 1`;
    expect((await db.execute(count)).rows).toEqual([{ n: 1 }]);
  });
  it('many comments do not keep the server busy', () => {
    // A pattern that tries every way to divide them: 0.7 s with 26, hours with 60.
    const started = process.cpuUsage();
    for (const [comments, end] of [
      ['*//*', ''],
      ['/**/', '"u"'],
      ['/*', ''],
      ['--\n', '"u"'],
      [' ', 'u'],
    ]) {
      const text = sql.raw(`/*${comments!.repeat(20_000)}${end}`);
      const query = sql`select count(*) from ${people} ${text}`;
      expect(() => new (pg as any).PgDialect().sqlToQuery(query)).not.toThrow(RangeError);
    }
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(2000);
  });
});
