# drizzle-encryption-decryption

[![npm version](https://img.shields.io/npm/v/drizzle-encryption-decryption.svg)](https://www.npmjs.com/package/drizzle-encryption-decryption)
[![CI](https://github.com/ismail-bs/drizzle-encryption-decryption/actions/workflows/ci.yml/badge.svg)](https://github.com/ismail-bs/drizzle-encryption-decryption/actions/workflows/ci.yml)
![types: included](https://img.shields.io/badge/types-included-blue.svg)
[![license: MIT](https://img.shields.io/npm/l/drizzle-encryption-decryption.svg)](LICENSE)

**Field-level encryption for Drizzle ORM and PostgreSQL.** Columns are encrypted with AES-256-GCM in your application, before they reach the database, and decrypted when you read them. You can still find a row by an encrypted email, make it unique, and upsert by it.

- Column types for text, numbers, booleans, big integers, dates, bytes and JSON, with the TypeScript types you expect
- Exact search with the normal `eq`, `ne`, `inArray` and `notInArray`, on an index
- A query that cannot work on encrypted data (`like`, `orderBy`, `<`) **stops with a clear error** instead of returning wrong rows
- Key rotation while your application runs, keys from AWS KMS, Google Cloud KMS, Azure Key Vault or Vault
- No database extension, no service, no account, no runtime dependencies
- Drizzle ORM 0.45 and 1.0 (release candidate), with `pg`, `postgres` or PGlite, and `drizzle-kit` migrations

```bash
npm install drizzle-encryption-decryption
```

## Contents

- **Start:** [Quick start](#quick-start) · [Keys](#keys) · [Column types](#column-types) · [What you can search by](#what-you-can-search-by)
- **Use:** [Unique values and upserts](#unique-values-and-upserts) · [Ignore case](#ignore-case-when-searching) · [Encrypt an existing column](#encrypt-an-existing-column) · [Rename a table or column](#rename-a-table-or-column) · [Refuse unencrypted values](#let-postgresql-refuse-unencrypted-values)
- **Keys and operations:** [Change the encryption key](#change-the-encryption-key) · [Change the search key](#change-the-search-key) · [Keys from a KMS](#keys-from-a-kms-or-vault) · [Status of a table](#see-how-a-table-is-encrypted)
- **Reference:** [Limitations](#limitations) · [Errors](#errors) · [Security](#security) · [Checklist for production](#checklist-for-production) · [Supported versions](#supported-versions) · [Performance](#performance)
- **Choosing:** [Compared with other ways](#compared-with-other-ways) · [FAQ](#faq)

## Quick start

**1.** Create two keys, one for encryption and one for search:

```bash
npx drizzle-encryption-decryption generate-key --count 2
```

Put them in your environment as `FIELD_KEY` and `SEARCH_KEY`.

**2.** Use the encrypted column types in your schema:

```ts
import { createEncryption, searchIndex } from 'drizzle-encryption-decryption';
import { pgTable, serial, text, uniqueIndex } from 'drizzle-orm/pg-core';

const enc = createEncryption({
  keys: () => [{ id: 'k1', key: process.env.FIELD_KEY! }],
  searchKey: () => process.env.SEARCH_KEY!,
});

export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    name: text('name'),
    email: enc.text('email', { searchable: true }).notNull(),
    ssn: enc.text('ssn'),
  },
  (t) => [uniqueIndex('users_email_idx').on(searchIndex(t.email))],
);
```

**3.** Create the migration as usual (`npx drizzle-kit generate`). Encrypted columns have the PostgreSQL type `json`.

**4.** Write and read as usual:

```ts
await db.insert(users).values({ name: 'Ada', email: 'ada@example.com', ssn: '000-00-0000' });

const [ada] = await db.select().from(users).where(eq(users.email, 'ada@example.com'));
console.log(ada.ssn); // '000-00-0000'
// in the database: "dfe1.92344d59-b138-….k1.wDo…"
```

There is nothing to wrap and no step to forget: the column types do the work in every query, transaction and relational query of Drizzle.

Runnable examples, no database server needed: [basics](examples/basic.mjs), [upserts](examples/upsert.mjs), [key rotation](examples/key-rotation.mjs), [encrypt an existing table](examples/existing-table.mjs), [keys from a KMS](examples/key-provider.mjs), [every column type](examples/typescript.ts).

## Keys

A key is 32 random bytes: base64 (as `generate-key` prints it), 64 hex characters, or a `Buffer`. Readable text, such as a passphrase, is not a key and is refused.

- `keys` encrypt the values. The first one encrypts, all of them decrypt. Every value names its key by `id`, so never reuse an id for another key.
- `searchKey` makes the hashes for searching. You need it only for `searchable` columns.
- Pass functions, as above, and the keys are read when the first value is encrypted. `drizzle-kit` can then load your schema without any keys.

Keep keys in a secret manager or in environment variables, never in code, and back them up **apart from the database**. Without the encryption key the data is lost. (A lost search key is not: set a new one and run `reencrypt()`. Until that has finished, searches do not find the old values, so stop the application meanwhile.)

## Column types

| Column             | TypeScript type                  | Searchable |
| ------------------ | -------------------------------- | ---------- |
| `enc.text()`       | `string`                         | yes        |
| `enc.number()`     | `number`                         | yes        |
| `enc.boolean()`    | `boolean`                        | yes        |
| `enc.bigint()`     | `bigint`                         | yes        |
| `enc.date()`       | `Date`                           | yes        |
| `enc.bytes()`      | `Uint8Array` (reads as `Buffer`) | yes        |
| `enc.json<Type>()` | `Type`                           | no         |

`.notNull()`, `.$type()`, `.$defaultFn()` and `.$onUpdate()` work as on other columns. `null` is stored as `null`. A value of the wrong type is an error, not a conversion.

`.default()`, `.unique()`, `.primaryKey()`, `.references()`, `.array()` and `.generatedAlwaysAs()` are refused, because PostgreSQL would have to work with the readable value. The error says what to use instead.

## What you can search by

| Query on a `searchable` column                                                                  |                                                              |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `eq`, `ne`, `inArray`, `notInArray` with values or placeholders                                 | works, `eq` on an index                                      |
| `eq(a.email, b.email)` for two aliases of the same column, `inArray(users.email, subquery)`     | works                                                        |
| `` sql`${users.email} = ${value}` ``                                                            | works                                                        |
| `where: { email: { eq: value } }` in relational queries                                         | works                                                        |
| `groupBy(users.email)`, `countDistinct(users.email)`, `selectDistinctOn([users.email])`         | works, but to select the email itself use `selectDistinctOn` |
| **Query on any encrypted column**                                                               |                                                              |
| `isNull`, `isNotNull`, `count(users.email)`, selecting, `returning`, views, subqueries, CTEs    | works                                                        |
| `like`, `ilike`, `gt`, `lt`, `between`, `orderBy`, `min`, `max`, `distinct`, `union`, functions | clear error                                                  |
| Joining two different encrypted columns                                                         | clear error                                                  |

An error comes from `UnsupportedQueryError`, before anything is sent to the database. All supported and refused queries: [docs/QUERYING.md](docs/QUERYING.md).

To sort or search by a part of a value, store that part in a column of its own if you can accept that it is less secret, for example the last 4 digits in a second encrypted `searchable` column.

## Unique values and upserts

`.unique()` cannot work, because the stored text is different each time a value is encrypted. A unique index on the search hash does the same job, and `onConflictDoUpdate` can use the column as its target:

```ts
import { createEncryption, excluded, searchIndex } from 'drizzle-encryption-decryption';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, uniqueIndex } from 'drizzle-orm/pg-core';

const enc = createEncryption({
  keys: () => [{ id: 'k1', key: process.env.FIELD_KEY! }],
  searchKey: () => process.env.SEARCH_KEY!,
});
const contacts = pgTable(
  'contacts',
  { email: enc.text('email', { searchable: true }), phone: enc.text('phone') },
  (t) => [uniqueIndex('contacts_email_idx').on(searchIndex(t.email))],
);
const db = drizzle(process.env.DATABASE_URL!);

await db
  .insert(contacts)
  .values([
    { email: 'ada@example.com', phone: '+44 20 0000 0001' },
    { email: 'bob@example.com', phone: '+44 20 0000 0002' },
  ])
  .onConflictDoUpdate({
    target: contacts.email,
    set: { phone: excluded(contacts.phone) }, // the phone of the row that was not inserted
  });
```

## Ignore case when searching

`normalize` changes a value before it is hashed. The stored value stays as it was written:

```ts
const people = pgTable('people', {
  email: enc.text('email', {
    searchable: true,
    normalize: (email: string) => email.trim().toLowerCase(),
  }),
});
```

`eq(people.email, 'ADA@example.com')` now finds `ada@example.com`, and a unique index treats them as the same.

**To add or change `normalize` on a table with data, stop the application first.** Until `reencrypt()` has finished, `eq` misses rows, `ne` and `notInArray` match too many, and a unique index lets duplicates in, all without an error. So:

1. Stop everything that uses the table.
2. Deploy the new setting everywhere, and run `reencrypt(db, people)`. With a unique index it stops at a value that is now equal to another one; `error.primaryKey` names the row. Correct that row and run it again.
3. Check that `(await reencrypt(db, people, { dryRun: true })).updated` is 0. `encryptionStatus()` does not show this change.
4. Start the application.

## Encrypt an existing column

Do not change the type of the column itself: PostgreSQL cannot encrypt the values that are in it. Add a second column and move over in steps. Deploy each step **everywhere** before the next one:

1. Add the encrypted column, without `notNull()`, and under a new name in the schema, such as `emailEncrypted`. If it is called `email` at once, existing searches look in the empty column and find nothing.
2. Write both columns. Still read and search the old one.
3. Copy the old values in small steps, until the two columns are the same in every row. Do not start while a server still writes only the old column: the new one would keep an old value.
4. Add `notNull()` to the new column if the old one had it. Read and search the new column, and still write both.
5. Drop the `NOT NULL` of the old column, or the next inserts fail. Then use only the new column.
6. Drop the old column.

A complete script with every step: [examples/existing-table.mjs](examples/existing-table.mjs).

The readable values stay in old backups and in the write-ahead log until those are deleted.

## Rename a table or column

A value is bound to the name of its table and column, so that it cannot be moved to another place. Before you rename a table or column **that holds data**, set `context` to its old name:

```ts
// was: pgTable('users', …)
const members = pgTable('members', {
  email: enc.text('email', { searchable: true, context: 'users.email' }),
});
```

Without it, reading the old values is an error and **searches do not find them**: `eq` misses them, and `ne` and `notInArray` match them all.

## Let PostgreSQL refuse unencrypted values

`encryptedCheck()` adds a CHECK constraint, so nobody can store a readable value by accident, also not from `psql` or another program:

```ts
import { createEncryption, encryptedCheck } from 'drizzle-encryption-decryption';
import { pgTable } from 'drizzle-orm/pg-core';

const enc = createEncryption({ keys: () => [{ id: 'k1', key: process.env.FIELD_KEY! }] });
export const patients = pgTable('patients', { diagnosis: enc.text('diagnosis') }, (t) => [
  encryptedCheck('patients_diagnosis_encrypted', t.diagnosis),
]);
```

## Change the encryption key

1. Create a key and put it **first**, with a new id: `keys: [{ id: 'k2', … }, { id: 'k1', … }]`. Deploy everywhere. New values use `k2`, old ones stay readable.

   With several servers, deploy `[k1, k2]` first and `[k2, k1]` after that. Otherwise a server that has not restarted yet cannot read what the new ones write.

2. Write the old values again:

   ```ts
   import { encryptionStatus, reencrypt } from 'drizzle-encryption-decryption';
   import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
   import type { PgTable } from 'drizzle-orm/pg-core';

   export async function rotate(db: NodePgDatabase, table: PgTable) {
     await reencrypt(db, table, { onProgress: ({ scanned }) => console.log(scanned) });
     console.log(await encryptionStatus(db, table));
   }
   ```

   This is safe while the application runs: a row that changes at the same moment is read again, never overwritten. It can be stopped and started again. The table needs a primary key. With row level security, use a role that sees all rows, here and for `encryptionStatus()`.

3. Refresh materialized views that contain encrypted columns, and check other copies, such as a log table that a trigger fills: `reencrypt()` changes only the table itself.
4. When `encryptionStatus()` no longer counts values with `k1` in any table, remove `k1`. Keep it as long as you keep backups that need it.

## Change the search key

All running servers must know the new key **before** one of them writes with it, or searches miss rows for a while. So deploy each step everywhere before the next one:

1. `searchKey: [oldKey, newKey]`
2. `searchKey: [newKey, oldKey]`
3. Run `reencrypt()` on every table with searchable columns, until `encryptionStatus()` shows `otherSearchKey: 0`.
4. `searchKey: newKey`

Between steps 2 and 4, a search looks for both hashes. Joins, `groupBy` and upserts by an encrypted column are refused in steps 1 to 3, because equal values can have two hashes, and a unique index can miss a duplicate. So keep this time short, or do it in a maintenance window.

## Keys from a KMS or vault

`createKeyProvider` loads the keys when your application starts, and can refresh them. Your own code makes the call, so any KMS works:

```ts
import { DecryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { createEncryption, createKeyProvider } from 'drizzle-encryption-decryption';

const kms = new KMSClient({});
const unwrap = async (wrapped: string) => {
  const input = { CiphertextBlob: Buffer.from(wrapped, 'base64') };
  return Buffer.from((await kms.send(new DecryptCommand(input))).Plaintext!);
};

export const keyProvider = createKeyProvider({
  load: async () => ({
    keys: [{ id: 'k1', key: await unwrap(process.env.WRAPPED_FIELD_KEY!) }],
    searchKey: await unwrap(process.env.WRAPPED_SEARCH_KEY!),
  }),
  refreshInterval: 15 * 60 * 1000, // optional
  onError: (error) => console.error('key refresh failed', error),
});
export const enc = createEncryption({ keyProvider });

// where your server starts, before the first query:
await keyProvider.ready();
```

Until the keys are loaded, every query on an encrypted column is an error. If a refresh fails, the loaded keys stay in use. The search key cannot change while the process runs.

## See how a table is encrypted

```ts
console.log(await encryptionStatus(db, users));
// {
//   email: { values: 1200, nulls: 3, keys: { k1: 1000, k2: 200 },
//            withoutHash: 0, otherSearchKey: 0, notEncrypted: 0 },
//   ssn: { … }
// }
```

It reads the whole table and decrypts nothing.

## Limitations

- **PostgreSQL only.** MySQL and SQLite tables of Drizzle are not supported.
- **No sorting, ranges, `like` or full-text search** on encrypted columns. You get an error, not a wrong result.
- **SQL that you write as text is your responsibility.** Queries built with Drizzle's query builder give the right result or an error. In `` sql`…` `` most mistakes are refused as well, also a column name typed as text (`` sql`email = ${value}` ``) in a query on that table. But SQL text can hide a name in many ways, so this is not guaranteed.
- **Search shows which rows are equal.** Anyone who can read the table sees which rows have the same value in a `searchable` column, and how often. Do not make a column searchable if it has few possible values, such as a gender or a diagnosis.
- **An `update` of many rows writes one encrypted text into all of them.** Anyone who can read the table sees that these rows got the same value, also in a column that is not searchable. If that matters, update row by row.
- **A guess can be confirmed** by someone who can read your database and also use your application: they save or search for a value and compare the hashes. [More about this](docs/SECURITY-MODEL.md#which-columns-should-be-searchable).
- **Lengths are visible.** The stored text grows with the value, and with the number of digits of a number.
- **A value is bound to its column, not to its row.** Someone who can write to your database, but has no key, can copy a value to another row of the same column or put back an old one.
- **Bigger rows.** A stored value is its text in base64 plus about 50 characters, and 44 more if it is searchable.
- `insert … select` into a table with encrypted columns, `.array()` columns and joins over relations on encrypted columns are refused.
- `db.execute()` with a query that returns encrypted columns is refused: Drizzle does not decode its rows. Await the query itself.
- Drizzle 0.45 has separate files for `import` and `require`. Your schema and your `drizzle()` call must use the same one. Queries of a `drizzle()` from the other copy are not checked: a wrong filter is sent. Writing a value and searching with `eq` are always errors there. Reading is an error only if no query of the right copy ran before.
- With the `casing` option of 0.45, give encrypted columns their database name: `enc.text('work_email')`.

## Errors

All errors extend `EncryptionError` and have a `code`. No message contains a value or a key.

| Class                   | `code`                | Meaning                                             |
| ----------------------- | --------------------- | --------------------------------------------------- |
| `EncryptionConfigError` | `ERR_DFE_CONFIG`      | Wrong options, keys or column definition            |
| `EncryptionError`       | `ERR_DFE_ENCRYPT`     | The value has the wrong type                        |
| `DecryptionError`       | `ERR_DFE_DECRYPT`     | Wrong key, or the stored value was changed or moved |
| `UnsupportedQueryError` | `ERR_DFE_UNSUPPORTED` | This query cannot work on encrypted data            |
| `KeysUnavailableError`  | `ERR_DFE_KEYS`        | The key provider has no keys yet                    |

Drizzle can wrap an error that happens while a query runs. Look at `error.cause` too.

## Security

- AES-256-GCM from Node.js, with a new random nonce every time a value is encrypted. A value that was changed, or copied from another column, is an error.
- The search hash is HMAC-SHA-256 with its own key, different for every column, shortened to 128 bits.
- It protects against someone who gets the database, a dump, a backup or a replica. It does not protect against someone who controls your application or has the keys.
- What is protected and what is not, in detail: [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md). Report a problem: [SECURITY.md](SECURITY.md). There was no independent security audit.

## Checklist for production

1. Keys are in a secret manager, and a backup of them is **not** stored with the database backup.
2. `FIELD_KEY` and `SEARCH_KEY` are two different keys, and differ between staging and production.
3. Every searchable column has an index with `searchIndex()`. (The column holds data and was not searchable before? Follow [these steps](docs/QUERYING.md#make-a-column-with-data-searchable).)
4. `encryptedCheck()` is on columns that other programs can write to.
5. Your logs do not contain the values: turn off logging of request bodies. (Drizzle's query log shows only encrypted parameters for these columns.)
6. You tried a restore: a backup of the database plus a backup of the keys gives readable data.
7. Values from a request are checked to be a string before they get into a relational `where`. Drizzle 1.0 takes an object there as an operator: `where: { token: body.token }` with `{ "ne": "" }` finds a row. Write `{ token: { eq: body.token } }`, which refuses objects on encrypted columns.
8. You know [how to change a key](#change-the-encryption-key), and did it once on staging.

## Supported versions

|             |                                                                                                                                                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drizzle ORM | `0.45.2` and later 0.45, `1.0.0-rc.6` and later 1.0                                                                                                                                                                                                                 |
| PostgreSQL  | 15 to 19                                                                                                                                                                                                                                                            |
| Drivers     | `node-postgres`, `postgres-js`, `pg-proxy`, `pglite`, `neon-http`, `neon-serverless` (both also with the real Neon service), and Drizzle's own `drizzle-orm/postgres` (1.0). Others use the same Drizzle code but are not in the test matrix.                       |
| Node.js     | 20 and later. Drizzle 1.0 itself needs 20.19 or 22.12.                                                                                                                                                                                                              |
| Also tested | Bun, Deno, Next.js 14 to 16 (webpack and Turbopack), Vite, webpack, Rspack, Rollup, esbuild, Jest, Vitest                                                                                                                                                           |
| Hosted      | Neon and Supabase, direct or session connections and poolers; Next.js in Vercel functions (Node.js runtime) with Neon. On Supabase's transaction pooler, [prepared statements need an empty name](docs/QUERYING.md#on-every-encrypted-column) with `node-postgres`. |

Drizzle 0.45.0 and 0.45.1 are left out on purpose: they have a known SQL injection problem ([GHSA-gpj5-g38j-94v9](https://github.com/advisories/GHSA-gpj5-g38j-94v9)).

The package changes how Drizzle builds PostgreSQL queries (it patches the class `PgDialect` once). Queries on ordinary tables stay exactly the same; the tests compare them. The first `createEncryption()` tries this on three small queries that are not sent, and stops with an error if the Drizzle version works in another way.

It cannot run in a browser or on an edge runtime without `node:crypto`.

## Performance

A table with three encrypted text columns, compared with the same table without encryption, on a PostgreSQL server on the same machine:

|                               | Not encrypted     | Encrypted       |
| ----------------------------- | ----------------- | --------------- |
| Find one row by email, median | 0.65 – 0.69 ms    | 0.77 – 0.83 ms  |
| Update one row, median        | 0.62 – 0.65 ms    | 0.68 – 0.72 ms  |
| Insert in batches, rows/s     | 37,900 – 44,700   | 21,000 – 22,600 |
| Read many rows, rows/s        | 516,500 – 756,800 | 67,000 – 79,400 |

A single query takes about 0.05 to 0.15 ms longer. Reading costs about 4 µs for each encrypted value, which you notice when you read many thousands of rows at once: select only the columns you need. How this was measured, and more numbers: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

## Compared with other ways

Checked on 2026-12-22, from each project's own documentation and npm page.

|                                           | This package     | A `customType` of your own | `pgcrypto`             | [`@cipherstash/stack-drizzle`](https://www.npmjs.com/package/@cipherstash/stack-drizzle) | [`@vollcrypt/db-guard`](https://www.npmjs.com/package/@vollcrypt/db-guard) |
| ----------------------------------------- | ---------------- | -------------------------- | ---------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Where it encrypts                         | your application | your application           | the database           | your application                                                                         | your application                                                           |
| The database sees keys or readable values | no               | no                         | yes                    | no                                                                                       | no                                                                         |
| Needs a service or account                | no               | no                         | no                     | yes                                                                                      | no                                                                         |
| Needs a database extension                | no               | no                         | yes                    | yes                                                                                      | no                                                                         |
| Exact search                              | yes              | you build it               | slow, or you build it  | yes                                                                                      | yes, in a second column that you fill                                      |
| Ranges, sorting, text search              | no               | no                         | after decryption       | yes                                                                                      | no                                                                         |
| `like` on an encrypted column             | an error         | no rows, or plaintext sent | works after decryption | works on a matching column type                                                          | not checked                                                                |
| License                                   | MIT              | –                          | PostgreSQL             | MIT, plus a paid service                                                                 | GPL-3.0 or commercial                                                      |

If you need ranges, sorting or text search on encrypted data, or an audit log of every decryption, CipherStash does that and this package does not. If you use Mongoose, the sister package is [mongoose-encryption-decryption](https://www.npmjs.com/package/mongoose-encryption-decryption).

## FAQ

**Why is the column `json` and not `text`?** PostgreSQL has no `=`, `<`, `like` or `order by` for `json`. If a query gets past every check, it is an SQL error and not a wrong result. Text columns would silently find nothing.

**Can I look at the data in Drizzle Studio or `psql`?** You see the encrypted text.

**Can I join on an encrypted email?** Only with another alias of the same column. Hashes are different for every column on purpose, so that nobody can compare two tables. Join on an id.

**Does it work with `drizzle-kit push` and `generate`?** Yes. The columns are `json`, and `searchIndex()` is an ordinary expression index. No keys are needed if you pass them as functions. (`push` of drizzle-kit 0.31 makes an index that has an ordinary column and an expression again on every run. It does so for every such index, also without encryption; `generate` does not.)

**Does it work with drizzle-zod and drizzle-seed?** Yes, with a little help, because both see a custom column type. drizzle-zod (in Drizzle 1.0: `drizzle-orm/zod`) accepts any value for it, so give your own rule: `createInsertSchema(users, { email: z.string().email() })`. drizzle-seed needs a generator for each encrypted column: `seed(db, { users }).refine((f) => ({ users: { columns: { email: f.email() } } }))`.

**Is this enough for GDPR, HIPAA or PCI DSS?** Encryption of fields helps with such rules, but no package makes you compliant. Ask someone who knows your case.

**What happens if this package is no longer maintained?** The format is [documented](docs/ARCHITECTURE.md#stored-format) and uses only standard cryptography. You can decrypt your data with 15 lines of Node.js.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). How it works inside: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

MIT
