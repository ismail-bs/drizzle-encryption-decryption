// The basics: encrypted columns, a unique searchable email, an update, a
// refused query. Runs on PGlite (PostgreSQL in the process), no server needed.
//
//   node examples/basic.mjs
import { PGlite } from '@electric-sql/pglite';
import { createEncryption, generateKey, searchIndex } from 'drizzle-encryption-decryption';
import { eq, like } from 'drizzle-orm';
import { pgTable, serial, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';

// In an application the keys come from the environment or a secret manager,
// see the README. New keys on every start would make old data unreadable.
const enc = createEncryption({
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});

const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    email: enc.text('email', { searchable: true }).notNull(),
    birthday: enc.date('birthday'),
  },
  (t) => [uniqueIndex('users_email_idx').on(searchIndex(t.email))],
);

const client = new PGlite();
// drizzle-kit generates this from the schema above.
await client.exec(`
  create table users (id serial primary key, name text not null, email json not null, birthday json);
  create unique index users_email_idx on users (((split_part(email #>> '{}', '.', 2))::uuid));
`);
const db = drizzle({ client });

await db.insert(users).values([
  { name: 'Ada', email: 'ada@example.com', birthday: new Date('1990-12-10') },
  { name: 'Bob', email: 'bob@example.com' },
]);

const [ada] = await db.select().from(users).where(eq(users.email, 'ada@example.com'));
console.log('found:', ada.name, ada.email, ada.birthday.toISOString().slice(0, 10));

const stored = await client.query('select email from users where id = 1');
console.log('in the database:', `${stored.rows[0].email.slice(0, 48)}…`);

await db.update(users).set({ email: 'ada@example.org' }).where(eq(users.id, 1));
console.log('still unique:', await db.$count(users, eq(users.email, 'ada@example.org')));

try {
  await db.select().from(users).where(like(users.email, '%@example.com'));
} catch (error) {
  console.log('refused:', error.code);
}
await client.close();
