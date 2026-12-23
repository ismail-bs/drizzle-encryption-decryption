/** Definitions of columns, and what a whole table does with them. */
import { PGlite } from '@electric-sql/pglite';
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { describe, expect, it, vi } from 'vitest';
import {
  createEncryption,
  createKeyProvider,
  DecryptionError,
  encryptedCheck,
  EncryptionConfigError,
  EncryptionError,
  encryptionStatus,
  excluded,
  KeysUnavailableError,
  reencrypt,
  searchIndex,
} from '../src/index';
import { infoOf, install } from '../src/guard';
import { V1 } from './support/connect';
import { rootError } from './support/twin';

const { eq, sql } = orm;
const key = (n: number) => Buffer.alloc(32, n);
const keys = [{ id: 'k1', key: key(1) }];
const enc = createEncryption({ keys, searchKey: key(9) });
const id = () => pg.integer('id').primaryKey();
const HASH = `(((split_part((email #>> '{}'), '.', 2))::uuid))`;

async function open(ddl: string, config: any = {}): Promise<{ db: any; c: PGlite; rows: any }> {
  const c = new PGlite();
  await c.exec(ddl);
  const rows = async (text: string) => (await c.query<any>(text)).rows;
  return { db: drizzle({ client: c, ...config }), c, rows };
}
const failure = async (query: PromiseLike<unknown>): Promise<any> => {
  try {
    await query;
  } catch (error) {
    return rootError(error);
  }
  throw new Error('did not fail');
};

describe('createEncryption()', () => {
  it('refuses wrong options', () => {
    const make = (options: any) => () => createEncryption(options);
    expect(make(undefined)).toThrow(EncryptionConfigError);
    expect(make({})).toThrow(/either "keys" or "keyProvider"/);
    expect(make({ keys, keyProvider: {} })).toThrow(/either/);
    expect(make({ keyProvider: {} })).toThrow(/createKeyProvider/);
    expect(make({ keys, secret: 'x' })).toThrow(/Unknown option "secret"/);
    expect(make({ keys: [{ id: 'k1', key: 'short' }] })).toThrow(/32 random bytes/);
    const keyProvider = createKeyProvider({ load: async () => ({ keys }) });
    expect(make({ keyProvider, searchKey: key(9) })).toThrow(/from its load/);
  });

  it('refuses wrong column options', () => {
    expect(() => enc.text('a', { search: true } as any)).toThrow(/Unknown option "search"/);
    expect(() => enc.json('a', { searchable: true })).toThrow(/json column cannot be searchable/);
    expect(() => enc.text('a', { normalize: 'x' as any, searchable: true })).toThrow(/function/);
    expect(() => enc.text('a', { normalize: (v) => v })).toThrow(/searchable: true/);
    expect(() => enc.text('a', { context: '' })).toThrow(/context/);
    expect(() => createEncryption({ keys }).text('a', { searchable: true })).toThrow(/searchKey/);
  });

  it('refuses column features that would store plaintext or cannot work', () => {
    const column: any = () => enc.text('a', { searchable: true });
    for (const name of [
      'default',
      'array',
      'unique',
      'primaryKey',
      'references',
      'generatedAlwaysAs',
    ]) {
      expect(() => column()[name]('SECRET')).toThrow(EncryptionConfigError);
      expect(() => column()[name]('SECRET')).not.toThrow(/SECRET/);
    }
  });

  it('refuses a table of another copy of drizzle-orm', () => {
    const builder: any = enc.text('a');
    expect(() => builder.build({})).toThrow(/another copy of drizzle-orm/);
  });

  it('checks that the dialect has the methods it needs', () => {
    expect(() => install({})).toThrow(/version of drizzle-orm is not supported/);
  });

  it('searchIndex() and encryptedCheck() need the right column', () => {
    const table = pg.pgTable('t', { a: pg.text('a'), b: enc.text('b') });
    expect(() => searchIndex(table.a)).toThrow(/encrypted column/);
    expect(() => searchIndex(table.b)).toThrow(/searchable/);
    expect(() => encryptedCheck('c', table.a)).toThrow(/encrypted column/);
  });
});

describe('keys at run time', () => {
  it('reads keys given as functions only when a value needs them', async () => {
    let reads = 0;
    const lazy = createEncryption({
      keys: () => (reads++, keys),
      searchKey: () => key(9),
    });
    const t = pg.pgTable(
      't',
      { id: id(), email: lazy.text('email', { searchable: true }) },
      (c) => [pg.index('i').on(searchIndex(c.email))],
    );
    pg.getTableConfig(t);
    const { db } = await open('create table t(id int primary key, email json)');
    expect(reads).toBe(0);
    await db.insert(t).values({ id: 1, email: 'x' });
    expect(await db.select().from(t).where(eq(t.email, 'x'))).toEqual([{ id: 1, email: 'x' }]);
    expect(reads).toBe(1);
  });

  it('uses the keys of a provider, also after they changed', async () => {
    let list = keys;
    let allow = () => {};
    let wait: Promise<void> | undefined = new Promise((resolve) => (allow = resolve));
    const provider = createKeyProvider({
      load: async () => {
        await wait;
        return { keys: list, searchKey: key(9) };
      },
    });
    const e = createEncryption({ keyProvider: provider });
    const t = pg.pgTable('t', { id: id(), email: e.text('email', { searchable: true }) });
    const { db, rows } = await open('create table t(id int primary key, email json)');
    expect(await failure(db.insert(t).values({ id: 1, email: 'x' }))).toBeInstanceOf(
      KeysUnavailableError,
    );
    allow();
    wait = undefined;
    await provider.ready();
    await db.insert(t).values({ id: 1, email: 'x' });
    list = [{ id: 'k2', key: key(2) }, ...keys];
    await provider.refresh();
    await db.insert(t).values({ id: 2, email: 'x' });
    const stored = await rows(`select email #>> '{}' as e from t order by id`);
    expect(stored.map((r: any) => r.e.split('.')[3])).toEqual(['k1', 'k2']);
    expect(await db.$count(t, eq(t.email, 'x'))).toBe(2);
  });
});

describe('stored values', () => {
  it('keeps every value type, null and undefined', async () => {
    const t = pg.pgTable('t', {
      id: id(),
      s: enc.text(),
      n: enc.number('n', { searchable: true }),
      b: enc.boolean('b', { searchable: true }),
      i: enc.bigint('i', { searchable: true }),
      d: enc.date('d', { searchable: true }),
      y: enc.bytes('y', { searchable: true }),
      j: enc.json<{ a: number[] }>('j'),
    });
    const { db, rows } = await open(
      'create table t(id int primary key, s json, n json, b json, i json, d json, y json, j json)',
    );
    const row = {
      id: 1,
      s: `ä🙂"'\\ \n${'x'.repeat(100_000)}`,
      n: -0.1,
      b: false,
      i: 10n ** 30n,
      d: new Date(5),
      y: Buffer.from([0, 255]),
      j: { a: [1] },
    };
    const none = { id: 2, s: '', n: 0, b: true, i: 0n, d: null, y: Buffer.alloc(0), j: null };
    expect(await db.insert(t).values([row, none]).returning()).toEqual([row, none]);
    for (const name of ['n', 'b', 'i', 'd', 'y'] as const) {
      expect(await db.$count(t, eq((t as any)[name], row[name] as any))).toBe(1);
    }
    expect(await db.$count(t, eq(t.n, -0))).toBe(1); // -0 finds 0
    const raw = JSON.stringify(await rows('select * from t'));
    expect(raw.match(/dfe1\./g)).toHaveLength(12);
  });

  it('normalizes for the search only', async () => {
    const options = { searchable: true, normalize: (v: string) => v.trim().toLowerCase() };
    const t = pg.pgTable('t', { id: id(), email: enc.text('email', options) });
    const { db } = await open(
      `create table t(id int primary key, email json); create unique index u on t (${HASH})`,
    );
    await db.insert(t).values({ id: 1, email: 'Ada@X.io ' });
    expect(await db.select().from(t).where(eq(t.email, 'ada@x.IO'))).toEqual([
      { id: 1, email: 'Ada@X.io ' },
    ]);
    const twice = await failure(db.insert(t).values({ id: 2, email: 'ADA@x.io' }));
    expect(twice.message).toMatch(/unique/);
    const bad = pg.pgTable('t', {
      id: id(),
      email: enc.text('email', { searchable: true, normalize: () => undefined }),
    });
    expect(await failure(db.insert(bad).values({ id: 3, email: 'x' }))).toBeInstanceOf(
      EncryptionError,
    );
  });

  it('binds a value to its table and column; "context" keeps it readable after a rename', async () => {
    const t = pg.pgTable('t', { id: id(), a: enc.text('a'), b: enc.text('b') });
    const { db, c } = await open('create table t(id int primary key, a json, b json)');
    await db.insert(t).values({ id: 1, a: 'x' });
    await c.exec('update t set b = a');
    expect(await failure(db.select({ b: t.b }).from(t))).toBeInstanceOf(DecryptionError);
    const renamed = pg.pgTable('t', { b: enc.text('b', { context: 't.a' }) });
    expect(await db.select().from(renamed)).toEqual([{ b: 'x' }]);
  });

  it('reports damaged values and values written without the package', async () => {
    const t = pg.pgTable('t', { id: id(), a: enc.text('a') });
    const { db, c } = await open('create table t(id int primary key, a json)');
    await db.insert(t).values({ id: 1, a: 'x' });
    await c.exec(`update t set a = to_json(overlay(a #>> '{}' placing 'AAAA' from 20))`);
    expect(await failure(db.select().from(t))).toBeInstanceOf(DecryptionError);
    await c.exec(`update t set a = '"plain-SECRET"'`);
    const error = await failure(db.select().from(t));
    expect(error.message).toMatch(/not encrypted by this package/);
    expect(error.message).not.toContain('SECRET');
  });

  it('searching a column whose rows were written before it was searchable is an error', async () => {
    const before = pg.pgTable('t', { id: id(), a: enc.text('a') });
    const after = pg.pgTable('t', { id: id(), a: enc.text('a', { searchable: true }) });
    const { db } = await open('create table t(id int primary key, a json)');
    await db.insert(before).values({ id: 1, a: 'x' });
    expect((await failure(db.select().from(after).where(eq(after.a, 'x')))).message).toMatch(
      /uuid/,
    );
  });

  it('calls default and update functions as often as Drizzle, and encrypts the result', async () => {
    let made = 0;
    let updated = 0;
    const t = pg.pgTable('t', {
      id: id(),
      a: enc.text('a').$defaultFn(() => `d${++made}`),
      b: enc.text('b').$onUpdate(() => `u${++updated}`),
      // As in plain Drizzle, a function that returns undefined gives null.
      p: pg.text('p').$defaultFn((() => {}) as any),
    });
    const { db } = await open(
      "create table t(id int primary key, a json, b json, p text default 'z')",
    );
    await db.insert(t).values([{ id: 1 }, { id: 2, a: 'own' }]);
    expect([made, updated]).toEqual([1, 2]);
    await db.update(t).set({ a: 'x' }).where(eq(t.id, 1));
    expect(updated).toBe(3);
    expect(await db.select().from(t).orderBy(t.id)).toEqual([
      { id: 1, a: 'x', b: 'u3', p: null },
      { id: 2, a: 'own', b: 'u2', p: null },
    ]);
  });

  it('works in two schemas with the same table name', async () => {
    const make = (name: string) =>
      pg.pgSchema(name).table('t', { id: id(), email: enc.text('email', { searchable: true }) });
    const [a, b] = [make('s1'), make('s2')];
    const { db } = await open(
      ['s1', 's2']
        .map((s) => `create schema ${s}; create table ${s}.t(id int primary key, email json);`)
        .join(''),
    );
    await db.insert(a).values({ id: 1, email: 'x' });
    await db.insert(b).values({ id: 1, email: 'x' });
    const joined = db.select({ a: a.email, b: b.email }).from(a).innerJoin(b, eq(a.id, b.id));
    expect(await joined.where(eq(b.email, 'x'))).toEqual([{ a: 'x', b: 'x' }]);
    // Bound to the schema too: the hashes differ, so comparing them is refused.
    expect(await failure(db.select().from(a).innerJoin(b, eq(a.email, b.email)))).toBeInstanceOf(
      EncryptionError,
    );
  });

  it('works with automatic snake_case names', async () => {
    const table: any = V1 ? (pg as any).snakeCase.table : pg.pgTable;
    const people = table('people', {
      userId: pg.integer().primaryKey(),
      // 0.45 converts names while a query is built, so it needs them here.
      workEmail: V1 ? enc.text({ searchable: true }) : enc.text('work_email', { searchable: true }),
      homePhone: V1 ? enc.text() : enc.text('home_phone'),
    });
    const { db } = await open(
      `create table people(user_id int primary key, work_email json, home_phone json);
       create unique index u on people (((split_part((work_email #>> '{}'), '.', 2))::uuid))`,
      V1 ? {} : { casing: 'snake_case' },
    );
    await db.insert(people).values({ userId: 1, workEmail: 'x', homePhone: '1' });
    await db
      .insert(people)
      .values({ userId: 2, workEmail: 'x', homePhone: '2' })
      .onConflictDoUpdate({
        target: people.workEmail,
        set: { homePhone: V1 ? excluded(people.homePhone) : sql`excluded.home_phone` },
      });
    expect(await db.select().from(people).where(eq(people.workEmail, 'x'))).toEqual([
      { userId: 1, workEmail: 'x', homePhone: '2' },
    ]);
    expect((await encryptionStatus(db, people)).homePhone.keys).toEqual({ k1: 1 });
    expect(await reencrypt(db, people)).toMatchObject({ scanned: 1, updated: 0, done: true });
  });

  // Not it.skipIf(): a skipped test makes the version matrix fail on purpose.
  if (!V1) {
    it('0.45: refuses names that "casing" would convert', async () => {
      // The values would be bound to "p.workEmail", and unreadable after the
      // column gets its real name, or with Drizzle 1.0.
      const make = (options: any) =>
        pg.pgTable('p', { id: id(), workEmail: enc.text(options), a: enc.text() });
      const { db } = await open('create table p(id int primary key, work_email json, a json)', {
        casing: 'snake_case',
      });
      for (const query of [
        db.insert(make({})).values({ id: 1, workEmail: 'x' }),
        db.select().from(make({})),
      ]) {
        expect((await failure(query)).message).toMatch(/enc\.text\('work_email'\)/);
      }
      const bound = make({ context: 'p.work_email' });
      await db.insert(bound).values({ id: 1, workEmail: 'x', a: 'y' });
      expect(await db.select().from(bound)).toEqual([{ id: 1, workEmail: 'x', a: 'y' }]);
    });
  }

  it('binds a value to one column only, also with dots in names', async () => {
    const one = pg.pgSchema('a').table('b.c', { x: enc.text('x') });
    const two = pg.pgSchema('a.b').table('c', { x: enc.text('x') });
    const infos = [one.x, two.x].map((column) => infoOf(column)!);
    expect(infos.map((info) => info.context)).toEqual(['a.b\\.c.x', 'a\\.b.c.x']);
    expect(() => infos[0].open(infos[1].seal('v'))).toThrow(DecryptionError);
  });

  it('a search key that is not set stops the write', async () => {
    // For example an environment variable that is missing in production.
    const unset = createEncryption({ keys: () => keys, searchKey: () => undefined as any });
    const t = pg.pgTable('t', { id: id(), a: unset.text('a', { searchable: true }) });
    const { db, rows } = await open('create table t(id int primary key, a json)');
    const byPlaceholder = eq(t.a, sql.placeholder('v'));
    for (const query of [
      () => db.insert(t).values({ id: 1, a: 'x' }),
      () => db.select().from(t).where(eq(t.a, 'x')),
      () => db.select().from(t).where(byPlaceholder).prepare('p').execute({ v: 'x' }),
    ]) {
      const error = await failure((async () => await query())());
      expect(error).toBeInstanceOf(EncryptionConfigError);
      expect(error.message).toMatch(/needs "searchKey"/);
    }
    expect(await rows('select * from t')).toEqual([]);

    // The same with a provider that was ready before the column was defined.
    const keyProvider = createKeyProvider({ load: () => ({ keys }) });
    await keyProvider.ready();
    const late = createEncryption({ keyProvider }).text('a', { searchable: true });
    const u = pg.pgTable('t', { id: id(), a: late });
    expect(await failure(db.insert(u).values({ id: 1, a: 'x' }))).toBeInstanceOf(
      EncryptionConfigError,
    );
  });

  it('a wrong search key is reported when values are read', async () => {
    const make = (n: number) =>
      pg.pgTable('t', {
        id: id(),
        a: createEncryption({ keys, searchKey: key(n) }).text('a', {
          searchable: true,
          context: 'wrong.search',
        }),
      });
    const { db } = await open('create table t(id int primary key, a json)');
    await db.insert(make(9)).values([
      { id: 1, a: 'x' },
      { id: 2, a: 'y' },
    ]);
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    expect(await db.select().from(make(8))).toHaveLength(2);
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/^[^"]*wrong\.search holds/), { type: 'Warning', code: 'DFE_KEY002' }],
    ]);
    warn.mockRestore();
    expect((await encryptionStatus(db, make(8))).a).toMatchObject({ otherSearchKey: 2 });
    await reencrypt(db, make(8));
    const fixed = make(8);
    expect(await db.$count(fixed, eq(fixed.a, 'x'))).toBe(1);
  });

  it('encryptedCheck() lets only encrypted values in, whoever writes', async () => {
    const t = pg.pgTable('t', { id: id(), a: enc.text('a') }, (c) => [
      encryptedCheck('a_enc', c.a),
    ]);
    const [check] = pg.getTableConfig(t).checks;
    const dialect: any = new pg.PgDialect();
    const text = dialect.sqlToQuery(check.value).sql;
    const { db, c } = await open(
      `create table t(id int primary key, a json, constraint a_enc check (${text}))`,
    );
    await db.insert(t).values([{ id: 1, a: 'x' }, { id: 2 }]);
    for (const plain of [
      'plain',
      'dfe1.plaintext',
      'dfe1.a text that is long enough to be a value',
    ]) {
      await expect(c.exec(`insert into t values (3, '"${plain}"')`)).rejects.toThrow(/a_enc/);
    }
    for (const json of ['null', '5', '{"a": 1}', '[]']) {
      await expect(c.exec(`insert into t values (3, '${json}')`)).rejects.toThrow(/a_enc/);
    }
  });
});

describe('rotation of the search key', () => {
  const S = { searchable: true };
  const during = createEncryption({ keys, searchKey: [key(8), key(9)] });
  const before = pg.pgTable('t', { id: id(), a: enc.text('a', S) });
  const t = pg.pgTable('t', { id: id(), a: during.text('a', S) });
  it('finds rows of both keys and refuses what would be wrong', async () => {
    const { db } = await open('create table t(id int primary key, a json)');
    await db.insert(before).values({ id: 1, a: 'x' });
    await db.insert(t).values([
      { id: 2, a: 'x' },
      { id: 3, a: 'y' },
      { id: 4, a: null },
    ]);
    const find = async (where: any) =>
      (await db.select({ id: t.id }).from(t).where(where).orderBy(t.id)).map((r: any) => r.id);
    expect(await find(eq(t.a, 'x'))).toEqual([1, 2]);
    expect(await find(orm.ne(t.a, 'x'))).toEqual([3]);
    expect(await find(orm.inArray(t.a, ['x', 'y']))).toEqual([1, 2, 3]);
    expect(await find(orm.notInArray(t.a, ['x']))).toEqual([3]);
    const prepared = db
      .select()
      .from(t)
      .where(eq(t.a, sql.placeholder('v')))
      .prepare('p');
    expect(await prepared.execute({ v: 'x' })).toHaveLength(2);
    const other = pg.alias(t, 'o');
    for (const query of [
      db.select({ n: orm.count() }).from(t).groupBy(t.a),
      db.select({ n: orm.countDistinct(t.a) }).from(t),
      db.select().from(t).innerJoin(other, eq(t.a, other.a)),
      db
        .select()
        .from(t)
        .where(orm.inArray(t.a, db.select({ a: t.a }).from(t))),
      db.insert(t).values({ id: 9, a: 'x' }).onConflictDoNothing({ target: t.a }),
    ]) {
      expect((await failure(query)).message).toMatch(/two search keys/);
    }
  });
});

describe('copies of a column', () => {
  const from = pg.pgTable('t', {
    id: id(),
    a: enc.text('a', { searchable: true }),
    b: enc.number('b'),
  });
  if ((from.a as any).toBuilder) {
    it('1.0: toBuilder() keeps the encryption, bound to the new table', async () => {
      const columns: any = Object.fromEntries(
        Object.entries(orm.getTableColumns(from)).map(([name, c]: any) => [name, c.toBuilder()]),
      );
      const copy: any = pg.pgTable('t_archive', columns);
      const { db, c } = await open('create table t_archive(id int primary key, a json, b json)');
      await db.insert(copy).values({ id: 1, a: 'x', b: 42 });
      expect(await db.select().from(copy).where(eq(copy.a, 'x'))).toEqual([
        { id: 1, a: 'x', b: 42 },
      ]);
      const { rows } = await c.query<any>('select a::text, b::text from t_archive');
      expect(rows[0].a).toMatch(/^"dfe1[.]/);
      expect(rows[0].b).toMatch(/^"dfe1[.]/);
      expect(() => (from.a as any).toBuilder({ name: 'c' })).not.toThrow();
      for (const more of [{ default: '' }, { unique: true }, { primaryKey: true }]) {
        expect(() => (from.a as any).toBuilder(more)).toThrow(EncryptionConfigError);
      }
    });
  }
  it('that lost the encryption neither write nor read', async () => {
    const column: any = from.a;
    const lost = new column.constructor(from, column.config);
    expect(() => lost.mapToDriverValue('SECRET')).toThrow(/lost its encryption/);
    expect(() => lost.mapFromDriverValue('dfe1')).toThrow(/lost its encryption/);
  });
});
