/** Values that are easy to damage: changed by the application's own functions, very long, or null in JSON. */
import { PGlite } from '@electric-sql/pglite';
import { eq, sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createEncryption,
  createKeyProvider,
  encryptionStatus,
  reencrypt,
  type EncryptedColumnOptions,
} from '../src/index';

const key = (n: number) => Buffer.alloc(32, n);
const client = new PGlite();
const db = drizzle({ client });
afterAll(() => client.close());
const keys = (...ids: number[]) => ids.map((n) => ({ id: `k${n}`, key: key(n) }));
const encryption = (...ids: number[]) =>
  createEncryption({ keys: keys(...ids), searchKey: key(9) });

describe('"normalize" that changes its argument', () => {
  const byDay: EncryptedColumnOptions = {
    searchable: true,
    normalize: (day: Date) => {
      day.setUTCHours(0, 0, 0, 0);
      return day;
    },
  };
  const table = (...ids: number[]) => {
    const enc = encryption(...ids);
    return pg.pgTable('days', {
      id: pg.integer('id').primaryKey(),
      at: enc.date('at', byDay),
      copy: enc.date('copy'),
      raw: enc.bytes('raw', {
        searchable: true,
        normalize: (bytes: Uint8Array) => bytes.fill(0),
      }),
    });
  };
  it('changes neither the stored value nor the one of the caller', async () => {
    await client.exec('create table days (id int primary key, at json, copy json, raw json)');
    const old = table(1);
    const at = new Date('2026-05-05T13:45:59.123Z');
    const raw = Buffer.from([1, 2, 3]);
    await db.insert(old).values({ id: 1, at, copy: at, raw });
    expect([at.toISOString(), raw]).toEqual(['2026-05-05T13:45:59.123Z', Buffer.from([1, 2, 3])]);
    const row = { id: 1, at, copy: at, raw };
    expect(await db.select().from(old)).toEqual([row]);
    const search = new Date('2026-05-05T20:00:00.000Z');
    expect(await db.select().from(old).where(eq(old.at, search))).toEqual([row]);
    expect(search.toISOString()).toBe('2026-05-05T20:00:00.000Z');
    expect(await reencrypt(db, table(2, 1))).toMatchObject({ updated: 1 });
    expect(await db.select().from(table(2))).toEqual([row]);
  });
});

it('values of several megabytes can be read, searched and moved to a new key', async () => {
  await client.exec('create table big (id int primary key, body json, note json)');
  const table = (...ids: number[]) => {
    const enc = encryption(...ids);
    return pg.pgTable('big', {
      id: pg.integer('id').primaryKey(),
      body: enc.bytes('body', { searchable: true }),
      note: enc.text('note'),
    });
  };
  const row = { id: 1, body: Buffer.alloc(6_000_000, 7), note: 'dfe1.'.repeat(1_200_000) };
  const old = table(1);
  await db.insert(old).values(row);
  const [found] = await db.select().from(old).where(eq(old.body, row.body));
  expect(row.body.equals(found!.body!) && found!.note === row.note).toBe(true);
  expect(await reencrypt(db, table(2, 1))).toMatchObject({ updated: 1, done: true });
  const [moved] = await db.select().from(table(2));
  expect(row.body.equals(moved!.body!) && moved!.note === row.note).toBe(true);
  // An ordinary text of that size passes the check of the results.
  const [plain] = await db.select({ t: sql<string>`repeat('dfe1.a-', 900000)` }).from(old);
  expect(plain!.t.length).toBe(6_300_000);
}, 60_000);

describe('reencrypt() with unusual primary keys', () => {
  const run = async (name: string, column: string, more: string, values: string[], define: any) => {
    await client.exec(`create table "${name}" ("${column}" ${more}, s json)`);
    const table = (...ids: number[]) =>
      pg.pgTable(name, {
        id: define(column).primaryKey(),
        s: encryption(...ids).text('s', { context: 'x.s' }),
      });
    // Written as SQL, so that no driver touches the key.
    const stored = await client.query<{ s: string }>(`select s from seed order by id`);
    await client.exec(`delete from "${name}"`);
    for (const [i, value] of values.entries()) {
      const { s } = stored.rows[i % stored.rows.length]!;
      await client.query(`insert into "${name}" values (${value}, $1)`, [JSON.stringify(s)]);
    }
    const result = await reencrypt(db, table(2, 1), { batchSize: 1 });
    return { result, keys: (await encryptionStatus(db, table(2, 1))).s!.keys };
  };
  it('moves every row', async () => {
    await client.exec(`create table seed (id int primary key, s json);
      create domain word as text not null;
      create type "Odd type" as enum ('a', 'b')`);
    const seed = pg.pgTable('seed', {
      id: pg.integer('id').primaryKey(),
      s: encryption(1).text('s', { context: 'x.s' }),
    });
    await db.insert(seed).values([1, 2, 3].map((id) => ({ id, s: `s${id}` })));
    const text = (name: string) => pg.text(name);
    const cases: [string, string, string, string[]][] = [
      ['long', 'k'.repeat(70), 'text primary key', [`'x'`, `'y'`, `'z'`]],
      ['chars', 'id', 'char(5) primary key', [`'abc'`, `'abd'`, `'b'`]],
      ['bits', 'id', 'bit(4) primary key', [`'0001'`, `'0011'`]],
      ['documents', 'id', 'jsonb primary key', [`'"a"'`, `'{"b": 1}'`, `'3'`]],
      ['domains', 'id', `text primary key, d word default 'x'`, [`'a', 'x'`, `'b', 'x'`]],
      ['kinds', 'id', '"Odd type" primary key', [`'a'`, `'b'`]],
      [
        'moments',
        'id',
        'timestamptz primary key',
        [`'2026-01-01 00:00:00.000001+00'`, `'infinity'`],
      ],
      // Names that the query of reencrypt() gives to its own results.
      ['first', 'k0', 'int primary key', ['10', '9', '2', '1']],
      ['second', 'v0', 'int primary key', ['3', '10', '9', '2', '1']],
      ['third', 'exact', 'int primary key', ['10', '9', '2', '1']],
      ['floats', 'id', 'float8 primary key', ['0.1', `'NaN'`, '1e300']],
    ];
    for (const [name, column, more, values] of cases) {
      const { result, keys: left } = await run(name, column, more, values, text);
      const all = { scanned: values.length, updated: values.length, skipped: 0, done: true };
      expect({ name, ...result }).toMatchObject({ name, ...all });
      expect({ name, left }).toEqual({ name, left: { k2: values.length } });
    }
  });
  it('stops with an error instead of leaving rows out', async () => {
    const seed = pg.pgTable('seed', {
      id: pg.integer('id').primaryKey(),
      s: encryption(2, 1).text('s', { context: 'x.s' }),
    });
    for (const after of [null, undefined, NaN, Buffer.from('a'), {}, new Date(NaN)]) {
      await expect(reencrypt(db, seed, { after: [after] })).rejects.toThrow(/"after" must be/);
    }
    expect(await reencrypt(db, seed, { after: [2] })).toMatchObject({ scanned: 1, updated: 1 });
    // The database has no primary key, whatever the schema says.
    await client.exec(`create table loose (id int, s json);
      insert into loose select null, s from seed limit 1`);
    const loose = pg.pgTable('loose', {
      id: pg.integer('id').primaryKey(),
      s: encryption(2, 1).text('s', { context: 'x.s' }),
    });
    await expect(reencrypt(db, loose)).rejects.toThrow(/is null, or its text form/);
    // A server that shortens floats.
    await client.exec('set extra_float_digits = 0');
    const floats = pg.pgTable('floats', {
      id: pg.text('id').primaryKey(),
      s: encryption(3, 2).text('s', { context: 'x.s' }),
    });
    await client.exec('update floats set id = 0.1::float8 + 0.2::float8 where id = 0.1');
    await expect(reencrypt(db, floats)).rejects.toThrow(/is not exact/);
    await client.exec('reset extra_float_digits');
  });
});

it('counts key ids that are also names in JavaScript', async () => {
  await client.exec('create table ids (id int primary key, s json)');
  const table = (id: string) =>
    pg.pgTable('ids', {
      id: pg.integer('id').primaryKey(),
      s: createEncryption({ keys: [{ id, key: key(1) }] }).text('s'),
    });
  await db.insert(table('constructor')).values({ id: 1, s: 'x' });
  await db.insert(table('__proto__')).values({ id: 2, s: 'x' });
  const { s } = await encryptionStatus(db, table('k1'));
  expect(Object.entries(s!.keys).sort()).toEqual([
    ['__proto__', 1],
    ['constructor', 1],
  ]);
});

describe('key provider', () => {
  it('remembers a key that was gone for a while', async () => {
    const loads = [keys(1), keys(2), [{ id: 'k1', key: key(5) }]];
    const errors: unknown[] = [];
    const provider = createKeyProvider({
      load: () => loads.shift()!,
      onError: (error) => errors.push(error),
    });
    await provider.ready();
    await provider.refresh();
    await expect(provider.refresh()).rejects.toThrow(/"k1" now has other bytes/);
  });
  it('copies a search key that is a plain Uint8Array', async () => {
    const searchKeys = [new Uint8Array(32).fill(9), new Uint8Array(32).fill(9)];
    const provider = createKeyProvider({
      load: () => ({ keys: keys(1), searchKey: searchKeys.shift() as Buffer }),
    });
    const [first] = searchKeys;
    await provider.ready();
    first!.fill(0);
    searchKeys[0] = new Uint8Array(32).fill(9);
    await provider.refresh();
  });
});
