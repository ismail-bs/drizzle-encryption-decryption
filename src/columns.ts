/**
 * Encrypted column types: the public way to use the package.
 *
 * Responsibility: check the options, build Drizzle columns that encrypt and
 * decrypt, and attach to each column what the query guard needs to know.
 * Depends on: `crypto.ts`, `codec.ts`, `keys.ts`, `guard.ts`, drizzle-orm.
 * Used by: applications (through `index.ts`), `maintenance.ts`.
 *
 * Why the storage type is `json`: PostgreSQL has no `=`, `<`, `like`,
 * `group by`, `distinct` or `order by` for json. A comparison that reaches
 * the database unnoticed is therefore an SQL error, not an empty result.
 */
import { Table, sql, type Column, type SQL } from 'drizzle-orm';
import { PgTable, check, customType } from 'drizzle-orm/pg-core';
import { decodeValue, encodeValue, type ValueType } from './codec';
import {
  KeyRing,
  MISSING_SEARCH_KEY,
  parseStored,
  type KeyInput,
  type SearchKeyInput,
} from './crypto';
import { EncryptionConfigError, EncryptionError, UnsupportedQueryError } from './errors';
import {
  guardWasUsed,
  hashExpression,
  INFO,
  infoOf,
  install,
  markSafe,
  remember,
  type ColumnInfo,
} from './guard';
import { isKeyProvider, type KeyProvider } from './keys';

/**
 * Options of {@link createEncryption}: `keys` (and `searchKey`), or a
 * `keyProvider` that loads them at run time.
 *
 * @since 1.0.0
 */
export interface EncryptionOptions {
  /**
   * The encryption keys. The first one encrypts new values, all of them
   * decrypt. Pass a function to read them only when the first value is
   * encrypted or decrypted, so tools that only load the schema (drizzle-kit)
   * need no keys.
   */
  keys?: KeyInput[] | (() => KeyInput[]);
  /**
   * Key of the search hashes, needed for searchable columns. It must differ
   * from the encryption keys. A list while it is being changed, see
   * {@link SearchKeyInput}. Can be a function, like `keys`.
   */
  searchKey?: SearchKeyInput | (() => SearchKeyInput);
  /** Loads the keys at run time, instead of `keys` and `searchKey`. */
  keyProvider?: KeyProvider;
}

/**
 * Options of one encrypted column.
 *
 * @since 1.0.0
 */
export interface EncryptedColumnOptions {
  /**
   * Allow exact-match search (`eq`, `ne`, `inArray`, `notInArray`). A keyed
   * hash is stored inside the value. Anyone who can read the table then sees
   * which rows have the same value, so do not use it for values with few
   * possibilities, such as a gender or a yes/no. Default: `false`.
   */
  searchable?: boolean;
  /**
   * Changes a value before it is hashed for search, for example
   * `(email) => email.trim().toLowerCase()` for a search that ignores case.
   * The stored value itself is not changed. It must always give the same
   * result for the same value; run `reencrypt()` after changing it. An error
   * that it throws is replaced by one without details, because it could contain
   * the value.
   */
  normalize?: (value: any) => unknown;
  /**
   * The name the value is bound to. Default: the table and column name
   * (`users.email`, with the schema name first if there is one). A value only
   * decrypts under the name it was written with, so set this to the old name
   * before you rename a table or column that holds data. (A dot or backslash
   * inside a name is written with a backslash before it.)
   */
  context?: string;
}

/** Drizzle's own type for a custom column, in the Drizzle version in use. */
type ColumnFunction<T> = ReturnType<
  typeof customType<{
    data: T;
    driverData: unknown;
    config: EncryptedColumnOptions;
    configRequired: false;
  }>
>;

/**
 * The encrypted column types of one set of keys. Made by
 * {@link createEncryption}. Every function takes the column name (optional,
 * as in Drizzle) and {@link EncryptedColumnOptions}, and returns a Drizzle
 * column builder: `.notNull()`, `.$type()` and `.$defaultFn()` work as usual.
 *
 * The length of a value stays visible in the database, and a value is bound to
 * its column, not to its row: see docs/SECURITY-MODEL.md.
 *
 * @since 1.0.0
 */
export interface Encryption {
  /** Encrypted text (`string`). */
  text: ColumnFunction<string>;
  /** Encrypted number (`number`, finite). */
  number: ColumnFunction<number>;
  /** Encrypted boolean (`boolean`). */
  boolean: ColumnFunction<boolean>;
  /** Encrypted big integer (`bigint`). */
  bigint: ColumnFunction<bigint>;
  /** Encrypted date and time (`Date`, milliseconds). */
  date: ColumnFunction<Date>;
  /** Encrypted binary data (`Buffer`; any `Uint8Array` can be written). */
  bytes: ColumnFunction<Uint8Array>;
  /** Encrypted JSON value (object, list or simple value). Cannot be searched. */
  json: {
    <T = unknown>(name?: string, options?: EncryptedColumnOptions): ReturnType<ColumnFunction<T>>;
    <T = unknown>(options?: EncryptedColumnOptions): ReturnType<ColumnFunction<T>>;
  };
}

const KNOWN_OPTIONS = new Set(['keys', 'searchKey', 'keyProvider']);
const KNOWN_COLUMN_OPTIONS = new Set(['searchable', 'normalize', 'context']);

/**
 * Creates the encrypted column types. Call it once, next to your schema.
 *
 * @param options - The keys, see {@link EncryptionOptions}.
 * @returns The column types, see {@link Encryption}.
 * @throws {@link EncryptionConfigError} (`ERR_DFE_CONFIG`) for missing or
 * repeated keys, and keys that are not 32 bytes. Keys passed as a function are checked at first use.
 * @example
 * ```ts
 * import { createEncryption, searchIndex } from 'drizzle-encryption-decryption';
 * import { pgTable, serial, uniqueIndex } from 'drizzle-orm/pg-core';
 *
 * const enc = createEncryption({
 *   keys: () => [{ id: 'k1', key: process.env.FIELD_KEY! }],
 *   searchKey: () => process.env.SEARCH_KEY!,
 * });
 *
 * export const users = pgTable(
 *   'users',
 *   {
 *     id: serial('id').primaryKey(),
 *     email: enc.text('email', { searchable: true }).notNull(),
 *     ssn: enc.text('ssn'),
 *   },
 *   (t) => [uniqueIndex('users_email_idx').on(searchIndex(t.email))],
 * );
 * ```
 * @since 1.0.0
 */
export function createEncryption(options: EncryptionOptions): Encryption {
  install();
  const given: any = options ?? {};
  for (const name of Object.keys(given)) {
    if (!KNOWN_OPTIONS.has(name)) {
      throw new EncryptionConfigError(`Unknown option "${name}" for createEncryption().`);
    }
  }
  const { keys, searchKey, keyProvider } = given as EncryptionOptions;
  if ((keys === undefined) === (keyProvider === undefined)) {
    throw new EncryptionConfigError('Pass either "keys" or "keyProvider" to createEncryption().');
  }
  if (keyProvider !== undefined && !isKeyProvider(keyProvider)) {
    throw new EncryptionConfigError('"keyProvider" must come from createKeyProvider().');
  }
  if (keyProvider !== undefined && searchKey !== undefined) {
    throw new EncryptionConfigError('With "keyProvider", return the "searchKey" from its load().');
  }

  const lazy = typeof keys === 'function' || typeof searchKey === 'function';
  let ring: KeyRing | undefined;
  const makeRing = (): KeyRing =>
    new KeyRing({
      keys: typeof keys === 'function' ? keys() : (keys as KeyInput[]),
      searchKey: typeof searchKey === 'function' ? searchKey() : searchKey,
    });
  if (!keyProvider && !lazy) ring = makeRing(); // report a wrong key at once
  const currentRing = (): KeyRing => {
    if (isKeyProvider(keyProvider)) return keyProvider.current();
    return (ring ??= makeRing());
  };

  const column = (type: ValueType): any => {
    const base = customType<{ data: any; driverData: unknown; config: EncryptedColumnOptions }>({
      dataType: () => 'json',
      // Replaced on every column that is built here. A copy that Drizzle makes
      // in a way we do not know keeps these, and then fails instead of storing
      // or returning the value as it is.
      toDriver: failClosed,
      fromDriver: failClosed,
    });
    return (first?: string | EncryptedColumnOptions, second?: EncryptedColumnOptions) => {
      const settings = checkSettings(type, typeof first === 'string' ? second : first);
      if (settings.searchable) {
        if (isKeyProvider(keyProvider)) keyProvider.needsSearchKey = true;
        else if (searchKey === undefined) throw new EncryptionConfigError(MISSING_SEARCH_KEY);
      }
      const builder = typeof first === 'string' ? base(first, settings) : base(settings);
      return prepareBuilder(builder, type, settings, currentRing);
    };
  };

  return {
    text: column('text'),
    number: column('number'),
    boolean: column('boolean'),
    bigint: column('bigint'),
    date: column('date'),
    bytes: column('bytes'),
    json: column('json'),
  };
}

function checkSettings(type: ValueType, given: unknown): EncryptedColumnOptions {
  const settings = (given ?? {}) as EncryptedColumnOptions;
  for (const name of Object.keys(settings)) {
    if (!KNOWN_COLUMN_OPTIONS.has(name)) {
      throw new EncryptionConfigError(`Unknown option "${name}" for an encrypted column.`);
    }
  }
  if (settings.searchable && type === 'json') {
    // Two equal objects can have their keys in another order, so their
    // hashes would differ and a search would silently miss rows.
    throw new EncryptionConfigError('A json column cannot be searchable.');
  }
  if (settings.normalize !== undefined && typeof settings.normalize !== 'function') {
    throw new EncryptionConfigError('"normalize" must be a function.');
  }
  if (settings.normalize && !settings.searchable) {
    throw new EncryptionConfigError('"normalize" only has a meaning with "searchable: true".');
  }
  const { context } = settings;
  if (context !== undefined && (typeof context !== 'string' || !/^[^\0]+$/.test(context))) {
    throw new EncryptionConfigError('"context" must be a non-empty text without NUL characters.');
  }
  return settings;
}

/** Column features of Drizzle that cannot work on an encrypted column. */
const REFUSED_BUILDERS: Record<string, string> = {
  default: 'would be stored unencrypted by the database; use .$defaultFn(() => value)',
  array: 'is not supported; encrypt the whole list with json()',
  unique: 'cannot work on random ciphertext; use uniqueIndex(name).on(searchIndex(t.column))',
  primaryKey: 'cannot work on random ciphertext',
  references: 'cannot work on random ciphertext',
  generatedAlwaysAs: 'would be stored unencrypted by the database',
};

const TWO_COPIES =
  'The db and the table come from two copies of drizzle-orm. Check "npm ls drizzle-orm", and do not ' +
  'mix import and require of it.';

function failClosed(): never {
  throw new UnsupportedQueryError(
    'This column is a copy of an encrypted column that lost its encryption. Define it with the ' +
      'column types of createEncryption().',
  );
}

function prepareBuilder(
  builder: any,
  type: ValueType,
  settings: EncryptedColumnOptions,
  currentRing: () => KeyRing,
): any {
  for (const [name, why] of Object.entries(REFUSED_BUILDERS)) {
    builder[name] = () => {
      throw new EncryptionConfigError(`.${name}() on an encrypted column ${why}.`);
    };
  }
  const infos = new WeakMap<object, ColumnInfo>();
  const describe = (table: any, columnName: string): ColumnInfo => {
    const known = infos.get(table);
    if (known) return known;
    const symbols = (Table as any).Symbol;
    const context =
      settings.context ??
      // Escaped, so that no two columns can have the same context.
      [table[symbols.Schema], table[symbols.OriginalName], columnName]
        .filter(Boolean)
        .map((name) => name.replace(/[\\.]/g, '\\$&'))
        .join('.');
    const info = makeInfo(type, settings, context, currentRing);
    infos.set(table, info);
    return info;
  };

  const { build, buildExtraConfigColumn } = builder;
  builder.build = function (this: any, table: any) {
    if (!(table instanceof PgTable)) {
      // The guard would then be installed in the wrong copy of Drizzle.
      throw new EncryptionConfigError(
        'This table was made by another copy of drizzle-orm than the one drizzle-encryption-decryption ' +
          'uses. Check "npm ls drizzle-orm", and do not mix import and require of it.',
      );
    }
    const column = build.call(this, table);
    const info = describe(table, column.name);
    Object.defineProperty(column, INFO, { value: info });
    remember(table, column.name, info);
    column.mapFromDriverValue = (stored: unknown) => {
      if (stored === null) return null;
      // Reading would work, so nobody would notice that queries are not checked.
      if (!guardWasUsed()) {
        throw new EncryptionConfigError(
          `A value of ${info.context} was read, but no query went through this package yet. If a query of Drizzle read it: ${TWO_COPIES}`,
        );
      }
      return info.open(unquote(stored));
    };
    // 1.0: a builder for a table made from this one. Drizzle's own would give
    // an ordinary json column, and the values would be stored unencrypted.
    const { toBuilder } = column;
    if (toBuilder) {
      column.toBuilder = (overrides: Record<string, unknown> = {}) => {
        const { default: value, unique, primaryKey, generated, dimensions } = overrides;
        if (value !== undefined || unique || primaryKey || generated || dimensions) {
          throw new EncryptionConfigError(
            'An encrypted column cannot have a default in the database, be unique, a primary key, ' +
              'generated or an array.',
          );
        }
        return prepareBuilder(toBuilder.call(column, overrides), type, settings, currentRing);
      };
    }
    // Refuse by default. The guard writes values with its own encoder, so
    // this only runs on a path the guard does not know (for example a
    // driver's bulk insert), and stops the plaintext there.
    column.mapToDriverValue = () => {
      throw new UnsupportedQueryError(
        `The encrypted column ${info.context} is used in a way that is not supported here. ` +
          `Use the normal insert, update and select queries of Drizzle. If this is one: ${TWO_COPIES}`,
      );
    };
    return column;
  };
  // The columns that index() and check() get are other objects.
  builder.buildExtraConfigColumn = function (this: any, table: any) {
    const column = buildExtraConfigColumn.call(this, table);
    Object.defineProperty(column, INFO, { value: describe(table, column.name) });
    // This object is for index() and check(). A column made from it would be an ordinary one.
    if (column.toBuilder) column.toBuilder = failClosed;
    return column;
  };
  return builder;
}

function makeInfo(
  type: ValueType,
  settings: EncryptedColumnOptions,
  context: string,
  ring: () => KeyRing,
): ColumnInfo {
  const { normalize } = settings;
  // "normalize" gets a copy: "(day) => { day.setHours(0); return day; }" would
  // change the value that is stored, and reencrypt() would change it for good.
  const searchText = (plain: Buffer): Buffer => {
    if (!normalize) return plain;
    let normalized: unknown;
    try {
      normalized = normalize(decodeValue(type, plain, context));
    } catch {
      // Not passed on, also not as "cause": errors of JavaScript quote the
      // value ("Cannot convert ... to a BigInt") and would take it to the logs.
      throw new EncryptionError(`The "normalize" function of ${context} failed for a value.`);
    }
    return encodeValue(type, normalized, context);
  };
  const hashes = (value: unknown): string[] => {
    // Checked before "normalize" sees the value, and again after it.
    return ring().hashes(context, searchText(encodeValue(type, value, context)));
  };
  return {
    context,
    fromName: settings.context === undefined,
    searchable: settings.searchable === true,
    ring,
    hashes,
    seal: (value) => {
      const plain = encodeValue(type, value, context);
      return ring().seal(context, plain, settings.searchable ? searchText(plain) : undefined);
    },
    open: (stored) => {
      const value = decodeValue(type, ring().open(context, stored), context);
      if (settings.searchable) warnAboutSearchKey(ring(), context, stored);
      return value;
    },
  };
}

const warned = new Set<string>();

/**
 * A hash made with an unknown search key is never found. The value itself is
 * fine, so reading goes on, but nobody should have to discover it from
 * searches that find nothing.
 */
function warnAboutSearchKey(ring: KeyRing, context: string, stored: unknown): void {
  const id = parseStored(stored)?.searchKeyId;
  if (!id || ring.searchKeyIds.includes(id) || warned.has(context)) return;
  warned.add(context);
  process.emitWarning(
    `drizzle-encryption-decryption: ${context} holds values whose search hash was made with another ` +
      'search key than the ones in use, so searches do not find them. Is "searchKey" right? If it ' +
      'was changed on purpose, run reencrypt().',
    { type: 'Warning', code: 'DFE_KEY002' },
  );
}

/** Most drivers parse json; some return its text, which has quotes around it. */
export const unquote = (stored: unknown): unknown =>
  typeof stored === 'string' && stored.startsWith('"') ? stored.slice(1, -1) : stored;

function encryptedInfo(column: unknown, what: string): ColumnInfo {
  const info = infoOf(column);
  if (!info) throw new EncryptionConfigError(`${what} needs an encrypted column.`);
  return info;
}

/**
 * The index expression of a searchable column, for `index()` and
 * `uniqueIndex()`. With it, `eq(users.email, value)` uses the index. A unique
 * index also makes the value unique and lets an upsert target the column.
 * While the search key is being changed, one value has two possible hashes, so
 * until `reencrypt()` has finished a unique index can miss a duplicate.
 *
 * @param column - A searchable encrypted column.
 * @returns The expression to pass to `.on()`.
 * @throws {@link EncryptionConfigError} (`ERR_DFE_CONFIG`) if the column is
 * not encrypted or not searchable.
 * @example
 * ```ts
 * pgTable('users', { email: enc.text('email', { searchable: true }) }, (t) => [
 *   uniqueIndex('users_email_idx').on(searchIndex(t.email)),
 * ]);
 * ```
 * @since 1.0.0
 */
export function searchIndex(column: Column | object): SQL {
  if (!encryptedInfo(column, 'searchIndex()').searchable) {
    throw new EncryptionConfigError('searchIndex() needs a column with "searchable: true".');
  }
  return hashExpression(column);
}

/**
 * An optional CHECK constraint: PostgreSQL refuses a value in this column
 * that is not in the encrypted format, whoever writes it (another program, a
 * script, someone in psql).
 *
 * @param name - Name of the constraint.
 * @param column - An encrypted column.
 * @returns The constraint, for the extra config of `pgTable`.
 * @throws {@link EncryptionConfigError} (`ERR_DFE_CONFIG`) if the column is
 * not encrypted.
 * @example
 * ```ts
 * pgTable('users', { ssn: enc.text('ssn') }, (t) => [encryptedCheck('users_ssn_enc', t.ssn)]);
 * ```
 * @since 1.0.0
 */
export function encryptedCheck(name: string, column: Column | object): ReturnType<typeof check> {
  encryptedInfo(column, 'encryptedCheck()');
  // Any version of the format, so the constraint does not stop a later one.
  const shape = sql.raw(`'^dfe[0-9]+[.][A-Za-z0-9_.-]{40,}$'`);
  // A constraint accepts NULL, and "#>>" makes one of the JSON value null.
  const valid = sql`coalesce((${column} #>> '{}') ~ ${shape}, false)`;
  return check(name, markSafe(sql`${column} is null or ${valid}`));
}
