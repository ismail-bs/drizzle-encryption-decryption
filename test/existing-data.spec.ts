/**
 * The instructions of README.md and docs/QUERYING.md for tables that already
 * hold data: what goes wrong without the documented order, and that the
 * documented order gives the right result.
 */
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEncryption, encryptionStatus, reencrypt, searchIndex } from '../src/index';
import { connect, type Connection } from './support/connect';

const { eq, ne } = orm;
const key = (n: number) => Buffer.alloc(32, n);
const schema = `dfe_x_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const keys = [{ id: 'k1', key: key(1) }];
const table = (column: any, searchKey: any = key(9)) =>
  pg.pgSchema(schema).table(
    't',
    {
      id: pg.integer('id').primaryKey(),
      email: createEncryption({ keys, searchKey }).text('email', column),
    },
    (t) => (column.searchable ? [pg.uniqueIndex('t_email').on(searchIndex(t.email))] : []),
  );
const S = { searchable: true };
const exact = table(S);
const lower = table({ ...S, normalize: (email: string) => email.toLowerCase() });
const hash = `((split_part(email #>> '{}', '.', 2))::uuid)`;

let c: Connection;
const add = (t: any, rows: Record<number, string>) =>
  c.db.insert(t).values(Object.entries(rows).map(([id, email]) => ({ id: Number(id), email })));
const find = async (t: any, where: any): Promise<number[]> =>
  (await c.db.select({ id: t.id }).from(t).where(where).orderBy(t.id)).map((r: any) => r.id);
const message = async (query: PromiseLike<unknown>): Promise<string> => {
  try {
    await query;
  } catch (error: any) {
    return String(error.cause?.message ?? error.message);
  }
  return 'no error';
};

beforeAll(async () => {
  c = await connect();
  await c.raw(`create schema ${schema}; select 1`);
});
beforeEach(async () => {
  await c.raw(
    `drop table if exists ${schema}.t; create table ${schema}.t(id int primary key, email json); select 1`,
  );
});
afterAll(async () => {
  await c.raw(`drop schema ${schema} cascade; select 1`);
  await c.close();
});

describe('changing "normalize" on a table with data', () => {
  it('gives wrong searches and duplicates until reencrypt() has run', async () => {
    await c.raw(`create unique index t_email on ${schema}.t (${hash}); select 1`);
    await add(exact, { 1: 'Ada@x.com', 2: 'bob@x.com' });
    expect(await find(lower, eq(lower.email, 'Ada@x.com'))).toEqual([]);
    expect(await find(lower, ne(lower.email, 'Ada@x.com'))).toEqual([1, 2]);
    // encryptionStatus() cannot see it, a dry run can.
    expect((await encryptionStatus(c.db, lower)).email).toMatchObject({
      withoutHash: 0,
      otherSearchKey: 0,
    });
    expect((await reencrypt(c.db, lower, { dryRun: true })).updated).toBe(1);

    await reencrypt(c.db, lower);
    expect((await reencrypt(c.db, lower, { dryRun: true })).updated).toBe(0);
    expect(await find(lower, eq(lower.email, 'ADA@x.com'))).toEqual([1]);
    expect(await find(lower, ne(lower.email, 'ADA@x.com'))).toEqual([2]);
  });
  it('stops at a value that becomes equal to another one, and names the row', async () => {
    await c.raw(`create unique index t_email on ${schema}.t (${hash}); select 1`);
    await add(exact, { 1: 'ada@x.com', 2: 'ADA@x.com' });
    await expect(reencrypt(c.db, lower)).rejects.toMatchObject({ primaryKey: ['2'] });
  });
});

describe('a new search key after the old one was lost', () => {
  it('finds nothing until reencrypt() has run, and encryptionStatus() shows it', async () => {
    const lost = table(S, key(8));
    await add(exact, { 1: 'ada@x.com' });
    expect(await find(lost, eq(lost.email, 'ada@x.com'))).toEqual([]);
    expect((await encryptionStatus(c.db, lost)).email.otherSearchKey).toBe(1);
    await reencrypt(c.db, lost);
    expect(await find(lost, eq(lost.email, 'ada@x.com'))).toEqual([1]);
  });
});

describe('making a column with data searchable', () => {
  it('is an error, never a wrong result, until reencrypt() has run', async () => {
    await add(table({}), { 1: 'ada@x.com', 2: 'bob@x.com' });
    const uuid = /invalid input syntax for type uuid: ""/;
    expect(await message(find(exact, eq(exact.email, 'ada@x.com')))).toMatch(uuid);
    const index = `create unique index t_email on ${schema}.t (${hash}); select 1`;
    expect(await message(c.raw(index))).toMatch(uuid);

    await reencrypt(c.db, exact);
    expect((await encryptionStatus(c.db, exact)).email.withoutHash).toBe(0);
    await c.raw(index);
    expect(await find(exact, eq(exact.email, 'ada@x.com'))).toEqual([1]);
    // A server that still has the old schema cannot store a value without a hash.
    expect(await message(add(table({}), { 3: 'eve@x.com' }))).toMatch(uuid);
  });
});
