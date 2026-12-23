/**
 * Helpers for tables that already hold encrypted data: which keys are in use,
 * and writing everything again with the current keys.
 *
 * Responsibility: read stored values page by page in primary key order, and
 * replace those that are not written with the current encryption key and
 * search key.
 * Depends on: `guard.ts` (column info), `crypto.ts`, drizzle-orm. Used by:
 * applications and scripts, through `index.ts`.
 *
 * Safety choices:
 * - A row is only updated if its stored value is still the one that was read,
 *   so a write by the application at the same moment is never overwritten.
 * - Plain SQL updates, so `$onUpdate` columns such as `updatedAt` stay as they
 *   are. (Database triggers do run.)
 * - Stops with an error at a value it cannot decrypt: nothing is skipped
 *   silently. Everything written before that point is complete and correct.
 */
import { is, sql, type SQL } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { parseStored, STORED_PATTERN } from './crypto';
import { EncryptionConfigError } from './errors';
import { infoOf, markSafe, nameIn, type ColumnInfo } from './guard';

/**
 * A Drizzle PostgreSQL database or transaction.
 *
 * @since 1.0.0
 */
export interface Database {
  /** Drizzle's `db.execute`. */
  execute(query: SQL): PromiseLike<unknown>;
}

/**
 * What {@link encryptionStatus} found in one column.
 *
 * @since 1.0.0
 */
export interface ColumnStatus {
  /** Rows with a value. */
  values: number;
  /** Rows where the column is null. */
  nulls: number;
  /** Number of values per key id. */
  keys: Record<string, number>;
  /** Values without a search hash. In a searchable column, searches give an error until `reencrypt()` has run. */
  withoutHash: number;
  /**
   * Values whose search hash was not made with the current (first) search key.
   * Unless their key is also in the list, searches do not find them.
   */
  otherSearchKey: number;
  /** Values that are not in the encrypted format. */
  notEncrypted: number;
}

/**
 * Options of {@link reencrypt}.
 *
 * @since 1.0.0
 */
export interface ReencryptOptions {
  /** Rows read at a time. Default: 500. */
  batchSize?: number;
  /** Count what would be written, without writing. Default: `false`. */
  dryRun?: boolean;
  /** Continue after this row: the `cursor` of an earlier run or of `onProgress`. */
  after?: unknown[];
  /** Called after every batch, with the totals so far. */
  onProgress?: (progress: ReencryptResult) => void;
  /** Stops before the next batch when aborted; the result so far is returned. */
  signal?: AbortSignal;
}

/**
 * Totals of {@link reencrypt}.
 *
 * @since 1.0.0
 */
export interface ReencryptResult {
  /** Rows read. */
  scanned: number;
  /** Rows written again (with `dryRun`: rows that need it). */
  updated: number;
  /**
   * Rows given up on because the application changed them again and again
   * at the same moment. Not 0? Run `reencrypt()` once more.
   */
  skipped: number;
  /** Primary key values of the last row read; pass it as `after` to continue. */
  cursor?: unknown[];
  /** Whether the end of the table was reached. */
  done: boolean;
}

/** One value of `after` as PostgreSQL reads it. */
function cursorText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'bigint') return String(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  throw new EncryptionConfigError(
    '"after" must be the "cursor" of an earlier run, or simple values of the primary key.',
  );
}

/** How often a row is tried that changes at the same moment. */
const ATTEMPTS = 5;

interface EncryptedColumn {
  key: string;
  name: SQL;
  info: ColumnInfo;
}

function describe(db: Database, table: PgTable): { columns: EncryptedColumn[]; keys: string[] } {
  if (!is(table, PgTable)) {
    throw new EncryptionConfigError(
      'Pass a table made with pgTable(). (A materialized view is changed by refreshing it.)',
    );
  }
  const config = getTableConfig(table);
  const property = new Map(Object.entries(table).map(([key, column]) => [column, key]));
  const columns = config.columns.flatMap((column) => {
    const info = infoOf(column);
    if (!info) return [];
    const key = property.get(column) ?? column.name;
    return [{ key, name: sql`${sql.identifier(nameIn(db, column))}`, info }];
  });
  if (columns.length === 0) {
    throw new EncryptionConfigError(`The table "${config.name}" has no encrypted columns.`);
  }
  const single = config.columns.filter((column) => column.primary);
  const primary = single.length > 0 ? single : (config.primaryKeys[0]?.columns ?? []);
  return { columns, keys: primary.map((column) => nameIn(db, column)) };
}

/** Runs SQL written here: names come from the schema, values are parameters. */
async function run(db: Database, query: SQL): Promise<Record<string, unknown>[]> {
  const result = (await db.execute(markSafe(query))) as any;
  return Array.isArray(result) ? result : result.rows;
}

/**
 * Counts, for every encrypted column of a table, how many values each key
 * has. Use it before you remove an old key, and to see whether
 * {@link reencrypt} is needed. Reads the whole table; decrypts nothing.
 *
 * @param db - A Drizzle PostgreSQL database.
 * @param table - The table.
 * @returns One {@link ColumnStatus} per encrypted column, by property name.
 * @throws {@link EncryptionConfigError} (`ERR_DFE_CONFIG`) if the table has no
 * encrypted columns.
 * @example
 * ```ts
 * const status = await encryptionStatus(db, users);
 * // { email: { values: 1200, nulls: 3, keys: { k1: 1000, k2: 200 }, ... } }
 * ```
 * @since 1.0.0
 */
export async function encryptionStatus(
  db: Database,
  table: PgTable,
): Promise<Record<string, ColumnStatus>> {
  const out: Record<string, ColumnStatus> = {};
  for (const { key, name, info } of describe(db, table).columns) {
    const stored = sql`(${name} #>> '{}')`;
    const valid = sql`${stored} ~ ${sql.raw(`'${STORED_PATTERN}'`)}`;
    const rows = await run(
      db,
      sql`select case when ${name} is null then 'null' when ${valid} then 'key' else 'other' end as "kind",
        case when ${valid} then split_part(${stored}, '.', 3) end as "search",
        case when ${valid} then split_part(${stored}, '.', 4) end as "id",
        count(*)::text as "count" from ${table} group by 1, 2, 3`,
    );
    const status: ColumnStatus = {
      values: 0,
      nulls: 0,
      keys: {},
      withoutHash: 0,
      otherSearchKey: 0,
      notEncrypted: 0,
    };
    const keys = new Map<string, number>();
    for (const row of rows) {
      const count = Number(row.count);
      if (row.kind === 'null') {
        status.nulls += count;
        continue;
      }
      status.values += count;
      if (row.kind === 'other') {
        status.notEncrypted += count;
        continue;
      }
      const id = String(row.id);
      keys.set(id, (keys.get(id) ?? 0) + count);
      if (row.search === '') status.withoutHash += count;
      else if (info.searchable && row.search !== info.ring().searchKeyIds[0]) {
        status.otherSearchKey += count;
      }
    }
    status.keys = Object.fromEntries(keys);
    out[key] = status;
  }
  return out;
}

/** The value to store instead, or undefined if the stored one is current. */
function renew(info: ColumnInfo, stored: string): string | undefined {
  const value = info.open(stored);
  const parts = parseStored(stored);
  const { primaryId, searchKeyIds } = info.ring();
  const [hash, searchKeyId] = info.searchable ? [info.hashes(value)[0], searchKeyIds[0]] : ['', ''];
  if (parts?.keyId === primaryId && parts.hash === hash && parts.searchKeyId === searchKeyId) {
    return undefined;
  }
  return info.seal(value);
}

/**
 * Writes every encrypted value of a table again that does not use the current
 * encryption key, the current search key, or the current `searchable` and
 * `normalize` settings. Run it after changing any of them, before you remove
 * an old key. Safe to run while the application is in use, to stop, and to
 * run again. A process with the old settings can still write old values, so
 * remove a key only when {@link encryptionStatus} no longer counts it. With row
 * level security, run both as a role that sees all rows.
 *
 * If it stops with an error at a row (a value that cannot be decrypted, or a
 * duplicate that a unique index refuses), the error has the primary key of
 * that row in its property `primaryKey`.
 *
 * @param db - A Drizzle PostgreSQL database.
 * @param table - The table. It needs a primary key.
 * @param options - See {@link ReencryptOptions}.
 * @returns The totals, see {@link ReencryptResult}.
 * @throws {@link EncryptionConfigError} (`ERR_DFE_CONFIG`) if the table has no
 * encrypted columns or no primary key, if a primary key value is null, or if
 * `after` has a value that is not usable.
 * @throws {@link DecryptionError} (`ERR_DFE_DECRYPT`) at a value that cannot
 * be decrypted, for example because its key was removed.
 * @example
 * ```ts
 * // keys: [{ id: 'k2', key: newKey }, { id: 'k1', key: oldKey }]
 * const { updated } = await reencrypt(db, users);
 * ```
 * @since 1.0.0
 */
export async function reencrypt(
  db: Database,
  table: PgTable,
  options: ReencryptOptions = {},
): Promise<ReencryptResult> {
  const { columns, keys } = describe(db, table);
  const { batchSize = 500, dryRun = false, onProgress, signal } = options;
  if (keys.length === 0) {
    throw new EncryptionConfigError('reencrypt() needs a table with a primary key.');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new EncryptionConfigError('"batchSize" must be a whole number of at least 1.');
  }
  if (options.after !== undefined && options.after.length !== keys.length) {
    throw new EncryptionConfigError('"after" must have one value per primary key column.');
  }
  const comma = sql`, `;
  const keyNames = keys.map((key) => sql`${sql.identifier(key)}`);
  const keyList = sql.join(keyNames, comma);
  // With the table in front: a bare name in "order by" means a column of the
  // result first, and a key column can be called "k0" or "exact" like one.
  const order = sql.join(
    keyNames.map((key) => sql`${table}.${key}`),
    comma,
  );
  // As text, so every driver returns the same thing and a big number or a
  // timestamp in the key keeps all its digits.
  const selected = [
    ...keyNames.map((key, index) => sql`${key}::text as ${sql.identifier(`k${index}`)}`),
    ...columns.map(({ name }, i) => sql`(${name} #>> '{}') as ${sql.identifier(`v${i}`)}`),
  ];
  const result: ReencryptResult = { scanned: 0, updated: 0, skipped: 0, done: false };
  if (options.after) result.cursor = options.after.map(cursorText);

  // The types of the key, as the database names them. The values are sent as
  // text and cast: "id = $1" fails with drivers that say that $1 is a text (AWS
  // Data API). -1: without it, char(5) would become char(1) and lose letters.
  const [types] = await run(
    db,
    sql`select ${sql.join(
      keyNames.map(
        (key, i) => sql`format_type(pg_typeof(${key})::oid, -1) as ${sql.identifier(`t${i}`)}`,
      ),
      comma,
    )} from ${table} limit 1`,
  );
  if (!types) {
    result.done = true; // an empty table
    onProgress?.({ ...result });
    return result;
  }
  const cast = (value: SQL, index: number): SQL =>
    sql`${value}::text::${sql.raw(String(types[`t${index}`]))}`;
  const keyValues = (values: unknown[]): SQL =>
    sql.join(
      values.map((value, index) => cast(sql`${value}`, index)),
      comma,
    );
  // A key whose text does not lead back to it (null, or a float that the
  // server shortens) would not find its row, which then looks deleted.
  const isExact = sql`((${keyList}) = (${sql.join(keyNames.map(cast), comma)})) as "exact"`;

  const renewRow = async (first: Record<string, unknown>, id: unknown[]): Promise<void> => {
    const isRow = sql`(${keyList}) = (${keyValues(id)})`;
    let row: Record<string, unknown> | undefined = first;
    for (let attempt = 0; row && attempt < ATTEMPTS; attempt++) {
      const set: SQL[] = [];
      const unchanged: SQL[] = [];
      for (const [index, { name, info }] of columns.entries()) {
        const stored = row[`v${index}`] as string | null;
        const renewed = stored === null ? undefined : renew(info, stored);
        if (renewed === undefined) continue;
        set.push(sql`${name} = to_json(${renewed}::text)`);
        unchanged.push(sql`(${name} #>> '{}') = ${stored}`);
      }
      if (set.length === 0) return;
      const written =
        dryRun ||
        (
          await run(
            db,
            sql`update ${table} set ${sql.join(set, comma)} where ${isRow} and ${sql.join(unchanged, sql` and `)} returning 1 as "ok"`,
          )
        ).length > 0;
      if (written) {
        result.updated += 1;
        return;
      }
      // The application wrote or deleted the row in the meantime: look again.
      [row] = await run(db, sql`select ${sql.join(selected, comma)} from ${table} where ${isRow}`);
    }
    if (row) result.skipped += 1;
  };

  while (!signal?.aborted) {
    const where = result.cursor ? sql` where (${keyList}) > (${keyValues(result.cursor)})` : sql``;
    const rows = await run(
      db,
      sql`select ${isExact}, ${sql.join(selected, comma)} from ${table}${where} order by ${order} limit ${sql.raw(String(batchSize))}`,
    );
    for (const row of rows) {
      if (!['true', 't'].includes(String(row.exact))) {
        throw new EncryptionConfigError(
          'reencrypt() cannot continue: a primary key value of this table is null, or its text ' +
            'form is not exact. Is the primary key in your schema the one in the database?',
        );
      }
      const cursor = keys.map((_, index) => row[`k${index}`]);
      result.scanned += 1;
      try {
        await renewRow(row, cursor);
      } catch (error) {
        // Not in the message, which may be logged: a key can be personal data.
        if (error instanceof Error) Object.assign(error, { primaryKey: cursor });
        throw error;
      }
      result.cursor = cursor;
    }
    if (rows.length < batchSize) result.done = true;
    onProgress?.({ ...result });
    if (result.done) break;
  }
  return result;
}
