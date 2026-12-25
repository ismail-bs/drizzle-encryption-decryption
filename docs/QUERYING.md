# Queries on encrypted columns

A query built with Drizzle's query builder either gives the same result as it
would on an ordinary column, or stops with `UnsupportedQueryError` before
anything is sent to the database. This page lists both. Every row is covered by
tests that run the same query on an encrypted and on an ordinary table and
compare the results, on Drizzle 0.45 and 1.0.

"Searchable" means a column with `{ searchable: true }` and a `searchKey`.

## What works

### On every encrypted column

| What                                                                               | Example                                                                        |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Select, nested fields, whole tables                                                | `db.select({ mail: users.email }).from(users)`                                 |
| Insert, update, `returning`                                                        | `.values({ email })`, `.set({ email })`, `.returning()`                        |
| Set to null, or leave out                                                          | `.set({ email: null })`                                                        |
| `isNull`, `isNotNull`                                                              | `where(isNull(users.ssn))`                                                     |
| `count(column)`                                                                    | `db.select({ n: count(users.ssn) })`                                           |
| Joins, `exists`, `$count` and lateral joins on **other** columns                   | `leftJoin(orders, eq(orders.userId, users.id))`                                |
| Subqueries, CTEs and views that return the column                                  | `db.select().from(users).as('u')`                                              |
| `unionAll` of the same column, or with `null` in the second query                  | `unionAll(a, b)`                                                               |
| Relational queries, nested, with `columns`, `orderBy` and `limit` on other columns | `db.query.users.findMany({ with: { orders: true } })`                          |
| Upsert, with the new value from `excluded()`                                       | `.onConflictDoUpdate({ target: users.id, set: { ssn: excluded(users.ssn) } })` |
| Prepared statements, transactions, savepoints, read replicas                       | `.prepare('by_email')`                                                         |

Prepared statements need a connection that keeps them. Supabase's transaction
pooler (port 6543) does not, for any column, encrypted or not: with
`node-postgres` the query can fail with `prepared statement "…" already exists`.
There, give an empty name, `.prepare('')`, or use the session pooler (port 5432);
with `postgres-js`, set `prepare: false`
([Supabase, read 2026-12-23](https://supabase.com/docs/guides/troubleshooting/disabling-prepared-statements-qL8lEL)).

### Only on searchable columns

| What                                                  | Example                                                                                      |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `eq`, `ne` with a value or placeholder                | `eq(users.email, sql.placeholder('email'))`                                                  |
| `inArray`, `notInArray`                               | `inArray(users.email, emails)`                                                               |
| Combined with `and`, `or`, `not`, `case when`         | `or(eq(users.email, a), eq(users.phone, b))`                                                 |
| In your own SQL, with `=`, `<>` or `!=` and a value   | `` sql`${users.email} = ${email}` ``                                                         |
| On a field of a subquery, CTE or view                 | `where(eq(sub.email, email))`                                                                |
| Relational `where`                                    | `where: { email: { eq: email } }`, also `ne`, `in`, `notIn`, `OR`, `NOT`, `where: { email }` |
| The same column of two aliases                        | `eq(a.email, b.email)`                                                                       |
| `in` a subquery that returns the same column          | `inArray(users.email, db.select({ e: users.email }).from(users))`                            |
| `groupBy`, `countDistinct`, `selectDistinctOn`        | `groupBy(users.email)`                                                                       |
| Upsert target, with a unique index on `searchIndex()` | `.onConflictDoUpdate({ target: users.email, … })`                                            |

`ne` and `notInArray` leave out rows with `null`, as always in SQL.

With Drizzle 1.0, `where: { email: value }` also takes an object, as operators.
If `value` comes from a request and was not checked, `{ "ne": "x" }` finds other
rows. This is so for every column. Write `{ email: { eq: value } }`: an object
there is an error on an encrypted column.

## What is refused, and what to do instead

| Query on an encrypted column                                                                                                                              | Instead                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `like`, `ilike`, regular expressions, full-text search                                                                                                    | Search for the whole value. Or store the part you search by in its own encrypted searchable column.       |
| `gt`, `gte`, `lt`, `lte`, `between`                                                                                                                       | Store a coarser value in an ordinary column if you can accept it, such as the year of birth.              |
| `orderBy`, `min`, `max`                                                                                                                                   | Sort by another column, or in your application after reading.                                             |
| `selectDistinct`, `union`, `intersect`, `except`                                                                                                          | `selectDistinctOn([users.email])` with a searchable column, or `unionAll`.                                |
| Functions and casts: `` sql`lower(${users.email})` ``                                                                                                     | The `normalize` option, or do it in your application.                                                     |
| Comparing two different encrypted columns, or one with an ordinary column                                                                                 | Join on an id.                                                                                            |
| The newest row of each value: `selectDistinctOn([users.email])` with `orderBy(users.email, …)`                                                            | `inArray(users.id, db.select({ id: max(users.id) }).from(users).groupBy(users.email))`                    |
| A column without `searchable` in `where`, `on` or `having`                                                                                                | Add `searchable: true`. If the table has data, follow [these steps](#make-a-column-with-data-searchable). |
| A subquery as a single value: `(select email from …)`                                                                                                     | Join the subquery.                                                                                        |
| `unionAll` with `null` in the first query                                                                                                                 | Put the query with the encrypted column first.                                                            |
| `sql` with a whole table: `` sql`to_json(${users})` ``                                                                                                    | Select the fields you need.                                                                               |
| `db.execute(query)` where the query returns encrypted columns                                                                                             | Await the query itself: `await query`.                                                                    |
| `insert … select` into a table with encrypted columns                                                                                                     | Read the rows, then insert them.                                                                          |
| ``set: { role: sql`excluded.email` }``                                                                                                                    | `excluded(users.email)`, only for the same column.                                                        |
| Joins, `groupBy`, upserts by an encrypted column while two search keys are in use                                                                         | Finish [changing the search key](../README.md#change-the-search-key).                                     |
| `bulkInsert` and `bulkUpdate` of `drizzle-orm/postgres` (1.0)                                                                                             | `db.insert(…).values([…])`. These methods do not use Drizzle's dialect.                                   |
| A CTE with the name of a table that the query also uses                                                                                                   | Rename the CTE.                                                                                           |
| `coalesce(excluded.x, …)` and other SQL as the new value of an encrypted column                                                                           | Leave the column out of `set` when there is no new value.                                                 |
| `is distinct from`                                                                                                                                        | `ne`, together with `isNull` or `isNotNull` where null matters.                                           |
| `` sql`coalesce((select ${contacts.email} from ${contacts} …), '')` `` in a select of one table that has an encrypted column with the same name (`email`) | Put a query of the query builder there, or join the table.                                                |
| `db.$count(alias)` (does not work in Drizzle itself)                                                                                                      | `db.select({ n: count() }).from(alias)`.                                                                  |

Selecting a column that you group by, `select({ email: users.email, n: count()
}).groupBy(users.email)`, is an error of PostgreSQL, because the query groups by
the hash. Leave the column out, or group by the primary key as well. For the
different values themselves, use `selectDistinctOn([users.email])`.

`orderBy(users.email)` is refused by the package. Sorting by position
(``orderBy(sql`2`)``) and other text that the package cannot read is refused
by PostgreSQL, because the type `json` has no order.

## SQL that you write as text

In `` sql`…` `` the package checks Drizzle objects, such as `${users.email}`
and `${users}`. It also looks for the names of encrypted columns in the text,
if the table is part of the same query:

```ts
// Refused, nothing is sent: the text names an encrypted column.
try {
  await db
    .select({ id: users.id })
    .from(users)
    .where(sql`email::text = ${email}`);
} catch (error) {
  console.error(error);
}

// Works. The hash is sent, not the value.
await db
  .select({ id: users.id })
  .from(users)
  .where(sql`${users.email} = ${email}`);
```

A refused query throws at once, as Drizzle does when it cannot build a query, and
not through the promise. So use `try` with `await`: a `.catch()` behind the query
does not get the error.

This finds most mistakes, not all of them. The package does not understand SQL,
so it **cannot promise anything about SQL text**:

- SQL that names the table only as text, such as
  ``db.execute(sql`select id from users where email = ${email}`)``, is refused if
  a value stands in it and it names an encrypted column. The package knows the
  tables that your application has defined, by name (with two databases in one
  process, also a table of the same name in the other one). It cannot recognize a table
  behind a view, a function, a CTE (`with x as (…)`), a subquery in a subquery or
  a name that is put together in the database, and not the whole row
  (`users::text`) there.
- SQL text can name something that PostgreSQL does not see from there. If the
  package can tell, it is refused; otherwise the value is sent and PostgreSQL
  gives the error.
- In a subquery, a name that a table of that subquery has counts as that table's
  column. PostgreSQL can still mean the table outside, for example in an `on`
  that stands before the join of that table. Write the table in front of the name.
- A subquery in SQL text can read a table that is only a name there (`from c`),
  another subquery (`from (select …) c`), or a function (`from unnest(…) c`). The
  package does not know which columns those have, so it takes a name without a table in front as theirs. If they do
  not have it, PostgreSQL uses the encrypted column of the query outside: the value
  is sent as it is, and the rows are wrong. Write `${contacts}` and not `contacts`,
  and write the table in front of the name.
- `select *`, functions and views in the database return the encrypted text.
  With `db.execute()` you get it as it is. A query of the query builder that
  returns such a text through an ordinary column or through SQL is an error, also
  if it is a copy, such as a log table that a trigger fills. Copies inside the
  objects of a `json` or `jsonb` column are returned as they are, and so is an
  encrypted text with a letter, digit, `-` or `_` directly after it.

Sometimes the name in your text means something else, and the query is refused
all the same:

- It belongs to another table: write that table in front of it,
  `contacts.email` instead of `email`. If two schemas have a table of that name,
  write the schema too.
- It is a name that you gave to a field, as in ``orderBy(sql`value desc`)``:
  give the field a name that no encrypted column of the query has. Inside an
  expression, such as `` sql`lower(${field})` ``, PostgreSQL does not know the
  names of your fields at all and takes a column with that name, if need be from
  the query around it. Repeat the expression there instead of the field.
- It is a column of a function, as in `jsonb_each(…) as kv(key, value)`: use
  another name there.
- It is a word of SQL, and an encrypted column has the same name: `from` in
  `extract(year from …)`, `end` in `case … end`, `first` in `fetch first`, or
  `user`. Give that column another name in the database. (`desc` directly after `${column}` or `)` is fine.)

A table with encrypted columns can stand in SQL text only after
`select count(*) from` and `select 1 from`, without a new name (`${orders} o`):
`` sql`exists (select 1 from ${orders} where ${eq(orders.userId, users.id)})` ``.
For anything else, put a query of the query builder into the text:
`` sql`(${db.select({ last: max(orders.id) }).from(orders)})` ``.

## Tables made from other tables

A value is bound to the table and column it was written to. With Drizzle 1.0,
`users.email.toBuilder()` gives a column for a new table that is encrypted in the
same way, and bound to the new table. Read the rows and insert them there: a copy
made in the database, such as `insert … select`, cannot be read. To move or
rename a table with its data, set the option `context` to the old name.

## Indexes

`searchIndex(column)` is the expression that searches use, so PostgreSQL can
use the index for `eq` and `inArray`. In SQL it is:

```sql
create index users_email_idx on users (((split_part((email #>> '{}'), '.', 2))::uuid));
```

It is an ordinary B-tree index of 16-byte values. `ne` and `notInArray` do not
use an index, as with every column. An index with more columns works too:

```ts
import { createEncryption, searchIndex } from 'drizzle-encryption-decryption';
import { index, integer, pgTable } from 'drizzle-orm/pg-core';

const enc = createEncryption({
  keys: () => [{ id: 'k1', key: process.env.FIELD_KEY! }],
  searchKey: () => process.env.SEARCH_KEY!,
});
export const members = pgTable(
  'members',
  { orgId: integer('org_id'), email: enc.text('email', { searchable: true }) },
  (t) => [index('members_org_email').on(t.orgId, searchIndex(t.email))],
);
```

## Make a column with data searchable

The stored values have no hash yet. Until they have one, a search or the index
on the column fails with this error of PostgreSQL:
`invalid input syntax for type uuid: ""`. In this order it does not happen:

1. Deploy `searchable: true` everywhere, without the index, and without code
   that searches the column.
2. Run `reencrypt()`.
3. Check that `encryptionStatus()` shows `withoutHash: 0` for the column.
4. Add the index with `searchIndex()`, then the code that searches.

A new column, or an empty table, needs none of this.

## Values

- Types are strict: `eq(users.age, '42')` on `enc.number()` is an error. The
  hash of the text would differ from that of the number, so the search would
  find nothing.
- `0` and `-0` are equal. `NaN` and infinite numbers are refused.
- Text is compared exactly: case, spaces and Unicode form count. Use
  `normalize` for anything else, for example
  `normalize: (name) => name.normalize('NFC').toLowerCase()`.
- `enc.json()` stores what `JSON.stringify` gives, and cannot be searched.
