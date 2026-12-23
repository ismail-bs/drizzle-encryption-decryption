// Keys from a KMS or a vault, loaded at start and refreshed while running.
// The "KMS" here is a stand-in; the real calls are in the comments.
//
//   node examples/key-provider.mjs
import { PGlite } from '@electric-sql/pglite';
import { createEncryption, createKeyProvider, generateKey } from 'drizzle-encryption-decryption';
import { pgTable, serial } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';

// What you store in your configuration is the data key, encrypted by the KMS.
// Only the KMS can decrypt it, and it logs every use.
const fakeKms = { wrapped1: generateKey() };
const unwrap = async (wrapped) => fakeKms[wrapped];
// AWS KMS, with @aws-sdk/client-kms:
//   const { Plaintext } = await kms.send(new DecryptCommand({ CiphertextBlob: wrapped }));
//   return Buffer.from(Plaintext);
// Google Cloud KMS: (await client.decrypt({ name, ciphertext }))[0].plaintext

const keyProvider = createKeyProvider({
  load: async () => [{ id: 'k1', key: await unwrap('wrapped1') }],
  refreshInterval: 15 * 60 * 1000,
  onError: (error) => console.error('key refresh failed, the old keys stay in use', error),
});
const enc = createEncryption({ keyProvider });
const notes = pgTable('notes', { id: serial('id').primaryKey(), body: enc.text('body') });

// Before the first query, for example where your server starts.
await keyProvider.ready();

const client = new PGlite();
await client.exec('create table notes (id serial primary key, body json)');
const db = drizzle({ client });
await db.insert(notes).values({ body: 'written with a key from the KMS' });
console.log(await db.select().from(notes));
keyProvider.close();
await client.close();
