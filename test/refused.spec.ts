/**
 * Queries that cannot work on encrypted data, and the ways three independent
 * reviews found around earlier versions of the guard. Every one must stop
 * with this package's error and send nothing.
 */
import { describe, expect, it } from 'vitest';
import { excluded, UnsupportedQueryError } from '../src/index';
import {
  A,
  B,
  DRIVER,
  TRANSACTIONS,
  E,
  enc,
  fails,
  orm,
  pg,
  refused,
  rootError,
  same,
  useTwins,
  V1,
} from './support/twin';

const { and, arrayContains, asc, between, count, desc, eq, exists, gt, gte, ilike } = orm;
const { inArray, like, lt, lte, max, min, ne, not, notInArray, or, sql } = orm;
const { alias, except, intersect, QueryBuilder, union, unionAll } = pg;
useTwins();

describe('filters', () => {
  const filters: Record<string, (t: any, d: any) => any> = {
    like: (t) => like(t.users.email, 'ada-SECRET%'),
    ilike: (t) => ilike(t.users.email, 'ADA%'),
    gt: (t) => gt(t.users.age, 1),
    gte: (t) => gte(t.users.age, 1),
    lt: (t) => lt(t.users.age, 1),
    lte: (t) => lte(t.users.age, 1),
    between: (t) => between(t.users.age, 1, 9),
    'eq, not searchable': (t) => eq(t.users.ssn, 's-SECRET'),
    'inArray, not searchable': (t) => inArray(t.users.ssn, ['s-SECRET']),
    'eq json': (t) => eq(t.users.meta, { k: 'SECRET' }),
    'eq to another encrypted column': (t) => eq(t.users.email, t.users.phone),
    'eq to a plain column': (t) => eq(t.users.email, t.users.name),
    'plain column eq encrypted': (t) => eq(t.users.name, t.users.email),
    'plain column gt encrypted': (t) => gt(t.users.name, t.users.email),
    'value of another type': (t) => eq(t.users.email, 42),
    'undefined value': (t) => eq(t.users.email, undefined),
    'eq to sql': (t) => eq(t.users.email, sql`lower(${A})`),
    'value for another encrypted column': (t) =>
      eq(t.users.email, sql.param(A, t.users.phone) as any),
    'param that holds SQL': (t) => sql`${sql.param(sql`${t.users.email}` as any)} is null`,
    'match after an operator': (t) => sql`${'x'} || ${eq(t.users.email, A)} = ${'y'}`,
    'cast of a match': (t) => sql`${eq(t.users.email, A)}::text = ${'true'}`,
    'inArray of sql': (t) => inArray(t.users.email, [sql`${A}`]),
    'inArray of one placeholder': (t) => inArray(t.users.email, sql.placeholder('e')),
    'lower()': (t) => sql`lower(${t.users.email}) = ${A}`,
    cast: (t) => sql`${t.users.email}::text like ${'%SECRET%'}`,
    'text before =': (t) => sql`'x' || ${t.users.email} = ${A}`,
    'text after the value': (t) => sql`${t.users.email} = ${A} || 'x'`,
    'match || text': (t) => sql`${eq(t.users.email, A)} || ${'x'} = ${'y'}`,
    'param with the column as encoder': (t) =>
      sql`${t.users.name} = ${sql.param(A, t.users.email)}`,
    arrayContains: (t) => arrayContains(t.users.email, [A]),
    'nested in and, or, not': (t) => and(eq(t.users.id, 1), or(not(like(t.users.email, 'a%')))),
    'plain in subquery of encrypted': (t, d) =>
      inArray(t.users.name, d.select({ e: t.users.email }).from(t.users)),
    'encrypted in subquery of plain': (t, d) =>
      inArray(t.users.email, d.select({ e: t.users.name }).from(t.users)),
    'encrypted in subquery of another column': (t, d) =>
      notInArray(t.users.email, d.select({ e: t.orders.shipPhone }).from(t.orders)),
    'encrypted in raw subquery': (t) =>
      sql`${t.users.email} in (select ${t.users.email} from ${t.users})`,
    'eq to a scalar subquery': (t, d) =>
      eq(t.users.email, d.select({ e: t.users.email }).from(t.users).limit(1)),
    'exists with a wrong filter': (t, d) =>
      exists(d.select().from(t.orders).where(like(t.orders.shipPhone, '1%'))),
    'operator changed afterwards': (t) => {
      const where: any = eq(t.users.email, A);
      where.queryChunks[1] = new orm.StringChunk(' > ');
      return where;
    },
  };
  for (const [name, make] of Object.entries(filters)) {
    refused(`select where ${name}`, (d, t) => d.select().from(t.users).where(make(t, d)));
    refused(`update where ${name}`, (d, t) =>
      d.update(t.users).set({ role: 'x' }).where(make(t, d)),
    );
    refused(`delete where ${name}`, (d, t) => d.delete(t.users).where(make(t, d)));
  }
});

describe('places', () => {
  const E1 = (d: any, t: any) => d.select({ e: t.users.email }).from(t.users);
  const bad = (t: any) => like(t.users.email, 'ada-SECRET%');
  refused('join on two encrypted columns', (d, t) =>
    d.select().from(t.users).innerJoin(t.orders, eq(t.users.phone, t.orders.shipPhone)),
  );
  refused('join on', (d, t) => d.select().from(t.orders).leftJoin(t.users, bad(t)));
  refused('having', (d, t) =>
    d.select({ n: count() }).from(t.users).groupBy(t.users.id).having(bad(t)),
  );
  refused('order by', (d, t) => d.select().from(t.users).orderBy(t.users.email));
  refused('order by desc', (d, t) => d.select().from(t.users).orderBy(desc(t.users.age)));
  refused('order by callback', (d, t) => E1(d, t).orderBy((f: any) => asc(f.e)));
  fails('order by position', (d, t) => E1(d, t).orderBy(sql`1`));
  fails('order by positions, hidden', (d, t) =>
    E1(d, t).orderBy(desc(sql`(${sql`1`}), 1`), sql`1`),
  );
  refused('group by an expression', (d, t) =>
    d
      .select({ n: count() })
      .from(t.users)
      .groupBy(sql`lower(${t.users.email})`),
  );
  refused('distinct', (d, t) => d.selectDistinct({ e: t.users.email }).from(t.users));
  refused('distinct over a table field', (d, t) => d.selectDistinct({ t: t.users }).from(t.users));
  refused('distinct on, not searchable', (d, t) => d.selectDistinctOn([t.users.ssn]).from(t.users));
  refused('max', (d, t) => d.select({ x: max(t.users.age) }).from(t.users));
  refused('min in having', (d, t) =>
    d
      .select({ n: count() })
      .from(t.users)
      .having(gt(min(t.users.email), 'a')),
  );
  refused('coalesce', (d, t) =>
    d.select({ x: sql`coalesce(${t.users.phone}, 'none')` }).from(t.users),
  );
  refused('sql`${column}`', (d, t) => d.select({ x: sql`${t.users.email}` }).from(t.users));
  refused('sql`${column}` with mapWith', (d, t) =>
    d.select({ x: sql`${t.users.email}`.mapWith(t.users.email) }).from(t.users),
  );
  refused('window over an encrypted column', (d, t) =>
    d.select({ x: sql`row_number() over (order by ${t.users.email})` }).from(t.users),
  );
  refused('table in raw SQL', (d, t) => d.execute(sql`select * from ${t.users}`));
  refused('table as json', (d, t) => d.select({ j: sql`row_to_json(${t.users})` }).from(t.users));
  refused('raw count with a cast of the table', (d, t) =>
    d.execute(sql`select count(*) from ${t.users} where ${t.users}::text like ${'%SECRET%'}`),
  );
  refused('$count filter', (d, t) => d.$count(t.users, bad(t)));
  refused('CTE as a row', (d, t) => {
    const w = d.$with('w').as(E1(d, t));
    return d
      .with(w)
      .select({ j: sql`to_json(${w})` })
      .from(w);
  });
  refused('filter in a CTE', (d, t) => {
    const w = d.$with('w').as(d.select().from(t.users).where(bad(t)));
    return d.with(w).select().from(w);
  });
  refused('filter on fields of a CTE and a subquery', (d, t) => {
    const w = d.$with('w').as(E1(d, t));
    const s = E1(d, t).as('s');
    return d.with(w).select().from(w).innerJoin(s, like(s.e, 'a%'));
  });
  refused('a renamed field of a nested subquery', (d, t) => {
    const s = d.select({ id: t.users.id, x: t.users.email }).from(t.users).as('s');
    const u = d.select({ id: s.id, z: s.x }).from(s).as('u');
    return d.select().from(u).where(gt(u.z, 'a'));
  });
  refused('CTE from a separate QueryBuilder', (d, t) => {
    const w = d
      .$with('w')
      .as(new QueryBuilder().selectDistinct({ e: t.users.email }).from(t.users));
    return d.with(w).select().from(w);
  });
  refused('scalar subquery as a field', (d, t) =>
    d.select({ x: sql`${E1(d, t).limit(1)}` }).from(t.contacts),
  );
  refused('scalar subquery with alias', (d, t) =>
    d.select({ x: E1(d, t).limit(1).as('x') }).from(t.contacts),
  );
  for (const [name, combine] of Object.entries({ union, intersect, except })) {
    refused(name, (d, t) => (combine as any)(E1(d, t), E1(d, t)));
  }
  refused('unionAll of different columns', (d, t) =>
    unionAll(E1(d, t), d.select({ e: t.orders.shipPhone }).from(t.orders)),
  );
  refused('unionAll plain with encrypted', (d, t) =>
    unionAll(d.select({ e: t.users.name }).from(t.users), E1(d, t)),
  );
  refused('unionAll with columns swapped', (d, t) =>
    unionAll(
      d.select({ a: t.users.phone, b: t.users.email }).from(t.users),
      d.select({ a: t.users.email, b: t.users.phone }).from(t.users),
    ),
  );
  refused('unionAll order by', (d, t) => unionAll(E1(d, t), E1(d, t)).orderBy(t.users.email));
  refused('for update of SQL', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .for('update', { of: sql`${t.users} -- ${A}` as any }),
  );
  refused('limit with a subquery on an encrypted column', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .limit(sql`(select count(*) from ${t.users} where ${t.users.email}::text like ${A})` as any),
  );
  refused('update from, comparing columns', (d, t) =>
    d
      .update(t.users)
      .set({ role: 'x' })
      .from(t.orders)
      .where(eq(t.users.email, t.orders.shipPhone)),
  );
  refused('SQL appended after the check', (d, t) => {
    const s = d.select({ id: t.users.id }).from(t.users).as('s');
    s._.sql.append(sql` where ${t.users.email}::text like ${A}`);
    return d.select().from(s);
  });
  refused('SQL appended to getSQL()', (d, t) =>
    d.execute(
      d
        .select({ id: t.users.id })
        .from(t.users)
        .getSQL()
        .append(sql` where ${t.users.email}::text like ${A}`),
    ),
  );
  refused('a value of an encoder that returns SQL', (d, t) => {
    const param = sql.param(1, { mapToDriverValue: () => sql`${t.users.email}` } as any);
    return d
      .select({ id: t.users.id })
      .from(t.users)
      .where(sql`${param}::text like ${'%'}`);
  });
  if (TRANSACTIONS) {
    refused('inside a transaction', (d, t) =>
      d.transaction((tx: any) => tx.select().from(t.users).where(bad(t))),
    );
  }
  if (DRIVER === 'neon-http') {
    refused('inside a batch', (d, t) =>
      d.batch([d.select().from(t.orgs), d.select().from(t.users).where(bad(t))]),
    );
  }
  refused('replica', (d, t) =>
    (pg as any).withReplicas(d, [d]).select().from(t.users).where(bad(t)),
  );
  it('refused: views that compute on an encrypted column', () => {
    const v = (make: (q: any) => any) => () => pg.pgView('v').as(make);
    const { users } = E.t;
    expect(v((q) => q.selectDistinct({ e: users.email }).from(users))).toThrow(
      UnsupportedQueryError,
    );
    expect(v((q) => q.select({ e: sql`upper(${users.email})`.as('e') }).from(users))).toThrow(
      UnsupportedQueryError,
    );
  });
  refused('view of raw SQL, filtered', (d) => {
    const view = pg.pgView('v', { email: enc.text('email') as any }).as(sql`select 1`);
    return d
      .select()
      .from(view)
      .where(like((view as any).email, 'a%'));
  });
});

describe('writes', () => {
  refused('encrypted = SQL', (d, t) => d.update(t.users).set({ email: sql`'plain-SECRET'` }));
  refused('encrypted = SQL with a value', (d, t) => d.insert(t.users).values({ email: sql`${A}` }));
  refused('encrypted = plain column', (d, t) =>
    d.update(t.users).set({ email: sql`${t.users.name}` }),
  );
  refused('encrypted = other encrypted column', (d, t) =>
    d.update(t.users).set({ email: t.users.phone }),
  );
  refused('plain = encrypted column', (d, t) => d.update(t.users).set({ name: t.users.email }));
  refused('plain = SQL with an encrypted column', (d, t) =>
    d.update(t.users).set({ name: sql`${t.users.email}` }),
  );
  refused('plain = encrypted field of a subquery', (d, t) => {
    const s = d.select({ id: t.users.id, e: t.users.email }).from(t.users).as('s');
    return d.update(t.contacts).set({ email: s.e }).from(s);
  });
  refused('plain = scalar subquery', (d, t) =>
    d
      .insert(t.contacts)
      .values({ email: sql`${d.select({ e: t.users.email }).from(t.users).limit(1)}` }),
  );
  refused('excluded() of another column', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', email: A })
      .onConflictDoUpdate({ target: t.users.name, set: { email: excluded(t.users.phone) } }),
  );
  refused('excluded() of an encrypted column in a plain one', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', email: A })
      .onConflictDoUpdate({ target: t.users.name, set: { role: excluded(t.users.email) } }),
  );
  refused('excluded() of an encrypted column in setWhere', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', email: A })
      .onConflictDoUpdate({
        target: t.users.name,
        set: { role: 'x' },
        setWhere: eq(t.users.name, excluded(t.users.email)),
      }),
  );
  refused('excluded() with more SQL', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', email: A })
      .onConflictDoUpdate({
        target: t.users.name,
        set: { phone: excluded(t.users.phone).append(sql` || ${'more-SECRET'}`) },
      }),
  );
  refused('excluded in a plain update', (d, t) => {
    const x = alias(t.users, 'excluded');
    return d
      .update(t.users)
      .set({ phone: excluded(t.users.phone) })
      .from(x);
  });
  refused('sql`excluded.other`', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada' })
      .onConflictDoUpdate({ target: t.users.name, set: { email: sql`excluded.name` } }),
  );
  for (const option of ['setWhere', 'targetWhere']) {
    refused(`upsert ${option}`, (d, t) =>
      d
        .insert(t.users)
        .values({ name: 'Ada', email: A })
        .onConflictDoUpdate({
          target: t.users.name,
          set: { role: 'x' },
          [option]: like(t.users.email, 'a%'),
        }),
    );
  }
  refused('conflict target that is not searchable', (d, t) =>
    d.insert(t.users).values({ name: 'Ada' }).onConflictDoNothing({ target: t.users.ssn }),
  );
  refused('insert ... select into encrypted columns', (d, t) =>
    d.insert(t.orders).select(sql`select 9, 9, 1, 'x', 'x-SECRET', null`),
  );
  refused('insert ... select of encrypted columns', (d, t) =>
    d.insert(t.contacts).select(
      d
        .select({
          id: t.users.id,
          email: t.users.email,
          meta: sql`null`.as('meta'),
          userId: t.users.id,
        })
        .from(t.users),
    ),
  );
  for (const [name, value] of Object.entries({
    number: 5,
    boolean: true,
    object: { a: 1 },
    list: ['x'],
    date: new Date(0),
    buffer: Buffer.from('SECRET'),
    function: () => 1,
    symbol: Symbol('x'),
  })) {
    refused(`a ${name} in a text column`, (d, t) => d.insert(t.users).values({ email: value }));
  }
  refused('NaN in a number column', (d, t) => d.insert(t.users).values({ age: NaN }));
  if (DRIVER === 'drizzle-postgres') {
    fails('1.0: bulkInsert', (d, t) => d.bulkInsert(t.users, [{ name: 'x', email: A }]));
    fails('1.0: bulkUpdate', (d, t) =>
      d.bulkUpdate(t.users, [{ id: 1, email: A }], { by: t.users.id }),
    );
  }
});

describe('names that mislead', () => {
  refused('an expression with the name of an encrypted column, in order by', (d, t) =>
    d
      .select({ email: sql<string>`upper(${t.users.name})`.as('email') })
      .from(t.users)
      .orderBy((f: any) => f.email),
  );
  // SQL finds columns by name: here the plain column object `contacts.email`
  // would read the encrypted column of another table.
  refused('an encrypted table aliased to the name of a plain one', (d, t) => {
    const a = alias(t.users, 'contacts');
    const plain: any = pg.pgTable('contacts', { email: pg.text('email') });
    return d.select({ e: plain.email }).from(a);
  });
  refused('the same in a filter', (d, t) => {
    const a = alias(t.users, 'contacts');
    const plain: any = pg.pgTable('contacts', { id: pg.integer('id'), email: pg.text('email') });
    return d.select({ id: plain.id }).from(a).where(eq(plain.email, A));
  });
  refused('the same in order by', (d, t) => {
    const a = alias(t.users, 'contacts');
    const plain: any = pg.pgTable('contacts', { id: pg.integer('id'), email: pg.text('email') });
    return d.select({ id: plain.id }).from(a).orderBy(plain.email);
  });
  refused('a CTE with the name of a plain table', (d, t) => {
    const plain: any = pg.pgTable('contacts', { email: pg.text('email') });
    const w = d.$with('contacts').as(d.select({ e: t.users.email }).from(t.users));
    return d.with(w).select({ e: plain.email }).from(w);
  });
  refused('from another encrypted table aliased excluded', (d, t) => {
    const x: any = alias(t.users, 'excluded');
    return d
      .update(t.orders)
      .set({ shipPhone: excluded(t.orders.shipPhone) })
      .from(x);
  });
  if (V1) {
    refused('1.0: encrypted column renamed to the name of a plain column', (d, t) => {
      const plain: any = pg.pgTable('contacts', { meta: pg.jsonb('meta') });
      const s = d
        .select({ m: t.users.meta.as('meta') })
        .from(t.users)
        .as('contacts');
      return d.select({ m: plain.meta }).from(s);
    });
    // PostgreSQL has no order for json, so it stops this one.
    fails('1.0: order by a renamed encrypted column', (d, t) => {
      const q = () => d.select({ id: t.users.id, name: t.users.email.as('name') }).from(t.users);
      return unionAll(q(), q()).orderBy(t.users.name);
    });
  }
  same('a plain field that has the name of an encrypted column', (d, t) => {
    const s = d
      .select({ id: t.users.id, email: sql`${t.users.name}`.as('email') })
      .from(t.users)
      .as('s');
    return d.select().from(s).where(like(s.email, 'A%')).orderBy(s.email);
  });
});

describe('relational queries', () => {
  const run = (d: any, config: any, table = 'users') => d.query[table].findMany(config);
  if (V1) {
    for (const [name, where] of Object.entries<any>({
      like: { email: { like: 'ada-SECRET%' } },
      gt: { age: { gt: 1 } },
      'not searchable': { ssn: 's-SECRET' },
      RAW: { RAW: (u: any) => sql`lower(${u.email}) = ${A}` },
      'through a relation': { orders: { shipPhone: { like: '1%' } } },
    })) {
      refused(`v2 where ${name}`, (d) => run(d, { where }));
    }
    refused('v2 nested where', (d) =>
      run(d, { with: { orders: { where: { shipPhone: { like: '1%' } } } } }),
    );
    refused('v2 order by', (d) => run(d, { orderBy: { email: 'asc' } }));
    refused('v2 nested order by', (d) =>
      run(d, { with: { orders: { orderBy: { shipPhone: 'asc' } } } }),
    );
    refused('v2 order by a field of a relation', (d) =>
      run(d, { orderBy: { user: { email: 'asc' } } }, 'orders'),
    );
    refused('v2 extras', (d) => run(d, { extras: { x: (u: any) => sql`lower(${u.email})` } }));
    refused('v2 extras with a subquery', (d, t) =>
      run(d, {
        extras: { x: () => d.select({ p: t.orders.shipPhone }).from(t.orders).limit(1) },
      }),
    );
  } else {
    for (const [name, where] of Object.entries<any>({
      like: (u: any) => like(u.email, 'ada-SECRET%'),
      gt: (u: any) => gt(u.age, 1),
      'not searchable': (u: any) => eq(u.ssn, 's-SECRET'),
      sql: (u: any) => sql`lower(${u.email}) = ${A}`,
    })) {
      refused(`v1 where ${name}`, (d) => run(d, { where }));
      refused(`v1 nested exists ${name}`, (d, t) =>
        run(d, { where: () => exists(d.select().from(t.users).where(where(t.users))) }),
      );
    }
    refused('v1 nested where', (d) =>
      run(d, { with: { orders: { where: (o: any) => like(o.shipPhone, '1%') } } }),
    );
    refused('v1 order by', (d, t) => run(d, { orderBy: t.users.email }));
    refused('v1 nested order by', (d) =>
      run(d, { with: { orders: { orderBy: (o: any) => o.shipPhone } } }),
    );
    refused('v1 extras', (d) =>
      run(d, { extras: (u: any) => ({ x: sql`lower(${u.email})`.as('x') }) }),
    );
    refused('v1 limit with SQL', (d, t) =>
      run(d, { limit: sql`(select count(*) from ${t.users} where ${t.users.email} = 'x')` }),
    );
  }
  refused('a relational query as a value', (d, t) =>
    d
      .select()
      .from(t.contacts)
      .where(eq(t.contacts.email, sql`${d.query.users.findFirst({ columns: { email: true } })}`)),
  );
});

it('the error reaches try/catch with its code, and has no value in it', async () => {
  let error: any;
  try {
    await E.db.select().from(E.t.users).where(ne(E.t.users.ssn, B));
  } catch (caught) {
    error = rootError(caught);
  }
  expect(error).toBeInstanceOf(UnsupportedQueryError);
  expect(error).toMatchObject({ code: 'ERR_DFE_UNSUPPORTED', name: 'UnsupportedQueryError' });
  expect(error.message).not.toContain(B);
});
