/**
 * Drivers that declare every text parameter as text, as the AWS Data API does.
 * PostgreSQL then does not adapt a value to the type next to it: "uuid = text"
 * and "bigint = text" are errors. All SQL of the package has to work there.
 */
import { PGlite } from '@electric-sql/pglite';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createEncryption, encryptionStatus, reencrypt, searchIndex } from '../src/index';

const key = (n: number) => Buffer.alloc(32, n);
const table = (keys: number[], searchKeys: number[]) => {
  const enc = createEncryption({
    keys: keys.map((n) => ({ id: `k${n}`, key: key(n) })),
    searchKey: searchKeys.map(key),
  });
  return pg.pgTable(
    't',
    {
      day: pg.timestamp('day', { mode: 'string' }).notNull(),
      level: pg.pgEnum('level', ['low', 'high'])('level').notNull(),
      email: enc.text('email', { searchable: true }),
      ssn: enc.text('ssn'),
    },
    (t) => [
      pg.primaryKey({ columns: [t.day, t.level] }),
      pg.uniqueIndex('t_email').on(searchIndex(t.email)),
    ],
  );
};
const server = new PGlite();
const db = drizzle(async (text, values, method) => {
  const strict = text.replace(/\$(\d+)/g, (name, n: string) =>
    typeof values[Number(n) - 1] === 'string' ? `${name}::text` : name,
  );
  const rowMode = method === 'all' ? ('array' as const) : undefined;
  const { rows } = await server.query(strict, values, { rowMode });
  return { rows };
});
const old = table([1], [8]);
const day = (n: number) => sql`${`2026-01-0${n} 10:00:00.123456`}::timestamp`;

beforeAll(async () => {
  await server.exec(`create type level as enum ('low', 'high');
    create table t (day timestamp, level level, email json, ssn json, primary key (day, level));
    create unique index t_email on t (((split_part((email #>> '{}'), '.', 2))::uuid))`);
  for (let n = 1; n <= 5; n++) {
    const level = sql`${n % 2 ? 'low' : 'high'}::level` as any;
    await db.insert(old).values({ day: day(n) as any, level, email: `u${n}`, ssn: `s${n}` });
  }
});
afterAll(() => server.close());

it('writes, reads and searches', async () => {
  const find = async (where: any) =>
    (await db.select({ e: old.email }).from(old).where(where)).map((row) => row.e).sort();
  expect(await find(eq(old.email, 'u2'))).toEqual(['u2']);
  expect(await find(and(ne(old.email, 'u2'), ne(old.email, 'u3')))).toEqual(['u1', 'u4', 'u5']);
  expect(await find(inArray(old.email, ['u1', 'u5', 'x']))).toEqual(['u1', 'u5']);
  const set = await db.update(old).set({ ssn: 'new' }).where(eq(old.email, 'u1')).returning();
  expect(set.map((row) => [row.email, row.ssn])).toEqual([['u1', 'new']]);
});

it('changes the keys of a table whose primary key is a timestamp and an enum', async () => {
  const both = table([2, 1], [9, 8]);
  expect(
    (await db.select().from(both).where(eq(both.email, 'u3'))).map((row) => row.email),
  ).toEqual(['u3']);
  const cursors: unknown[] = [];
  const onProgress = ({ cursor }: { cursor?: unknown[] }) => cursors.push(cursor);
  expect(await reencrypt(db, both, { batchSize: 2, onProgress })).toMatchObject({
    scanned: 5,
    updated: 5,
    skipped: 0,
    done: true,
  });
  expect(cursors[0]).toEqual(['2026-01-02 10:00:00.123456', 'high']);
  const status = await encryptionStatus(db, both);
  expect([status.email!.keys, status.ssn!.keys]).toEqual([{ k2: 5 }, { k2: 5 }]);
  const now = table([2], [9]);
  expect((await db.select().from(now).where(eq(now.email, 'u4'))).map((r) => r.ssn)).toEqual([
    's4',
  ]);
});
