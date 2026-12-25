# Architecture

How the package works inside, and why. For using it, see the
[README](../README.md) and [QUERYING.md](QUERYING.md).

## Parts

```mermaid
flowchart LR
  app[Your schema and queries] --> columns[columns.ts<br/>column types]
  app --> maintenance[maintenance.ts<br/>reencrypt, status]
  columns --> guard[guard.ts<br/>checks every query]
  columns --> codec[codec.ts<br/>value to bytes]
  columns --> keys[keys.ts<br/>key providers]
  keys --> crypto[crypto.ts<br/>format, AES, HMAC]
  maintenance --> guard
  maintenance --> crypto
  guard -. patches .-> drizzle[Drizzle PgDialect]
```

`crypto.ts`, `codec.ts` and `keys.ts` know nothing about Drizzle. `guard.ts`
knows nothing about keys: it asks the column for a hash.

## Writing and reading

```mermaid
sequenceDiagram
  participant A as Application
  participant D as Drizzle with guard
  participant C as Column
  participant P as PostgreSQL
  A->>D: insert(users).values({ email })
  D->>C: encode email
  C->>C: check type, hash with search key, encrypt with first key
  D->>P: insert … values ('"dfe1.…"')
  A->>D: select().from(users).where(eq(users.email, value))
  D->>C: hash value
  D->>P: … where split_part(email, '.', 2)::uuid = hash
  P-->>D: rows with stored values
  D->>C: decode email
  C->>C: check tag and column, decrypt
  D-->>A: readable rows
```

## How a query is checked

```mermaid
flowchart TD
  q[Query reaches PgDialect] --> own{Built by Drizzle's<br/>query builder?}
  own -- yes --> parts[Check each part the application passed:<br/>fields, where, on, having, order, values]
  own -- no, sql template --> parts
  parts --> col{Encrypted column<br/>in a part?}
  col -- no --> names
  col -- yes --> place{In an allowed place?}
  place -- "= <> in, searchable" --> hash[Compare hashes]
  place -- "is null, count, plain field" --> keep[Leave as it is]
  place -- anything else --> refuse[UnsupportedQueryError]
  hash --> names
  keep --> names
  names{Can a name in the SQL mean<br/>another column than the object?} -- yes --> refuse
  names -- no --> send[Sent to PostgreSQL]
```

The guard patches the methods of `PgDialect.prototype` once, when
`createEncryption()` is first called. Every database, transaction, replica,
view and standalone query builder of that copy of Drizzle renders its SQL there,
so there is nothing for the application to call. The application's SQL objects
are never changed: the guard renders a checked copy.

If a method that the guard needs is missing in a Drizzle version,
`createEncryption()` throws. It also builds three small queries and throws if the
guard did not refuse or change them as it should: a later version could keep the
names of the methods and use them in another way.

Drizzle 0.45 has two copies, one for `import` and one for `require`, and only the
one that the package uses is patched. A `db` of the other copy is not guarded. Its
encrypted columns still refuse to be written, and reading a value is an error if
no query went through the guard before. SQL that contains no value of a column,
such as `like(users.email, 'a%')`, is sent. Nothing in the package can prevent
that, because none of its code runs then. The check when reading is one flag for
the whole process: it finds an application that uses only the wrong copy, not one
that uses both.

## Stored format

A value is one JSON string:

```text
dfe1.HASH.SEARCHKEYID.KEYID.BODY
```

| Part          | Content                                                                                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dfe1`        | Version of the format                                                                                                                                                              |
| `HASH`        | First 128 bits of HMAC-SHA-256 with the search key over `dfe1`, a zero byte, the context, a zero byte and the plaintext; written as a UUID. Empty if the column is not searchable. |
| `SEARCHKEYID` | First 8 hex digits of HMAC-SHA-256 with the search key over `dfe1 search key id`. Empty like the hash.                                                                             |
| `KEYID`       | The `id` of the encryption key                                                                                                                                                     |
| `BODY`        | base64url, without padding, of nonce (12 bytes), ciphertext and tag (16 bytes)                                                                                                     |

- **Context** is `table.column`, or `schema.table.column` in another schema than
  the default one, or the option `context`.
- **Additional authenticated data** is everything before the last dot, a zero
  byte, and the context.
- **Plaintext** is one byte for the type (`s` text, `n` number, `b` boolean, `i`
  bigint, `d` date, `j` JSON, `B` bytes) and the value as UTF-8 text, or the
  bytes themselves.

You can read a value without this package:

```js
import { createDecipheriv } from 'node:crypto';

// key: 32 bytes. context: 'users.email'. Returns the type letter and the value.
function decryptStored(stored, key, context) {
  const dot = stored.lastIndexOf('.');
  const body = Buffer.from(stored.slice(dot + 1), 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${stored.slice(0, dot)}\0${context}`));
  decipher.setAuthTag(body.subarray(-16));
  const plain = Buffer.concat([decipher.update(body.subarray(12, -16)), decipher.final()]);
  return [plain.toString('utf8', 0, 1), plain.toString('utf8', 1)];
}
```

A test runs exactly this code against stored golden values.

Every later version of the package reads this format. A new format gets a new
prefix, and an older package that meets it says that it must be updated.

## Decisions

### ADR 0001: Store values as `json`

PostgreSQL has no `=`, `<`, `like`, `order by`, `group by` or `distinct` for
`json`. A query that gets past the guard is an SQL error, where `text` would give
an empty or wrong result. The cost: two characters per value, and the search
expression needs `#>> '{}'`. `jsonb` was rejected because it can be compared;
`bytea` for the same reason.

### ADR 0002: Hash and ciphertext in one column

The hash could be a second column. Then the application, or a trigger, would
have to keep two columns the same, and a forgotten one gives wrong searches. In
one value, both are written together and the hash is authenticated. The cost:
the index is on an expression, which is why `searchIndex()` exists.

### ADR 0003: Patch `PgDialect` instead of wrapping `db`

A wrapper only protects queries that go through it; a transaction, a view or a
colleague's `drizzle()` call would not. Drizzle's column hooks alone are not
enough either: Drizzle does not call them for `like`, or for a column compared
with SQL, and the readable value would be sent. The cost: the package depends on
methods that are not public API. The supported range is therefore narrow for
Drizzle 1.0 release candidates, each version is tested, and a missing method is
an error at startup.

### ADR 0004: An allow-list

The guard refuses what it does not know. A new feature of Drizzle is then a
refused query that can be added later, not a leak.

### ADR 0005: Bind values to the column, not to the row

With the primary key in the authenticated data, a value could not be copied to
another row. But the key of a new row is often made by the database after the
value has been encrypted, and an `update … where role = 'admin'` does not know
the rows it changes. It would work in some queries only. The limit is documented
in [SECURITY-MODEL.md](SECURITY-MODEL.md).

### ADR 0006: Exact search only

Order-preserving or partial-match schemes tell anyone who reads the table far
more about the values. Rows with equal values are the one thing this package
reveals, and only for columns that opt in.

### ADR 0007: A fingerprint of the search key in every value

With a wrong search key, reading works and every search finds nothing. The
fingerprint makes this visible: reading such a value gives the warning
`DFE_KEY002`, and `encryptionStatus()` counts them.

### ADR 0008: The search key is fixed while the process runs

A prepared statement can hold hashes. If a key provider changed the search key
underneath, it would silently miss rows. A refresh with another search key is
ignored and reported once (`DFE_KEY003`). Encryption keys can change at any time.

### ADR 0009: Refuse joins and groups while two search keys are in use

One value then has two possible hashes. Searches look for both. A join, a group
or an upsert would need all rows on one key to be right.

### ADR 0010: Drizzle from 0.45.2

0.45.0 and 0.45.1 have a published SQL injection problem
([GHSA-gpj5-g38j-94v9](https://github.com/advisories/GHSA-gpj5-g38j-94v9)).
Security software should not support them.

### ADR 0011: No runtime dependencies

Everything needed is in `node:crypto`. Each dependency would be more code that
sees keys and values.

### ADR 0012: Look for column names in SQL text

SQL text is outside the promise, but mistakes there are easy to make. The guard
compares the words in the text with the encrypted columns of the tables in the
same query, and refuses a match. It reads the text from left to right, without
going back, so that long text takes no longer. Text that is not only ASCII is read
in three ways: as PostgreSQL does, which takes every other character as part of a
name, and twice more strictly, because a pasted “quote” or an invisible character
would else hide a name whose value is sent before PostgreSQL gives the error. A
match in one of them is enough. It skips comments, string literals, casts,
aliases, function calls and names with another table in front. A wrong refusal is
possible when an unqualified name belongs to another table; the message says to
write the table in front of it. A table that is only named in the text is
recognized by its name, if the application has defined it with encrypted
columns. In a subquery, a name that a `${table}` of the text can have is that
table's; the guard looks for the nearest one, as PostgreSQL does. It does so only
in text with a "from", so that nothing else can stop the check of a name. That check only runs for SQL with values in it: without a value nothing
readable can be sent, and migrations write such SQL. A parser for SQL was rejected: it would be the
largest part of the package and still be wrong about functions and views.

### ADR 0013: Test the guard with random query shapes

PostgreSQL looks for a column name first in the tables that the place in the SQL
can see, then in the statements around it. A subquery in `from`, a CTE and the
other side of a union do not see the tables beside them. The guard follows the
same rule: only a table that is seen from there settles a column. In every other
case it also compares the name with all statements further outside, and refuses
the query if one has an encrypted column of that name.

Whether a column name in SQL means the column that the query object says depends
on every table, alias, CTE and subquery around it. Reviews by hand found holes
in this again and again, some of them opened by the fix of the last one.
`test/shapes.spec.ts` therefore builds random queries with confusing names, runs
them on ordinary and on encrypted tables, and fails on any difference that is
not a refusal. `test/levels.spec.ts` does the same with SQL text that has
subqueries of its own. Both were checked against older versions of the guard with known
holes: a generator that does not find those proves nothing.

### ADR 0014: Check results as well

The guard decides before a query is sent. If it ever misses something, an
encrypted value could come back as if it were data. So every text that arrives
through an ordinary column or through SQL is compared with the stored format,
and it is an error if a key of a known column opens it. This does not depend on
the rules of the guard. Drizzle passes such values through a function that does
nothing; the package puts its check there. `db.execute()` does not use it.

The key is part of the check on purpose. With the format alone, anyone who can
save a text, such as a user name, could write one that looks encrypted, and every
query that reads it would fail.

For the same reason the check must be cheap. A text can contain many imitations,
and an application can have hundreds of encrypted columns. The first byte of the
content names its type and can be decrypted without knowing the column, so nearly
all imitations are given up on there. Failed attempts of all texts together have a
limit per second, whatever the number of rows and columns. When stored imitations,
or many values of columns that the process does not define, use it up, this check
pauses for a moment. The guard, which
decides before a query is sent, does not.

### ADR 0015: Do not rely on the driver for types

With most drivers PostgreSQL finds out the type of a parameter itself. The AWS
Data API declares every string as text, and then `uuid = text` is an error. The
SQL of this package therefore casts what it sends, and `reencrypt()` lets
PostgreSQL convert key values to the types of the table.
`test/text-values.spec.ts` runs with a driver that behaves like that.

## Warnings

Sent once per process with `process.emitWarning`:

| Code         | Meaning                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------- |
| `DFE_KEY001` | A key provider could not refresh its keys. The loaded ones stay in use.                                        |
| `DFE_KEY002` | Values were read whose hash was made with an unknown search key. Searches do not find them: run `reencrypt()`. |
| `DFE_KEY003` | A key provider returned another search key than the one in use. Restart to use it.                             |
| `DFE_KEY004` | A key provider no longer returns the key that encrypted new values until then. An old version of the secret?   |

## Drizzle internals in use

Listed at the top of [src/guard.ts](../src/guard.ts), with the versions they
differ in. The `canary` workflow runs all tests on the newest Drizzle versions
twice a week.
