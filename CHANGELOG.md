# drizzle-encryption-decryption

## 1.0.1

### Patch Changes

- 96360b3: Queries that were refused by mistake now work: a relational query of Drizzle 1.0 with `offset` or `comment` directly after a search on an encrypted column, `desc()` on a table with an encrypted column named `desc`, and drizzle-seed 1.0.

  **SQL text inside a subquery**: an encrypted column of the outer query is now also found if the text reads a table of its own. In 1.0.0, ``exists(db.select().from(orders).where(sql`email::text <> ${value} and exists (select 1 from ${items})`))`` on a table with an encrypted `email` sent the value as it is and gave wrong rows. It is an error now. Not found, as before: a name without a table in front, inside a subquery that reads a table which is only text. See "SQL that you write as text" in docs/QUERYING.md.

  SQL text also finds encrypted columns with a name outside ASCII, such as `নাম` or `Émail`, without quotes, and those named `user` or `current_date` in `user is null` and `count(user)`, where PostgreSQL reads the word as the name of the database user or the date.

  `keyProvider.ready()` no longer fails when the keys are loaded and only the load after that failed. Clearer errors for a missing key, a value that is not valid, a column that is not searchable, and `insert … select`.

  The steps for tables that already hold data are now complete: encrypting an existing column, adding or changing `normalize`, and making a column searchable. If you changed `normalize` or `searchable` with 1.0.0 while the application was running, run `reencrypt()` once more: it writes only what is not current. If you encrypted an existing column, compare it with the old one before you drop that.

## 1.0.0

### Major Changes

- a49834b: First release: field-level encryption for Drizzle ORM and PostgreSQL. Encrypted column types (text, number, boolean, bigint, date, bytes, json), exact-match search with `eq`, `ne`, `inArray` and `notInArray`, unique encrypted columns and upserts, key rotation with `reencrypt()`, keys from a KMS or vault.

## 1.0.0-next.0

### Major Changes

- a49834b: First release: field-level encryption for Drizzle ORM and PostgreSQL. Encrypted column types (text, number, boolean, bigint, date, bytes, json), exact-match search with `eq`, `ne`, `inArray` and `notInArray`, unique encrypted columns and upserts, key rotation with `reencrypt()`, keys from a KMS or vault.
