/**
 * Types that users see, compiled against dist/ with Drizzle 0.45 and 1.0
 * (npm run test:types). Nothing here runs.
 */
import { eq, inArray, type InferInsertModel, type InferSelectModel } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { integer, pgTable, serial, uniqueIndex } from 'drizzle-orm/pg-core';
import {
  createEncryption,
  encryptedCheck,
  encryptionStatus,
  excluded,
  reencrypt,
  searchIndex,
} from 'drizzle-encryption-decryption';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const check = <T extends true>(): T => true as T;

const enc = createEncryption({ keys: () => [{ id: 'k1', key: 'x' }], searchKey: () => 'y' });
interface Meta {
  city: string;
}
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    email: enc.text('email', { searchable: true }).notNull(),
    ssn: enc.text(),
    phone: enc.text({ searchable: true }),
    age: enc.number('age'),
    big: enc.bigint('big'),
    ok: enc.boolean('ok'),
    born: enc.date('born'),
    photo: enc.bytes('photo'),
    meta: enc.json<Meta>('meta').notNull(),
    any: enc.json('any'),
    kind: enc
      .text('kind')
      .$type<'a' | 'b'>()
      .notNull()
      .$defaultFn(() => 'a'),
    n: integer('n'),
  },
  (t) => [uniqueIndex('i').on(searchIndex(t.email)), encryptedCheck('c', t.ssn)],
);

type Row = InferSelectModel<typeof users>;
check<Equal<Row['email'], string>>();
check<Equal<Row['ssn'], string | null>>();
check<Equal<Row['phone'], string | null>>();
check<Equal<Row['age'], number | null>>();
check<Equal<Row['big'], bigint | null>>();
check<Equal<Row['ok'], boolean | null>>();
check<Equal<Row['born'], Date | null>>();
check<Equal<Row['photo'], Uint8Array | null>>();
check<Equal<Row['meta'], Meta>>();
check<Equal<Row['any'], unknown>>();
check<Equal<Row['kind'], 'a' | 'b'>>();
check<Equal<Row['n'], number | null>>();

type New = InferInsertModel<typeof users>;
const minimal: New = { email: 'a', meta: { city: 'x' } };
// @ts-expect-error email is required
const missing: New = { meta: { city: 'x' } };
// @ts-expect-error wrong type
const wrong: New = { email: 1, meta: { city: 'x' } };

export async function use(db: NodePgDatabase, a: PgliteDatabase, b: PostgresJsDatabase) {
  const rows = await db.select().from(users).where(eq(users.email, 'x'));
  check<Equal<(typeof rows)[number], Row>>();
  await db
    .select({ e: users.email })
    .from(users)
    .where(inArray(users.email, ['x']));
  // @ts-expect-error a number is not an email
  eq(users.email, 5);
  await db
    .insert(users)
    .values(minimal)
    .onConflictDoUpdate({
      target: users.email,
      set: { ssn: excluded(users.ssn), kind: excluded(users.kind) },
    });
  await reencrypt(db, users, { batchSize: 10 });
  await reencrypt(a, users);
  await db.transaction((tx) => reencrypt(tx, users));
  const status = await encryptionStatus(b, users);
  check<Equal<(typeof status)[string]['values'], number>>();
  return [missing, wrong, rows, status];
}
// @ts-expect-error unknown column option
enc.text('x', { search: true });
// @ts-expect-error unknown option
createEncryption({ keys: [], secret: 1 });
