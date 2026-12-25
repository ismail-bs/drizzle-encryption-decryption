/**
 * Random SQL text inside a subquery of the query builder, with subqueries of
 * its own at several levels. A bare name in it means the column of the nearest
 * table that has one, which can be an encrypted column of the query around it.
 * PostgreSQL is the judge: the same query on an ordinary column must give the
 * same rows, or the package must refuse it. And it must refuse nothing that
 * does not need the encrypted column.
 *
 * Every table is a Drizzle table here: the package does not know the columns of
 * a table or a subquery that is only text, see docs/QUERYING.md.
 *
 * DFE_SEED and DFE_LEVELS repeat or extend a run.
 */
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { createEncryption, UnsupportedQueryError } from '../src/index';
import { connect } from './support/connect';

const { exists, sql } = orm;
const QUERIES = Number(process.env.DFE_LEVELS ?? 800);
const seed = Number(process.env.DFE_SEED ?? Math.floor(Math.random() * 1e6));
let state = seed;
const random = (): number => {
  state = (state + 0x6d2b79f5) | 0;
  let x = Math.imul(state ^ (state >>> 15), 1 | state);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];

const enc = createEncryption({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 9),
});
const schema = pg.pgSchema(`dfe_l_${process.pid}_${Math.random().toString(36).slice(2, 8)}`);
const id = pg.integer('id');
const encrypted: any = schema.table('encrypted', { id, email: enc.text('email') });
const ordinary: any = schema.table('ordinary', { id, email: pg.text('email') });
/** The query around the text without that column: does the text need it? */
const without: any = schema.table('without', { id });
const orders: any = schema.table('orders', { id, total: pg.integer('total') });
const items: any = schema.table('items', { id, size: pg.integer('size') });
const contacts: any = schema.table('contacts', { id, email: pg.text('email') });

const table = () => pick([orders, items, orders, contacts]);
const name = () => pick([sql`email`, sql`EMAIL`, sql`"email"`, sql`(email)`]);
const condition = (depth: number): any => {
  const simple = [
    () => sql`${name()}::text <> ${'one'}`,
    () => sql`${name()}::text = ${'one'}`,
    () => sql`1 = 1`,
    () => sql`extract(year from now()) > 1`,
    () => sql`1 is distinct from 2`,
  ];
  if (depth === 0) return pick(simple)();
  const next = () => condition(depth - 1);
  return pick([
    ...simple,
    () => sql`${next()} and ${next()}`,
    () => sql`(${next()} or ${next()})`,
    () => sql`exists (${select(depth - 1)})`,
    () => sql`exists (${select(depth - 1)})`,
    () => sql`not exists (${select(depth - 1)})`,
    () => sql`(select max(${name()}::text) from ${from()} where ${next()}) is not null`,
  ])();
};
const from = (): any =>
  pick([
    () => sql`${table()}`,
    () => sql`${table()} as a`,
    () => sql`${table()} a join ${table()} b on a.id = b.id`,
    () => sql`${table()} a, ${table()} b`,
    () => sql`${table()} a left join ${table()} b on ${condition(0)}, ${table()} c`,
    () => sql`(${table()} a join ${table()} b on true)`,
  ])();
const one = (depth: number): any =>
  sql`select ${pick([sql`1`, sql`2`, sql`${name()}::text`])} from ${from()} where ${condition(depth)}`;
/** A field that gets the name of the column, and places that can mean the one or the other. */
const renamed = (depth: number): any => {
  const field = pick([
    sql`count(*) as email`,
    sql`max(a.id) email`,
    sql`max(a.id) as other`,
    sql`max(a.id) as other, count(*) as "email"`,
  ]);
  const order = pick([
    sql`email desc`,
    sql`1, email limit 1`,
    sql`email`,
    sql`email nulls last`,
    sql`email::text`,
    sql`(email)::text`,
    sql`coalesce(email::text, 'x')`,
    sql`(select email::text)`,
  ]);
  return pick([
    () => sql`select ${field} from ${table()} a where ${condition(depth)} order by ${order}`,
    () => sql`select ${field} from ${table()} a group by a.id order by ${order}`,
    () => sql`select a.id email from ${table()} a group by email`,
    () => sql`select a.id as email from ${table()} a group by a.id having email::text <> 'one'`,
    () => sql`select a.id as email from ${table()} a where email::text <> 'one' order by email`,
    () => sql`select distinct on (email) a.id as email from ${table()} a order by email`,
    () => sql`select distinct on (a.id) email::text from ${table()} a`,
    () => sql`select 1 from ${table()} as a(id, email) where email::text <> '1'`,
    () => sql`select 1 from ${table()} a where 'one' operator(pg_catalog.=) email::text`,
    () => sql`select row_number() over (order by email::text) as email from ${table()} a`,
  ])();
};
const select = (depth: number): any =>
  pick([
    () => renamed(depth),
    () => one(depth),
    () => one(depth),
    () => one(depth),
    () => sql`${one(depth)} ${sql.raw(pick(['union all', 'union', 'except']))} ${one(depth)}`,
    () =>
      sql`${one(depth)} ${sql.raw(pick(['for update', 'for update skip locked', 'for share']))}`,
    () => sql`${one(depth)} order by 1 desc limit 1`,
  ])();

it(`${QUERIES} texts with subqueries, seed ${seed}`, { timeout: 600_000 }, async () => {
  const c = await connect();
  const s = schema.schemaName;
  await c.raw(
    `create schema ${s}; create table ${s}.encrypted(id int, email json); ` +
      `create table ${s}.ordinary(id int, email text); create table ${s}.without(id int); ` +
      `create table ${s}.orders(id int, total int); create table ${s}.items(id int, size int); ` +
      `create table ${s}.contacts(id int, email text); insert into ${s}.orders values (1, 1), (2, 2); ` +
      `insert into ${s}.items values (1, 1); insert into ${s}.contacts values (1, 'one'), (2, 'x'); ` +
      `insert into ${s}.without values (1); select 1`,
  );
  try {
    for (const t of [encrypted, ordinary]) {
      await c.db.insert(t).values([
        { id: 1, email: 'one' },
        { id: 2, email: 'two' },
        { id: 3, email: null },
      ]);
    }
    const wrong: string[] = [];
    const seen = { same: 0, refused: 0 };
    for (let i = 0; i < QUERIES; i++) {
      const inner = c.db.select({ id: orders.id }).from(orders).where(condition(3));
      const run = async (t: any): Promise<string> => {
        try {
          const rows = await c.db.select({ id: t.id }).from(t).where(exists(inner)).orderBy(t.id);
          return JSON.stringify(rows);
        } catch (error) {
          return error instanceof UnsupportedQueryError ? 'refused' : 'invalid';
        }
      };
      const got = await run(encrypted);
      if (got === 'refused') {
        seen.refused++;
        if (!/^(refused|invalid)$/.test(await run(without))) wrong.push('refused for nothing');
        else continue;
      } else if (got === (await run(ordinary))) {
        seen.same++;
        continue;
      } else wrong.push(`${got} is not the result of an ordinary column`);
      wrong.push(c.sent.at(-1)!.sql);
    }
    expect(wrong.slice(0, 6).join('\n')).toBe('');
    expect(Math.min(seen.same, seen.refused)).toBeGreaterThan(QUERIES / 10);
  } finally {
    await c.raw(`drop schema ${s} cascade; select 1`);
    await c.close();
  }
});
