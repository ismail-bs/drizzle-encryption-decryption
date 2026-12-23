/**
 * Findings of the security audit before the first release, one test for each.
 */
import { createRequire } from 'node:module';
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { describe, expect, it, vi } from 'vitest';
import {
  createEncryption,
  createKeyProvider,
  DecryptionError,
  EncryptionConfigError,
  encryptionStatus,
} from '../src/index';
import { isTypeTag } from '../src/codec';
import { KeyRing } from '../src/crypto';
import { install, selfTest } from '../src/guard';
import { V1 } from './support/connect';
import { rootError } from './support/twin';

const { eq, sql } = orm;
const key = (n: number): Buffer => Buffer.alloc(32, n);
const enc = createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
const users = pg.pgTable('users', {
  id: pg.integer('id').primaryKey(),
  email: enc.text('email', { searchable: true }),
});
const failure = (query: () => PromiseLike<unknown>): Promise<any> =>
  (async () => query())().then(
    (value) => expect.fail(`returned ${JSON.stringify(value)}`),
    rootError,
  );
/** What an insert of this value would send. */
const stored = async (table: any, value: unknown): Promise<string> => {
  let sent: unknown[] = [];
  const db = drizzle(async (_, params) => {
    sent = params;
    return { rows: [] };
  });
  await db.insert(table).values({ c: value });
  return JSON.parse(sent.find((param) => typeof param === 'string') as string);
};

describe('a db of another copy of Drizzle, which nobody guards', () => {
  // First in this file: only true until a query goes through the guard.
  it('is found out at the first value that is read', async () => {
    const ring = new KeyRing({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
    const content = Buffer.from('sada@SECRET.io');
    const value = ring.seal('users.email', content, content);
    const version = process.env.DFE_DRIZZLE;
    const name = version && version !== '0' ? `drizzle-orm-${version}` : 'drizzle-orm';
    // 1.0 has one copy for import and require: there, only the column itself is tried.
    const other = V1 ? undefined : createRequire(import.meta.url)(`${name}/pg-proxy`);
    const read = V1
      ? async () => (users.email as any).mapFromDriverValue(value)
      : () =>
          other
            .drizzle(async () => ({ rows: [[1, value]] }))
            .select()
            .from(users);
    const error = await failure(read);
    expect(error).toBeInstanceOf(EncryptionConfigError);
    expect(error.message).toMatch(/two copies of drizzle-orm/);
    expect(error.message).not.toMatch(/SECRET/);
    const db = drizzle(async () => ({ rows: [[1, value]] }));
    expect(await db.select().from(users)).toEqual([{ id: 1, email: 'ada@SECRET.io' }]);
  });
});

describe('texts that only look like an encrypted value', () => {
  const ring = new KeyRing({ keys: [{ id: 'k1', key: key(1) }] });
  /** How many columns are tried. */
  const tried = (text: string): number => {
    let count = 0;
    const contexts = {
      *[Symbol.iterator]() {
        for (let i = 0; i < 100; i++) {
          count++;
          yield `t.c${i}`;
        }
      },
    };
    expect(ring.opens(text, contexts, isTypeTag)).toBe(count ? false : undefined);
    return count;
  };
  const digits = (n: number): string => n.toString().padEnd(38, 'A');

  it('are given up on before the columns are tried, so nobody can slow the server down', () => {
    expect(tried(`dfe1...other.${digits(1)}`)).toBe(0);
    let total = 0;
    for (let n = 1; n <= 2000; n++) total += tried(`dfe1...k1.${digits(n)}`);
    // 7 of 256 first bytes are the name of a type: about 0.027.
    expect(total).toBeGreaterThan(0);
    expect(total / 100 / 2000).toBeLessThan(0.06);
  });
  it('are given up on after 20 in one text, but real copies before that do not hide another', async () => {
    const real = ring.seal('users.email', Buffer.from('sada'));
    // Of columns that another service defined: their key opens them, but no column here.
    const others = Array.from({ length: 5 }, (_, i) => ring.seal(`x.c${i}`, Buffer.from('s')));
    let answer = [...others, real].join(' ');
    const db = drizzle(async () => ({ rows: [[answer]] }));
    const query = () => db.select({ x: sql`1` }).from(users);
    expect((await failure(query)).message).toMatch(/still encrypted/);
    answer = `dfe1...other.${digits(1)} `.repeat(20) + real;
    expect(await query()).toEqual([{ x: answer }]);
  });
  it('cannot use up more than a small part of the time, however many rows a result has', async () => {
    let one = '';
    for (let n = 1; !one; n++) if (tried(`dfe1...k1.${digits(n)}`)) one = `dfe1...k1.${digits(n)}`;
    const real = ring.seal('users.email', Buffer.from('sada'));
    let rows: string[][];
    const db = drizzle(async () => ({ rows }));
    const query = () => db.select({ x: sql`1` }).from(users);
    vi.useFakeTimers({ toFake: ['performance'], now: 1e9 });
    try {
      // Real values are always recognised, also after many of them.
      rows = [[real]];
      for (let i = 0; i < 6000; i++) await failure(query);
      expect((await failure(query)).message).toMatch(/still encrypted/);
      // Imitations are given up on after a while, and with them this check …
      rows = Array.from({ length: 20_000 }, () => [one]);
      const decipher = vi.spyOn(KeyRing.prototype, 'opens');
      await query();
      expect(decipher.mock.calls.length).toBeLessThan(6000);
      decipher.mockRestore();
      rows = [[real]];
      expect(await query()).toEqual([{ x: real }]);
      // … and a little later it is back.
      vi.advanceTimersByTime(3000);
      expect((await failure(query)).message).toMatch(/still encrypted/);
    } finally {
      vi.useRealTimers();
    }
  });
  it('but a real value is recognised, of every column and type', () => {
    for (const content of ['stext', 'n42', 'b1', 'i7', 'd2026', 'j{}', 'B']) {
      const value = ring.seal('t.c42', Buffer.from(content));
      expect(ring.opens(value, ['t.c1', 't.c42'], isTypeTag)).toBe(true);
      expect(ring.opens(value, ['t.c1'], isTypeTag)).toBe(false);
    }
  });
  it('are found in JSON that is nested deeper than the stack', async () => {
    const nested = (value: unknown): unknown => {
      let out = value;
      for (let i = 0; i < 50_000; i++) out = i % 2 ? [out] : { a: out };
      return out;
    };
    let answer = nested('plain');
    const db = drizzle(async () => ({ rows: [[answer]] }));
    const query = () => db.select({ x: sql`1` }).from(users);
    expect((await query()).length).toBe(1);
    answer = nested(ring.seal('users.email', Buffer.from('sada')));
    expect((await failure(query)).message).toMatch(/still encrypted/);
  });
});

describe('keys', () => {
  it('are refused when they are readable text', () => {
    for (const bad of [
      Buffer.from('correct horse battery staple 123'),
      new TextEncoder().encode('an example of 32 characters text'),
      Buffer.from('correct horse battery staple 123').toString('base64'),
      Buffer.from('correct horse battery staple 123').toString('hex'),
    ]) {
      expect(() => createEncryption({ keys: [{ id: 'a', key: bad as Buffer }] })).toThrow(
        /readable text/,
      );
    }
  });
  it('that disappear in a refresh are reported', async () => {
    const [old, current] = [
      { id: 'k1', key: key(1) },
      { id: 'k2', key: key(2) },
    ];
    let keys = [current, old];
    const errors: any[] = [];
    const provider = createKeyProvider({ load: () => keys, onError: (e) => errors.push(e) });
    await provider.ready();
    await provider.refresh();
    expect(errors).toEqual([]);
    keys = [old]; // an old version of the secret
    await provider.refresh();
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(/"k2".*old version/)]);
    await provider.refresh();
    expect(errors).toHaveLength(1);

    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    keys = [current, old];
    const silent = createKeyProvider({ load: () => keys });
    await silent.ready();
    keys = [old];
    await silent.refresh();
    expect(warn.mock.calls.map((call: any[]) => call[1].code)).toEqual(['DFE_KEY004']);
    warn.mockRestore();
  });
});

describe('two copies of this package with one Drizzle', () => {
  it('work together', async () => {
    vi.resetModules();
    const other = await import('../src/index');
    expect(other.createEncryption).not.toBe(createEncryption);
    const second = other.createEncryption({ keys: [{ id: 'k1', key: key(1) }], searchKey: key(9) });
    const both = pg.pgTable('both', {
      a: enc.text('a', { searchable: true }),
      b: second.text('b', { searchable: true }),
    });
    const sent: unknown[][] = [];
    const db = drizzle(async (_, params) => {
      sent.push(params);
      return { rows: [] };
    });
    await db.select().from(both).where(eq(both.b, 'SECRET'));
    expect(JSON.stringify(sent)).not.toMatch(/SECRET/);
    const wrong = await failure(() => db.select().from(both).where(orm.like(both.b, 'SECRET')));
    expect(wrong.code).toBe('ERR_DFE_UNSUPPORTED');
    expect(sent).toHaveLength(1);
  });
});

describe('values', () => {
  it('that "normalize" fails for do not get into its error', async () => {
    const strict = enc.text('c', { searchable: true, normalize: (v) => BigInt(v).toString() });
    const table = pg.pgTable('strict', { c: strict });
    const db = drizzle(async () => ({ rows: [] }));
    for (const query of [
      () => db.insert(table).values({ c: 'SECRET' }),
      () => db.select().from(table).where(eq(table.c, 'SECRET')),
    ]) {
      const error = await failure(query);
      expect(error.message).toMatch(/"normalize" function of strict\.c failed/);
      expect(`${error.stack}${error.cause}`).not.toMatch(/SECRET/);
    }
  });
  it('are asked once what they are as JSON', async () => {
    const table = pg.pgTable('j', { c: enc.json('c') });
    let calls = 0;
    const value = { toJSON: () => (++calls === 1 ? { ok: true } : undefined) };
    const text = await stored(table, value);
    expect(calls).toBe(1);
    expect((table.c as any).mapFromDriverValue(text)).toEqual({ ok: true });
  });
  it('of tables with one name and another schema are bound to their table', async () => {
    const [a, b] = ['a', 'b'].map((name) =>
      pg.pgSchema(name).table('t', { c: enc.text('c', { searchable: true }) }),
    );
    const text = await stored(a, 'x');
    expect(text.split('.')[1]).not.toBe((await stored(b, 'x')).split('.')[1]);
    expect(() => (b.c as any).mapFromDriverValue(text)).toThrow(DecryptionError);
  });
});

// 0.45 has no filters written as objects.
const onlyV1 = V1 ? describe : () => {};
onlyV1('an object from a request in a relational filter', () => {
  it('is an operator in the short form, and refused after "eq"', async () => {
    const queries: string[] = [];
    const { defineRelations } = orm as any;
    const db: any = drizzle(
      async (text) => {
        queries.push(text);
        return { rows: [] };
      },
      { relations: defineRelations({ users }) } as any,
    );
    const find = (email: unknown) => async () => db.query.users.findMany({ where: { email } });
    await find({ isNotNull: true })();
    expect(queries).toHaveLength(1); // Drizzle works like this for every column
    for (const value of [{ isNotNull: true }, { ne: 'x' }, {}, [], ['a@x.io'], 1, true]) {
      expect((await failure(find({ eq: value }))).message).toMatch(/needs a string/);
    }
    expect(queries).toHaveLength(1);
    await find({ eq: 'a@x.io' })();
    expect(queries).toHaveLength(2);
  });
});

describe('Drizzle and tables that are not what they should be', () => {
  it('a dialect that keeps the names of its methods but works in another way is refused', () => {
    expect(() => selfTest()).not.toThrow();
    const same = new pg.PgDialect() as any;
    same.sqlToQuery = () => ({ sql: 'select 1', params: ['x'] });
    expect(() => selfTest(same)).toThrow(/version of drizzle-orm is not supported/);
    expect(() => install()).not.toThrow();
  });
  it('a view has no status of its own', async () => {
    const view = pg.pgMaterializedView('m').as((qb) => qb.select().from(users));
    const db = drizzle(async () => ({ rows: [] }));
    await expect(encryptionStatus(db as any, view as any)).rejects.toThrow(EncryptionConfigError);
  });
});
