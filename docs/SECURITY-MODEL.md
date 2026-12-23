# Security model

What `drizzle-encryption-decryption` protects, what it does not, and how to
handle keys. This package has not had an independent security audit.

## Threat model

Protected: the values of encrypted columns. Trusted: your application, and
where it gets its keys from. Not trusted: anyone who can read or write the
database, its backups, replicas, dumps, or its traffic and logs.

| Threat                                                    | Protected?                                                                     | How                                                                                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reading the database, a backup, a dump or the query log   | Yes                                                                            | AES-256-GCM in the application. The keys and the values never reach the database.                                                                            |
| Changing a stored value                                   | Yes                                                                            | The authentication tag. Reading gives a `DecryptionError`.                                                                                                   |
| Copying a value to another column or table                | Yes                                                                            | The name of the table and column is authenticated with the value.                                                                                            |
| Changing the hash, the key id or the version of a value   | When it is read                                                                | They are authenticated too, so reading gives an error. A search only compares hashes: it can miss the row, or find another one. See below.                   |
| Writing a readable value into an encrypted column         | Yes                                                                            | Reading it is an error. With `encryptedCheck()` PostgreSQL refuses to store it.                                                                              |
| **Copying a value to another row of the same column**     | **No**                                                                         | The value is not bound to its row.                                                                                                                           |
| **Putting back an old value of the same column**          | **No**                                                                         | Values have no version.                                                                                                                                      |
| **Deleting a value or row**                               | **No**                                                                         | `null` is stored as `null`.                                                                                                                                  |
| Seeing which rows have the same value                     | Only without `searchable`                                                      | The search hash is the same for the same value. That is what makes the search possible. Rows changed by one `update` are visible in every column, see below. |
| Guessing the value behind a hash                          | Only from someone who has neither the search key nor access to the application | The hash has a secret key. See [below](#which-columns-should-be-searchable).                                                                                 |
| Learning the length of a value, or which are `null`       | **No**                                                                         | The stored text grows with the value.                                                                                                                        |
| An attacker who controls your application or has the keys | **No**                                                                         | Out of scope for every encryption in an application.                                                                                                         |

If someone can write to your database and copying between rows matters to you,
for example a password reset address, sign the row in your application or do
not rely on the database for that decision.

**Select the column that you search by.** `where email = …` compares hashes in
the database, and nothing is decrypted. Someone who can write to the database can
put the hash of one row into another, and a login that reads only `id` and `role`
then gets the wrong row. If the query selects `email` too, a changed hash is an
error. (A copy of the whole value is not: see the table.)

**One `update` gives all its rows the same stored text.** The value is encrypted
once and sent once, as `update(patients).set({ diagnosis }).where(inArray(…))`
does. Whoever reads the table sees that these rows got the same value, also in a
column that is not searchable. The same is true for a prepared insert with a
fixed value. If that matters, update row by row. `reencrypt()` does not separate
such rows, because their key is current.

## Which columns should be searchable

A searchable column shows how many rows share each value, and which. For
emails, phone numbers and ids that is usually acceptable. It is not for a
column with few possible values: in a column `diagnosis` with 20 values, the
most frequent hash is probably the most frequent diagnosis. A searchable
`enc.boolean()` is as good as readable. Hashes differ for every column, so they
cannot be compared between tables.

The secret key of the hash stops someone who has **only** the database. Someone
who also has an account in your application can let it make hashes: they save or
search for `ada@example.com`, and look in the database, or in its query log, for
the row with the same hash. This works for every value they can guess, one at a
time. Every searchable encryption with a hash has this limit. Limit the rate of
sign-ups and searches, and do not make a column searchable if a confirmed guess
would do harm.

## Cryptography

- **Values:** AES-256-GCM from Node.js, a new random nonce of 96 bits every
  time a value is encrypted, a tag of 128 bits. With random nonces, NIST SP 800-38D allows 2³²
  values per key. [Change the key](../README.md#change-the-encryption-key) long
  before you have written four billion values with it.
- **Search hash:** HMAC-SHA-256 with its own key over the format version, the
  table and column, and the value, shortened to 128 bits.
- **Keys** are 32 random bytes. Readable text is refused, because it can be
  guessed. So is a key of only zero bytes, and a search key that is also an
  encryption key. The package cannot measure how random a key is: a text of
  exactly 43 letters and digits can look like base64. Use `generate-key`.
- There is one format and no option for a weaker one.

## Three layers against wrong queries

1. The **query guard** checks every query that Drizzle builds. It works as an
   allow-list: an encrypted column is accepted only in the places it knows.
2. The **column type** is `json`. PostgreSQL has no operator to compare, sort or
   match `json`, so a query that gets past the guard is an error there.
3. The **result check** makes an error of a text that is still encrypted and
   arrives through an ordinary column or SQL. It is an extra, not a guarantee.
   It needs the key of the value, so it finds nothing before a key provider has
   loaded its keys. If one table is defined several times with different keys, it
   knows the last ones. It does not see the rows of `db.execute()` or a value
   that `mapWith()` converts, it looks at the first 20 candidates in a text, and it
   pauses while somebody floods it with stored texts that look encrypted, so that
   those cost only a small part of the time.

The second layer has limits. A cast in SQL text (`email::text`) passes it, and
a value in SQL text has already been sent when PostgreSQL refuses the query. The
guard therefore also looks for the names of encrypted columns in SQL text, but
it does not understand SQL and cannot find every mistake. See
[SQL that you write as text](QUERYING.md#sql-that-you-write-as-text).

## Keys

- Create them with `npx drizzle-encryption-decryption generate-key` or
  `generateKey()`. Keep them in a secret manager, or encrypted by a KMS, with
  [`createKeyProvider`](../README.md#keys-from-a-kms-or-vault).
- Use different keys for encryption and search, and for every environment.
- Back them up, but not in the same place as the database backups: together
  they are the readable data.
- Losing the encryption key means losing the values. Losing the search key does
  not: set a new one, and `reencrypt()` makes new hashes.
- A leaked **encryption key** opens every value written with it, also in old
  backups. Change it, run `reencrypt()`, and treat the data as leaked.
- A leaked **search key** opens no value, but lets its holder test guesses, such
  as "is this email in the table?". [Change it](../README.md#change-the-search-key).
- Keys are in the memory of your process. They are not shown by
  `console.log`, `util.inspect` or `JSON.stringify` of any object of this
  package, and never in an error message.
- A key provider fails closed: without keys, every read and write of an
  encrypted column is an error. When a refresh fails, the loaded keys stay. When a
  refresh no longer returns the newest key, for example because it read an old
  version of the secret, the new set is used and you get the warning
  `DFE_KEY004`: values written with the missing key cannot be read.
- Tenants with tables of the same name share hashes and can read each other's
  values after a copy in the database, if the application chooses the schema with
  `search_path` or uses several databases with the same keys. The package does not
  see that choice. Define each table with `pgSchema(name)`, or give each tenant
  keys of its own.
- Do not make copies of a running process that has keys, such as a snapshot of a
  virtual machine that is started several times. The copies would share random
  numbers that must never be used twice, and they contain the keys. (A Node.js
  startup snapshot cannot contain keys: Node.js does not write it then.)

## What this package cannot see

- Your own logs. Do not log request bodies or the rows that you read.
- Errors of PostgreSQL. A unique index on a hash reports the hash, not the
  value.
- Copies of data from before you encrypted it: old backups, the write-ahead
  log, replicas, and dead rows until `VACUUM FULL`.

Report a problem privately: [SECURITY.md](../SECURITY.md).
