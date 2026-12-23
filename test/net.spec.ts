/**
 * The second safety net: whatever the guard misses, a value that is still
 * encrypted must not come back as ordinary data.
 */
import { eq, sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { UnsupportedQueryError } from '../src/index';
import { E, orm, rootError, useTwins, V1 } from './support/twin';

useTwins();

/** The same tables as the application sees them without this package. */
const wrong = () => {
  const users = pg.pgSchema(E.schema).table('users', {
    id: pg.integer('id'),
    email: pg.text('email'),
    phone: pg.varchar('phone'),
    orgId: pg.integer('org_id'),
  });
  return { users };
};
const stopped = async (query: PromiseLike<unknown>): Promise<void> => {
  const error = await Promise.resolve(query).then(
    (value) => expect.fail(`returned ${JSON.stringify(value)}`),
    (reason: unknown) => rootError(reason),
  );
  expect(error).toBeInstanceOf(UnsupportedQueryError);
  expect(error.message).toMatch(/still encrypted/);
  expect(error.message).not.toMatch(/dfe1/);
};

describe('an encrypted value that arrives as ordinary data is an error', () => {
  it('through a text column, also of an alias and in returning', async () => {
    const { users } = wrong();
    const { db } = E as any;
    const a = pg.alias(users, 'a');
    await stopped(db.select({ e: users.email }).from(users));
    await stopped(db.select({ p: a.phone }).from(a));
    await stopped(db.select().from(users).innerJoin(a, eq(a.id, users.id)));
    await stopped(db.update(users).set({ orgId: 1 }).returning());
    const s = db.select({ e: users.email }).from(users).as('s');
    await stopped(db.select().from(s));
  });
  it('through SQL, also in the middle of a text', async () => {
    const { users } = wrong();
    const { db } = E as any;
    await stopped(db.select({ e: sql`${users.email}` }).from(users));
    await stopped(db.select({ e: sql`'mail: ' || ${users.email} || '.'`.as('e') }).from(users));
    await stopped(db.select({ e: sql`json_agg(${users.email})::text` }).from(users));
    await stopped(db.select({ e: sql`json_agg(${users.email})` }).from(users));
    const { t } = E as any;
    await stopped(db.select({ x: sql`textin(record_out(users))` }).from(t.users));
  });
  it('through a list and a type of the application', async () => {
    const column = pg.customType<{ data: string }>({ dataType: () => 'citext' });
    const custom = pg.pgSchema(E.schema).table('users', { email: column('email') });
    await stopped((E as any).db.select().from(custom));
    if (!V1) return; // 0.45 reads each value of a list with the function of its type
    const users = pg.pgSchema(E.schema).table('users', { email: pg.text('email').array() });
    const [stored] = await E.raw(`select email #>> '{}' as v from ${E.schema}.users limit 1`);
    expect(() => (users.email as any).mapFromDriverValue([stored.v])).toThrow(/still encrypted/);
  });
  it('but not copies inside a json column, such as a log of changes', async () => {
    const log = pg.pgTable('log', { one: pg.jsonb('one'), list: pg.jsonb('list').array() });
    const [stored] = await E.raw(`select email #>> '{}' as v from ${E.schema}.users limit 1`);
    const row = { id: 1, email: stored.v };
    expect((log.one as any).mapFromDriverValue(row)).toEqual(row);
    if (V1) expect((log.list as any).mapFromDriverValue([row])).toEqual([row]);
  });
  it('through a json column', async () => {
    const users = pg.pgSchema(E.schema).table('users', { email: pg.json('email') });
    await stopped((E as any).db.select().from(users));
  });
  it('through a relational query', async () => {
    const schema = wrong();
    const { connect } = await import('./support/connect');
    const options = V1 ? { relations: (orm as any).defineRelations(schema) } : { schema };
    const other = await connect(options);
    try {
      // Another connection with PGlite is another database: only the decoders are needed.
      const { db, raw } = other;
      await raw(`create schema if not exists ${E.schema}; select 1`);
      await raw(
        `create table if not exists ${E.schema}.users (id int, email text, phone text, org_id int); select 1`,
      );
      const [stored] = await E.raw(`select email #>> '{}' as v from ${E.schema}.users limit 1`);
      if ((await raw(`select 1 from ${E.schema}.users`)).length === 0) {
        await raw(`insert into ${E.schema}.users values (1, '${stored.v}'); select 1`);
      }
      await stopped((db as any).query.users.findMany());
      await stopped((db as any).query.users.findFirst({ columns: { email: true } }));
    } finally {
      await other.close();
    }
  });
  it('but the package itself reads it, and other text is left alone', async () => {
    const { db, t } = E as any;
    const [row] = await db.select({ e: t.users.email }).from(t.users).orderBy(t.users.id).limit(1);
    expect(row.e).toBe('ada-SECRET@x.io');
    // Anyone can save a text like these. It must not break the pages that show it.
    const [stored] = await E.raw(`select email #>> '{}' as v from ${E.schema}.users limit 1`);
    const changed = stored.v.slice(0, -1) + (stored.v.endsWith('A') ? 'B' : 'A');
    for (const text of [
      `dfe1.${'x'.repeat(60)}`,
      `hi dfe1...x.${'A'.repeat(38)}`,
      `dfe1...k1.${'A'.repeat(38)} `.repeat(20_000),
      changed,
    ]) {
      const rows = await db
        .select({ e: sql`${text}::text` })
        .from(t.orgs)
        .limit(1);
      expect(rows).toEqual([{ e: text }]);
    }
  });
});
