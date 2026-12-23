/**
 * Random query shapes on encrypted and ordinary tables. Reading the guard and
 * thinking of queries missed holes several times; this finds them. The parts
 * are chosen to confuse names: aliases that are called like another table,
 * columns of tables that are not in the query, names of fields, CTEs,
 * subqueries, relational queries, SQL in pieces.
 * Whatever PostgreSQL makes of such a query on ordinary columns must come out
 * on encrypted ones too, or the package must refuse it before anything is sent.
 *
 * DFE_SEED and DFE_SHAPES repeat or extend a run. Every query has a number of
 * its own, which the failure shows.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { EncryptionError } from '../src/index';
import { A, B, openSide, orm, pg, rootError, seed as fill, V1, type Side } from './support/twin';
import { sentText } from './support/connect';

const { and, eq, exists, gt, inArray, isNotNull, ne, or, sql } = orm as any;
const first = Number(process.env.DFE_SEED ?? Math.floor(Math.random() * 1e6)) * 1000;
const SHAPES = Number(process.env.DFE_SHAPES ?? 1500);

interface Field {
  column: any;
  value: unknown;
}
interface Source {
  ref: any;
  id: any;
  fields: Field[];
  /** What the SQL calls it, and the table it is. */
  name: string;
  kind?: string;
}
const ROLLBACK = new Error('rollback');

/** A plain table without a schema: only such a name can be mistaken for an alias. */
const leads: any = pg.pgTable(`dfe_leads_${Math.random().toString(36).slice(2, 8)}`, {
  id: pg.integer('id'),
  email: pg.text('email'),
});
const leadsName = orm.getTableName(leads);

/** A view on the encrypted table and one on the plain one, for each side. */
const views = new Map<Side, any>();
async function makeViews(side: Side): Promise<void> {
  const { t, schema, raw } = side as any;
  const view: any = pg.pgSchema(schema).view;
  const { users, contacts } = t;
  views.set(side, {
    viewUsers: view('people').as((qb: any) =>
      qb.select({ id: users.id, email: users.email, name: users.name }).from(users),
    ),
    viewContacts: view('leads').as((qb: any) =>
      qb.select({ id: contacts.id, email: contacts.email }).from(contacts),
    ),
  });
  await raw(
    `create view ${schema}.people as select id, email, name from ${schema}.users; select 1`,
  );
  await raw(`create view ${schema}.leads as select id, email from ${schema}.contacts; select 1`);
}

/**
 * Whether the last query searched an ordinary column for a secret value. That
 * the value is sent is then right or wrong depending on the column PostgreSQL
 * takes, and only the result can tell.
 */
let secretForPlain = false;

/** Builds and runs query number `number`. The same number gives the same query on both sides. */
async function run(number: number, d: any, t: any): Promise<unknown> {
  let state = number;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];
  const chance = (p: number): boolean => random() < p;

  /**
   * Half of the queries are small, use two tables only, and mix up their names
   * all the time: a piece of SQL with one table, next to a column of the other.
   */
  const isNarrow = chance(0.5);
  /** A third of them look for columns in the wrong place; see `stray`. */
  const isStray = chance(0.35);
  const kinds = isNarrow
    ? ['users', 'contacts', 'contacts']
    : ['users', 'users', 'contacts', 'contacts', 'orgs', 'orders'];
  const aliases = isNarrow
    ? ['users', 'contacts']
    : ['users', 'contacts', 'contacts', 'x', 'y', 'z'];
  if (isStray) aliases.push(leadsName, leadsName);
  if (!isNarrow && chance(0.3)) kinds.push('viewUsers', 'viewUsers', 'viewContacts');
  const wrongNames = isNarrow ? 0.5 : 0.15;
  /** A table, often with the name of another one. */
  const table = (
    kind = pick(kinds),
    name = pick([kind, ...aliases]),
    isAlias = name !== kind || chance(0.3),
  ): Source => {
    // An alias of a view does not work in Drizzle 0.45.
    if (kind.startsWith('view')) {
      const ref = t[kind];
      const { name: viewName } = ref[Symbol.for('drizzle:ViewBaseConfig')];
      return { ref, id: ref.id, fields: fieldsOf(kind, ref), name: viewName, kind };
    }
    const ref = isAlias ? pg.alias(t[kind], name) : t[kind];
    return { ref, id: ref.id, fields: fieldsOf(kind, ref), name, kind };
  };
  const fieldsOf = (kind: string, ref: any): Field[] => {
    const fields: Record<string, Field[]> = {
      users: [
        { column: ref.email, value: pick([A, B]) },
        { column: ref.phone, value: '111-SECRET' },
        { column: ref.name, value: 'Ada' },
      ],
      contacts: [{ column: ref.email, value: 'plain-a' }],
      orgs: [{ column: ref.name, value: 'Org1' }],
      viewUsers: [
        { column: ref.email, value: A },
        { column: ref.name, value: 'Ada' },
      ],
      viewContacts: [{ column: ref.email, value: 'plain-a' }],
      orders: [
        { column: ref.shipPhone, value: '222-SECRET' },
        { column: ref.status, value: 'paid' },
      ],
    };
    return fields[kind];
  };
  /** A table in sight, or now and then another one that the SQL calls the same. */
  const near = (seen: Source[]): Source => {
    const source = pick(seen);
    if (!chance(wrongNames)) return source;
    // Another table than the one there; an alias, since the real name would show the difference.
    const kind = /users/i.test(source.kind ?? '') ? 'contacts' : 'users';
    const other = table(kind, source.name, true);
    // Search for what is really in the column that the database will take, so
    // that a query on the wrong column gives other rows.
    const emails: Record<string, string> = {
      users: A,
      viewUsers: A,
      contacts: 'plain-a',
      viewContacts: 'plain-a',
    };
    const really = emails[source.kind ?? ''];
    if (really === A) secretForPlain = true;
    const fields = other.fields.map((f, k) => (k === 0 && really ? { ...f, value: really } : f));
    return { ...other, fields };
  };
  const field = (seen: Source[]): Field => pick(near(seen).fields);
  const id = (seen: Source[]): any => near(seen).id;
  /** A table for SQL text, where Drizzle writes an alias without the table it stands for. */
  const written = (): Source => {
    const kind = pick(isNarrow ? kinds : ['users', 'contacts', 'contacts', 'orgs', 'orders']);
    return { ref: t[kind], id: t[kind].id, fields: fieldsOf(kind, t[kind]), name: kind, kind };
  };
  /** A table with a name that nothing in sight has, most of the time. */
  const another = (seen: Source[]): Source => {
    let other = table();
    for (let i = 0; i < 4 && chance(0.8); i++) {
      if (!seen.some(({ name }) => name === other.name)) break;
      other = table();
    }
    return other;
  };

  /**
   * One value from a subquery that uses a column its table does not have, or
   * the name of its own field inside an expression, and that is wrapped in
   * places which see other tables: PostgreSQL then takes the name from
   * wherever it finds it.
   */
  const stray = (): any => {
    const own = table(pick(['orgs', 'orgs', 'orders', 'contacts', 'users']), pick(['o', 'users']));
    const kind = pick(['users', 'contacts', 'contacts'].filter((k) => k !== own.kind));
    const { column, value: known } = table(kind, own.name, true).fields[0];
    const value = chance(0.5) ? known : A;
    const name = sql`${own.id}`.as(pick(['email', 'phone', 'name']));
    const isName = chance(0.3);
    if (value !== 'plain-a' && (isName || kind !== 'users')) secretForPlain = true;
    const used = isName ? name : column;
    let query = d
      .select({
        e: isName || chance(0.3) ? sql`${used}::text`.as('e') : used,
        ...(isName ? { name } : {}),
      })
      .from(own.ref);
    if (chance(0.3))
      query = query.where(chance(0.5) ? eq(used, value) : sql`${used}::text = ${value}`);
    if (isName && chance(0.3)) query = query.orderBy(chance(0.5) ? name : sql`${name}::text`);
    query = isName || chance(0.7) ? query.limit(1) : query;
    for (let i = 0; isName || chance(i === 0 ? 0.6 : 0.3); i++) {
      if (i > 2) break;
      const sub = query.as(pick(['s', 'users', 'o']));
      const cte = d.$with('c').as(query);
      const other = table(pick(['contacts', 'orgs']), pick(['p', 'contacts']));
      const inner = query;
      query = pick([
        () => d.select({ e: sub.e }).from(sub),
        () => d.with(cte).select({ e: cte.e }).from(cte),
        () => d.select({ e: sub.e }).from(other.ref).crossJoin(sub),
        () => d.select({ e: sub.e }).from(sub).crossJoin(other.ref),
        () =>
          d
            .select({ e: sub.e })
            .from(other.ref)
            .leftJoinLateral(sub, sql`true`),
        () =>
          isName || i > 0
            ? d.select({ e: sub.e }).from(sub)
            : d.select({ e: t.contacts.email }).from(t.contacts).unionAll(inner),
      ])();
      if (isName && chance(0.6)) break;
    }
    return query.limit(1);
  };

  /**
   * The same in SQL text: a subquery, or the "on" of a join, that does not see
   * the table beside it. The name of that table is an alias of `users` outside.
   */
  const strayText = (): any => {
    const other = pick([leads, leads, t.contacts]);
    const { email } = other;
    const sub = d
      .select({ e: sql`${email}::text`.as('e') })
      .from(t.orgs)
      .innerJoin(t.items, sql`true`)
      .limit(1)
      .as('s');
    return pick([
      () => sql`(select ${sub.e} from ${other} cross join ${sub} limit 1)`,
      () => sql`(select q.e from ${other}, (select ${email}::text as e) q limit 1)`,
      () =>
        sql`(select max(q.e) from ${t.items} left join lateral (select ${email}::text as e) q on true cross join ${other})`,
      () =>
        sql`(select count(${t.orgs.id})::int from ${t.items} left join ${t.orgs} on ${email}::text = 'plain-a' cross join ${other})`,
      () => sql`(select count(*)::int from ${other} where ${email} like 'plain%')`,
    ])();
  };
  const strayFilter = (): any => {
    const inner = stray();
    const value = pick([A, 'plain-a']);
    if (value === A) secretForPlain = true;
    return sql`(${inner})::text = ${value}`;
  };

  const condition = (seen: Source[], depth: number): any => {
    if (isStray && chance(0.4)) {
      return chance(0.5) ? exists(stray()) : strayFilter();
    }
    const { column, value } = field(seen);
    const simple = [
      () => eq(column, value),
      () => ne(column, value),
      () => isNotNull(column),
      () => eq(id(seen), id(seen)),
      () => sql`${column} = ${value}`,
      () => sql`${column}::text = ${value}`,
      () => inArray(column, [value, 'z']),
    ];
    if (depth > 2 || chance(isNarrow ? depth * 0.7 : 0.5)) return pick(simple)();
    const other = written();
    const inside = [...seen, other];
    const counted = d
      .$with('n', { n: sql`n`.as('n') })
      .as(sql`select count(*)::int as n from ${other.ref}`);
    const next = (list: Source[]): any => condition(list, depth + 1);
    return pick([
      () => and(next(seen), next(seen)),
      () => or(next(seen), next(seen)),
      () => exists(select(seen, depth + 1, 1).query),
      () => inArray(id(seen), d.select({ i: other.id }).from(other.ref).where(next(inside))),
      () => sql`exists (select 1 from ${other.ref} where ${next(inside)})`,
      () => sql`exists (${sql`select 1 from ${other.ref}`} where ${next(inside)})`,
      () => sql`exists (${sql`select 1 from ${other.ref}`}) and ${next(seen)}`,
      () => sql`(${next(seen)}) and exists (select 1 from ${other.ref}) and (${next(inside)})`,
      () => exists({ getSQL: () => sql`select 1 from ${other.ref} where ${next(inside)}` }),
      () => gt(d.$count(other.ref, next(inside)), 0),
      () => sql`${next(seen)} and 0 < (${sql`select count(*) from ${other.ref}`})`,
      () => exists({ getSQL: () => sql`select 1 from ${other.ref}` }),
      () => exists(d.with(counted).select({ n: counted.n }).from(counted).where(next(seen))),
    ])();
  };

  const value = (seen: Source[], depth: number): any => {
    const { column } = field(seen);
    const simple = [() => column, () => column, () => sql`${column}`, () => sql`${column}::text`];
    if (isStray && chance(0.6)) return chance(0.4) ? strayText() : sql`(${stray()})`;
    if (depth > 2 || chance(0.6)) return pick(simple)();
    const other = written();
    const inside = [...seen, other];
    const one = sql`select ${field(inside).column} from ${other.ref} where ${condition(inside, depth + 1)} order by ${other.id} limit 1`;
    return pick([
      () => d.$count(other.ref, condition(inside, depth + 1)),
      () => sql`(${one})`,
      () => sql`coalesce((${one})::text, 'none')`,
      () => sql`(${select(seen, depth + 1, 1).query})`,
      () => sql`coalesce(${select(seen, depth + 1, 1).query}, 'none')`,
      () => sql`(select count(*) from ${other.ref})`,
    ])();
  };

  /** A select with `width` fields, sorted, and what an outer query can read of it. */
  const select = (
    outer: Source[],
    depth: number,
    width: number,
  ): { query: any; fields: Field[] } => {
    let from = d;
    const own: Source[] = [];
    if (depth < 2 && chance(isNarrow ? 0.08 : 0.2)) {
      const name = pick(['c', 'c', 'users', 'contacts']);
      if (chance(0.5)) {
        const n = { n: sql`n`.as('n') };
        const text = sql`select count(*)::int as n from ${written().ref}`;
        const cte = d.$with(name, n).as(text);
        from = d.with(cte);
        own.push({ ref: cte, id: cte.n, fields: [{ column: cte.n, value: 2 }], name });
      } else {
        const inner = select([], depth + 1, 2);
        const cte = d.$with(name).as(inner.query);
        from = d.with(cte);
        const fields = inner.fields.map((f, i) => ({ ...f, column: cte[`f${i}`] }));
        own.push({ ref: cte, id: cte.i, fields, name });
      }
    }
    own.push(another(own));
    if (chance(0.3)) own.reverse();
    const chosen: Field[] = [];
    const joined: ((query: any) => any)[] = [];
    if (own.length === 1 && chance(isNarrow ? 0.15 : 0.5)) {
      if (depth < 2 && chance(0.35)) {
        const isLateral = chance(0.5);
        const inner = select(isLateral ? [...outer, ...own] : [], depth + 1, 2);
        const name = pick(['s', 'users', 'contacts']);
        const sub = inner.query.as(name);
        const fields = inner.fields.map((f, i) => ({ ...f, column: sub[`f${i}`] }));
        own.push({ ref: sub, id: sub.i, fields, name });
        joined.push((q) => (isLateral ? q.leftJoinLateral(sub, sql`true`) : q.crossJoin(sub)));
      } else if (chance(0.15)) {
        const [a, b] = [written(), written()];
        own.push(a);
        joined.push((q) =>
          q.crossJoin(sql`${a.ref} cross join (select count(*) as one from ${b.ref}) q`),
        );
      } else {
        const other = another(own);
        own.push(other);
        const seen = [...outer, ...own];
        const on = condition(seen, depth + 1);
        joined.push((q) => (chance(0.5) ? q.innerJoin(other.ref, on) : q.leftJoin(other.ref, on)));
      }
    } else if (own.length === 2) {
      const [, second] = own;
      joined.push((q) => q.crossJoin(second.ref));
    }
    const seen = [...outer, ...own];
    const list: Record<string, any> = {};
    for (let i = 0; i < width; i++) {
      const made = chance(0.6) ? field(own) : undefined;
      const column = made?.column ?? sql`${value(seen, depth)}`.as(`f${i}`);
      chosen.push({ column, value: made?.value ?? 'plain-a' });
      list[`f${i}`] = column;
    }
    if (width > 1) list.i = own[0].id;
    let query = from.select(list).from(own[0].ref);
    for (const join of joined) query = join(query);
    if (chance(isNarrow ? 0.9 : 0.6)) query = query.where(condition(seen, depth));
    query = query.orderBy(...own.map((source) => source.id));
    if (width === 1) query = query.limit(1);
    return { query, fields: chosen };
  };

  if (isStray && chance(0.4)) {
    // A relational query. `sql` in it is text, so only whole subqueries are used.
    const levels = V1 ? ['d0', 'd1', 'd2', 'f0'] : ['users', 'contacts', 'orgs'];
    const level0 = () => pg.alias(t.contacts, pick(levels)).email;
    const inside = () =>
      chance(0.5) ? sql`${level0()}::text` : { getSQL: () => sql`${level0()}` };
    const text = () => (V1 ? strayText() : sql`(${stray()})`);
    const x = () => ({
      x: pick([() => sql`(${stray()})`, () => sql`concat(${inside()})`, text])().as('x'),
    });
    const level = () => {
      const where = chance(0.4) ? strayFilter() : undefined;
      return {
        columns: { id: true },
        ...(chance(0.6) ? { extras: x() } : {}),
        ...(where ? { where: V1 ? { RAW: where } : where } : {}),
      };
    };
    const root = pick(['users', 'users', 'orders', 'orgs', 'contacts']);
    const relations: Record<string, string> = { orders: 'user', orgs: 'users', contacts: 'user' };
    const isThrough = V1 && root === 'orgs' && chance(0.5);
    const relation = isThrough ? 'buyers' : (relations[root] ?? pick(['orders', 'contacts']));
    const inner: any = level();
    // A relation to one row takes no filter.
    if (relation === 'user') delete inner.where;
    return d.query[root].findMany({ ...level(), with: chance(0.6) ? { [relation]: inner } : {} });
  }
  const kind = random();
  if (kind < 0.75) return select([], 0, 3).query;
  if (kind < 0.8) {
    const make = () => {
      const own = table();
      const query = d.select({ x: field([own]).column }).from(own.ref);
      return query.where(condition([own], 1));
    };
    return make().unionAll(make());
  }
  // A write, what it returns, and what is in the ordinary columns afterwards.
  let result: unknown;
  await d
    .transaction(async (tx: any) => {
      const target = pick(['users', 'contacts']);
      const own = table(target, target);
      own.ref = t[target];
      d = tx;
      const seen = [own];
      const list = () => ({ i: own.id, x: sql`${value(seen, 1)}`, y: field(seen).column });
      const other = another(seen);
      const set = target === 'users' ? 'name' : 'email';
      const text = (scope: Source[]) => (chance(0.7) ? sql`${value(scope, 1)}` : 'new');
      const query = pick([
        () => tx.delete(own.ref).where(condition(seen, 0)).returning(list()),
        () =>
          tx
            .update(own.ref)
            .set({ [set]: text(seen) })
            .where(and(eq(own.id, 1), condition(seen, 0)))
            .returning(list()),
        () =>
          tx
            .update(own.ref)
            .set({ [set]: text([own, other]) })
            .from(other.ref)
            .where(and(eq(own.id, 1), eq(other.id, 1), condition([own, other], 0)))
            .returning({ i: own.id }),
        () =>
          tx
            .insert(own.ref)
            .values({ id: 1, [set]: 'x' })
            .onConflictDoUpdate({
              target: own.id,
              set: { [set]: text(seen) },
              ...(chance(0.5) ? { setWhere: condition(seen, 1) } : {}),
            })
            .returning(list()),
        () => {
          const name = sql`(${value([other], 1)})::text`.as('name');
          const rows = tx.select({ id: sql`${other.id} + 100`.as('id'), name }).from(other.ref);
          return tx.insert(t.orgs).select(rows.where(condition([other], 1)));
        },
      ])();
      const returned = await query;
      result = [
        Array.isArray(returned) ? returned : [],
        await tx.select({ n: t.orgs.name }).from(t.orgs).orderBy(t.orgs.id),
        await tx.select({ n: t.users.name }).from(t.users).orderBy(t.users.id),
        await tx.select({ e: t.contacts.email }).from(t.contacts).orderBy(t.contacts.id),
      ];
      throw ROLLBACK;
    })
    .catch((error: unknown) => {
      if (rootError(error) !== ROLLBACK) throw error;
    });
  return result;
}

const sorted = (value: any): string =>
  JSON.stringify(value, (_, inner) =>
    Array.isArray(inner) ? inner.map((row) => JSON.stringify(row)).sort() : inner,
  );
async function outcome(side: Side, number: number): Promise<{ value?: string; error?: any }> {
  side.sent.length = 0;
  secretForPlain = false;
  try {
    return { value: sorted(await run(number, side.db, { ...side.t, ...views.get(side) })) };
  } catch (error) {
    return { error: rootError(error) };
  }
}

let E: Side;
let P: Side;
beforeAll(async () => {
  [E, P] = await Promise.all([openSide(true), openSide(false)]);
  await Promise.all([fill(E), fill(P)]);
  for (const side of [E, P]) {
    await makeViews(side);
    // With a server, both sides use one database.
    await side.raw(`create table if not exists ${leadsName} (id int, email text); select 1`);
    await side.raw(`delete from ${leadsName}; select 1`);
    await side.raw(`insert into ${leadsName} values (1, 'plain-a'); select 1`);
  }
});
afterAll(async () => {
  for (const side of [E, P]) {
    await side?.raw(`drop table if exists ${leadsName}; select 1`);
    await side?.raw(`drop schema ${side.schema} cascade; select 1`);
    await side?.close();
  }
});

it(`${SHAPES} random query shapes from number ${first}`, { timeout: 600_000 }, async () => {
  const found: string[] = [];
  const seen = { same: 0, refused: 0, invalid: 0 };
  for (let number = first; number < first + SHAPES; number++) {
    const wanted = await outcome(P, number);
    const got = await outcome(E, number);
    const isRefused = got.error instanceof EncryptionError;
    let wrong: string | undefined;
    if (!secretForPlain && /SECRET/.test(sentText(E.sent))) wrong = 'plaintext sent';
    else if (got.value?.includes('dfe1.')) wrong = 'ciphertext returned';
    else if (got.error) {
      if (!isRefused && !wanted.error) wrong = `only PostgreSQL stopped it: ${got.error.message}`;
    } else if (wanted.error) wrong = `ordinary columns fail: ${wanted.error.message}`;
    else if (got.value !== wanted.value) wrong = `${got.value} instead of ${wanted.value}`;
    if (wrong) found.push(`${number}: ${wrong}\n  ${E.sent.map((q) => q.sql).join('\n  ')}`);
    else if (isRefused) seen[wanted.error ? 'invalid' : 'refused'] += 1;
    else seen[wanted.error ? 'invalid' : 'same'] += 1;
  }
  if (process.env.DFE_SHAPES) {
    process.stderr.write(`${JSON.stringify({ first, wrong: found.length, ...seen })}\n`);
  }
  expect(found.slice(0, 5).join('\n'), `${found.length} wrong`).toBe('');
  // The generator must not only make queries that are refused or invalid.
  expect(seen.same).toBeGreaterThan(SHAPES / 20);
});
