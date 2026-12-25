// Encrypting a column that already holds readable data, while the application
// runs. "Deploy" means on every server, before the next step begins.
//
//   node examples/existing-table.mjs
import { PGlite } from '@electric-sql/pglite';
import { createEncryption, generateKey, searchIndex } from 'drizzle-encryption-decryption';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { pgTable, serial, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';

const client = new PGlite();
await client.exec(`
  create table users (id serial primary key, email text not null unique);
  insert into users (email) select 'user' || n || '@example.com' from generate_series(1, 1000) n;
`);
const db = drizzle({ client });
const enc = createEncryption({
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});
// The name the values are bound to, so the column can be renamed later.
const encryptedEmail = () =>
  enc.text('email_encrypted', { searchable: true, context: 'users.email' });

// 1. Add the encrypted column, without notNull(), and under a new name: if it
//    was called "email" already, eq(users.email, ...) would search the column
//    that is still empty, and find nothing.
const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    email: text('email').notNull().unique(),
    emailEncrypted: encryptedEmail(),
  },
  (t) => [uniqueIndex('users_email_idx').on(searchIndex(t.emailEncrypted))],
);
// (drizzle-kit generates this SQL.)
await client.exec(`
  alter table users add column email_encrypted json;
  create unique index users_email_idx on users (((split_part(email_encrypted #>> '{}', '.', 2))::uuid));
`);

// 2. Deploy an application that writes both columns, and still reads "email".
const save = (email) => ({ email, emailEncrypted: email });
await db.insert(users).values(save('new@example.com'));
await db.update(users).set(save('changed@example.com')).where(eq(users.email, 'user5@example.com'));

// 3. Copy, a few hundred rows at a time. Not before step 2 is everywhere: a
//    server that writes only "email" would leave an old value in the new
//    column. This compares the two, so it also repairs such rows.
async function copy() {
  let changed = 0;
  for (let last = 0; ;) {
    const rows = await db
      .select({ id: users.id, email: users.email, emailEncrypted: users.emailEncrypted })
      .from(users)
      .where(gt(users.id, last))
      .orderBy(asc(users.id))
      .limit(300);
    if (rows.length === 0) return changed;
    last = rows.at(-1).id;
    await db.transaction(async (tx) => {
      for (const { id, email, emailEncrypted } of rows) {
        if (emailEncrypted === email) continue;
        changed += 1;
        await tx
          .update(users)
          .set({ emailEncrypted: email })
          // Only if the application did not change the row in the meantime.
          // (For a column that can be null, use isNull() for a null here.)
          .where(and(eq(users.id, id), eq(users.email, email)));
      }
    });
  }
}
console.log('copied', await copy());
// Go on only when nothing differs any more.
console.log('left to copy', await copy());
console.log('empty', await db.$count(users, isNull(users.emailEncrypted)));

// 4. Deploy an application that reads and searches the new column, and still
//    writes both, because servers of step 2 read the old one.
await client.exec('alter table users alter column email_encrypted set not null');
const [found] = await db
  .select({ id: users.id, email: users.emailEncrypted })
  .from(users)
  .where(eq(users.emailEncrypted, 'user777@example.com'));
console.log(found);

// 5. Let the old column be empty, then deploy an application that knows only
//    the new one. Now it can have the name "email" in the schema.
await client.exec('alter table users alter column email drop not null');
const usersNow = pgTable(
  'users',
  { id: serial('id').primaryKey(), email: encryptedEmail().notNull() },
  (t) => [uniqueIndex('users_email_idx').on(searchIndex(t.email))],
);
await db.insert(usersNow).values({ email: 'last@example.com' });

// 6. Drop the old column. The readable values stay in backups and in the
//    write-ahead log until those are deleted.
await client.exec('alter table users drop column email');
console.log(await db.select().from(usersNow).where(eq(usersNow.email, 'changed@example.com')));
await client.close();
