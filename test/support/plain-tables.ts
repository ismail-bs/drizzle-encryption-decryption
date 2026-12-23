/** Ordinary tables. Does not load the package, so a test can install it later. */
import * as orm from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export function makeTables() {
  const users = pg.pgTable('users', { id: pg.serial('id').primaryKey(), name: pg.text('name') });
  const orders = pg.pgTable('orders', {
    id: pg.serial('id').primaryKey(),
    userId: pg.integer('user_id'),
    status: pg.text('status').$defaultFn(() => 'new'),
    note: pg.jsonb('note'),
    at: pg.timestamp('at').$onUpdate(() => new Date(1)),
  });
  const made = pg.pgTable('made', {
    id: pg.integer('id'),
    at: pg.timestamp('at').$defaultFn(() => new Date(2)),
    note: pg.jsonb('note').$defaultFn(() => ({ a: [1] })),
    up: pg.timestamp('up').$onUpdateFn(() => new Date(3)),
    sql: pg.text('sql').$onUpdateFn(() => orm.sql`now()` as any),
  });
  return { users, orders, made };
}

export function relationsOf(t: ReturnType<typeof makeTables>): Record<string, unknown> {
  if ('defineRelations' in orm) {
    return {
      relations: (orm as any).defineRelations(t, (r: any) => ({
        users: { orders: r.many.orders({ from: r.users.id, to: r.orders.userId }) },
      })),
    };
  }
  const { relations } = orm as any;
  return {
    schema: {
      ...t,
      a: relations(t.users, ({ many }: any) => ({ orders: many(t.orders) })),
      b: relations(t.orders, ({ one }: any) => ({
        user: one(t.users, { fields: [t.orders.userId], references: [t.users.id] }),
      })),
    },
  };
}
