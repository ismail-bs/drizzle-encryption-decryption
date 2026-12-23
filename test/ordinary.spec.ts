/** Queries that applications write every day: same result as on ordinary columns. */
import { describe } from 'vitest';
import { excluded } from '../src/index';
import {
  A,
  B,
  C,
  DRIVER,
  ids,
  names,
  orm,
  pg,
  same,
  TRANSACTIONS,
  useTwins,
  V1,
} from './support/twin';

const { and, asc, avg, count, countDistinct, desc, eq, exists, getTableColumns, gt, ilike } = orm;
const { inArray, isNotNull, isNull, lt, max, ne, not, notExists, notInArray, or, sql, sum } = orm;
const { alias, QueryBuilder, unionAll } = pg;
useTwins();

describe('sign up, sign in, profile', () => {
  same('find by email', (d, t) => d.select().from(t.users).where(eq(t.users.email, A)).limit(1));
  same('find by email and role', (d, t) =>
    d
      .select({ id: t.users.id, e: t.users.email })
      .from(t.users)
      .where(and(eq(t.users.email, A), isNull(t.users.deletedAt))),
  );
  same('email or phone', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(or(eq(t.users.email, B), eq(t.users.phone, '111-SECRET')))
      .orderBy(t.users.id),
  );
  same('number column', (d, t) => d.select().from(t.users).where(eq(t.users.age, 42)));
  same('is the email taken', (d, t) => d.$count(t.users, eq(t.users.email, A)));
  same('is it taken by somebody else', (d, t) =>
    d
      .select({ n: count() })
      .from(t.users)
      .where(and(eq(t.users.email, A), ne(t.users.id, 1))),
  );
  same('insert returning', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Eve', email: 'eve-SECRET', meta: { a: [1] } })
      .returning(),
  );
  same('insert with undefined and null', (d, t) =>
    d
      .insert(t.users)
      .values([{ name: 'F', email: undefined }, { name: 'G', email: null }, { name: 'H' }])
      .returning(),
  );
  same('a duplicate email is rejected', async (d, t) => {
    try {
      await d.insert(t.users).values({ name: 'Dup', email: A });
      return 'inserted';
    } catch (error: any) {
      return /unique|duplicate/.test(`${error.message}${error.cause?.message}`);
    }
  });
  same('do nothing on conflict', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Dup', email: A })
      .onConflictDoNothing({ target: t.users.email })
      .returning(),
  );
  same('do nothing without target', (d, t) =>
    d.insert(t.users).values({ name: 'Ada' }).onConflictDoNothing().returning(),
  );
  same('upsert by email', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada2', email: A, logins: 1 })
      .onConflictDoUpdate({
        target: t.users.email,
        set: { name: 'Ada2', phone: '9-SECRET', logins: sql`${t.users.logins} + 1` },
      })
      .returning(),
  );
  same('upsert by a list with the email', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada2', email: A })
      .onConflictDoUpdate({ target: [t.users.email], set: { name: 'Z' } })
      .returning(),
  );
  same('bulk upsert with excluded()', async (d, t) => {
    await d
      .insert(t.users)
      .values([
        { name: 'x', email: A, phone: '3-SECRET' },
        { name: 'Gus', email: 'gus-SECRET', phone: '4-SECRET' },
      ])
      .onConflictDoUpdate({
        target: t.users.email,
        set: { name: excluded(t.users.name), phone: excluded(t.users.phone) },
      });
    return d.select().from(t.users).orderBy(t.users.id);
  });
  same('bulk upsert with sql`excluded.column`', async (d, t) => {
    await d
      .insert(t.users)
      .values([{ name: 'Ada', email: 'new-SECRET' }])
      .onConflictDoUpdate({
        target: t.users.name,
        set: { email: sql`excluded.email`, phone: sql.raw('excluded."phone"') },
      });
    return d.select().from(t.users).orderBy(t.users.id);
  });
  same('upsert with setWhere', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', email: 'q' })
      .onConflictDoUpdate({
        target: t.users.name,
        set: { email: 'w-SECRET' },
        setWhere: and(eq(t.users.email, A), ne(t.users.phone, 'nope')),
      })
      .returning(),
  );
  same('upsert only what changed', (d, t) =>
    d
      .insert(t.users)
      .values([
        { name: 'Ada', email: A, role: 'r1' },
        { name: 'Bob', email: 'b2-SECRET', role: 'r2' },
      ])
      .onConflictDoUpdate({
        target: t.users.name,
        set: { email: excluded(t.users.email), role: excluded(t.users.role) },
        setWhere: ne(t.users.email, excluded(t.users.email)),
      })
      .returning(),
  );
  same('update returning', (d, t) =>
    d
      .update(t.users)
      .set({ name: 'Bobby', phone: '5-SECRET', meta: { city: 'x-SECRET' } })
      .where(eq(t.users.id, 2))
      .returning(),
  );
  same('change the email, find by the new one', async (d, t) => {
    await d.update(t.users).set({ email: 'b2-SECRET' }).where(eq(t.users.email, B));
    return [
      await d.select().from(t.users).where(eq(t.users.email, 'b2-SECRET')),
      await d.select().from(t.users).where(eq(t.users.email, B)),
    ];
  });
  same('set to null', (d, t) =>
    d.update(t.users).set({ phone: null }).where(eq(t.users.id, 2)).returning(),
  );
  same('update only if changed', (d, t) =>
    d
      .update(t.users)
      .set({ email: C })
      .where(and(eq(t.users.id, 3), ne(t.users.email, C)))
      .returning({ id: t.users.id }),
  );
  same('delete by email', async (d, t) => [
    await d.delete(t.users).where(eq(t.users.email, A)).returning(),
    await d.select().from(t.users).orderBy(t.users.id),
  ]);
  same('write a row that was read', async (d, t) => {
    const [row] = await d.select().from(t.orders).where(eq(t.orders.id, 1));
    delete row.id;
    return d.insert(t.orders).values(row).returning();
  });
});

describe('search', () => {
  const find = (d: any, t: any, where: any) =>
    d.select({ id: t.users.id }).from(t.users).where(where).orderBy(t.users.id);
  same('ne leaves out null', (d, t) => find(d, t, ne(t.users.email, A)));
  same('inArray', (d, t) => find(d, t, inArray(t.users.email, [A, C, 'none'])));
  same('notInArray', (d, t) => find(d, t, notInArray(t.users.email, [A])));
  same('empty lists', async (d, t) => [
    await find(d, t, inArray(t.users.email, [])),
    await find(d, t, notInArray(t.users.email, [])),
  ]);
  same('isNull, isNotNull', async (d, t) => [
    await find(d, t, isNull(t.users.email)),
    await find(d, t, isNotNull(t.users.ssn)),
    await find(d, t, sql`${t.users.meta} IS NOT NULL`),
  ]);
  same('nested and, or, not', (d, t) =>
    find(
      d,
      t,
      or(and(eq(t.users.email, A), eq(t.users.name, 'Ada')), not(isNotNull(t.users.email))),
    ),
  );
  same('not(eq), not(inArray)', async (d, t) => [
    await find(d, t, not(eq(t.users.email, A))),
    await find(d, t, not(inArray(t.users.email, [A, B]))),
  ]);
  same('eq null', (d, t) => find(d, t, eq(t.users.email, null as any)));
  same('sql template with = and value', (d, t) => find(d, t, sql`${t.users.email} = ${A}`));
  same('sql template inside or', (d, t) =>
    find(d, t, sql`(${t.users.email} = ${A} or ${t.users.name} = ${'Bob'})`),
  );
  same('same column of two aliases', (d, t) => {
    const u2: any = alias(t.users, 'u2');
    return d
      .select({ a: t.users.id, b: u2.id })
      .from(t.users)
      .innerJoin(u2, and(eq(t.users.phone, u2.phone), lt(t.users.id, u2.id)));
  });
  same('in a subquery of the same column', (d, t) => {
    const list = d
      .select({ e: t.users.email })
      .from(t.users)
      .where(inArray(t.users.name, ['Ada', 'Bob']));
    return find(d, t, inArray(t.users.email, list));
  });
  same('not in a subquery of the same column', (d, t) => {
    const list = d.select({ e: t.users.phone }).from(t.users).where(eq(t.users.name, 'Bob'));
    return find(d, t, notInArray(t.users.phone, list));
  });
  same('alias', (d, t) => {
    const u: any = alias(t.users, 'u');
    return d.select().from(u).where(eq(u.email, B));
  });
  same('case when, bool_or, count filter, order by a match', async (d, t) => [
    await d
      .select({ x: sql`case when ${eq(t.users.email, A)} then 'y' else 'n' end` })
      .from(t.users)
      .orderBy(t.users.id),
    await d.select({ x: sql`bool_or(${eq(t.users.email, A)})` }).from(t.users),
    await d
      .select({ x: sql`count(*) filter (where ${inArray(t.users.email, [A])})`.mapWith(Number) })
      .from(t.users),
    await d
      .select({ id: t.users.id })
      .from(t.users)
      .where(isNotNull(t.users.email))
      .orderBy(desc(eq(t.users.email, B)), t.users.id),
  ]);
  same('one where object used twice', async (d, t) => {
    const where = eq(t.users.email, A);
    return [await find(d, t, where), await find(d, t, where)];
  });
});

describe('lists, joins, reports', () => {
  same('page of users', (d, t) =>
    d
      .select()
      .from(t.users)
      .where(isNull(t.users.deletedAt))
      .orderBy(desc(t.users.createdAt), asc(t.users.id))
      .limit(2)
      .offset(1),
  );
  same('total as a window', (d, t) =>
    d
      .select({ e: t.users.email, total: sql`count(*) over()`.mapWith(Number) })
      .from(t.users)
      .orderBy(t.users.id)
      .limit(2),
  );
  same('ilike on another column', (d, t) =>
    d
      .select({ e: t.users.email })
      .from(t.users)
      .where(or(ilike(t.users.name, '%a%'), eq(t.users.email, B)))
      .orderBy(t.users.id),
  );
  same('count per user', (d, t) =>
    d
      .select({ id: t.users.id, e: t.users.email, n: count(t.orders.id), s: sum(t.orders.total) })
      .from(t.users)
      .leftJoin(t.orders, eq(t.orders.userId, t.users.id))
      .groupBy(t.users.id)
      .orderBy(t.users.id),
  );
  same('$count as a field', (d, t) =>
    d
      .select({
        ...getTableColumns(t.users),
        n: d.$count(t.orders, eq(t.orders.userId, t.users.id)),
      })
      .from(t.users)
      .orderBy(t.users.id),
  );
  same('two joins', (d, t) =>
    d
      .select()
      .from(t.orders)
      .innerJoin(t.users, eq(t.orders.userId, t.users.id))
      .leftJoin(t.orgs, eq(t.orgs.id, t.users.orgId))
      .orderBy(t.orders.id),
  );
  same('join with a search', (d, t) =>
    d
      .select({ id: t.orders.id, p: t.orders.shipPhone })
      .from(t.orders)
      .innerJoin(t.users, and(eq(t.orders.userId, t.users.id), eq(t.users.email, A)))
      .orderBy(t.orders.id),
  );
  same('right join, nested fields', (d, t) =>
    d
      .select({ e: t.users.email, p: { s: t.orders.shipPhone } })
      .from(t.orders)
      .rightJoin(t.users, eq(t.orders.userId, t.users.id))
      .orderBy(t.users.id, t.orders.id),
  );
  same('exists, notExists, in', async (d, t) => {
    const own = d
      .select({ x: sql`1` })
      .from(t.orders)
      .where(and(eq(t.orders.userId, t.users.id), eq(t.orders.shipPhone, '222-SECRET')));
    const users = d.select({ id: t.users.id }).from(t.users);
    return [
      ids(await users.where(exists(own))),
      ids(await d.select({ id: t.users.id }).from(t.users).where(notExists(own))),
      ids(
        await d
          .select({ id: t.orders.id })
          .from(t.orders)
          .where(
            inArray(
              t.orders.userId,
              new QueryBuilder()
                .select({ id: t.users.id })
                .from(t.users)
                .where(eq(t.users.email, A)),
            ),
          ),
      ),
    ];
  });
  same('group and having on other columns', (d, t) =>
    d
      .select({ s: t.orders.status, a: avg(t.orders.total).mapWith(Number), n: count() })
      .from(t.orders)
      .groupBy(t.orders.status)
      .having(gt(count(), 0))
      .orderBy(t.orders.status),
  );
  same('count and count distinct of an encrypted column', async (d, t) => [
    await d.select({ n: count(t.users.ssn), u: countDistinct(t.users.phone) }).from(t.users),
    await d.select({ n: sql`count(${t.users.phone})::int` }).from(t.users),
    await d.select({ n: sql`count(distinct ${t.users.phone})::int` }).from(t.users),
    await d.select({ n: sql`${count(t.users.phone)} + 1` }).from(t.users),
  ]);
  same('duplicates report: group by the encrypted column', async (d, t) =>
    (
      await d
        .select({ n: count(), ids: sql`array_agg(${t.users.id} order by ${t.users.id})` })
        .from(t.users)
        .where(isNotNull(t.users.phone))
        .groupBy(t.users.phone)
        .having(gt(count(), 1))
    ).map((row: any) => JSON.stringify(row)),
  );
  same('raw SQL over plain columns of the table', async (d, t) => [
    await d.select({ n: sql`count(*)::int` }).from(t.users),
    await d
      .select({
        e: t.users.email,
        k: sql`case when ${t.users.logins} > 0 then 'active' else 'new' end`,
        up: sql`upper(${t.users.name})`,
      })
      .from(t.users)
      .orderBy(t.users.id),
    await d
      .select({ m: sql`date_trunc('month', ${t.users.createdAt})::text`.as('m'), n: count() })
      .from(t.users)
      .groupBy(sql`1`)
      .orderBy(sql`1`),
  ]);
  same('correlated count in raw SQL over plain tables', (d, t) =>
    d
      .select({
        n: sql`(select count(*)::int from ${t.items} where ${t.items.orderId} = ${t.orders.id})`,
      })
      .from(t.orders)
      .orderBy(t.orders.id),
  );
  same('json_agg of a plain join', (d, t) =>
    d
      .select({
        id: t.orders.id,
        i: sql`coalesce(json_agg(json_build_object('sku', ${t.items.sku}) order by ${t.items.id}) filter (where ${t.items.id} is not null), '[]')`,
      })
      .from(t.orders)
      .leftJoin(t.items, eq(t.items.orderId, t.orders.id))
      .groupBy(t.orders.id)
      .orderBy(t.orders.id),
  );
  same('distinct and distinct on other columns', async (d, t) => [
    await d.selectDistinct({ r: t.users.role }).from(t.users).orderBy(t.users.role),
    await d
      .selectDistinctOn([t.orders.userId])
      .from(t.orders)
      .orderBy(t.orders.userId, desc(t.orders.id)),
  ]);
  same('for update of a table', (d, t) => {
    const u: any = alias(t.users, 'u'); // PostgreSQL wants a name without schema here
    return d
      .select({ e: u.email })
      .from(u)
      .orderBy(u.id)
      .for('update', { of: u, skipLocked: true });
  });
  same('unionAll of the same column, padded with null', async (d, t) => [
    (
      await unionAll(
        d.select({ e: t.users.email }).from(t.users),
        d.select({ e: t.users.email }).from(t.users).where(eq(t.users.email, A)),
      )
    )
      .map((row: any) => row.e)
      .sort(),
    (
      await unionAll(
        d.select({ id: t.users.id, e: t.users.email }).from(t.users),
        d.select({ id: t.contacts.id, e: sql`null`.as('e') }).from(t.contacts),
      )
    )
      .map((row: any) => `${row.id}${row.e}`)
      .sort(),
  ]);
  same('update from a join', async (d, t) =>
    (
      await d
        .update(t.orders)
        .set({ status: 'vip' })
        .from(t.users)
        .where(and(eq(t.users.id, t.orders.userId), eq(t.users.email, A)))
        .returning({ id: t.orders.id, e: t.users.email })
    ).sort((a: any, b: any) => a.id - b.id),
  );
  same('delete with a subquery', (d, t) =>
    d
      .delete(t.items)
      .where(
        inArray(
          t.items.orderId,
          d.select({ id: t.orders.id }).from(t.orders).where(eq(t.orders.shipPhone, '111-SECRET')),
        ),
      )
      .returning({ sku: t.items.sku }),
  );
  same('insert ... select between plain tables', (d, t) =>
    d
      .insert(t.contacts)
      .select(
        d
          .select({
            id: sql`${t.users.id} + 100`.as('id'),
            email: t.users.name,
            meta: sql`null`.as('meta'),
            userId: t.users.id,
          })
          .from(t.users)
          .where(eq(t.users.email, A)),
      )
      .returning(),
  );
  same('a function as the source, a join of raw SQL', async (d, t) => [
    await d.select({ n: sql`n` }).from(sql`generate_series(1, 3) as n`),
    await d
      .select({ e: t.users.email })
      .from(t.users)
      .innerJoin(sql`generate_series(1, 2) as n`, sql`n = ${t.users.id}`)
      .orderBy(t.users.id),
  ]);
  same('set to sql`null`, insert sql`default` in a plain column', async (d, t) => [
    await d
      .update(t.users)
      .set({ phone: sql`null` })
      .where(eq(t.users.id, 1))
      .returning(),
    await d
      .insert(t.users)
      .values({ role: sql`default`, email: sql`null` })
      .returning(),
  ]);
  same('analyze', async (d, t) => {
    await d.execute(sql`analyze ${t.users}`);
    return 1;
  });
});

describe('subqueries and CTEs', () => {
  same('search on a subquery field', (d, t) => {
    const s = d.select().from(t.users).where(isNull(t.users.deletedAt)).as('s');
    return d
      .select({ e: s.email, o: t.orders.id })
      .from(s)
      .innerJoin(t.orders, eq(t.orders.userId, s.id))
      .where(eq(s.email, A))
      .orderBy(t.orders.id);
  });
  same('search on a CTE field, chained', (d, t) => {
    const a = d.$with('a').as(d.select({ id: t.users.id, e: t.users.email }).from(t.users));
    const b = d.$with('b').as(d.select({ id: a.id, e: a.e }).from(a).where(eq(a.e, A)));
    return d.with(a, b).select().from(b);
  });
  same('expression fields of a subquery', (d, t) => {
    const s = d
      .select({
        id: t.users.id,
        up: sql`upper(${t.users.name})`.as('up'),
        has: isNotNull(t.users.email).as('has'),
        isAda: eq(t.users.email, A).as('is_ada'),
        e: t.users.email,
      })
      .from(t.users)
      .as('s');
    return d.select().from(s).where(ne(s.up, 'BOB')).orderBy(s.up);
  });
  same('top customers', (d, t) => {
    const w = d.$with('top').as(
      d
        .select({ userId: t.orders.userId, total: sum(t.orders.total).as('total') })
        .from(t.orders)
        .groupBy(t.orders.userId),
    );
    return d
      .with(w)
      .select({ e: t.users.email, total: w.total })
      .from(w)
      .innerJoin(t.users, eq(t.users.id, w.userId))
      .orderBy(desc(sql`${w.total}::numeric`));
  });
  same('latest order per user', (d, t) => {
    const s = d
      .select({ userId: t.orders.userId, last: max(t.orders.id).as('last') })
      .from(t.orders)
      .groupBy(t.orders.userId)
      .as('s');
    return d
      .select({ u: t.users, last: s.last })
      .from(t.users)
      .leftJoin(s, eq(s.userId, t.users.id))
      .orderBy(t.users.id);
  });
  same('lateral join', (d, t) => {
    const l = d
      .select({ id: t.orders.id, p: t.orders.shipPhone })
      .from(t.orders)
      .where(eq(t.orders.userId, t.users.id))
      .orderBy(desc(t.orders.id))
      .limit(1)
      .as('l');
    return d
      .select({ e: t.users.email, l: l.id, p: l.p })
      .from(t.users)
      .leftJoinLateral(l, sql`true`)
      .orderBy(t.users.id);
  });
  same('count of a subquery and of a CTE', async (d, t) => {
    const s = d.select().from(t.users).where(isNull(t.users.deletedAt)).as('s');
    const w = d.$with('w').as(d.select().from(t.users));
    return [
      await d.select({ n: count() }).from(s),
      await d.with(w).select({ n: count() }).from(w),
      await d.$count(d.select().from(t.users).where(eq(t.users.phone, '111-SECRET')).as('q')),
    ];
  });
  same('whole table as a field of a subquery', (d, t) => {
    const s = d.select({ u: t.users }).from(t.users).as('s');
    return d.select({ id: s.u.id, e: s.u.email }).from(s).orderBy(s.u.id);
  });
  same('insert in a CTE', (d, t) => {
    const w = d
      .$with('w')
      .as(d.insert(t.users).values({ name: 'Cte', email: 'c-SECRET' }).returning());
    return d.with(w).select().from(w);
  });
  same('delete with a CTE', (d, t) => {
    const w = d
      .$with('w')
      .as(d.select({ p: t.users.phone }).from(t.users).where(eq(t.users.id, 1)));
    return d
      .with(w)
      .delete(t.users)
      .where(inArray(t.users.phone, d.select({ p: w.p }).from(w)))
      .returning({ id: t.users.id });
  });
  same('unionAll as a subquery, then search', (d, t) => {
    const q = () => d.select({ id: t.users.id, p: t.users.phone }).from(t.users);
    const s: any = unionAll(q(), q()).as('s');
    return d.select({ id: s.id }).from(s).where(eq(s.p, '111-SECRET')).orderBy(s.id);
  });
  same('scalar count field', (d, t) => {
    const c = d
      .select({ c: count().as('c') })
      .from(t.orders)
      .where(eq(t.orders.userId, t.users.id))
      .as('c');
    return d.select({ id: t.users.id, c }).from(t.users).orderBy(t.users.id);
  });
  if (V1) {
    same('1.0: column.as()', async (d, t) => {
      const s = d
        .select({ id: t.users.id, mail: t.users.email.as('mail') })
        .from(t.users)
        .as('s');
      return [
        await d
          .select({ x: t.users.email.as('x') })
          .from(t.users)
          .orderBy(t.users.id),
        await d.select().from(s).where(eq(s.mail, A)),
      ];
    });
    same('1.0: comment', (d, t) =>
      d.select().from(t.users).where(eq(t.users.email, A)).comment({ who: 'x' }),
    );
    same('1.0: insert with a column list', (d, t) =>
      d.insert(t.users, 'name', 'email').values({ name: 'L', email: 'l-SECRET' }).returning(),
    );
  }
});

describe('prepared statements, transactions, views', () => {
  same('prepared search', async (d, t) => {
    const q = d
      .select()
      .from(t.users)
      .where(eq(t.users.email, sql.placeholder('e')))
      .prepare('s1');
    return [await q.execute({ e: A }), await q.execute({ e: B }), await q.execute({ e: 'none' })];
  });
  same('prepared inArray with values and placeholders', async (d, t) => {
    const list: any[] = [sql.placeholder('a'), B];
    const q = d.select().from(t.users).where(inArray(t.users.email, list)).prepare('s2');
    return ids(await q.execute({ a: A }));
  });
  same('prepared insert and update, also null', async (d, t) => {
    const add = d
      .insert(t.users)
      .values({ name: sql.placeholder('n'), email: sql.placeholder('e') })
      .returning()
      .prepare('s3');
    const set = d
      .update(t.users)
      .set({ phone: sql.placeholder('p') })
      .where(eq(t.users.email, sql.placeholder('e')))
      .returning({ p: t.users.phone })
      .prepare('s4');
    return [
      await add.execute({ n: 'p1', e: 'p1-SECRET' }),
      await add.execute({ n: 'p2', e: null }),
      await set.execute({ p: 'n-SECRET', e: A }),
      await set.execute({ p: null, e: A }),
    ];
  });
  if (TRANSACTIONS) {
    same('transaction, savepoint, rollback', async (d, t) => {
      await d.transaction(async (tx: any) => {
        await tx.update(t.users).set({ email: 'tx-SECRET' }).where(eq(t.users.email, A));
        await tx
          .transaction(async (inner: any) => {
            await inner.update(t.users).set({ email: 'x' }).where(eq(t.users.email, 'tx-SECRET'));
            inner.rollback();
          })
          .catch(() => {});
      });
      return names(await d.select().from(t.users).where(eq(t.users.email, 'tx-SECRET')));
    });
  }
  if (DRIVER === 'neon-http') {
    same('batch', async (d, t) =>
      d
        .batch([
          d.update(t.users).set({ email: 'b-SECRET' }).where(eq(t.users.email, A)),
          d.select().from(t.users).where(eq(t.users.email, 'b-SECRET')),
          d.query.users.findMany({
            columns: { email: true },
            orderBy: V1 ? { id: 'asc' } : t.users.id,
          }),
          d
            .insert(t.users)
            .values({ name: 'b', phone: 'c-SECRET' })
            .returning({ p: t.users.phone }),
        ])
        .then((all: any[]) => all.slice(1)),
    );
  }
  same('the newest row of each value', (d, t) =>
    d
      .select()
      .from(t.users)
      .where(
        orm.inArray(
          t.users.id,
          d
            .select({ id: orm.max(t.users.id) })
            .from(t.users)
            .groupBy(t.users.phone),
        ),
      )
      .orderBy(t.users.id),
  );
  same('view made with the query builder', async (d, t, side) => {
    const view: any = pg
      .pgSchema(side.schema)
      .view('v')
      .as((q) =>
        q
          .select({ id: t.users.id, mail: t.users.email })
          .from(t.users)
          .where(isNotNull(t.users.phone)),
      );
    await side.raw(
      `create or replace view ${side.schema}.v as select id, email from ${side.schema}.users where phone is not null; select 1`,
    );
    return [
      await d.select().from(view).orderBy(view.id),
      await d.select({ id: view.id }).from(view).where(eq(view.mail, A)),
    ];
  });
});

describe('relational queries', () => {
  if (V1) {
    same('v2: find by email', (d) => d.query.users.findFirst({ where: { email: A } }));
    same('v2: operators', async (d) => [
      ids(await d.query.users.findMany({ where: { email: { in: [A, B] } } })),
      ids(await d.query.users.findMany({ where: { email: { ne: A } } })),
      ids(await d.query.users.findMany({ where: { NOT: { email: A } } })),
      ids(
        await d.query.users.findMany({ where: { OR: [{ email: A }, { ssn: { isNull: true } }] } }),
      ),
      ids(await d.query.users.findMany({ where: { RAW: (u: any) => eq(u.email, B) } })),
    ]);
    same('v2: nested with filter, order, limit', (d) =>
      d.query.users.findMany({
        columns: { id: true, email: true },
        with: {
          org: true,
          orders: { where: { shipPhone: '222-SECRET' }, orderBy: { id: 'desc' }, limit: 1 },
        },
        orderBy: { id: 'asc' },
      }),
    );
    same('v2: filter through a relation', async (d) => [
      ids(await d.query.users.findMany({ where: { orders: { shipPhone: '222-SECRET' } } })),
      ids(await d.query.orders.findMany({ where: { user: { email: A } } })),
    ]);
    same('v2: three levels, extras', (d) =>
      d.query.orders.findMany({
        with: { user: { with: { orders: { orderBy: { id: 'asc' } } } }, items: true },
        extras: { half: (o: any) => sql`${o.total} / 2` },
        orderBy: { id: 'asc' },
      }),
    );
    same('v2: prepared', async (d) => {
      const q = d.query.users.findFirst({ where: { email: sql.placeholder('e') } }).prepare('r1');
      return [await q.execute({ e: A }), await q.execute({ e: 'none' })];
    });
    same('v2: extras with a count', (d, t) =>
      d.query.users.findMany({
        columns: { id: true },
        extras: { n: (u: any) => d.$count(t.orders, eq(t.orders.userId, u.id)) },
        orderBy: { id: 'asc' },
      }),
    );
  } else {
    same('v1: find by email', async (d, t) => [
      await d.query.users.findFirst({ where: eq(t.users.email, A) }),
      await d.query.users.findFirst({ where: (u: any, op: any) => op.eq(u.email, B) }),
    ]);
    same('v1: nested with filter, order, limit', (d) =>
      d.query.users.findMany({
        columns: { id: true, email: true },
        with: {
          org: true,
          orders: {
            where: (o: any, op: any) => op.eq(o.shipPhone, '222-SECRET'),
            orderBy: (o: any, op: any) => op.desc(o.id),
            limit: 1,
          },
        },
        orderBy: (u: any) => u.id,
      }),
    );
    same('v1: three levels, extras', (d, t) =>
      d.query.orders.findMany({
        with: {
          user: { with: { orders: { orderBy: (o: any) => o.id } } },
          items: { orderBy: (i: any) => i.id },
        },
        extras: { half: sql`${t.orders.total} / 2`.as('half') },
        orderBy: (o: any) => o.id,
      }),
    );
    same('v1: prepared', async (d, t) => {
      const q = d.query.users
        .findFirst({ where: eq(t.users.email, sql.placeholder('e')) })
        .prepare('r1');
      return [await q.execute({ e: A }), await q.execute({ e: 'none' })];
    });
    same('v1: exists in a callback', async (d, t) =>
      ids(
        await d.query.contacts.findMany({
          where: (c: any) =>
            exists(
              d
                .select()
                .from(t.users)
                .where(and(eq(t.users.id, c.userId), eq(t.users.email, A))),
            ),
        }),
      ),
    );
  }
  same('a relational query over plain tables as a value', async (d, t) => {
    const q = d.query.items.findFirst({ columns: { id: true } });
    return ids(await d.select({ id: t.items.id }).from(t.items).where(exists(q)));
  });
});
