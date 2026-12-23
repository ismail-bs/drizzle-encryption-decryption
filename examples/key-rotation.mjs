// Changing the encryption key without downtime: add the new key, write the
// old values again, check, remove the old key.
//
//   node examples/key-rotation.mjs
import { PGlite } from '@electric-sql/pglite';
import {
  createEncryption,
  encryptionStatus,
  generateKey,
  reencrypt,
} from 'drizzle-encryption-decryption';
import { pgTable, serial } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';

const oldKey = generateKey();
const newKey = generateKey();
const patients = (keys) =>
  pgTable('patients', {
    id: serial('id').primaryKey(),
    diagnosis: createEncryption({ keys }).text('diagnosis'),
  });

const client = new PGlite();
await client.exec('create table patients (id serial primary key, diagnosis json)');
const db = drizzle({ client });

// Today: one key.
const before = patients([{ id: '2026', key: oldKey }]);
await db.insert(before).values([{ diagnosis: 'flu' }, { diagnosis: 'fracture' }]);

// 1. Deploy with the new key first. It encrypts; both decrypt.
const during = patients([
  { id: '2027', key: newKey },
  { id: '2026', key: oldKey },
]);
await db.insert(during).values({ diagnosis: 'migraine' });
console.log('keys in use:', (await encryptionStatus(db, during)).diagnosis.keys);

// 2. Write the old values again. Safe while the application runs.
const result = await reencrypt(db, during, { onProgress: (p) => console.log('rows:', p.scanned) });
console.log('written again:', result.updated);

// 3. Check that nothing uses the old key, then deploy without it.
console.log('keys in use:', (await encryptionStatus(db, during)).diagnosis.keys);
const after = patients([{ id: '2027', key: newKey }]);
console.log((await db.select().from(after).orderBy(after.id)).map((row) => row.diagnosis));
await client.close();
