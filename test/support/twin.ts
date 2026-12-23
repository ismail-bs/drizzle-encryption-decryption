/**
 * Twin tables: the same schema once encrypted and once with ordinary columns.
 * A query is right if both give the same result; a query that cannot work on
 * encrypted data must be refused before anything is sent.
 */
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createEncryption, EncryptionError, searchIndex } from '../../src/index';
import { connect, DRIVER, sentText, TRANSACTIONS, V1, type Connection } from './connect';

export { DRIVER, orm, pg, TRANSACTIONS, V1 };
export const A = 'ada-SECRET@x.io';
export const B = 'bob-SECRET@x.io';
export const C = 'cyd-SECRET@x.io';

export const enc = createEncryption({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 2),
});

/** The types that the plain twin uses instead. */
const plainTypes = {
  text: (name: string) => pg.text(name),
  number: (name: string) => pg.doublePrecision(name),
  json: (name: string) => pg.jsonb(name),
};

export function makeTables(schema: string, encrypted: boolean) {
  const e: any = encrypted ? enc : plainTypes;
  const on = (column: any): any => (encrypted ? searchIndex(column) : column);
  const table: any = pg.pgSchema(schema).table;
  const S = { searchable: true };
  const users = table(
    'users',
    {
      id: pg.serial('id').primaryKey(),
      name: pg.text('name').unique(),
      email: e.text('email', S),
      phone: e.text('phone', S),
      ssn: e.text('ssn'),
      age: e.number('age', S),
      meta: e.json('meta'),
      role: pg.text('role').default('user'),
      logins: pg.integer('logins').default(0),
      orgId: pg.integer('org_id'),
      createdAt: pg
        .timestamp('created_at')
        .notNull()
        .default(orm.sql`'2026-01-01'`),
      deletedAt: pg.timestamp('deleted_at'),
      updatedAt: pg.timestamp('updated_at').$onUpdate(() => new Date(5000)),
    },
    (t: any) => [pg.uniqueIndex(`${schema}_email`).on(on(t.email))],
  );
  const orders = table('orders', {
    id: pg.serial('id').primaryKey(),
    userId: pg.integer('user_id'),
    total: pg.numeric('total').notNull().default('1'),
    status: pg.text('status').default('new'),
    shipPhone: e.text('ship_phone', S),
    note: pg.jsonb('note'),
  });
  const items = table('items', {
    id: pg.serial('id').primaryKey(),
    orderId: pg.integer('order_id'),
    sku: pg.text('sku'),
    qty: pg.integer('qty'),
  });
  const orgs = table('orgs', { id: pg.serial('id').primaryKey(), name: pg.text('name') });
  // A plain table with the column names of the encrypted one.
  const contacts = table('contacts', {
    id: pg.serial('id').primaryKey(),
    email: pg.text('email'),
    meta: pg.jsonb('meta'),
    userId: pg.integer('user_id'),
  });
  return { users, orders, items, orgs, contacts };
}
export type Tables = Record<'users' | 'orders' | 'items' | 'orgs' | 'contacts', any>;

export function relationsOf(t: Tables): Record<string, unknown> {
  if (V1) {
    return {
      relations: (orm as any).defineRelations(t, (r: any) => ({
        users: {
          orders: r.many.orders({ from: r.users.id, to: r.orders.userId }),
          org: r.one.orgs({ from: r.users.orgId, to: r.orgs.id }),
          contacts: r.many.contacts({ from: r.users.id, to: r.contacts.userId }),
          mentor: r.one.users({ from: r.users.orgId, to: r.users.id }),
        },
        contacts: { user: r.one.users({ from: r.contacts.userId, to: r.users.id }) },
        orders: {
          user: r.one.users({ from: r.orders.userId, to: r.users.id }),
          items: r.many.items({ from: r.orders.id, to: r.items.orderId }),
        },
        orgs: {
          users: r.many.users({ from: r.orgs.id, to: r.users.orgId }),
          // `orders`, the table in between, has an encrypted column too.
          buyers: r.many.users({
            from: r.orgs.id.through(r.orders.id),
            to: r.users.id.through(r.orders.userId),
          }),
        },
      })),
    };
  }
  const { relations } = orm as any;
  return {
    schema: {
      ...t,
      usersRelations: relations(t.users, ({ many, one }: any) => ({
        orders: many(t.orders),
        org: one(t.orgs, { fields: [t.users.orgId], references: [t.orgs.id] }),
        contacts: many(t.contacts),
        mentor: one(t.users, {
          fields: [t.users.orgId],
          references: [t.users.id],
          relationName: 'mentor',
        }),
      })),
      contactsRelations: relations(t.contacts, ({ one }: any) => ({
        user: one(t.users, { fields: [t.contacts.userId], references: [t.users.id] }),
      })),
      ordersRelations: relations(t.orders, ({ many, one }: any) => ({
        user: one(t.users, { fields: [t.orders.userId], references: [t.users.id] }),
        items: many(t.items),
      })),
      itemsRelations: relations(t.items, ({ one }: any) => ({
        order: one(t.orders, { fields: [t.items.orderId], references: [t.orders.id] }),
      })),
      orgsRelations: relations(t.orgs, ({ many }: any) => ({ users: many(t.users) })),
    },
  };
}

const COLUMNS = (json: string, text: string, number: string, hash: (column: string) => string) => ({
  users: `id serial primary key, name text unique, email ${text}, phone ${text}, ssn ${text}, age ${number}, meta ${json},
    role text default 'user', logins int default 0, org_id int, created_at timestamp not null default '2026-01-01', deleted_at timestamp, updated_at timestamp`,
  orders: `id serial primary key, user_id int, total numeric not null default 1, status text default 'new', ship_phone ${text}, note jsonb`,
  items: 'id serial primary key, order_id int, sku text, qty int',
  orgs: 'id serial primary key, name text',
  contacts: 'id serial primary key, email text, meta jsonb, user_id int',
  hash,
});

export interface Side extends Connection {
  t: Tables;
  schema: string;
  encrypted: boolean;
}

let counter = 0;
export async function openSide(encrypted: boolean, config: Record<string, unknown> = {}) {
  const random = Math.random().toString(36).slice(2, 8);
  const schema = `dfe_${encrypted ? 'e' : 'p'}_${process.pid}_${random}_${counter++}`;
  const t = makeTables(schema, encrypted);
  const connection = await connect({ ...relationsOf(t), ...config });
  // The hash of a json column, exactly as docs/QUERYING.md and drizzle-kit write it.
  const hash = (c: string) => (encrypted ? `(((split_part((${c} #>> '{}'), '.', 2))::uuid))` : c);
  const c = encrypted
    ? COLUMNS('json', 'json', 'json', hash)
    : COLUMNS('jsonb', 'text', 'double precision', hash);
  const checks = encrypted
    ? ['email', 'phone', 'ssn', 'age', 'meta']
        .map((n) => `, check ((${n} #>> '{}') ~ '^dfe[0-9]+[.][A-Za-z0-9_.-]{40,}$')`)
        .join('')
    : '';
  await connection.raw(`create schema ${schema};
    create table ${schema}.users(${c.users}${checks});
    create unique index ${schema}_email on ${schema}.users (${hash('email')});
    create table ${schema}.orders(${c.orders}); create table ${schema}.items(${c.items});
    create table ${schema}.orgs(${c.orgs}); create table ${schema}.contacts(${c.contacts}); select 1`);
  const side: Side = { ...connection, t, schema, encrypted };
  return side;
}

export async function seed({ db, t, raw, schema, sent }: Side): Promise<void> {
  const all = ['users', 'orders', 'items', 'orgs', 'contacts'].map((n) => `${schema}.${n}`);
  await raw(`truncate ${all.join()} restart identity; select 1`);
  await db.insert(t.orgs).values([{ name: 'Org1' }, { name: 'Org2' }]);
  await db
    .insert(t.users)
    .values([
      { name: 'Ada', email: A, phone: '111-SECRET', ssn: 's-SECRET', age: 42, orgId: 1 },
      { name: 'Bob', email: B, phone: '222-SECRET', meta: { k: 'SECRET' }, age: 7, orgId: 1 },
      { name: 'Cyd', email: C, phone: '111-SECRET', role: 'admin', orgId: 2 },
      { name: 'Nil' },
    ]);
  await db.insert(t.orders).values([
    { userId: 1, total: '10', status: 'paid', shipPhone: '111-SECRET', note: { a: 1 } },
    { userId: 1, total: '5', shipPhone: '222-SECRET' },
    { userId: 2, total: '7', status: 'paid', shipPhone: '222-SECRET' },
    { userId: 3, total: '1', status: 'refunded' },
  ]);
  await db.insert(t.items).values([
    { orderId: 1, sku: 'X', qty: 1 },
    { orderId: 1, sku: 'Y', qty: 2 },
    { orderId: 3, sku: 'X', qty: 3 },
  ]);
  await db.insert(t.contacts).values([
    { email: 'plain-a', meta: { p: 1 }, userId: 1 },
    { email: 'plain-b', userId: 2 },
  ]);
  sent.length = 0;
}

/** The package's own error, also when Drizzle wrapped it. */
export function rootError(error: any): any {
  let current = error;
  while (current && !(current instanceof EncryptionError) && current.cause) current = current.cause;
  return current;
}

type Query = (db: any, t: any, side: Side) => unknown;
type Outcome = { value?: string; error?: any };

export let E: Side;
export let P: Side;

/** JSON, with big integers marked, so that 1n and 1 are not the same. */
const print = (value: unknown): string =>
  JSON.stringify(value, (_, inner) => (typeof inner === 'bigint' ? `${inner}n` : inner));

async function outcome(side: Side, query: Query): Promise<Outcome> {
  side.sent.length = 0;
  try {
    return { value: print(await query(side.db, side.t, side)) };
  } catch (error) {
    return { error: rootError(error) };
  }
}

const isControl = (sql: string) => /^\s*(begin|rollback|commit|savepoint|release)/i.test(sql);
const queriesSent = () => E.sent.filter(({ sql }) => !isControl(sql)).map(({ sql }) => sql);
const expectNoPlaintext = () => expect(sentText(E.sent)).not.toMatch(/SECRET/);

/** Opens both sides for a spec file and fills them before every test. */
export function useTwins(): void {
  beforeAll(async () => {
    [E, P] = await Promise.all([openSide(true), openSide(false)]);
  });
  beforeEach(async () => {
    await Promise.all([seed(E), seed(P)]);
  });
  afterAll(async () => {
    for (const side of [E, P]) {
      await side?.raw(`drop schema ${side.schema} cascade; select 1`);
      await side?.close();
    }
  });
}

/** The encrypted tables give the result of the plain ones, and see no plaintext. */
export function same(name: string, query: Query): void {
  it(`same: ${name}`, async () => {
    const wanted = await outcome(P, query);
    const got = await outcome(E, query);
    expect(wanted.error, 'the query fails on ordinary columns').toBeUndefined();
    expect(got.error, got.error?.stack).toBeUndefined();
    expect(got.value).toBe(wanted.value);
    expectNoPlaintext();
  });
}

/** Refused by the package, with nothing sent. */
export function refused(name: string, query: Query): void {
  it(`refused: ${name}`, async () => {
    const got = await outcome(E, query);
    expect(got.error, `returned ${got.value}`).toBeInstanceOf(EncryptionError);
    expect(got.error.message).not.toMatch(/SECRET/);
    expect(queriesSent()).toEqual([]);
  });
}

/** Stopped by the package or by PostgreSQL. Never a result, never plaintext sent. */
export function fails(name: string, query: Query): void {
  it(`fails: ${name}`, async () => {
    const got = await outcome(E, query);
    expect(got.error, `returned ${got.value}`).toBeDefined();
    expectNoPlaintext();
  });
}

export const ids = (rows: any[]): number[] => rows.map((row) => row.id).sort((a, b) => a - b);
export const names = (rows: any[]): string =>
  rows
    .map((row) => row.name)
    .sort()
    .join();
