// Encrypting a column that already holds readable data: add a new column,
// write both, copy, switch, drop the old one.
//
//   node examples/existing-table.mjs
import { PGlite } from '@electric-sql/pglite';
import { createEncryption, generateKey, searchIndex } from 'drizzle-encryption-decryption';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import { index, pgTable, serial, text } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';

const client = new PGlite();
await client.exec(`
  create table users (id serial primary key, email text);
  insert into users (email) select 'user' || n || '@example.com' from generate_series(1, 1000) n;
`);
const db = drizzle({ client });
const enc = createEncryption({
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});

// 1. Add the encrypted column next to the old one (drizzle-kit generates the
//    SQL). From now on the application writes both columns.
const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    emailPlain: text('email'),
    // The name the values are bound to, so the column can be renamed later.
    email: enc.text('email_encrypted', { searchable: true, context: 'users.email' }),
  },
  (t) => [index('users_email_idx').on(searchIndex(t.email))],
);
await client.exec(`
  alter table users add column email_encrypted json;
  create index users_email_idx on users (((split_part(email_encrypted #>> '{}', '.', 2))::uuid));
`);

// 2. Copy the old values, a few hundred rows at a time.
for (;;) {
  const rows = await db
    .select({ id: users.id, emailPlain: users.emailPlain })
    .from(users)
    .where(and(isNull(users.email), isNotNull(users.emailPlain)))
    .orderBy(asc(users.id))
    .limit(300);
  if (rows.length === 0) break;
  await db.transaction(async (tx) => {
    for (const { id, emailPlain } of rows) {
      await tx
        .update(users)
        .set({ email: emailPlain })
        // Only if the application did not write it in the meantime.
        .where(and(eq(users.id, id), eq(users.emailPlain, emailPlain), isNull(users.email)));
    }
  });
  console.log('copied up to id', rows.at(-1).id);
}

// 3. Read and search the new column, then drop the old one. The readable
//    values stay in backups and in the write-ahead log until those expire.
const [found] = await db
  .select({ id: users.id, email: users.email })
  .from(users)
  .where(eq(users.email, 'user777@example.com'));
console.log(found);
await client.exec('alter table users drop column email');
await client.close();
