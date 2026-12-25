/**
 * Encrypted columns named like a reserved word of SQL ("desc", "from"), names
 * that are not ASCII, the clauses that Drizzle writes directly after a search,
 * and SQL text inside a subquery that reads a table of its own.
 */
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEncryption, UnsupportedQueryError } from '../src/index';
import { KEYWORDS, NEVER_COLUMNS } from '../src/guard';
import { connect, V1, type Connection } from './support/connect';

const { asc, desc, eq, exists, ne, sql } = orm;
const enc = createEncryption({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 9),
});
const schema = `dfe_w_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const S = { searchable: true };
/** A Japanese name with the wide space that is usual there. */
const WIDE = '氏\u3000名';
const items: any = pg.pgSchema(schema).table('items', {
  id: pg.integer('id').primaryKey(),
  at: pg.timestamp('at', { mode: 'string' }),
  desc: enc.text('desc', S),
  from: enc.text('from', S),
  user: enc.text('user', S),
  নাম: enc.text('নাম', S),
  Émail: enc.text('Émail', S),
  émail: enc.text('émail', S),
  wide: enc.text(WIDE, S),
});
const plain = pg
  .pgSchema(schema)
  .table('plain', { id: pg.integer('id'), item: pg.integer('item') });
const named = pg.pgSchema(schema).table('named', { id: pg.integer('id'), from: pg.text('from') });

let c: Connection;
beforeAll(async () => {
  c = await connect(
    V1 ? { relations: (orm as any).defineRelations({ items }) } : { schema: { items } },
  );
  await c.raw(
    `create schema ${schema}; create table ${schema}.items(id int primary key, at timestamp, ` +
      `"desc" json, "from" json, "user" json, "নাম" json, "Émail" json, "émail" json, "${WIDE}" json); ` +
      `create table ${schema}.plain(id int, item int); insert into ${schema}.plain values (1, 1); ` +
      `create table ${schema}.named(id int, "from" text); insert into ${schema}.named values (1, 'f1'); ` +
      `select 1`,
  );
  await c.db.insert(items).values(
    [1, 2, 3].map((id) => ({
      id,
      at: `200${id}-01-01 00:00:00`,
      desc: `d${id}`,
      from: `f${id}`,
      user: id === 1 ? 'u1' : null,
      নাম: 'n',
      Émail: 'm',
      émail: 'e',
      wide: 'w',
    })),
  );
});
beforeEach(() => {
  c.sent.length = 0;
});
afterAll(async () => {
  await c.raw(`drop schema ${schema} cascade; select 1`);
  await c.close();
});
const ids = (rows: any[]) => rows.map((row) => row.id);

describe('the list of words that are never a column', () => {
  it('is right for this PostgreSQL', async () => {
    for (const word of [...NEVER_COLUMNS, ...KEYWORDS]) {
      const from = `from (select 'FOUND'::text as "${word}") t`;
      for (const query of [
        `select ${word} ${from}`,
        `select 'FOUND' as x ${from} where ${word} = 'FOUND'`,
        `select 'FOUND' as x ${from} where 'FOUND' = ${word}`,
        `select 1, ${word} ${from}`,
      ]) {
        const rows = await c.raw(query).catch(() => []);
        expect(JSON.stringify(rows ?? []), query).not.toContain('FOUND');
      }
    }
  });
});

describe('encrypted columns named like a keyword', () => {
  it('do not stop desc()', async () => {
    const { db } = c;
    expect(ids(await db.select().from(items).orderBy(desc(items.id)))).toEqual([3, 2, 1]);
    const one = db.select({ id: items.id }).from(items);
    expect(ids(await one.orderBy(desc(items.at), asc(items.id)))).toEqual([3, 2, 1]);
    const found = await db.query.items.findMany({
      orderBy: V1 ? (t: any) => desc(t.id) : desc(items.id),
    });
    expect(found.map((row: any) => row.desc)).toEqual(['d3', 'd2', 'd1']);
  });
  it('do not stop desc in SQL text after a column or a call', async () => {
    const [first] = await c.db
      .select({ rank: sql`row_number() over (order by ${items.id} desc)`.mapWith(Number) })
      .from(items)
      .orderBy(sql`abs(${items.id}) desc nulls last, ${items.at} desc`);
    expect(first).toEqual({ rank: 1 });
  });
  it('can be checked for null, with quotes', async () => {
    const find = async (where: any) =>
      ids(await c.db.select().from(items).where(where).orderBy(items.id));
    expect(await find(sql`"user" is null`)).toEqual([2, 3]);
    expect(await find(sql`${items.user} is not null`)).toEqual([1]);
  });
  const value = 'SECRET';
  const conditions = {
    quoted: sql`"desc"::text = ${value}`,
    'after a name': sql`items.desc::text = ${value}`,
    'after a table': sql`${items}.desc::text = ${value}`,
    'all quoted': sql`"items"."from"::text = ${value}`,
    'in unicode form': sql`U&"d\\0065sc"::text = ${value}`,
    // Not valid SQL, but the value would be sent, and be in the log of the server.
    'desc =': sql`desc = ${value}`,
    '= desc': sql`${value} = desc`,
    'desc::text': sql`desc::text = ${value}`,
    'lower(desc)': sql`lower(desc) = ${value}`,
    'like desc': sql`${value} like desc`,
    'from =': sql`from = ${value}`,
    // Valid, and about the database user: wrong rows.
    'lower(user)': sql`lower(user) = ${value}`,
    'user::text': sql`user::text = ${value}`,
    '(user)': sql`(user) <> ${value}`,
    'coalesce(user)': sql`coalesce(user, '') <> ${value}`,
    'user is null': sql`user is null`,
    'user is not null': sql`${items.id} > 0 and user is not null`,
    // Names that are not English.
    নাম: sql`নাম::text = ${value}`,
    'items.নাম': sql`items.নাম::text = ${value}`,
    Émail: sql`Émail::text = ${value}`,
    'a wide space in a name': sql`${sql.raw(WIDE)}::text = ${value}`,
    'before a pasted space': sql`নাম\u00a0::text = ${value}`,
    'after a tag with an emoji': sql`$😀$"$😀$ <> 'q' and "desc"::text <> ${value}`,
  };
  for (const [name, where] of Object.entries(conditions)) {
    it(`are found in SQL text: ${name}`, async () => {
      await expect(async () => c.db.select().from(items).where(where)).rejects.toThrow(
        UnsupportedQueryError,
      );
      await expect(async () => c.db.delete(items).where(where)).rejects.toThrow(
        UnsupportedQueryError,
      );
      expect(c.sent).toEqual([]);
    });
  }
  it('are found in fields, order by, group by and new values', async () => {
    const { db } = c;
    for (const query of [
      () => db.select({ x: sql`user` }).from(items),
      () => db.select({ n: sql`count(user)` }).from(items),
      () =>
        db
          .select()
          .from(items)
          .orderBy(sql`user`),
      () =>
        db
          .select({ user: items.user })
          .from(items)
          .orderBy(sql`user desc`),
      () =>
        db
          .select()
          .from(items)
          .groupBy(sql`user`),
      () =>
        db
          .select({ id: items.id })
          .from(items)
          .orderBy(sql`user`),
      () =>
        db
          .select({ id: items.id })
          .from(items)
          .orderBy(sql`"desc" desc`),
      () =>
        db
          .select({ id: items.id })
          .from(items)
          .orderBy(sql`desc`),
      () =>
        db
          .select({ n: orm.count() })
          .from(items)
          .groupBy(sql`user`),
      () => db.update(items).set({ at: sql`user` }),
      () => db.execute(sql`select id from items where lower(user) = ${value}`),
      () => db.execute(sql`insert into items (id, desc) values (9, ${value})`),
      () => db.execute(sql`update items set (desc, id) = (${value}, 1)`),
    ]) {
      await expect(async () => query(), String(query)).rejects.toThrow(UnsupportedQueryError);
    }
    expect(c.sent).toEqual([]);
  });
});

describe('a pasted character that touches a name', () => {
  // PostgreSQL makes it part of the name, and answers that there is no such
  // column. By then it has the value, and writes it to its log.
  const value = 'SECRET';
  const pasted = [
    '\u200b',
    '\u200d',
    '\u2060',
    '\u00ad',
    '\u0085',
    '\u0301',
    '\ud800',
    '“',
    '’',
    '–',
    '≠',
  ];
  for (const char of pasted) {
    const code = `U+${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    it(`does not hide the column: ${code}`, async () => {
      const { db } = c;
      const text = (before: string, name = 'user', after = '') =>
        sql`${sql.raw(before + name + after)} = ${value}`;
      for (const where of [
        text(char),
        text('', 'user', char),
        text(char, 'user', char),
        text('items.', 'user', char),
        text(`items.${char}`),
        // (an accent on a name in Bangla makes another name)
        ...(char === '\u0301' ? [] : [text('', 'নাম', char)]),
        text('', 'USER', char),
      ]) {
        await expect(async () => db.select().from(items).where(where)).rejects.toThrow(
          UnsupportedQueryError,
        );
        await expect(async () => db.update(items).set({ at: where })).rejects.toThrow(
          UnsupportedQueryError,
        );
        const query = sql`select id from ${sql.raw(schema)}.items where ${where}`;
        await expect(async () => db.execute(query)).rejects.toThrow(UnsupportedQueryError);
      }
      expect(c.sent).toEqual([]);
    });
  }
  it('nor do capitals that PostgreSQL does not make small', async () => {
    const where = sql`ÉMAIL::text = ${value}`;
    await expect(async () => c.db.select().from(items).where(where)).rejects.toThrow(
      UnsupportedQueryError,
    );
    expect(c.sent).toEqual([]);
  });
  it('can be in a value', async () => {
    const where = sql`${items.id} = 1 and '“user” নাম' <> ''`;
    expect(ids(await c.db.select().from(items).where(where))).toEqual([1]);
  });
  it('can be in a very long name', () => {
    const query = c.db
      .select()
      .from(items)
      .where(sql.raw('é'.repeat(12_000_000)));
    expect(query.toSQL().sql).toContain('é');
  });
});

describe('SQL text in a subquery, with a table of its own', () => {
  it('takes no longer for long text', () => {
    const names = sql.raw('extract(year from now()) = 1 or "user" is null or '.repeat(16_000));
    const text = sql`exists (select 1 from ${plain} where ${names} true)`;
    const inner = c.db.select({ id: plain.id }).from(plain).where(text);
    const before = process.cpuUsage();
    c.db.select().from(items).where(exists(inner)).toSQL();
    // Reading the text again for every name would take a minute.
    expect(process.cpuUsage(before).user / 1000).toBeLessThan(5000);
  });
  const value = 'f1';
  const find = async (where: any) => {
    const inner = c.db.select({ id: plain.id }).from(plain).where(where);
    return ids(await c.db.select().from(items).where(exists(inner)).orderBy(items.id));
  };
  // "from" is not a column of the tables in there, so PostgreSQL takes that of items.
  const outside = {
    'before it': sql`"from"::text <> ${value} and exists (select 1 from ${plain})`,
    'after it': sql`exists (select 1 from ${plain}) and "from"::text <> ${value}`,
    'beside a table in text': sql`"from"::text <> ${value} and exists (select 1 from pg_class)`,
    'beside a table that has the name': sql`"from"::text <> ${value} and exists (select 1 from ${named})`,
    'in it': sql`exists (select 1 from ${plain} where "from"::text <> ${value})`,
    'in it, after a join': sql`exists (select 1 from ${plain} p join ${plain} q on p.id = q.id where "from"::text <> ${value})`,
    'in it, after a join in parentheses': sql`exists (select 1 from (${plain} p join ${plain} q on true) where "from"::text <> ${value})`,
    'in a subquery in "from" that does not see the table': sql`exists (select 1 from ${named}, (select "from"::text as x) q where q.x <> ${value})`,
    // The words after these "update" and "using" are no tables.
    'before "for update skip locked"': sql`"from"::text <> ${value} for update skip locked`,
    'before "for no key update of"': sql`"from"::text <> ${value} for no key update of plain`,
    'before "order by … using"': sql`"from"::text <> ${value} order by id using <`,
    'in it, before "for update"': sql`exists (select 1 from ${plain} where "from"::text <> ${value} for update)`,
    'in it, before "for update skip locked"': sql`exists (select 1 from ${plain} where "from"::text <> ${value} for update skip locked)`,
    'after a union with a table that has the name': sql`exists (select 1 from ${named} where false union all select 1 from ${plain} where "from"::text <> ${value})`,
    'before such a union': sql`exists (select 1 from ${plain} where "from"::text <> ${value} union all select 1 from ${named} where false)`,
    'in it, as part of an order by': sql`exists (select item as "from" from ${plain} order by "from"::text <> ${value})`,
    // The column comes before the row of a table that the text calls the same.
    'in it, beside a table with that new name': sql`exists (select 1 from ${plain} as "from" where "from"::text <> ${value})`,
    'in extract': sql`"from"::text <> ${value} and extract(year from now()) > 1`,
  };
  for (const [name, where] of Object.entries(outside)) {
    it(`cannot use an encrypted column of the query around it: ${name}`, async () => {
      await expect(find(where)).rejects.toThrow(UnsupportedQueryError);
      expect(c.sent).toEqual([]);
    });
  }
  it('can use a column of that name in its own table', async () => {
    expect(await find(sql`exists (select 1 from ${named} where "from" = ${value})`)).toEqual([
      1, 2, 3,
    ]);
    const text = sql`exists (select 1 from ${sql.raw(schema)}.named where "from" = ${value})`;
    expect(await find(text)).toEqual([1, 2, 3]);
    const lateral = sql`exists (select 1 from ${named}, lateral (select "from" as x) q where q.x = ${value})`;
    expect(await find(lateral)).toEqual([1, 2, 3]);
    const union = sql`exists (select "from" from ${named} union select 'x' from ${plain} order by "from")`;
    expect(await find(union)).toEqual([1, 2, 3]);
    const last = sql`(select item from ${plain} order by ${plain.id} desc limit 1) = 1`;
    expect(await find(last)).toEqual([1, 2, 3]);
    const alias = sql`exists (select 1 from ${plain} "user" where "user".id = 1)`;
    expect(await find(alias)).toEqual([1, 2, 3]);
    // The name of a field: PostgreSQL looks at those first here.
    for (const text of [
      sql`(select sum(item) as "user" from ${plain} group by id order by "user" desc limit 1) = 1`,
      sql`(select sum(item) "user" from ${plain} order by "user") = 1`,
      sql`exists (select item as "user" from ${plain} group by "user")`,
      sql`exists (select distinct on ("user") item as "user" from ${plain} order by "user")`,
      sql`exists (select 1 from ${plain} as p(id, "user") where "user" = 1)`,
      sql`(select (json_each_text('{"a":"b"}')).value from ${plain}) = 'b'`,
    ]) {
      expect(await find(text)).toEqual([1, 2, 3]);
    }
    const inner = sql`exists (select 1 from ${named} where exists (select 1 from ${plain} where "from" = ${value}))`;
    expect(await find(inner)).toEqual([1, 2, 3]);
  });
});

describe('a table alone', () => {
  it('gives its name, as drizzle-seed 1.0 asks for it, and is no query', async () => {
    const { dialect } = c.db;
    expect(dialect.sqlToQuery(sql`${items}`).sql).toBe(`"${schema}"."items"`);
    expect(() => dialect.sqlToQuery(sql`select * from ${items}`)).toThrow(UnsupportedQueryError);
    expect(() => dialect.sqlToQuery(sql`${items} where true`)).toThrow(UnsupportedQueryError);
    await expect(async () => c.db.execute(sql`${items}`)).rejects.toThrow();
  });
});

describe('what follows a search', () => {
  if (V1) {
    it('can be offset or a comment in a relational query', async () => {
      const { findMany } = c.db.query.items;
      const find = (config: any) => findMany.call(c.db.query.items, config).then(ids);
      expect(await find({ where: { desc: 'd1' }, offset: 0 })).toEqual([1]);
      expect(await find({ where: { desc: { ne: 'd1' } }, offset: 1 })).toHaveLength(1);
      expect(await find({ where: { desc: 'd2' }, comment: 'by desc' })).toEqual([2]);
      expect(await find({ where: { desc: 'd2' }, offset: 0, comment: { a: 'b*/c' } })).toEqual([2]);
    });
  }
  it('can be offset or a whole comment in SQL text, and nothing else', async () => {
    const find = async (rest: any) =>
      ids(
        await c.db
          .select({ id: items.id })
          .from(items)
          .where(sql`${eq(items.desc, 'd1')}${rest}`),
      );
    expect(await find(sql` offset 0`)).toEqual([1]);
    expect(await find(sql.raw(' /* a /* b */ c */ '))).toEqual([1]);
    expect(await find(sql`${sql.raw('/* a */')} or ${ne(items.desc, 'd1')}`)).toHaveLength(3);
    for (const rest of [
      sql.raw(` /* a */ || 'x'`),
      sql`${sql.raw('/* a */')} || 'x'`,
      sql.raw(' /* a */ /* b */ is null'),
      sql.raw(' -- a'),
      sql.raw(' /* a'),
      sql.raw(' /* a /* b */'),
      sql` offsets`,
    ]) {
      await expect(async () => find(rest)).rejects.toThrow(UnsupportedQueryError);
    }
  });
});
