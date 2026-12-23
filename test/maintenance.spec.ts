import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createEncryption,
  DecryptionError,
  EncryptionConfigError,
  encryptionStatus,
  reencrypt,
} from '../src/index';
import { connect, type Connection, sentText } from './support/connect';
import { openSide } from './support/twin';

const { eq, inArray, sql } = orm;
const key = (n: number) => Buffer.alloc(32, n);
const [K1, K2] = [
  { id: 'k1', key: key(1) },
  { id: 'k2', key: key(2) },
];
const schema = `dfe_m_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const S = { searchable: true };
const table = (options: any, column: any = S) => {
  const enc = createEncryption(options);
  return pg.pgSchema(schema).table('t', {
    id: pg.bigint('id', { mode: 'bigint' }).primaryKey(),
    email: enc.text('email', column),
    ssn: enc.text('ssn'),
    changed: pg.integer('changed').$onUpdate(() => 99),
  });
};
const old = table({ keys: [K1], searchKey: key(9) });
const both = table({ keys: [K2, K1], searchKey: [key(8), key(9)] });
const now = table({ keys: [K2], searchKey: key(8) });

let c: Connection;
beforeAll(async () => {
  c = await connect();
  await c.raw(
    `create schema ${schema}; create table ${schema}.t(id bigint primary key, email json, ssn json, changed int); select 1`,
  );
});
beforeEach(async () => {
  await c.raw(`truncate ${schema}.t; select 1`);
  await c.db.insert(old).values(
    Array.from({ length: 25 }, (_, i) => ({
      id: 2n ** 60n + BigInt(i),
      email: i % 5 ? `u${i}-SECRET` : null,
      ssn: 's-SECRET',
    })),
  );
  c.sent.length = 0;
});
afterAll(async () => {
  await c.raw(`drop schema ${schema} cascade; select 1`);
  await c.close();
});

describe('reencrypt()', () => {
  it('moves every value to the new keys, in batches', async () => {
    expect((await encryptionStatus(c.db, both)).email).toEqual({
      values: 20,
      nulls: 5,
      keys: { k1: 20 },
      withoutHash: 0,
      otherSearchKey: 20,
      notEncrypted: 0,
    });
    const steps: number[] = [];
    const dry = await reencrypt(c.db, both, { dryRun: true });
    expect(dry).toMatchObject({ scanned: 25, updated: 25, skipped: 0, done: true });
    expect((await encryptionStatus(c.db, both)).ssn.keys).toEqual({ k1: 25 });
    const result = await reencrypt(c.db, both, {
      batchSize: 10,
      onProgress: (p) => steps.push(p.scanned),
    });
    expect(result).toMatchObject({ scanned: 25, updated: 25, skipped: 0, done: true });
    expect(steps).toEqual([10, 20, 25]);
    const status = await encryptionStatus(c.db, both);
    expect(status.email.otherSearchKey).toBe(0);
    expect([status.email.keys, status.ssn.keys]).toEqual([{ k2: 20 }, { k2: 25 }]);
    expect(sentText(c.sent)).not.toContain('SECRET');
    // The old keys are not needed any more, and "changed" was not touched.
    const rows = await c.db.select().from(now).orderBy(now.id);
    expect(rows[1]).toEqual({
      id: 2n ** 60n + 1n,
      email: 'u1-SECRET',
      ssn: 's-SECRET',
      changed: 99,
    });
    expect(await c.db.$count(now, eq(now.email, 'u7-SECRET'))).toBe(1);
    expect(await reencrypt(c.db, both)).toMatchObject({ scanned: 25, updated: 0 });
  });

  it('can stop and continue', async () => {
    const stop = new AbortController();
    const first = await reencrypt(c.db, both, {
      batchSize: 10,
      signal: stop.signal,
      onProgress: () => stop.abort(),
    });
    expect(first).toMatchObject({ scanned: 10, done: false });
    const second = await reencrypt(c.db, both, { batchSize: 10, after: first.cursor });
    expect(second).toMatchObject({ scanned: 15, updated: 15, done: true });
  });

  /** A db where `change` runs after every read of rows by reencrypt(). */
  const racing = (change: (n: number) => Promise<unknown>, times: number) => {
    let n = 0;
    return {
      execute: async (query: any) => {
        const result: any = await c.db.execute(query);
        const read = /^select/.test(c.sent[c.sent.length - 1].sql);
        if (read && n < times) await change(n++);
        return result;
      },
    };
  };
  const third = eq(old.id, 2n ** 60n + 3n);
  const write = (n: number) =>
    c.db
      .update(old)
      .set({ email: `newer${n}-SECRET` })
      .where(third);

  it('does not overwrite a row that changed in the meantime, and looks at it again', async () => {
    // Row 3 is changed after it was read, before it is written. Its other
    // column must not be left with the old key.
    expect(await reencrypt(racing(write, 1), both)).toMatchObject({ updated: 25, skipped: 0 });
    expect(await c.db.$count(both, eq(both.email, 'newer0-SECRET'))).toBe(1);
    const status = await encryptionStatus(c.db, both);
    expect([status.email.keys, status.ssn.keys]).toEqual([{ k2: 20 }, { k2: 25 }]);
  });

  it('gives up on a row that never stops changing, and counts it', async () => {
    const result = await reencrypt(racing(write, 99), both);
    expect(result).toMatchObject({ scanned: 25, updated: 24, skipped: 1, done: true });
    expect(await reencrypt(c.db, both)).toMatchObject({ updated: 1, skipped: 0 });
  });

  it('a row deleted in the meantime is not counted', async () => {
    const db = racing(() => c.db.delete(old).where(third), 1);
    expect(await reencrypt(db, both)).toMatchObject({ updated: 24, skipped: 0, done: true });
  });

  it('adds hashes to a column that became searchable, and applies a new "normalize"', async () => {
    await reencrypt(c.db, table({ keys: [K1], searchKey: key(9) }, {}));
    const status = await encryptionStatus(c.db, old);
    expect(status.email.withoutHash).toBe(20);
    const upper = table(
      { keys: [K1], searchKey: key(9) },
      { ...S, normalize: (v: string) => v.toUpperCase() },
    );
    await reencrypt(c.db, upper);
    expect(await c.db.$count(upper, eq(upper.email, 'U7-secret'))).toBe(1);
  });

  it('stops at a value it cannot read', async () => {
    await expect(reencrypt(c.db, now)).rejects.toThrow(DecryptionError);
    await c.raw(`update ${schema}.t set ssn = '"plain"' where id = ${2n ** 60n}; select 1`);
    expect((await encryptionStatus(c.db, old)).ssn.notEncrypted).toBe(1);
    const error: any = await reencrypt(c.db, both).catch((e) => e);
    expect(error.message).toMatch(/not encrypted by this package/);
    expect(error.message).not.toContain(String(2n ** 60n));
    expect(error.primaryKey).toEqual([String(2n ** 60n)]);
  });

  it('works with a primary key of two columns', async () => {
    const enc = createEncryption({ keys: [K2, K1] });
    const make = (e: any) =>
      pg
        .pgSchema(schema)
        .table('two', { a: pg.text('a'), b: pg.timestamp('b'), s: e.text('s') }, (t: any) => [
          pg.primaryKey({ columns: [t.a, t.b] }),
        ]);
    await c.raw(
      `create table ${schema}.two(a text, b timestamp(6), s json, primary key (a, b)); select 1`,
    );
    const [first, second] = [make(createEncryption({ keys: [K1] })), make(enc)];
    await c.db.insert(first).values(
      Array.from({ length: 12 }, (_, i) => ({
        a: `x${i % 3}`,
        b: orm.sql`timestamp '2026-01-01' + ${orm.sql.raw(String(i))} * interval '1 microsecond'`,
        s: String(i),
      })),
    );
    expect(await reencrypt(c.db, second, { batchSize: 1 })).toMatchObject({
      scanned: 12,
      updated: 12,
      done: true,
    });
  });

  it('checks its arguments', async () => {
    const none = pg.pgTable('t', { id: pg.integer('id').primaryKey() });
    const enc = createEncryption({ keys: [K1] });
    const noKey = pg.pgTable('t', { a: enc.text('a') });
    await expect(encryptionStatus(c.db, none)).rejects.toThrow(EncryptionConfigError);
    await expect(reencrypt(c.db, noKey)).rejects.toThrow(/primary key/);
    await expect(reencrypt(c.db, both, { batchSize: 0 })).rejects.toThrow(/batchSize/);
    await expect(reencrypt(c.db, both, { after: [1, 2] })).rejects.toThrow(/after/);
  });
});

describe('searchIndex', () => {
  it('is the index that PostgreSQL uses for eq and inArray', async () => {
    const side = await openSide(true);
    try {
      const { db, t, raw, schema } = side;
      const rows = Array.from({ length: 2000 }, (_, i) => ({ name: `n${i}`, email: `u${i}@x.io` }));
      await db.insert(t.users).values(rows);
      await raw(`analyze ${schema}.users; select 1`);
      const plan = async (where: any) => {
        const query = db.select({ id: t.users.id }).from(t.users).where(where);
        const result: any = await db.execute(sql`explain ${query.getSQL()}`);
        return JSON.stringify(result.rows ?? [...result]);
      };
      expect(await plan(eq(t.users.email, 'u7@x.io'))).toContain(`Scan using ${schema}_email`);
      const two = await plan(inArray(t.users.email, ['u7@x.io', 'u8@x.io']));
      expect(two).toMatch(new RegExp(`(Scan using|Index Scan on) ${schema}_email`));
    } finally {
      await side.raw(`drop schema ${side.schema} cascade; select 1`);
      await side.close();
    }
  });
});
