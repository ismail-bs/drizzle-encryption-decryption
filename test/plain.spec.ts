/**
 * Installing the guard must not change queries on ordinary tables: the SQL,
 * the parameters and the number of callbacks stay exactly the same.
 */
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { expect, it } from 'vitest';
import { createEncryption } from '../src/index';
import { makeTables, relationsOf } from './support/plain-tables';
import { V1 } from './support/connect';

const { and, asc, count, desc, eq, exists, gt, inArray, like, or, sql } = orm;

// Taken before the guard is installed.
const prototype: any = pg.PgDialect.prototype;
const original = Object.fromEntries(
  Object.getOwnPropertyNames(prototype)
    .filter((name) => name !== 'constructor' && typeof prototype[name] === 'function')
    .map((name) => [name, prototype[name]]),
);
const t = makeTables();
const mock = (drizzle as any).mock;
const pristine = mock(relationsOf(t));
Object.assign(pristine.dialect, original);
createEncryption({ keys: [{ id: 'k', key: Buffer.alloc(32, 1) }] });
const guarded = mock(relationsOf(t));

const point = pg.customType<{ data: [number, number] }>({
  dataType: () => 'geometry',
  toDriver: ([x, y]) => sql`st_point(${x}, ${y})`,
});
const places = pg.pgTable('places', { id: pg.serial('id'), at: point('at') });

const nothing = pg.pgTable('nothing', {
  id: pg.integer('id'),
  a: pg.text('a').$onUpdate((() => undefined) as any),
  b: pg
    .text('b')
    .default('x')
    .$defaultFn((() => undefined) as any),
});

const queries: Record<string, (d: any) => any> = {
  select: (d) => d.select().from(t.users).where(eq(t.users.name, 'a')).limit(5).offset(2),
  'and, or, like': (d) =>
    d
      .select({ n: t.users.name })
      .from(t.users)
      .where(or(and(gt(t.users.id, 1), like(t.users.name, 'a%')), sql`${t.users.id} % 2 = ${1}`)),
  'joins and groups': (d) =>
    d
      .select({ n: t.users.name, c: count() })
      .from(t.users)
      .leftJoin(t.orders, eq(t.orders.userId, t.users.id))
      .groupBy(t.users.name)
      .having(gt(count(), 1))
      .orderBy(desc(t.users.name), asc(sql`1`)),
  distinct: (d) => d.selectDistinct({ n: t.users.name }).from(t.users),
  'distinct on': (d) => d.selectDistinctOn([t.users.name]).from(t.users).orderBy(t.users.name),
  'max as a value': (d) =>
    d
      .select()
      .from(t.users)
      .where(eq(t.users.id, d.select({ m: orm.max(t.users.id) }).from(t.users))),
  'subquery and CTE': (d) => {
    const w = d
      .$with('w')
      .as(d.select({ id: t.users.id, u: sql`upper(${t.users.name})`.as('u') }).from(t.users));
    const s = d.select().from(w).where(like(w.u, 'A%')).as('s');
    return d.with(w).select().from(s).orderBy(s.u);
  },
  // A subquery answers every question with one of its fields.
  'subquery in SQL text, with fields named like parts of Drizzle': (d) => {
    const fields = Object.fromEntries(
      ['value', 'encoder', 'queryChunks', 'sql'].map((name) => [name, sql`count(*)`]),
    );
    const s = d.select(fields).from(t.orders).as('s');
    return d
      .select({ n: count() })
      .from(sql`${s}`)
      .leftJoin(sql`lateral ${s}`, sql`true`);
  },
  'CTE as a row': (d) => {
    const w = d.$with('w').as(d.select({ id: t.users.id }).from(t.users));
    return d
      .with(w)
      .select({ j: sql`to_json(${w})` })
      .from(w);
  },
  'set operations': (d) =>
    d
      .select({ n: t.users.name })
      .from(t.users)
      .union(d.select({ n: t.orders.status }).from(t.orders))
      .orderBy(sql`1`)
      .limit(3),
  'exists, in, $count': (d) =>
    d
      .select({ n: d.$count(t.orders, eq(t.orders.userId, t.users.id)) })
      .from(t.users)
      .where(
        and(
          exists(d.select().from(t.orders).where(eq(t.orders.userId, t.users.id))),
          inArray(t.users.id, d.select({ id: t.orders.userId }).from(t.orders)),
        ),
      ),
  'for update': (d) => d.select().from(t.users).for('update', { of: t.users, noWait: true }),
  'window, json, arrays': (d) =>
    d
      .select({
        r: sql`row_number() over (partition by ${t.orders.userId} order by ${t.orders.id})`,
        a: sql`${t.orders.id} = any(${sql.param([1, 2])})`,
        b: sql`${new Date(0)}::timestamptz`,
      })
      .from(t.orders),
  'inline params': (d) =>
    d
      .select()
      .from(t.users)
      .where(sql`${t.users.name} = ${'a'}`.inlineParams()),
  insert: (d) =>
    d
      .insert(t.users)
      .values([{ name: 'a' }, { name: sql`upper('b')`, id: 5 }, { name: null }])
      .returning(),
  'insert in one column list': (d) => d.insert(t.orders).values({ userId: 1, note: { a: 1 } }),
  upsert: (d) =>
    d
      .insert(t.users)
      .values({ name: 'a' })
      .onConflictDoUpdate({
        target: [t.users.id, t.users.name],
        targetWhere: sql`${t.users.name} is not null`,
        set: { name: sql`excluded.name`, id: sql`${t.users.id} + 1` },
        setWhere: gt(t.users.id, 3),
      }),
  'generated values': (d) =>
    d.insert(t.made).values([{ id: 1 }, { id: 2, at: null, note: { b: 2 } }]),
  'generated values in an update': (d) => d.update(t.made).set({ id: 3 }),
  'callbacks that return undefined': (d) => d.insert(nothing).values({ id: 1 }),
  'callbacks that return undefined, in an update': (d) => d.update(nothing).set({ id: 1 }),
  'SQL appended to inlined parameters': (d) => ({
    toSQL: () => {
      const query = d.select().from(t.users).where(eq(t.users.name, 'a'));
      return d.dialect.sqlToQuery(
        query
          .getSQL()
          .inlineParams()
          .append(sql` limit ${3}`),
      );
    },
  }),
  ...(V1 && {
    'insert with a column list': (d: any) => d.insert(t.made, 'id').values([{ id: 1 }]),
  }),
  'insert select': (d) =>
    d.insert(t.users).select(d.select({ id: t.users.id, name: t.users.name }).from(t.users)),
  update: (d) =>
    d
      .update(t.users)
      .set({ name: 'x' })
      .from(t.orders)
      .where(eq(t.orders.userId, t.users.id))
      .returning({ id: t.users.id }),
  delete: (d) => d.delete(t.users).where(eq(t.users.id, 1)).returning(),
  'a type that writes SQL': (d) => d.insert(places).values({ at: [1, 2] }),
  'a type that writes SQL, in a filter': (d) =>
    d
      .select()
      .from(places)
      .where(eq(places.at, [1, 2])),
  placeholders: (d) =>
    d
      .select()
      .from(t.users)
      .where(eq(t.users.name, sql.placeholder('n')))
      .limit(sql.placeholder('l')),
  relational: (d) =>
    d.query.users.findMany({
      columns: { name: true },
      with: { orders: { limit: 2, orderBy: V1 ? { id: 'desc' } : (o: any) => desc(o.id) } },
      where: V1 ? { id: { gt: 1 } } : (u: any) => gt(u.id, 1),
      extras: V1
        ? { x: (u: any) => sql`${u.id} + 1` }
        : (u: any) => ({ x: sql`${u.id} + 1`.as('x') }),
    }),
};
for (const [name, query] of Object.entries(queries)) {
  it(`same SQL: ${name}`, () => {
    const wanted = query(pristine).toSQL();
    expect(query(guarded).toSQL()).toEqual(wanted);
  });
}

it('handles very long lists', () => {
  const long = sql.join(
    Array.from({ length: 100_000 }, (_, i) => sql.raw(String(i))),
    sql.raw(','),
  );
  const make = (d: any) =>
    d
      .select()
      .from(t.users)
      .where(sql`${t.users.id} in (${long})`)
      .toSQL().sql;
  expect(make(guarded).length).toBe(make(pristine).length);
});

it('nested counts do not take exponential time', () => {
  let query: any = guarded.select().from(t.users);
  for (let i = 0; i < 14; i++) {
    query = guarded
      .select()
      .from(t.users)
      .where(gt(guarded.$count(query), 0));
  }
  const start = process.cpuUsage();
  query.toSQL();
  expect(process.cpuUsage(start).user / 1000).toBeLessThan(1000);
});
