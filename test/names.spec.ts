/**
 * Names in SQL: PostgreSQL finds a column by its name, Drizzle by an object.
 * Where the two can differ, ciphertext could be returned or stored as if it
 * were data. Most cases come from an independent review of the guard.
 */
import { describe, expect, it } from 'vitest';
import { excluded } from '../src/index';
import { A, B, C, E, enc, fails, orm, pg, refused, same, useTwins, V1 } from './support/twin';

const { and, count, desc, eq, exists, inArray, ne, notExists, notInArray, sql } = orm;
const { alias, unionAll } = pg;
useTwins();

describe('a column of a table that is not in the query', () => {
  // contacts.email is plain, users.email is encrypted. Drizzle writes only "email".
  refused('returning', (d, t) =>
    d
      .update(t.users)
      .set({ name: 'q' })
      .where(eq(t.users.id, 1))
      .returning({ e: t.contacts.email }),
  );
  refused('insert returning', (d, t) =>
    d.insert(t.users).values({ name: 'n' }).returning({ e: t.contacts.email }),
  );
  refused('delete returning', (d, t) => d.delete(t.users).returning({ e: t.contacts.email }));
  // These three are refused by Drizzle itself.
  fails('field', (d, t) => d.select({ e: t.contacts.email }).from(t.users));
  refused('field in SQL', (d, t) => d.select({ e: sql`${t.contacts.email}` }).from(t.users));
  fails('field in a subquery', (d, t) => {
    const s = d.select({ e: t.contacts.email }).from(t.users).as('s');
    return d.select().from(s);
  });
  fails('an encrypted column of another table', (d, t) =>
    d.select({ e: t.users.email }).from(t.contacts),
  );
  fails('filter', (d, t) => d.select().from(t.users).where(eq(t.contacts.email, 'x')));

  // The same table name without its schema.
  const bare = () => pg.pgTable('users', { id: pg.integer('id'), email: pg.text('email') });
  refused('without schema: field', (d, t) => d.select({ e: bare().email }).from(t.users));
  refused('without schema: stored in another table', (d, t) =>
    d
      .update(t.contacts)
      .set({ email: sql`${bare().email}` })
      .from(t.users)
      .where(eq(t.contacts.userId, t.users.id)),
  );
  refused('without schema: filter', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(sql`${bare().email}::text = ${A}`),
  );
  same('two tables with the same column name', (d, t) =>
    d
      .select({ u: t.users.email, c: t.contacts.email })
      .from(t.users)
      .innerJoin(t.contacts, eq(t.contacts.userId, t.users.id))
      .where(eq(t.contacts.email, 'plain-a')),
  );
  same('correlated subquery over a table with the same column name', (d, t) =>
    d
      .select({ e: t.contacts.email })
      .from(t.contacts)
      .where(
        inArray(
          t.contacts.userId,
          d.select({ id: t.users.id }).from(t.users).where(eq(t.users.email, A)),
        ),
      ),
  );

  if (!V1) {
    refused('0.45 relational: extras', (d, t) =>
      d.query.users.findMany({ extras: { e: sql`${t.contacts.email}`.as('e') } }),
    );
    refused('0.45 relational: where on another encrypted column', (d, t) =>
      d.query.users.findMany({ where: eq(t.orders.shipPhone, '111-SECRET') }),
    );
    // Drizzle writes "users"."phone": the hash must be made for that column.
    const leads = pg.pgTable('leads', { phone: enc.text('phone', { searchable: true }) });
    refused('0.45 relational: where on a column of the same name', (d) =>
      d.query.users.findMany({ where: eq(leads.phone, '111-SECRET') }),
    );
  }
});

describe('CTEs', () => {
  const shadow = (d: any, t: any) => ({
    w: d.$with('contacts').as(d.select({ id: t.users.id, email: t.users.email }).from(t.users)),
    contacts: pg.pgTable('contacts', { id: pg.integer('id'), email: pg.text('email') }),
  });
  refused('take the place of a plain table', (d, t) => {
    const { w, contacts } = shadow(d, t);
    return d.with(w).select({ e: contacts.email }).from(contacts);
  });
  refused('also of an aliased one, in a subquery', (d, t) => {
    const { w, contacts } = shadow(d, t);
    const inner = d.select({ e: alias(contacts, 'c').email }).from(alias(contacts, 'c'));
    return d.with(w).select().from(inner.as('s'));
  });
  refused('also in a later CTE', (d, t) => {
    const { w, contacts } = shadow(d, t);
    const v = d.$with('v').as(d.select({ e: contacts.email }).from(contacts));
    return d.with(w, v).select().from(v);
  });
  same('with the name of the table they read', (d, t) => {
    const w = d
      .$with('orders')
      .as(d.select({ id: t.orders.id, p: t.orders.shipPhone }).from(t.orders));
    return d.with(w).select().from(w).where(eq(w.p, '222-SECRET')).orderBy(w.id);
  });
});

describe('names given with .as()', () => {
  refused('an expression reused inside other SQL', (d, t) => {
    const x = sql`upper(${t.users.name})`.as('email');
    return d.select({ e: sql`${x}::text` }).from(t.users);
  });
  same('an expression, in the list and in order by', (d, t) => {
    const x = sql<string>`upper(${t.users.name})`.as('upper_name');
    return d.select({ x }).from(t.users).orderBy(x);
  });
  if (V1) {
    refused('1.0: a renamed column in a filter', (d, t) =>
      d
        .select({ id: t.users.id })
        .from(t.users)
        .where(eq(t.users.email.as('phone'), '111-SECRET')),
    );
    same('1.0: a renamed column in the list', (d, t) =>
      d
        .select({ e: t.users.email.as('mail'), n: t.users.name.as('nick') })
        .from(t.users)
        .where(eq(t.users.email, A)),
    );
  }
});

describe('unionAll with null', () => {
  const nothing = sql`null`.as('e');
  refused('on the left: Drizzle decodes rows as the first select says', (d, t) =>
    unionAll(
      d.select({ id: t.contacts.id, e: nothing }).from(t.contacts),
      d.select({ id: t.users.id, e: t.users.email }).from(t.users),
    ),
  );
  same('on the right', (d, t) =>
    unionAll(
      d.select({ id: t.users.id, e: t.users.email }).from(t.users),
      d.select({ id: t.contacts.id, e: nothing }).from(t.contacts),
    ).then((rows: any[]) => rows.map((row) => JSON.stringify(row)).sort()),
  );
});

describe('SQL written as text', () => {
  refused('a filter behind an allowed count', (d, t) =>
    d.execute(sql`select count(*) from ${t.users} where email::text = ${A}`),
  );
  refused('the same as a field', (d, t) =>
    d.select({ n: sql`(select count(*) from ${t.users} where "email"::text = ${A})` }).from(t.orgs),
  );
  same('a filter on other columns behind a count', async (d, t) => [
    (await d.execute(sql`select count(*)::int as n from ${t.users} where role = ${'admin'}`)).rows
      ?.length ?? 1,
  ]);
  refused('excluded.column in a plain column', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', email: 'n-SECRET' })
      .onConflictDoUpdate({ target: t.users.name, set: { role: sql`excluded.email` } }),
  );
  refused('excluded.column in a plain column, as a name', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', email: 'n-SECRET' })
      .onConflictDoUpdate({
        target: t.users.name,
        set: { role: sql`upper(excluded.${sql.identifier(t.users.email.name)}::text)` },
      }),
  );
  for (const [name, gap] of [
    ['an empty part', () => sql.empty()],
    ['a space', () => sql` `],
    ['a comment', () => sql`/* ( */`],
    ['a line comment', () => sql.raw('-- (\n')],
  ] as const) {
    refused(`${name} between an operator and a search`, (d, t) =>
      d.select({ x: sql`'x-' || ${gap()}${eq(t.users.email, A)}` }).from(t.users),
    );
    refused(`${name} between a search and an operator`, (d, t) =>
      d.select({ x: sql`${eq(t.users.email, A)}${gap()} || 'x'` }).from(t.users),
    );
  }
});

describe('db.execute() with a query', () => {
  // Drizzle does not decode the rows of execute().
  refused('that returns an encrypted column', (d, t) =>
    d.execute(d.select({ e: t.users.email }).from(t.users)),
  );
  refused('relational', (d) => d.execute(d.query.users.findMany()));
  refused('returning', (d, t) => d.execute(d.delete(t.users).returning()));
  same('that returns plain columns', async (d, t) => {
    const result = await d.execute(
      d
        .select({ id: t.users.id })
        .from(t.users)
        .where(notInArray(t.users.email, [A, B])),
    );
    return result.rows ?? [...result];
  });
});

describe('ordinary queries that were refused before', () => {
  same('count of a view', async (d, t) => {
    const view = pg
      .pgSchema(E.schema)
      .view('people')
      .as((q: any) => q.select({ id: t.users.id, email: t.users.email }).from(t.users));
    if (t !== E.t) return [3, 1];
    const { sql: text } = d.select({ id: t.users.id, email: t.users.email }).from(t.users).toSQL();
    await E.raw(`create or replace view ${E.schema}.people as ${text}; select 1`);
    return [
      await d.$count(view, inArray(view.email, [A, B, C])),
      await d.$count(view, eq(view.email, A)),
    ];
  });
  same('reset a value when the email changed', async (d, t) => {
    const next = (email: string) =>
      d
        .insert(t.users)
        .values({ name: 'Ada', email })
        .onConflictDoUpdate({
          target: t.users.name,
          set: {
            email: excluded(t.users.email),
            logins: sql`case when ${eq(t.users.email, excluded(t.users.email))} then ${t.users.logins} else -1 end`,
          },
        })
        .returning({ e: t.users.email, l: t.users.logins });
    return [await next(A), await next('new-SECRET@x.io')];
  });
  same('group and count by an encrypted column', (d, t) =>
    d.select({ n: count() }).from(t.users).groupBy(t.users.phone).orderBy(count()),
  );
});

describe('a nested query in a returning or select list', () => {
  // The nested builder must not make the guard forget how the outer list is written.
  refused('returning', (d, t) =>
    d
      .update(t.users)
      .set({ name: 'q' })
      .where(eq(t.users.id, 1))
      .returning({
        n: exists(d.select({ i: t.orders.id }).from(t.orders)),
        e: t.contacts.email,
      }),
  );
  refused('returning, as a template', (d, t) =>
    d
      .delete(t.users)
      .returning({ n: sql`(${d.select({ n: count() }).from(t.orders)})`, e: t.contacts.email }),
  );
  refused('select, then stored in a plain column', (d, t) => {
    const s = d
      .select({
        id: t.users.id,
        n: sql`${exists(d.select({ i: t.orders.id }).from(t.orders))}`.as('n'),
        e: sql`${t.contacts.email}`.as('e'),
      })
      .from(t.users)
      .as('s');
    return d
      .update(t.contacts)
      .set({ email: sql`${s.e}` })
      .from(s)
      .where(eq(t.contacts.userId, s.id));
  });
});

describe('counting another table in a list', () => {
  it('two encrypted columns with one name', () => {
    const S = { searchable: true };
    const make = (name: string) =>
      pg.pgTable(name, { id: pg.integer('id'), phone: enc.text('phone', S) });
    const [customers, deliveries] = [make('customers'), make('deliveries')];
    const count = E.db.$count(deliveries, eq(deliveries.id, customers.id));
    const query = E.db.select({ phone: customers.phone, n: count }).from(customers);
    expect(query.toSQL().sql).toBe(
      'select "phone", (select count(*) from "deliveries" where "deliveries"."id" = "customers"."id") from "customers"',
    );
    const found = E.db.$count(deliveries, eq(deliveries.phone, customers.phone));
    expect(() => E.db.select({ n: found }).from(customers).toSQL()).toThrow(/same column/);
  });
  same('a plain column with the name of an encrypted one', (d, t) =>
    d
      .select({ e: t.contacts.email, n: d.$count(t.users, eq(t.users.id, t.contacts.userId)) })
      .from(t.contacts)
      .orderBy(t.contacts.id),
  );
  same('an encrypted column next to the count of a plain table', (d, t) =>
    d
      .select({ e: t.users.email, n: d.$count(t.contacts, eq(t.contacts.email, 'plain-a')) })
      .from(t.users)
      .orderBy(t.users.id),
  );
  same('in where and order by', (d, t) =>
    d
      .select({ id: t.contacts.id, e: t.contacts.email })
      .from(t.contacts)
      .where(orm.gt(d.$count(t.users, eq(t.users.email, A)), 0))
      .orderBy(d.$count(t.users, eq(t.users.id, t.contacts.userId)), t.contacts.id),
  );
  same('in returning', (d, t) =>
    d.delete(t.contacts).returning({ e: t.contacts.email, n: d.$count(t.users) }),
  );
  same('in the returning of an upsert', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', email: 'n-SECRET' })
      .onConflictDoUpdate({ target: t.users.name, set: { email: 'n-SECRET' } })
      .returning({ e: t.users.email, n: d.$count(t.contacts, eq(t.contacts.email, 'plain-a')) }),
  );
  same('as a template', (d, t) =>
    d
      .select({
        e: t.contacts.email,
        n: sql`(select count(*) from ${t.users} where ${eq(t.users.id, t.contacts.userId)})`.mapWith(
          Number,
        ),
      })
      .from(t.contacts)
      .orderBy(t.contacts.id),
  );
  same('a query of the builder inside a function', (d, t) =>
    d
      .select({
        id: t.users.id,
        e: sql`coalesce(${d
          .select({ e: t.contacts.email })
          .from(t.contacts)
          .where(eq(t.contacts.userId, t.users.id))
          .limit(1)}, 'none')`,
      })
      .from(t.users)
      .orderBy(t.users.id),
  );
  same('exists as a template', (d, t) =>
    d
      .select({ e: t.contacts.email })
      .from(t.contacts)
      .where(sql`exists (select 1 from ${t.users} where ${eq(t.users.email, A)})`)
      .orderBy(t.contacts.id),
  );
  same('a subquery in SQL text that reads its own table', (d, t) =>
    d
      .select({
        id: t.users.id,
        meta: sql`(select ${t.contacts.meta} from ${t.contacts} where ${eq(t.contacts.userId, t.users.id)} limit 1)`,
      })
      .from(t.users)
      .orderBy(t.users.id),
  );
  refused('a column beside such a subquery, not in it', (d, t) =>
    d
      .select({ x: sql`(${t.contacts.email}, (select 1 from ${t.contacts} limit 1))` })
      .from(t.users),
  );
  refused('a column in one half of a union', (d, t) =>
    d
      .select({
        x: sql`(select ${t.contacts.email} where false union select ${t.contacts.email} from ${t.contacts})`,
      })
      .from(t.users),
  );
  refused('the column of the counted table', (d, t) =>
    d
      .update(t.contacts)
      .set({ email: 'x' })
      .returning({ n: d.$count(t.users), x: t.users.email }),
  );
});

describe('SQL text that names an encrypted column', () => {
  const user = (t: any) => sql.identifier(t.users.email.name);
  refused('delete', (d, t) =>
    d.delete(t.users).where(sql`${t.users.id} > 0 and email::text <> ${A}`),
  );
  refused('select', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(sql`${t.users.role} = 'user' and email::text = ${A}`),
  );
  refused('as a name', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(sql`${user(t)}::text = ${A}`),
  );
  refused('only text', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(sql`users.email::text = ${A}`),
  );
  refused('only text, joined', (d, t) =>
    d
      .select({ id: t.orders.id })
      .from(t.orders)
      .innerJoin(t.users, sql`email::text = ${A}`),
  );
  refused('in the filter of $count', (d, t) =>
    d.$count(t.users, sql`${t.users.id} > 0 and email::text = ${A}`),
  );
  refused('field', (d, t) => d.select({ x: sql`concat(${t.users.name}, email)` }).from(t.users));
  refused('order by', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .orderBy(sql`email::text`),
  );
  refused('stored in a plain column', (d, t) =>
    d.update(t.users).set({ name: sql`concat(${t.users.name}, email)` }),
  );
  refused('stored in another table', (d, t) =>
    d
      .update(t.contacts)
      .set({ email: sql`users.email::text` })
      .from(t.users)
      .where(eq(t.contacts.userId, t.users.id)),
  );
  const upsert = (d: any, t: any, name: unknown) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', phone: 'n-SECRET' })
      .onConflictDoUpdate({ target: t.users.name, set: { name } });
  refused('excluded, in a nested template with a value', (d, t) =>
    upsert(d, t, sql`coalesce(${sql`excluded.phone::text || ${'x'}`}, 'y')`),
  );
  refused('excluded as a row', (d, t) => upsert(d, t, sql`to_json(excluded)->>'phone'`));
  refused('excluded in a condition', (d, t) =>
    d
      .insert(t.users)
      .values({ name: 'Ada', phone: 'n-SECRET' })
      .onConflictDoUpdate({
        target: t.users.name,
        set: { logins: 1 },
        setWhere: sql`excluded.phone::text <> ${'x'}`,
      }),
  );
  if (!V1) {
    refused('0.45 relational', (d) =>
      d.query.users.findMany({ where: (u: any) => sql`${u.id} > 0 and email::text = ${A}` }),
    );
  }

  it('takes no longer for long text', () => {
    // A search with regular expressions took minutes for some of these.
    const long = ['x', '"a" ', "'a", '() ', 'a . ', 'as   ', "e'\\\\", '$a$ '].map((part) =>
      part.repeat(100_000 / part.length),
    );
    const plain = pg.pgTable('p', { id: pg.integer('id') });
    // The time of the processor, so that a busy computer does not fail the test.
    const start = process.cpuUsage();
    for (const part of long) {
      for (const where of [sql.raw(part), sql`(select ${sql.raw(part)} from ${plain})`]) {
        try {
          E.db.select({ id: E.t.users.id }).from(E.t.users).where(where).toSQL();
        } catch {
          // Refused is fine too.
        }
      }
    }
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1000).toBeLessThan(5000);
  });
  // Encrypted columns are named email, phone, ssn, age and meta.
  same('as something else', (d, t) =>
    d
      .select({
        a: sql`extract(year from age(timestamp '2026-01-01', ${t.users.createdAt}))::int`,
        b: sql`json_build_object('email', ${t.users.name})->>'email'`,
        c: sql`upper(${t.users.name}) as phone`,
        d: sql`$$email$$ || ''`,
      })
      .from(t.users)
      .orderBy(t.users.id),
  );
  same('of another table', (d, t) =>
    d
      .select({ id: t.users.id, e: t.contacts.email })
      .from(t.users)
      .innerJoin(t.contacts, sql`contacts.email like 'plain%' and ${t.contacts.userId} = users.id`)
      .orderBy(t.users.id),
  );
  same('excluded of plain columns', (d, t) =>
    upsert(d, t, sql`coalesce(excluded.name, ${t.users.name})`).returning({ n: t.users.name }),
  );
});

describe('two schemas with the same table name', () => {
  // As with Supabase: auth.users and public.users.
  const auth = pg
    .pgSchema('auth')
    .table('users', { id: pg.integer('id'), phone: pg.text('phone'), name: pg.text('name') });
  const S = { searchable: true };
  const users = pg.pgTable('users', { name: pg.text('name'), phone: enc.text('phone', S) });
  const render = (query: (d: any) => any) => query(E.db).toSQL().sql;
  it('a column of the outer table', () => {
    const inner = (d: any) => d.select().from(users).where(eq(users.name, auth.phone));
    expect(
      render((d) =>
        d
          .select()
          .from(auth)
          .where(notExists(inner(d))),
      ),
    ).toContain('"users"."name" = "auth"."users"."phone"');
  });
  it('refused if the table is nowhere', () => {
    expect(() => render((d) => d.select().from(users).where(ne(auth.phone, 'x')))).toThrow(
      /not the column/,
    );
  });
});

describe('other queries of real applications', () => {
  same('explain', async (d, t) => {
    const query = d.select().from(t.users).where(eq(t.users.email, A));
    const result = await d.execute(sql`explain ${query}`);
    return (result.rows ?? [...result]).length > 0;
  });
  same('a search inside case, without parentheses', (d, t) =>
    d
      .select({
        x: sql`case when ${t.users.id} > 1 then ${eq(t.users.email, B)} else ${eq(t.users.email, A)} end`,
      })
      .from(t.users)
      .orderBy(t.users.id),
  );
  same('group by the primary key and an encrypted column that is selected', (d, t) =>
    d
      .select({ e: t.users.email, n: count(t.orders.id) })
      .from(t.users)
      .leftJoin(t.orders, eq(t.orders.userId, t.users.id))
      .groupBy(t.users.id, t.users.email)
      .orderBy(t.users.id),
  );
  same('keyset page with a total and a search', (d, t) =>
    d
      .select({
        id: t.users.id,
        phone: t.users.phone,
        total: sql`count(*) over ()`.mapWith(Number),
      })
      .from(t.users)
      .where(and(orm.gt(t.users.id, 0), inArray(t.users.phone, ['111-SECRET'])))
      .orderBy(t.users.id)
      .limit(2),
  );
});

describe('a bare name of another table with the same name', () => {
  // `contacts` is a table, and here also an alias of `users`, which has an encrypted email.
  const inner = (d: any, t: any) => {
    const c = alias(t.users, 'contacts');
    return d.select({ e: t.contacts.email }).from(c).where(eq(c.id, 1));
  };
  refused('returned', (d, t) =>
    d.select({ id: t.contacts.id, x: sql`${inner(d, t)}` }).from(t.contacts),
  );
  refused('stored', (d, t) => d.update(t.contacts).set({ email: sql`${inner(d, t)}` }));
  refused('in a list', (d, t) =>
    d
      .select({ id: t.contacts.id })
      .from(t.contacts)
      .where(inArray(t.contacts.email, inner(d, t))),
  );
  refused('in a union', (d, t) =>
    d.select({ e: t.contacts.email }).from(t.contacts).unionAll(inner(d, t)),
  );

  // As with Supabase: auth.users is plain, public.users is encrypted.
  const S = { searchable: true };
  const auth = pg
    .pgSchema('auth')
    .table('users', { id: pg.integer('id'), phone: pg.text('phone') });
  const users = pg.pgTable('users', { id: pg.integer('id'), phone: enc.text('phone', S) });
  const wrong = (d: any) => d.select({ p: auth.phone }).from(users);
  const cases: [string, (d: any) => any][] = [
    ['alone', (d) => wrong(d)],
    ['a value', (d) => d.select({ x: sql`${wrong(d)}` }).from(auth)],
    [
      'inArray',
      (d) =>
        d
          .select()
          .from(auth)
          .where(inArray(auth.phone, wrong(d))),
    ],
    [
      'joined',
      (d) => {
        const s = wrong(d).as('s');
        return d
          .select({ p: s.p })
          .from(auth)
          .innerJoin(s, sql`true`);
      },
    ],
    [
      'CTE',
      (d) => {
        const w = d.$with('w').as(wrong(d));
        return d
          .with(w)
          .select({ p: w.p })
          .from(w)
          .innerJoin(auth, sql`true`);
      },
    ],
    ['union', (d) => d.select({ p: auth.phone }).from(auth).unionAll(wrong(d))],
    ['view', (d) => d.select().from((pg.pgView('v') as any).as((q: any) => wrong(q)))],
  ];
  it.each(cases)('two schemas: %s', (_, query) => {
    expect(() => query(E.db).toSQL()).toThrow(/encrypted column|not the column/);
  });
});

describe('SQL text in pieces', () => {
  const base = (t: any) => sql`select count(*)::int as n from ${t.users}`;
  refused('text after a piece with the table', (d, t) =>
    d.execute(sql`${base(t)} where email::text = ${A}`),
  );
  refused('pieces that are joined', (d, t) =>
    d.execute(sql.join([base(t), sql`where email::text = ${A}`], sql` `)),
  );
  // 1.0 writes "s"."email", which is right; 0.45 only "email".
  (V1 ? same : refused)('a name of a subquery next to such a piece', (d, t) => {
    const s = d
      .select({ id: t.contacts.id, email: sql`upper(${t.contacts.email})`.as('email') })
      .from(t.contacts)
      .as('s');
    const piece = sql`select 1 from ${t.users}`;
    return d
      .select({ id: s.id })
      .from(s)
      .where(sql`exists (${piece} where ${s.email}::text = ${'PLAIN-A'})`);
  });
  same('a search in pieces', async (d, t) => {
    const where = sql`where ${eq(t.users.email, A)}`;
    const result = await d.execute(sql.join([base(t), where], sql` `));
    return result.rows ?? [...result];
  });
  refused('a new name for the table', (d, t) =>
    d
      .select({ id: t.orgs.id })
      .from(t.orgs)
      .where(sql`exists (select 1 from ${t.users} u where u.email::text = ${A})`),
  );
  refused('a new name for the table, with as', (d, t) =>
    d.execute(sql`select count(*) from ${t.users} as u where u.email::text = ${A}`),
  );
  refused('a subquery that names the outer table', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(
        exists(
          d
            .select()
            .from(t.contacts)
            .where(sql`users.email::text = ${A}`),
        ),
      ),
  );
  same('a subquery that names its own column', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(
        exists(
          d
            .select()
            .from(t.contacts)
            .where(sql`email like 'plain%' and ${t.contacts.userId} = ${t.users.id}`),
        ),
      )
      .orderBy(t.users.id),
  );
  refused('text in a list', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(inArray(t.users.name, [sql`email::text`, 'Ada'])),
  );
  refused('the whole row', (d, t) =>
    d.select({ x: sql`to_jsonb(users)`, id: t.users.id }).from(t.users),
  );
  refused('all columns', (d, t) => d.select({ x: sql`users.*` }).from(t.users));
});

describe('SQL text with quotes and comments', () => {
  for (const comment of ["/* user's mail */", "-- don't\n", '/* 5" */', '/* $$ */', '/* $a$ */']) {
    refused(`a name after ${comment.trim()}`, (d, t) =>
      d
        .select({ id: t.users.id })
        .from(t.users)
        .where(sql`${sql.raw(comment)} email::text = ${A} and ${t.users.name} <> 'x'`),
    );
  }
  for (const literal of ["'it''s'", "e'it\\'s'", "$$it's$$", "$a$ ' $$ $a$", `"it's"`]) {
    refused(`a name after ${literal}`, (d, t) =>
      d.select({ x: sql`concat(${sql.raw(literal)}, email, 'x')` }).from(t.users),
    );
  }
  same('a name in a comment or a literal', (d, t) =>
    d
      .select({
        x: sql`/* the email */ concat(${t.users.name}, 'email', $$ email $$, e'\\' email')`,
      })
      .from(t.users)
      .orderBy(t.users.id),
  );
  it('a long literal, with and without encrypted columns', () => {
    const long = sql.raw(`'${"x''".repeat(6_000_000)}'`);
    for (const table of [E.t.users, E.t.orgs]) {
      const query = E.db
        .select({ id: table.id })
        .from(table)
        .where(sql`${table.name} = ${long}`);
      expect(query.toSQL().sql.length).toBeGreaterThan(18_000_000);
    }
  });
});

describe('encrypted columns with names that SQL also uses', () => {
  const S = { searchable: true };
  const names = ['time', 'year', 'day', 'last', 'value', 'date', 'status', 'type', 'name', 'email'];
  const people = pg.pgTable('people', {
    id: pg.integer('id'),
    at: pg.timestamp('at'),
    ...Object.fromEntries(names.map((name) => [name, enc.text(name, S)])),
  }) as any;
  const other = pg.pgTable('other', { id: pg.integer('id'), email: pg.text('email') });
  it.each([
    ['time zone', sql`${people.at} at time zone 'UTC'`],
    ['a type with time zone', sql`${people.at}::timestamp with time zone`],
    ['extract', sql`extract(year from ${people.at})`],
    ['interval', sql`${people.at} + interval '1' day`],
    ['nulls last', sql`row_number() over (order by ${people.id} desc nulls last)`],
    ['casts', sql`cast(${people.at} as date)::date`],
    ['functions', sql`date(${people.at}) - date '2026-01-01'`],
    ['the column of a table in front', sql`${other}.email`],
  ])('%s', (_, field) => {
    const query = E.db.select({ x: field }).from(people).innerJoin(other, eq(other.id, people.id));
    expect(() => query.toSQL()).not.toThrow();
  });
  it('refused: the column itself', () => {
    for (const name of names) {
      const field = sql`upper(${sql.raw(name)}::text)`;
      expect(() => E.db.select({ x: field }).from(people).toSQL()).toThrow(/names an encrypted/);
    }
  });
});

describe('SQL text in relational queries', () => {
  const columns = { id: true };
  refused('where', (d) =>
    d.query.users.findMany({
      columns,
      where: V1
        ? { RAW: (u: any) => sql`${u.id} > 0 and email::text = ${A}` }
        : (u: any) => sql`${u.id} > 0 and email::text = ${A}`,
    }),
  );
  refused('extras', (d) =>
    d.query.users.findMany({ columns, extras: { x: sql`email::text`.as('x') } }),
  );
  refused('order', (d) => d.query.users.findMany({ columns, orderBy: () => sql`email::text` }));
  if (V1) {
    refused('where, nested', (d) =>
      d.query.users.findMany({
        columns,
        where: { OR: [{ id: 1 }, { NOT: { RAW: sql`email::text = ${A}` } }] },
      }),
    );
  }
});

describe('a table in SQL text does not hide the same name outside', () => {
  // PostgreSQL takes "contacts"."email" from `users` here, whose alias is "contacts".
  const outer = (t: any): any => alias(t.users, 'contacts');
  const wrong = (t: any): any => alias(t.contacts, 'contacts');
  const counted = (d: any, t: any, from: any) =>
    d.$with('c', { n: sql`n`.as('n') }).as(sql`select count(*)::int as n from ${from(t)}`);
  const contacts = (t: any): any => t.contacts;
  refused('a CTE as text, returned', (d, t) => {
    const c = counted(d, t, contacts);
    const s = d
      .with(c)
      .select({ e: sql`${wrong(t).email}::text`.as('e') })
      .from(t.orgs)
      .crossJoin(c)
      .as('s');
    return d
      .select({ e: s.e })
      .from(outer(t))
      .leftJoinLateral(s, sql`true`);
  });
  refused('a CTE as text, searched', (d, t) => {
    const c = counted(d, t, contacts);
    const inner = d
      .with(c)
      .select({ n: c.n })
      .from(c)
      .where(eq(wrong(t).email, A));
    return d
      .select({ id: outer(t).id })
      .from(outer(t))
      .where(exists(inner));
  });
  refused('a join as text', (d, t) => {
    const s = d
      .select({ e: sql`${wrong(t).email}::text`.as('e') })
      .from(t.orgs)
      .crossJoin(sql`${t.items} cross join (select 1 as one from ${t.contacts}) q`)
      .as('s');
    return d
      .select({ e: s.e })
      .from(outer(t))
      .leftJoinLateral(s, sql`true`);
  });
  const conditions: [string, (t: any) => any][] = [
    ['a piece', (t) => sql`exists (${sql`select 1 from ${t.contacts}`})`],
    ['one text', (t) => sql`exists (select 1 from ${t.contacts})`],
    ['a wrapper', (t) => exists({ getSQL: () => sql`select 1 from ${t.contacts}` } as any)],
  ];
  for (const [name, condition] of conditions) {
    refused(`${name} beside the column`, (d, t) =>
      d
        .select({ id: outer(t).id })
        .from(outer(t))
        .where(sql`${condition(t)} and ${wrong(t).email}::text = ${A}`),
    );
  }

  // The other direction: nothing to refuse.
  const users = (t: any): any => t.users;
  same('a CTE that counts an encrypted table', (d, t) => {
    const c = counted(d, t, users);
    return d
      .with(c)
      .select({ email: t.contacts.email })
      .from(t.contacts)
      .where(sql`email = 'plain-a'`);
  });
  same('the same with returning', (d, t) =>
    d
      .with(counted(d, t, users))
      .update(t.contacts)
      .set({ userId: 1 })
      .returning({ email: t.contacts.email }),
  );
  same('a join that counts an encrypted table', (d, t) =>
    d
      .select({ id: t.contacts.id })
      .from(t.contacts)
      .leftJoin(sql`${t.orgs} cross join (select count(*) from ${t.users}) q`, sql`true`)
      .where(sql`email = 'plain-a'`),
  );
  same('count of all columns, tablesample, a comment', (d, t) =>
    d
      .select({
        id: t.orgs.id,
        a: sql`count(users.*)::int`,
        b: sql`(select count(*)::int from ${t.users} tablesample system (100))`,
        c: sql`(select count(*)::int from ${t.users} /* all */)`,
      })
      .from(t.orgs)
      .leftJoin(t.users, eq(t.users.orgId, t.orgs.id))
      .groupBy(t.orgs.id)
      .orderBy(t.orgs.id),
  );
  refused('a CTE as text that names the column', (d, t) => {
    const text = sql`select id from users where email::text = ${A}`;
    const c = d.$with('c', { id: sql`id`.as('id') }).as(text);
    return d.with(c).select({ id: t.users.id }).from(t.users).innerJoin(c, eq(c.id, t.users.id));
  });
});

describe('a column that the table of the subquery does not have', () => {
  // Drizzle writes only "email" in a select from one table. `orgs` has no such
  // column, so PostgreSQL takes the one of `users`, outside.
  const inner = (d: any, t: any): any => {
    const wrong = alias(t.contacts, 'o');
    return d.select({ e: wrong.email }).from(alias(t.orgs, 'o')).limit(1);
  };
  refused('returned', (d, t) => d.select({ x: sql`(${inner(d, t)})` }).from(t.users));
  refused('in returning', (d, t) => d.delete(t.users).returning({ x: sql`(${inner(d, t)})` }));
  refused('stored', (d, t) => d.update(t.users).set({ name: sql`(${inner(d, t)})` }));
  refused('two levels deep', (d, t) => {
    const middle = d
      .select({ x: sql`(${inner(d, t)})` })
      .from(t.items)
      .limit(1);
    return d.select({ x: sql`(${middle})` }).from(t.users);
  });
  same('sorted by a field with the name of an encrypted column outside', (d, t) => {
    const email = sql<number>`count(*)`.as('email');
    const sub = d.select({ email }).from(t.orders).groupBy(t.orders.status).orderBy(email).limit(1);
    return d
      .select({ id: t.users.id, n: sql`(${sub})`.mapWith(Number) })
      .from(t.users)
      .orderBy(t.users.id);
  });
});

describe('a subquery that does not see the tables beside it', () => {
  // "email" or "u"."email" seems to belong to a table of the middle statement,
  // but PostgreSQL does not look there: it takes the one of `users`, outside.
  const stray = (d: any, t: any): any => {
    const wrong = alias(t.contacts, 'o');
    return d.select({ e: wrong.email }).from(alias(t.orgs, 'o')).limit(1);
  };
  const outside = (d: any, t: any, query: any): any =>
    d.select({ id: t.users.id, x: sql`(${query.limit(1)})` }).from(t.users);
  refused('in from', (d, t) => {
    const s = stray(d, t).as('s');
    return outside(d, t, d.select({ y: s.e }).from(s));
  });
  refused('beside a table with that column', (d, t) => {
    const s = stray(d, t).as('s');
    return outside(d, t, d.select({ y: s.e }).from(t.contacts).crossJoin(s));
  });
  refused('lateral, before a table with that column', (d, t) => {
    const s = stray(d, t).as('s');
    const query = d
      .select({ y: s.e })
      .from(t.items)
      .leftJoinLateral(s, sql`true`);
    return outside(d, t, query.crossJoin(t.contacts));
  });
  refused('in a CTE', (d, t) => {
    const c = d.$with('c').as(stray(d, t));
    return outside(d, t, d.with(c).select({ y: c.e }).from(c));
  });
  refused('in a union', (d, t) => {
    const s = d
      .select({ e: t.contacts.email })
      .from(t.contacts)
      .where(eq(t.contacts.id, 99))
      .unionAll(stray(d, t))
      .as('s');
    return outside(d, t, d.select({ y: s.e }).from(s));
  });
  refused('with the name of the table', (d, t) => {
    const u = alias(t.contacts, 'u');
    const s = d
      .select({ e: sql`${u.email}`.as('e') })
      .from(t.orgs)
      .as('s');
    const query = d.select({ y: s.e }).from(u).crossJoin(s).limit(1);
    const outer = alias(t.users, 'u');
    return d.select({ x: sql`(${query})` }).from(outer);
  });
  refused('"on" of a join before the table', (d, t) => {
    const u = alias(t.contacts, 'u');
    const query = d
      .select({ id: t.items.id })
      .from(t.items)
      .leftJoin(t.orgs, sql`${u.email}::text = ${A}`)
      .crossJoin(u);
    const outer = alias(t.users, 'u');
    return d.select({ id: outer.id }).from(outer).where(exists(query));
  });
  same('a lateral subquery that uses the tables before it', (d, t) => {
    const last = d
      .select({ total: t.orders.total, email: sql<string>`${t.users.name}`.as('of') })
      .from(t.orders)
      .where(eq(t.orders.userId, t.users.id))
      .orderBy(t.orders.id)
      .limit(1)
      .as('last');
    return d
      .select({ email: t.users.email, total: last.total, of: last.email })
      .from(t.users)
      .leftJoinLateral(last, sql`true`)
      .orderBy(t.users.id);
  });
});

describe('the name of a field inside an expression', () => {
  // PostgreSQL knows it only as a whole item of order by and group by. Inside
  // an expression, "phone" is a column: the one of `users`, outside.
  const phone = (t: any): any => sql<string>`${t.orders.status}`.as('phone');
  const outside = (d: any, t: any, s: any, field: any): any =>
    d
      .select({ id: t.users.id, x: field })
      .from(t.users)
      .leftJoinLateral(s, sql`true`);
  refused('in another field', (d, t) => {
    const name = phone(t);
    const label = sql`concat(${name}, ' / ', ${t.orders.total})`.as('label');
    const s = d.select({ name, label }).from(t.orders).limit(1).as('s');
    return outside(d, t, s, s.label);
  });
  refused('in a filter', (d, t) => {
    const name = phone(t);
    const s = d.select({ name }).from(t.orders).where(eq(name, '111-SECRET')).as('s');
    return outside(d, t, s, s.name);
  });
  refused('in an expression of order by', (d, t) => {
    const name = phone(t);
    const s = d
      .select({ name })
      .from(t.orders)
      .orderBy(sql`(${name}::text = ${'111-SECRET'}) desc`)
      .limit(1)
      .as('s');
    return outside(d, t, s, s.name);
  });
  same('as a whole item', (d, t) => {
    const name = phone(t);
    const s = d
      .select({ name, n: sql<number>`count(*)::int`.as('n') })
      .from(t.orders)
      .where(eq(t.orders.userId, t.users.id))
      .groupBy(name)
      .orderBy(sql`${name} desc nulls last`, desc(name))
      .limit(1)
      .as('s');
    return outside(d, t, s, s.n).orderBy(t.users.id);
  });
});

describe('subqueries in a relational query', () => {
  const stray = (d: any, t: any): any => {
    const wrong = alias(t.contacts, 'o');
    return d.select({ e: wrong.email }).from(alias(t.orgs, 'o')).limit(1);
  };
  const x = (query: any): any => ({ x: sql`(${query})`.as('x') });
  const id = { columns: { id: true } };
  refused('in extras', (d, t) => d.query.users.findMany({ ...id, extras: x(stray(d, t)) }));
  refused('in extras of a relation, from the level above', (d, t) =>
    d.query.users.findMany({ ...id, with: { orders: { ...id, extras: x(stray(d, t)) } } }),
  );
  refused('in where', (d, t) => {
    const where = sql`(${stray(d, t)})::text = ${A}`;
    return d.query.users.findMany({ ...id, where: V1 ? { RAW: where } : where });
  });
  refused('in order by', (d, t) =>
    d.query.users.findMany({ ...id, orderBy: () => sql`(${stray(d, t)})` }),
  );
  same('that are right', (d, t) => {
    const mail = d.select({ e: t.contacts.email }).from(t.contacts).orderBy(t.contacts.id).limit(1);
    const total = d.select({ n: count() }).from(t.users).where(eq(t.users.email, A));
    return d.query.users.findMany({
      ...id,
      extras: x(mail),
      with: { orders: { ...id, extras: x(total) } },
      orderBy: V1 ? { id: 'asc' } : t.users.id,
    });
  });
});

describe('names that the package reads itself', () => {
  refused('a new name for a table that is also a word of SQL', (d, t) =>
    d
      .select({ n: sql`(select count(*) from ${t.users} "on" where "on".email::text = ${A})` })
      .from(t.orgs),
  );
  same('a CTE as text that is declared with columns', (d, t) => {
    const fields = { id: t.contacts.id, email: t.contacts.email };
    const c = d.$with('c', fields).as(sql`select id, email from ${t.contacts}`);
    const inner = d.select({ e: c.email }).from(c).where(eq(c.id, t.users.id));
    return d.with(c).select({ id: t.users.id }).from(t.users).where(exists(inner));
  });
});

describe('SQL text with a table beside a subquery', () => {
  // A plain table without a schema, and `users` outside with the same name.
  const leads: any = pg.pgTable('dfe_leads', { id: pg.integer('id'), email: pg.text('email') });
  const users = (t: any): any => alias(t.users, 'dfe_leads');
  const returned = (d: any, t: any, x: any): any =>
    d
      .select({ id: users(t).id, x })
      .from(users(t))
      .innerJoin(t.orgs, sql`true`);
  // `leads` is in the subquery, but this part of it does not see it.
  const sub = (d: any, t: any): any =>
    d
      .select({ e: sql`${leads.email}::text`.as('e') })
      .from(t.orgs)
      .innerJoin(t.items, sql`true`)
      .limit(1)
      .as('s');
  refused('a subquery of the builder', (d, t) => {
    const s = sub(d, t);
    return returned(d, t, sql`(select ${s.e} from ${leads} cross join ${s} limit 1)`);
  });
  refused('the same, stored', (d, t) => {
    const s = sub(d, t);
    const name = sql`(select ${s.e} from ${leads} cross join ${s} limit 1)`.as('name');
    const from = users(t);
    return d
      .insert(t.orgs)
      .select(d.select({ id: sql`${from.id} + 50`.as('id'), name }).from(from));
  });
  refused('a subquery as text', (d, t) =>
    returned(d, t, sql`(select q.e from ${leads}, (select ${leads.email}::text as e) q)`),
  );
  refused('"on" before the table', (d, t) => {
    const on = sql`${leads.email}::text = ${A}`;
    const text = sql`(select count(*) from ${t.items} left join ${t.orgs} on ${on} cross join ${leads})`;
    return returned(d, t, text);
  });
});

describe('SQL text in a relational query', () => {
  const id = { columns: { id: true } };
  const order = V1 ? { id: 'asc' } : undefined;
  // Drizzle calls the table of the level above like this.
  const above = V1 ? 'd0' : 'users';
  refused('that uses the name of the level above', (d, t) => {
    const column = alias(t.contacts, above).email;
    // 0.45 renames the columns in SQL objects, but not in other wrappers.
    const inner: any = { getSQL: () => sql`${column}::text` };
    const extras = { x: sql`concat(${inner})`.as('x') };
    return d.query.users.findMany({ ...id, with: { orders: { ...id, extras } } });
  });
  if (V1) {
    refused('in the filter of a relation', (d, t) => {
      const RAW = sql`${alias(t.contacts, above).email}::text = ${A}`;
      return d.query.users.findMany({ ...id, where: { orders: { RAW } } });
    });
    // `contacts.email` is plain, and written with its table.
    same('over another table with that column', (d, t) => {
      const text = sql`select 1 from ${t.contacts} where ${t.contacts.email} like 'plain%'`;
      const RAW = (u: any): any => sql`exists (${text} and ${t.contacts.userId} = ${u.id})`;
      const mail = sql`coalesce((select max(${t.contacts.email}) from ${t.contacts}), '-')`;
      const level = { ...id, extras: { x: mail }, orderBy: order };
      return d.query.users.findMany({
        ...level,
        where: { RAW },
        with: { orders: level, contacts: level },
      });
    });
  }
  same('right at every level', (d, t) => {
    const make = (c: any): any => sql`upper(${c.email})`;
    const upper = V1 ? { x: make } : (c: any): any => ({ x: make(c).as('x') });
    return d.query.users.findMany({
      columns: { id: true, email: true },
      with: { contacts: { ...id, extras: upper, where: V1 ? { email: 'plain-a' } : undefined } },
      orderBy: V1 ? order : t.users.id,
    });
  });
});

describe('relations from a table to itself and through another table', () => {
  const mail = { columns: { id: true, email: true } };
  /** 0.45 takes a function for all extras, 1.0 one for each. */
  const extra = (make: (c: any) => any): any =>
    V1 ? { x: make } : (c: any): any => ({ x: make(c).as('x') });
  const upper = extra((c) => sql`upper(${c.name})`);
  same('to itself', (d, t) =>
    d.query.users.findMany({
      ...mail,
      with: { mentor: { ...mail, extras: upper, with: { mentor: mail } } },
      orderBy: V1 ? { id: 'asc' } : t.users.id,
    }),
  );
  refused('to itself, with SQL on the encrypted column', (d) =>
    d.query.users.findMany({
      with: { mentor: { extras: extra((c) => sql`${c.email}::text`) } },
    }),
  );
  if (V1) {
    same('through another table', (d, t) => {
      const RAW = (u: any): any =>
        exists(d.select({ i: t.contacts.id }).from(t.contacts).where(eq(t.contacts.userId, u.id)));
      return d.query.orgs.findMany({
        with: { buyers: { ...mail, extras: upper, where: { RAW }, orderBy: { id: 'asc' } } },
        orderBy: { id: 'asc' },
      });
    });
    same('through another table, as a filter', (d) =>
      d.query.orgs.findMany({ where: { buyers: { email: A } }, orderBy: { id: 'asc' } }),
    );
    refused('through another table, with the name of its level', (d, t) => {
      const wrong = alias(t.contacts, 'd1').email;
      const x = sql`(${d
        .select({ e: sql`${wrong}::text` })
        .from(t.items)
        .limit(1)})`.as('x');
      return d.query.orgs.findMany({ with: { buyers: { extras: { x } } } });
    });
  }
});
describe('row locks', () => {
  same('on a joined table', (d, t) => {
    // Drizzle 0.45 writes the schema after "of", which PostgreSQL refuses: hence the alias.
    const c = alias(t.contacts, 'c');
    return d
      .select({ email: t.users.email, n: c.email })
      .from(t.users)
      .innerJoin(c, eq(c.userId, t.users.id))
      .where(eq(t.users.email, A))
      .for('update', { of: c, skipLocked: true });
  });
});

describe('SQL that is only text', () => {
  // The search path does not lead to these tables, so nothing here would run: it must be refused before.
  const texts: Record<string, any> = {
    'a filter': sql`select id from users where email = ${A}`,
    'a filter with a cast': sql`select id from users where email::text = ${A}`,
    'with the name of the table': sql`select id from "users" where users.email = ${A}`,
    'with an alias': sql`select u.id from users u where u.email::text = ${A}`,
    'with an alias after as': sql`select u.id from users as u where u."email"::text = ${A}`,
    'in a join': sql`select c.id from contacts c join users u on u.phone::text = ${A}`,
    'after a comma': sql`select c.id from contacts c, users u where u.phone::text = ${A}`,
    'an insert': sql`insert into users (name, email) values ('x', ${A})`,
    'an update': sql`update users set email = ${A}`,
    'a delete': sql`delete from only users where email::text = ${A}`,
    'a name from sql.identifier': sql`select id from ${sql.identifier('users')} where email::text = ${A}`,
    'the name as a function': sql`select id from users u where email(u)::text = ${A}`,
    'the name after parentheses': sql`select id from users u where (u).email::text = ${A}`,
    'the name with escapes': sql`select id from users where U&"em\\0061il"::text = ${A}`,
  };
  for (const [name, text] of Object.entries(texts)) refused(name, (d) => d.execute(text));
  refused('with the schema', (d) =>
    d.execute(sql`select id from ${sql.raw(E.schema)}.users where email::text = ${A}`),
  );
  refused('inside a query on another table', (d, t) =>
    d
      .select()
      .from(t.contacts)
      .where(sql`exists (select 1 from users where users.email::text = ${A})`),
  );

  refused('an insert without a list of columns, with an alias', (d) =>
    d.execute(sql`insert into users as u values (99, 'x', ${A})`),
  );
  refused('a word in two pieces', (d) =>
    d.execute(sql`${sql.raw('select 1 fr')}${sql.raw('om users where email::text = ')}${A}`),
  );
  refused('a comment before the alias', (d) =>
    d.execute(sql`select 1 from users /* people */ u where u.email::text = ${A}`),
  );
  refused('a join in parentheses', (d) =>
    d.execute(sql`select 1 from (users u cross join orgs) where u.email::text = ${A}`),
  );
  refused('an insert without a list of columns', (d) =>
    d.execute(sql`insert into users values (99, 'x', ${A})`),
  );
  refused('an insert of JSON', (d) =>
    d.execute(sql`insert into users select * from json_populate_recordset(null::users, ${'[]'})`),
  );
  refused('in a subquery whose tables have no such column', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(
        exists(
          d
            .select({ id: t.orgs.id })
            .from(t.orgs)
            .where(sql`email::text <> ${A}`),
        ),
      ),
  );
  const passes = (name: string, text: any): void =>
    it(`passes: ${name}`, () => {
      expect(() => (E.db as any).dialect.sqlToQuery(text)).not.toThrow();
    });
  passes('without values, as migrations do it', sql`update users set email = null`);
  passes('a view in a migration', sql.raw('create view v as (select "id", "email" from "users")'));
  passes(
    'a test for null and a count',
    sql`select count(email) from users where email is not null and (phone is null) and id = ${1}`,
  );
  passes('no encrypted column', sql`select name from users where id = ${1}`);
  passes('a table of another schema', sql`select email from billing.users where id = ${1}`);
  passes(
    'a column of another table',
    sql`select c.email from contacts c, users u where u.id = ${1}`,
  );
  passes('another table', sql`select email from customers where email = ${'x'}`);
  passes('a value with such words', sql`select ${'select email from users'}::text`);
});

describe('order by a field with the name of an encrypted column', () => {
  same('takes the field', (d, t) => {
    const email = sql<string>`lower(${t.contacts.email})`.as('email');
    return d
      .select({ id: t.contacts.id, email })
      .from(t.contacts)
      .innerJoin(t.users, eq(t.users.id, t.contacts.id))
      .orderBy(desc(email));
  });
  refused('but group by takes the column', (d, t) => {
    const email = sql<string>`lower(${t.contacts.email})`.as('email');
    return d
      .select({ email })
      .from(t.contacts)
      .innerJoin(t.users, eq(t.users.id, t.contacts.id))
      .groupBy(email);
  });
  refused('and an expression too', (d, t) => {
    const email = sql<string>`lower(${t.contacts.email})`.as('email');
    return d
      .select({ email })
      .from(t.contacts)
      .innerJoin(t.users, eq(t.users.id, t.contacts.id))
      .orderBy(sql`lower(${email})`);
  });
  same('also of a union', (d, t) => {
    const from = (table: any) =>
      d.select({ id: table.id, email: sql<string>`lower(${table.name})`.as('email') }).from(table);
    return unionAll(from(t.orgs), from(t.orgs)).orderBy(sql`email`, sql`id`);
  });
  same('in the text of a subquery', (d, t) => {
    const total = sql<number>`sum(${t.orders.id})`.as('age');
    const s = d
      .select({ u: t.orders.userId, total })
      .from(t.orders)
      .groupBy(t.orders.userId)
      .orderBy(sql`age desc`)
      .as('s');
    return d
      .select({ id: t.users.id, email: t.users.email })
      .from(t.users)
      .innerJoin(s, eq(s.u, t.users.id))
      .orderBy(t.users.id);
  });
  refused('but not outside order by, where the name is a column of the outer query', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(
        exists(
          d
            .select({ email: sql`lower(${t.orgs.name})`.as('email') })
            .from(t.orgs)
            .where(sql`email::text like ${'%a%'}`),
        ),
      ),
  );
  refused('nor inside an expression of order by', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(
        exists(
          d
            .select({ email: sql`lower(${t.orgs.name})`.as('email') })
            .from(t.orgs)
            .orderBy(sql`lower(email::text)`),
        ),
      ),
  );
  refused('a column that only a table beside the subquery has', (d, t) => {
    const s = d
      .select({ id: t.orgs.id })
      .from(t.orgs)
      .where(sql`email::text like ${'%a%'}`)
      .as('s');
    return d
      .select({ id: t.users.id })
      .from(t.users)
      .where(
        exists(
          d.select({ id: t.contacts.id }).from(t.contacts).innerJoin(s, eq(s.id, t.contacts.id)),
        ),
      );
  });
  same('a test for null as the whole text', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(sql`phone is null`),
  );
});

describe('group by the name of a field, as text', () => {
  const totals = (d: any, t: any) =>
    d
      .select({
        phone: sql`${t.orders.note} ->> 'x'`.as('phone'),
        n: sql<number>`count(*)::int`.as('n'),
      })
      .from(t.orders)
      .groupBy(sql`phone`);
  same('in a subquery', (d, t) => {
    const s = totals(d, t).as('s');
    return d
      .select({ id: t.users.id })
      .from(t.users)
      .innerJoin(s, sql`true`)
      .orderBy(t.users.id);
  });
  same('in a CTE', (d, t) => {
    const s = d.$with('s').as(totals(d, t));
    return d
      .with(s)
      .select({ id: t.users.id })
      .from(t.users)
      .innerJoin(s, sql`true`)
      .orderBy(t.users.id);
  });
  same('in exists', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(exists(totals(d, t)))
      .orderBy(t.users.id),
  );
  refused('but an expression in exists takes the column outside', (d, t) =>
    d
      .select({ id: t.users.id })
      .from(t.users)
      .where(
        exists(
          d
            .select({ phone: sql`max(${t.orders.id})`.as('phone') })
            .from(t.orders)
            .groupBy(sql`lower(phone::text)`),
        ),
      ),
  );
  refused('and a lateral subquery sees the table beside it', (d, t) => {
    const s = d
      .select({ id: t.orders.id })
      .from(t.orders)
      .where(sql`phone::text like ${'%111%'}`)
      .as('s');
    return d
      .select({ id: t.users.id })
      .from(t.users)
      .innerJoinLateral(s, sql`true`);
  });
  refused('also if "lateral" is text', (d, t) => {
    const s = d
      .select({ id: t.orders.id })
      .from(t.orders)
      .where(sql`phone::text like ${'%111%'}`)
      .as('s');
    return d
      .select({ id: t.users.id })
      .from(t.users)
      .innerJoin(sql`lateral ${s}`, sql`true`);
  });
});

describe('a whole row as text', () => {
  for (const [name, text] of Object.entries({
    cast: sql`users::text ilike ${'%a@%'}`,
    'cast()': sql`cast(users as text) ilike ${'%a@%'}`,
    'in parentheses': sql`(users)::text ilike ${'%a@%'}`,
  })) {
    refused(name, (d, t) => d.select({ id: t.users.id }).from(t.users).where(text));
  }
});

describe('counting whole rows', () => {
  same('is right', (d, t) => d.select({ n: sql`count(users)::int` }).from(t.users));
});

describe('text in a relation that names a column of the table around it', () => {
  refused('where', (d) => {
    const where = sql`email::text like ${'%a%'}`;
    return d.query.users.findMany({
      columns: { id: true },
      with: { orders: { columns: { id: true }, where: V1 ? { RAW: where } : where } },
    });
  });
  refused('extras', (d) =>
    d.query.users.findMany({
      columns: { id: true },
      with: { orders: { columns: { id: true }, extras: { x: sql`email::text`.as('x') } } },
    }),
  );
  same('but a column of its own is right', (d) => {
    const where = sql`status is not null`;
    return d.query.users.findMany({
      columns: { id: true },
      orderBy: V1 ? { id: 'asc' } : (u: any) => u.id,
      with: { orders: { columns: { id: true }, where: V1 ? { RAW: where } : where } },
    });
  });
});
