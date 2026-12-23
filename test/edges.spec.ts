/** Rules of the guard that need no database: only the SQL is built. */
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { describe, expect, it } from 'vitest';
import {
  createEncryption,
  encryptedCheck,
  EncryptionConfigError,
  excluded,
  searchIndex,
  UnsupportedQueryError,
} from '../src/index';
import { V1 } from './support/connect';

const { eq, sql } = orm;
const enc = createEncryption({
  keys: [{ id: 'k1', key: Buffer.alloc(32, 1) }],
  searchKey: Buffer.alloc(32, 2),
});
const S = { searchable: true };
const users = pg.pgTable(
  'users',
  {
    id: pg.integer('id').primaryKey(),
    phone: enc.text('phone', S),
    'odd"name': enc.text('odd"name', S),
  },
  (t) => [pg.uniqueIndex('u').on(searchIndex(t.phone)), encryptedCheck('c', t.phone)],
);
const orders = pg.pgTable('orders', { id: pg.integer('id'), phone: enc.text('phone', S) });
const plain = pg.pgTable('plain', { id: pg.integer('id'), v: pg.text('v') });
const mock = (config: any): any => (drizzle as any).mock(config);
const db = mock({});
const dialect: any = db.dialect;
const refuses = (make: () => any, message?: RegExp) => {
  const run = () => {
    const query = make();
    return query.toSQL ? query.toSQL() : dialect.sqlToQuery(query);
  };
  expect(run).toThrow(UnsupportedQueryError);
  if (message) expect(run).toThrow(message);
};

describe('relations on encrypted columns', () => {
  it('are refused, also through another table', () => {
    if (V1) {
      const make = (define: (r: any) => any) => () =>
        mock({
          relations: (orm as any).defineRelations({ users, orders, plain }, define),
        }).query.users.findMany({ with: { x: true } });
      refuses(
        make((r) => ({ users: { x: r.many.orders({ from: r.users.phone, to: r.orders.phone }) } })),
        /The relation "x" joins on an encrypted column/,
      );
      refuses(
        make((r) => ({
          users: {
            x: r.many.plain({
              from: r.users.id.through(r.orders.id),
              to: r.plain.v.through(r.orders.phone),
            }),
          },
        })),
        /joins on an encrypted column/,
      );
    } else {
      const { relations } = orm as any;
      const schema = {
        users,
        orders,
        a: relations(users, ({ many }: any) => ({ x: many(orders) })),
        b: relations(orders, ({ one }: any) => ({
          user: one(users, { fields: [orders.phone], references: [users.phone] }),
        })),
      };
      refuses(() => mock({ schema }).query.users.findMany({ with: { x: true } }));
      refuses(() => mock({ schema }).query.orders.findMany({ with: { user: true } }));
    }
  });
});

describe('options of later Drizzle versions', () => {
  const config = (more: object) => ({
    fieldsFlat: [{ path: ['id'], field: users.id }],
    fields: { id: users.id },
    table: users,
    setOperators: [],
    ...more,
  });
  it('are refused when encrypted columns take part', () => {
    const later = { qualify: sql`x` };
    expect(() => dialect.buildSelectQuery(config(later))).toThrow(/query option "qualify"/);
    expect(() =>
      dialect.buildSelectQuery({
        ...config(later),
        table: plain,
        fields: { v: plain.v },
        fieldsFlat: [{ path: ['v'], field: plain.v }],
      }),
    ).not.toThrow();
    expect(() => dialect.buildDeleteQuery({ table: users, later: {} })).toThrow(/"later"/);
  });
  if (V1) {
    it('rows of values made by hand are refused', () => {
      class ValueRows {}
      Object.assign(ValueRows, { [Symbol.for('drizzle:entityKind')]: 'ValueRows' });
      refuses(() => sql`${new ValueRows()}`, /Rows of values/);
    });
  }
});

describe('schema SQL', () => {
  it('indexes and checks render for drizzle-kit', () => {
    const { indexes, checks } = pg.getTableConfig(users);
    const index = dialect.sqlToQuery((indexes[0].config.columns as any)[0], 'indexes');
    expect(index).toMatchObject({
      sql: `((split_part("phone" #>> '{}', '.', 2))::uuid)`,
      params: [],
    });
    const check = dialect.sqlToQuery(checks[0].value);
    expect(check).toMatchObject({
      sql: `"users"."phone" is null or coalesce(("users"."phone" #>> '{}') ~ '^dfe[0-9]+[.][A-Za-z0-9_.-]{40,}$', false)`,
      params: [],
    });
  });
  it('materialized views can be refreshed', () => {
    const view = pg.pgMaterializedView('mv').as((q) => q.select().from(users));
    expect(db.refreshMaterializedView(view).toSQL().sql).toBe('refresh materialized view "mv"');
  });
  it('views with encrypted columns are refused in raw SQL, others not', () => {
    const secret = pg.pgView('s').as((q) => q.select().from(users));
    const open = pg.pgView('o').as((q) => q.select({ id: users.id }).from(users));
    refuses(() => sql`select * from ${secret}`, /Use the query builder/);
    expect(dialect.sqlToQuery(sql`select * from ${open}`).sql).toBe('select * from "o"');
    // Without "context" the values would be looked for under the name of the view.
    const wrong = pg.pgView('w', { mail: enc.text('mail', S) }).existing();
    expect(() => db.select().from(wrong).toSQL()).toThrow(/needs the option "context"/);
    const context = 'users.phone';
    const declared = pg.pgView('d', { mail: enc.text('mail', { ...S, context }) }).existing();
    refuses(() => sql`select * from ${declared}`);
    expect(db.select().from(declared).where(eq(declared.mail, 'SECRET')).toSQL().sql).toContain(
      'split_part("d"."mail"',
    );
  });
  it('a view given as raw SQL cannot be read as encrypted by mistake', () => {
    const view = pg.pgView('r', { v: pg.text('v') }).as(sql`select ${users.phone} from ${users}`);
    refuses(() => db.select().from(view));
    const fine = pg.pgView('f', { v: pg.text('v') }).as(sql`select ${plain.v} from ${plain}`);
    expect(db.select().from(fine).toSQL().sql).toBe('select "v" from "f"');
  });
});

describe('writes', () => {
  it('a conflict target can be a column with a quote in its name', () => {
    const query = db
      .insert(users)
      .values({ id: 1 })
      .onConflictDoNothing({ target: [users['odd"name'], users.id] });
    expect(query.toSQL().sql).toContain(
      `on conflict (((split_part("odd""name" #>> '{}', '.', 2))::uuid),"id") do nothing`,
    );
  });
  it('a missing or undefined placeholder is an error, not a null', () => {
    const insert = db.insert(users).values({ id: 1, phone: sql.placeholder('p') });
    const search = db
      .select()
      .from(users)
      .where(eq(users.phone, sql.placeholder('p')));
    for (const query of [insert, search]) {
      const { params } = query.toSQL();
      const param = params.find((value: any) => typeof value === 'object');
      expect(() => orm.fillPlaceholders([param], { p: undefined })).toThrow(UnsupportedQueryError);
      expect(orm.fillPlaceholders([param], { p: null })).toEqual([null]);
    }
  });
  it('excluded() outside an upsert is refused', () => {
    refuses(() => db.update(users).set({ phone: excluded(users.phone) }));
    refuses(() =>
      db
        .select()
        .from(users)
        .where(eq(users.phone, excluded(users.phone))),
    );
  });
});

it('a column of another drizzle-orm copy is refused where the table is defined', () => {
  expect(() => (enc.text('x') as any).build({ [Symbol.for('drizzle:Name')]: 't' })).toThrow(
    EncryptionConfigError,
  );
});
it('the encoder of a column refuses, for paths that skip the guard', () => {
  expect(() => users.phone.mapToDriverValue('SECRET')).toThrow(UnsupportedQueryError);
  expect(() => users.phone.mapToDriverValue('SECRET')).not.toThrow(/SECRET/);
  expect(users.phone.mapFromDriverValue(null)).toBeNull();
});
