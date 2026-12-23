// "Insert or update" by an encrypted email, one row and many rows.
//
//   node examples/upsert.mjs
import { PGlite } from '@electric-sql/pglite';
import {
  createEncryption,
  excluded,
  generateKey,
  searchIndex,
} from 'drizzle-encryption-decryption';
import { integer, pgTable, serial, uniqueIndex } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';

const enc = createEncryption({
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});
const contacts = pgTable(
  'contacts',
  {
    id: serial('id').primaryKey(),
    // Ignore case and spaces when searching and for uniqueness.
    email: enc.text('email', { searchable: true, normalize: (v) => v.trim().toLowerCase() }),
    phone: enc.text('phone'),
    visits: integer('visits').default(1),
  },
  (t) => [uniqueIndex('contacts_email_idx').on(searchIndex(t.email))],
);
const client = new PGlite();
await client.exec(`
  create table contacts (id serial primary key, email json, phone json, visits integer default 1);
  create unique index contacts_email_idx on contacts (((split_part(email #>> '{}', '.', 2))::uuid));
`);
const db = drizzle({ client });

await db.insert(contacts).values({ email: 'ada@example.com', phone: '+44 20 0000 0001' });
await db
  .insert(contacts)
  .values([
    { email: 'Ada@Example.com ', phone: '+44 20 0000 0002' },
    { email: 'bob@example.com', phone: '+44 20 0000 0003' },
  ])
  // excluded(column) is the value of the row that could not be inserted.
  .onConflictDoUpdate({ target: contacts.email, set: { phone: excluded(contacts.phone) } });

console.table(await db.select().from(contacts).orderBy(contacts.id));
await client.close();
