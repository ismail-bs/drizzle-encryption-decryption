// Every column type, with the types that Drizzle infers from them.
import { PGlite } from '@electric-sql/pglite';
import { createEncryption, encryptedCheck, generateKey } from 'drizzle-encryption-decryption';
import { pgTable, serial } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';

const enc = createEncryption({ keys: [{ id: 'k1', key: generateKey() }] });

interface Address {
  street: string;
  city: string;
}

const people = pgTable(
  'people',
  {
    id: serial('id').primaryKey(),
    ssn: enc.text('ssn').notNull(),
    salary: enc.number('salary'),
    account: enc.bigint('account'),
    smoker: enc.boolean('smoker'),
    birthday: enc.date('birthday'),
    fingerprint: enc.bytes('fingerprint'),
    address: enc.json<Address>('address'),
    status: enc
      .text('status')
      .$type<'new' | 'checked'>()
      .$defaultFn(() => 'new'),
  },
  // PostgreSQL itself refuses a value that is not encrypted.
  (t) => [encryptedCheck('people_ssn_encrypted', t.ssn)],
);
type Person = typeof people.$inferSelect;

const client = new PGlite();
await client.exec(`create table people (id serial primary key, ssn json not null, salary json,
  account json, smoker json, birthday json, fingerprint json, address json, status json,
  constraint people_ssn_encrypted check ((ssn #>> '{}') ~ '^dfe[0-9]+[.][A-Za-z0-9_.-]{40,}$'))`);
const db = drizzle({ client });

const [person]: Person[] = await db
  .insert(people)
  .values({
    ssn: '000-00-0000',
    salary: 5200.5,
    account: 9_007_199_254_740_993n,
    smoker: false,
    birthday: new Date('1990-12-10'),
    fingerprint: new Uint8Array([1, 2, 3]),
    address: { street: '1 Main Street', city: 'Dhaka' },
  })
  .returning();
console.log(person);
await client.close();
