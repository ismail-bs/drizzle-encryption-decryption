/**
 * The query guard: every query that uses an encrypted column is either
 * rewritten so it gives the right result, or refused before it is sent.
 *
 * Responsibility: patch Drizzle's PostgreSQL dialect class once, check every
 * piece of SQL that is built with it, turn `eq(users.email, value)` into a
 * comparison of search hashes, and give inserted values their encoder.
 * Depends on: drizzle-orm (also methods that are not public API, see below),
 * `codec.ts`, `errors.ts`. Used by: `columns.ts`, `maintenance.ts`.
 *
 * How it works
 * - Every db, transaction, replica, query builder and view renders its SQL
 *   through `PgDialect`. Patching the class leaves no unguarded way in, and
 *   nothing an application could forget to call.
 * - A statement built by the dialect is recorded in `statements`, with the
 *   columns it returns. Everything the application passes in (where, on,
 *   having, fields, values, templates) is checked first, and the checked copy
 *   is what gets rendered, so an object changed afterwards has no effect.
 * - The rule is an allow-list: an encrypted column in SQL is refused unless
 *   it stands in one of the few places handled in `encryptedColumn()`.
 * - SQL finds columns by name, Drizzle by object. `Scope` compares the two,
 *   so a table aliased to the name of another table cannot pass off an
 *   encrypted column as a plain one. A column is settled only by a table that
 *   PostgreSQL sees from where the column stands. Everything else is compared
 *   with every statement around it too, and can lead to a refusal, never to an
 *   approval: a table in SQL text, a table beside a subquery in "from", a CTE
 *   or a union, and a bare name that no table here has.
 * - SQL written as text is searched for the names of encrypted columns. This
 *   is a safety net for mistakes, not a parser: it is not part of the promise.
 * - Results are checked too, without any of these rules: a value that is still
 *   encrypted and arrives through an ordinary column is an error.
 *
 * Attack or mistake each part prevents: plaintext sent as a filter value
 * (`like(users.email, 'a%')` never calls the encoder of a column); wrong rows
 * from comparing random ciphertext; ciphertext returned or stored elsewhere.
 *
 * Drizzle internals used (0.45 and 1.0.0-rc): `PgDialect.prototype.sqlToQuery`,
 * `_sqlToQuery` (1.0), `buildSelectQuery`, `buildUpdateSet`,
 * `buildInsertQuery`, `buildUpdateQuery`, `buildDeleteQuery`,
 * `buildRefreshMaterializedViewQuery`, `buildRelationalQuery` (1.0),
 * `buildRelationalQueryWithoutPK` (0.45). `install()` fails if one is missing.
 * Also `PgDatabase.prototype.execute`, which returns rows without decoding them,
 * and what decodes ordinary values: `noopDecoder`, `mapFromDriverValue` of
 * `PgColumn`, `PgJson` and `PgJsonb`, and `postBuild` of `PgColumn` (1.0).
 */
import {
  Column,
  Name,
  Param,
  Placeholder,
  SQL,
  StringChunk,
  Subquery,
  Table,
  View,
  aliasedTable,
  and,
  arrayContained,
  arrayContains,
  arrayOverlaps,
  between,
  eq,
  exists,
  gt,
  gte,
  ilike,
  inArray,
  is,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  noopDecoder,
  noopEncoder,
  not,
  notBetween,
  notExists,
  notIlike,
  notInArray,
  notLike,
  or,
  sql,
} from 'drizzle-orm';
import {
  customType,
  PgColumn,
  PgCustomColumn,
  PgDatabase,
  PgDialect,
  PgInsertBuilder,
  PgJson,
  PgJsonb,
  pgTable,
  QueryBuilder,
} from 'drizzle-orm/pg-core';
import { isTypeTag } from './codec';
import { MISSING_SEARCH_KEY, type KeyRing } from './crypto';
import { EncryptionConfigError, UnsupportedQueryError } from './errors';

/** What the guard knows about an encrypted column. Attached under {@link INFO}. */
export interface ColumnInfo {
  /** The name the values are bound to, such as `users.email`. */
  readonly context: string;
  /** Whether the context comes from the names of the table and column. */
  readonly fromName: boolean;
  readonly searchable: boolean;
  ring(): KeyRing;
  /** Encrypts a value (not null) to the stored text. */
  seal(value: unknown): string;
  /** Decrypts a stored text. */
  open(stored: unknown): unknown;
  /** The search hashes of a value, that of new values first. */
  hashes(value: unknown): string[];
}

// Shared between copies of this package (its ESM and CommonJS builds).
export const INFO = Symbol.for('drizzle-encryption-decryption/column/1');
const INSTALLED = Symbol.for('drizzle-encryption-decryption/installed/1');

type Any = any;
type Info = ColumnInfo;

/** The info of an encrypted column (also through aliases), or undefined. */
export const infoOf = (value: unknown): Info | undefined =>
  value !== null && typeof value === 'object' ? (value as Any)[INFO] : undefined;

/** Same column, through whatever alias: same key set and same context. */
const same = (a: Info | undefined, b: Info | undefined): boolean =>
  a !== undefined && b !== undefined && (a === b || (a.context === b.context && a.ring === b.ring));

const refuse = (why: string, info?: Info): never => {
  throw new UnsupportedQueryError(`${why}${info ? ` (column ${info.context})` : ''}.`);
};

const MESSAGES = {
  use:
    'An encrypted column can only be selected, checked for null, counted, and searched with eq, ne, ' +
    'inArray or notInArray. It cannot be sorted, matched with like, compared with < or >, or used in ' +
    'other SQL',
  search:
    'This column cannot be searched. Define it with "searchable: true", and run reencrypt() if the ' +
    'table has data',
  value: 'An encrypted column can only be compared with a value or with the same column',
  subquery: 'A subquery that returns an encrypted column cannot be used as a value',
  neighbour:
    'A search on an encrypted column stands next to other SQL that could change its meaning. Put it ' +
    'in parentheses',
  table: 'A table with encrypted columns cannot be used in raw SQL. Use the query builder',
  text:
    'The text of this SQL names an encrypted column. Write it as ${table.column}, with eq() or the ' +
    'query builder. If it is a column of another table, write the table in front of it',
  execute:
    'db.execute() returns rows as they are in the database, still encrypted. Await the query itself',
  encryptedResult:
    'The database returned a value that is still encrypted, for a column or SQL that is not ' +
    'encrypted. Select the encrypted column itself',
  otherColumn: (table: string, name: string) =>
    `"${table}"."${name}" is not the column in the database that the query object says`,
  rotating:
    'While two search keys are in use, equal values can have different hashes, so this would give ' +
    'wrong results. Run reencrypt() and remove the old search key first',
};

// ---------------------------------------------------------------------------
// Drizzle helpers

const TABLE = (Table as Any).Symbol;
const VIEW = Symbol.for('drizzle:ViewBaseConfig');
const ORIGINAL_COLUMN = Symbol.for('drizzle:OriginalColumn');

const columnsOf = (table: Any): Record<string, Any> => table[TABLE.Columns] ?? {};
const hasEncrypted = (table: Any): boolean => Object.values(columnsOf(table)).some(infoOf);
const make = (chunks: Any[]): SQL => new SQL(chunks);
const text = (value: string): StringChunk => new StringChunk(value);
const isWrapper = (value: Any): boolean => typeof value?.getSQL === 'function';

/** Text of a chunk that is only text; undefined for anything else. 0.45 keeps a list, 1.0 a string. */
const textOf = (chunk: Any): string | undefined => {
  if (!is(chunk, StringChunk)) return undefined;
  const value = (chunk as Any).value;
  return Array.isArray(value) ? value.join('') : (value ?? '');
};

/** Text of a chunk that has only text and names in it, at any depth. */
const plainText = (chunk: Any): string | undefined => {
  if (is(chunk, Name)) return `"${chunk.value.replace(/"/g, '""')}"`;
  if (!is(chunk, SQL)) return textOf(chunk);
  let out = '';
  for (const part of (chunk as Any).queryChunks) {
    if (part === undefined) continue;
    const piece = plainText(part);
    if (piece === undefined) return undefined;
    out += piece;
  }
  return out;
};

/**
 * The start of a comment (group 1; `commentEnd` finds its end), string
 * literals (group 2), quoted names, other names, and signs, read from left to
 * right. A comment comes first, since a quote in it means nothing. `''` in a
 * literal ends it here and starts another one: the same result, and no
 * repeated group that runs out of stack.
 */
const tokens = (first: string, next: string): RegExp =>
  new RegExp(
    String.raw`(--|\/\*)|(\be'[^'\\]*(?:(?:\\[^]|'')[^'\\]*)*'|'[^']*'|\$((?:[${first}][${next}]*)?)\$(?:[^]*?\$\3\$|[^]*))|(?:\bu&)?"[^"]*(?:""[^"]*)*"|[${first}][${next}$]*|::|=>|\S`,
    'giu',
  );

/** A way to read SQL text: what a name can start with and go on with, and how it is made small. */
interface Reading {
  tokens: RegExp;
  isName: RegExp;
  lower: (name: string) => string;
}
const reading = (first: string, next: string, lower: Reading['lower']): Reading => ({
  tokens: tokens(first, next),
  isName: new RegExp(`^[${first}]`, 'iu'),
  lower,
});
const toLower = (name: string): string => name.toLowerCase();

/**
 * Names end at everything that is not a letter or digit, and capitals never
 * matter. For names in English letters PostgreSQL does the same.
 */
const CAREFUL = reading(String.raw`\p{L}_`, String.raw`\p{L}\p{N}_`, toLower);
/**
 * The other ways to read text that has more than ASCII in it. PostgreSQL takes
 * every such character as part of a name, also the vowel signs of নাম, an emoji
 * or a wide space, and makes only A to Z small. That alone is not enough: with
 * a pasted “email” or a space of no width behind the name, the column does not
 * exist, but the value beside it would be sent and be in the log of the server.
 * So the text is refused if any way to read it finds an encrypted column.
 */
const WITH_MARKS = reading(String.raw`\p{L}_`, String.raw`\p{L}\p{M}\p{N}_`, toLower);
const AS_POSTGRES = reading(
  String.raw`a-z_\u0080-\u{10ffff}`,
  String.raw`\w\u0080-\u{10ffff}`,
  (name) => name.replace(/[A-Z]+/g, toLower),
);

/**
 * Where the comment that starts here ends, as PostgreSQL reads it: `--` up to
 * the end of the line, also a single carriage return; and block comments can contain
 * others. Read in another way, text behind the comment could pass as part of
 * it, and an encrypted column named there would not be seen.
 */
function commentEnd(written: string, start: number): number {
  if (written[start] === '-') {
    const length = written.slice(start).search(/[\n\r]/);
    return length < 0 ? written.length : start + length;
  }
  const marks = /\/\*|\*\//g;
  marks.lastIndex = start;
  let depth = 0;
  for (let mark = marks.exec(written); mark; mark = marks.exec(written)) {
    depth += mark[0] === '/*' ? 1 : -1;
    if (depth === 0) return marks.lastIndex;
  }
  return written.length;
}

/** Whether a text is one closed block comment, with nothing but space around it. */
function isBlockComment(written: string): boolean {
  const start = written.search(/[^ \t\n\r\f]/);
  if (!written.startsWith('/*', start)) return false;
  // With one more character, the end of an open comment is behind the text.
  const end = commentEnd(`${written} `, start);
  return end <= written.length && /^[ \t\n\r\f]*$/.test(written.slice(end));
}

/** The matches of {@link tokens}, without the comments. */
function* tokensOf(written: string, by = CAREFUL): Generator<RegExpExecArray> {
  const tokens = new RegExp(by.tokens);
  for (let match = tokens.exec(written); match; match = tokens.exec(written)) {
    if (match[1] === undefined) yield match;
    else tokens.lastIndex = commentEnd(written, match.index);
  }
}

/**
 * Words that PostgreSQL never reads as a column unless they have quotes or a
 * dot in front: `desc`, and those that are a value of their own (`user` is the
 * name of the database user).
 */
export const NEVER_COLUMNS: ReadonlySet<string> = new Set([
  'desc',
  'user',
  'current_user',
  'session_user',
  'current_role',
  'current_catalog',
  'current_date',
  'current_time',
  'current_timestamp',
  'localtime',
  'localtimestamp',
]);

/** What a list of {@link words} does not show, by the place of the word. */
interface Notes {
  /** One of {@link NEVER_COLUMNS} without quotes. */
  unquoted: Set<number>;
  /** A name in quotes: `"from"` is a column, and starts no list of tables. */
  quoted: Set<number>;
  /** `${table}`, which is "?" in the list: the names of its columns. */
  tables: Map<number, Set<string>>;
}
/** A list made from another one must copy them, see {@link withoutFields}. */
const notesOf = new WeakMap<string[], Notes>();
const isUnquoted = (written: string[], i: number): boolean =>
  notesOf.get(written)?.unquoted.has(i) === true;

/**
 * The words and signs in the text of an SQL object. "?" stands for everything
 * that is not text, "'" for a string literal (what it contains is data).
 * Comments are left out: they can stand between any two words. Names are as
 * PostgreSQL reads them, with a quote in front: `Email` is `"email`, and
 * `"Email"` is `"Email`.
 */
const words = (chunks: Any[]): string[] => readings(chunks, [CAREFUL])[0];

/** {@link words}, in every way to read the text: one if it is ASCII. */
function readings(chunks: Any[], ways = [CAREFUL, WITH_MARKS, AS_POSTGRES]): string[][] {
  const tables: Any[] = [];
  const read = (list: Any[]): string =>
    list
      .map((chunk, index) => {
        if (chunk === undefined) return '';
        if (Array.isArray(chunk)) return `(${chunk.map((item) => read([item])).join(',')})`;
        // `${table}.email`
        if (is(chunk, Table) && /^\s*\./.test(textOf(list[index + 1]) ?? '')) {
          return ` "${tableName(chunk).name.replace(/"/g, '""')}"`;
        }
        // PostgreSQL has no names with a NUL character, so this cannot be one.
        if (is(chunk, Table)) return ` "\0${tables.push(chunk) - 1}" `;
        if (!is(chunk, SQL)) return plainText(chunk) ?? ' ? ';
        const isOther = statements.has(chunk) || excludedColumns.has(chunk);
        return isOther ? ' ? ' : read((chunk as Any).queryChunks);
      })
      .join('');
  const written = read(chunks);
  const isAscii = !/[^\0-\x7f]/.test(written);
  return (isAscii ? ways.slice(0, 1) : ways).map((way) => {
    const out: string[] = [];
    const notes: Notes = { unquoted: new Set(), quoted: new Set(), tables: new Map() };
    for (const [token, , literal] of tokensOf(written, way)) {
      const table = token.startsWith('"\0') ? tables[Number(token.slice(2, -1))] : undefined;
      if (NEVER_COLUMNS.has(token.toLowerCase())) notes.unquoted.add(out.length);
      if (table) {
        notes.tables.set(out.length, new Set(columnNames(table)));
        out.push('?');
      } else if (literal !== undefined) out.push("'");
      else if (/^(u&)?"[^]/i.test(token)) {
        notes.quoted.add(out.length);
        const isUnicode = !token.startsWith('"');
        out.push(isUnicode ? unicodeName(token) : token.slice(0, -1).replace(/""/g, '"'));
      } else out.push(way.isName.test(token) ? `"${way.lower(token)}` : token);
    }
    notesOf.set(out, notes);
    return out;
  });
}

/** `U&"em\0061il"` is the name "email". */
const unicodeName = (token: string): string =>
  token
    .slice(2, -1)
    .replace(/""/g, '"')
    .replace(/\\(?:\+([\da-f]{6})|([\da-f]{4})|\\)/gi, (_, long?: string, short?: string) => {
      const code = parseInt(long ?? short ?? '5c', 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });

/** The {@link readings} of a text, made when a query with encrypted columns needs them. */
type Words = () => string[][];
const wordsLater = (chunks: Any[]): Words => later(() => readings(chunks));

/** Runs `read` when the result is needed for the first time, and only once. */
function later<T>(read: () => T): () => T {
  let done: { value: T } | undefined;
  return () => (done ??= { value: read() }).value;
}

/**
 * Whether the word at `i` is the `desc` of an "order by", as Drizzle's `desc()`
 * writes it: `${column} desc`, `max(${column}) desc nulls last`. Anywhere else
 * it would be an error in PostgreSQL, but a value beside it would have been
 * sent by then: `lower(desc) = ${value}`, `insert into items (id, desc) …`.
 */
const isDirection = (written: string[], i: number): boolean =>
  written[i] === '"desc' &&
  isUnquoted(written, i) &&
  ['?', ')', ']'].includes(written[i - 1]) &&
  [undefined, ',', ')', '"nulls'].includes(written[i + 1]);

/**
 * The name of a column of this source that the text has in it, if any. Not
 * counted: a function `age(`, a cast `::text`, a new name `as email`, the
 * column of another table `c.email`, and SQL that only looks like a name:
 * `date '...'`, `time zone`, `extract(year from`, `interval '1' day`,
 * `nulls last`. Also not counted, because they are right: `email is null` and
 * `count(email)`. `qualified`: only names with this table in front count, since
 * the text is inside a subquery with tables of its own. `own`: the columns of
 * those tables, if they are known; any other name comes from outside, unless
 * the text has a table of its own for it, see {@link hasOwnTable}.
 */
function columnInText(
  written: string[],
  source: Source,
  qualified = false,
  own?: Set<string>,
): string | undefined {
  for (let i = 0; i < written.length; i++) {
    const name = written[i].slice(1);
    if (!written[i].startsWith('"') || !name || !source.outputs?.has(name)) continue;
    if (isDirection(written, i)) continue;
    const row = `"${source.name}`;
    // `email(users)` and `(users).email` are the column as well.
    if (written[i + 1] === '(' && written[i + 2] === row && written[i + 3] === ')') return name;
    if (written[i - 1] === '.' && written[i - 2] === ')' && written[i - 3] === row) return name;
    if (['(', "'", '.', '=>', '"zone'].includes(written[i + 1])) continue;
    const before = written[i - 1];
    if (['::', '"as', "'", '"nulls'].includes(before)) continue;
    const table = written[i - 2];
    if (before === '(' && table === '"extract') continue;
    const hasTable = before === '.' && table?.startsWith('"') === true;
    if (hasTable && table.slice(1) !== source.name) continue;
    if (!hasTable && qualified && (!own || own.has(name) || hasOwnTable(written, i))) continue;
    if (hasTable && isOtherSchema(written, i - 2, source)) continue;
    // `user is null` asks about the database user, whatever the column holds.
    const isOther = before !== '.' && isUnquoted(written, i);
    if (isOther || !isNullTest(written, hasTable ? i - 3 : i - 1, i + 1)) return name;
  }
  return undefined;
}

/** Whether a column between these two places is only counted or compared with null. */
function isNullTest(written: string[], before: number, after: number): boolean {
  if (written[after] === ')') return written[before] === '(' && written[before - 1] === '"count';
  if (written[after] !== '"is') return false;
  const next = written[after + 1] === '"not' ? after + 2 : after + 1;
  // Not after an operator: "x = email is null" means "(x = email) is null".
  return (
    written[next] === '"null' &&
    /^($|[(,]|"(where|and|or|not|on|when|select))$/.test(written[before] ?? '')
  );
}

/** The place of the parenthesis that is still open here, or -1. */
function openBefore(written: string[], i: number): number {
  let depth = 0;
  for (let at = i - 1; at >= 0; at--) {
    if (written[at] === ')') depth++;
    if (written[at] === '(' && depth-- === 0) return at;
  }
  return -1;
}

/** What stands between one pair of parentheses, or outside of all, without what is in others there. */
interface Part {
  /** The part around it whose tables it sees. Not the one it is a table of: that needs "lateral". */
  outside?: Part;
  /** The place of the parenthesis, or -1. */
  start: number;
  /** The columns of the tables that it reads. Undefined: it reads none. */
  columns?: Set<string>;
  /** Whether it reads something else than a `${table}`: a name in the text, a subquery. */
  isUnknown?: boolean;
  /** Whether a comma here starts the next table. */
  inFrom?: boolean;
  /** Whether it is a select after "union". */
  isUnion?: boolean;
  /** The names that its fields get: `sum(size) as total`. */
  fields?: Set<string>;
  /** Whether this is in its "order by" or "group by". */
  isSorting?: boolean;
}
interface Parts {
  /** The part that each word stands in. */
  at: Part[];
  /** Names that are no column: a new name for what is before them. */
  labels: Set<number>;
  /** Names that are a whole item of "order by", "group by" or "distinct on". */
  items: Set<number>;
  /** Whether the text has any "from" of its own, also one that is perhaps only a name. */
  hasFrom: boolean;
}
const partsOf = new WeakMap<string[], Parts>();

/** Whether the word "from" here belongs to a table, and not to `is distinct from` or `extract(year from`. */
const isTableFrom = (written: string[], i: number, start: number): boolean =>
  !(written[i - 1] === '"distinct' && /^"(is|not)$/.test(written[i - 2] ?? '')) &&
  !/^"(extract|trim|substring|overlay)$/.test(written[start - 1] ?? '');

/** One pass, because a text can be long. */
function partsIn(written: string[]): Parts {
  const done = partsOf.get(written);
  if (done) return done;
  const { tables, quoted } = notesOf.get(written) ?? {};
  const out: Part[] = [];
  const labels = new Set<number>();
  const items = new Set<number>();
  let hasFrom = false;
  const open: Part[] = [{ start: -1 }];
  /** The part that ended with the word before this one. */
  let ended: Part | undefined;
  /** Whether a table comes next. */
  let isNext = false;
  written.forEach((name, i) => {
    const part = open.at(-1)!;
    const word = quoted?.has(i) ? '' : name;
    const last = ended;
    ended = undefined;
    if (name === '"from' && isTableFrom(written, i, part.start)) hasFrom = true;
    if (name.startsWith('"') && !KEYWORDS.has(word.slice(1))) {
      const isField = !part.columns && !part.inFrom;
      const isNew = written[i - 1] === '"as' && !quoted?.has(i - 1);
      // `items.size total` and `sum(size) total`, but not `distinct on (id) total`
      // or `id operator(pg_catalog.=) total`.
      const isLabel =
        (written[i - 1]?.startsWith('"') && written[i - 2] === '.') ||
        (last !== undefined && !/^"(on|operator)$/.test(written[last.start - 1] ?? ''));
      if (isLabel) labels.add(i);
      if (isField && (isNew || isLabel)) (part.fields ??= new Set()).add(name.slice(1));
      if (isItem(written, i, part)) items.add(i);
    }
    if (isNext && word === '"only') return void out.push(part);
    // `from (users u join …)`: these tables are those of this part.
    if (isNext && word === '(' && !/^"(select|with|values|table)$/.test(written[i + 1] ?? '')) {
      open.push(part);
      return void out.push(part);
    }
    if (isNext) {
      part.columns ??= new Set();
      const columns = tables?.get(i);
      if (columns) for (const name of columns) part.columns.add(name);
      else part.isUnknown = true;
    }
    if (word === '(') {
      // `from ${contacts} as c(id, name)` gives the columns new names.
      const table = written[i - 2] === '"as' ? i - 3 : i - 2;
      if (part.inFrom && !isNext && tables?.has(table)) part.isUnknown = true;
      open.push({ start: i, outside: isNext ? part.outside : part });
    } else if (word === ')' && open.length > 1) ended = open.pop();
    isNext = false;
    if (word === '"from') {
      isNext = isTableFrom(written, i, part.start);
      if (isNext) part.inFrom = true;
    } else if (word === '"by') {
      part.isSorting = /^"(order|group)$/.test(written[i - 1] ?? '');
    } else if (/^"(join|into)$/.test(word)) isNext = true;
    // Not `for update skip locked`, nor `order by id using <`.
    else if (word === '"update') isNext = i === part.start + 1;
    else if (word === '"using') isNext = part.inFrom === true && written[i + 1] !== '(';
    else if (word === ',') isNext = part.inFrom === true;
    else if (/^"(union|intersect|except)$/.test(word)) {
      // The next select does not see the tables of this one.
      const { start, outside } = part;
      open[open.length - 1] = { start, outside, isUnion: true };
    } else if (word === '"order' && part.isUnion) {
      // It sorts all of them, and can only name their fields.
      const { start, outside } = part;
      open[open.length - 1] = { start, outside, isUnknown: true };
    } else if (
      /^"(where|group|having|window|order|limit|offset|fetch|for|set|select)$/.test(word)
    ) {
      part.inFrom = false;
      part.isSorting = false;
    }
    out.push(part);
  });
  const parts = { at: out, labels, items, hasFrom };
  partsOf.set(written, parts);
  return parts;
}

/**
 * Whether the name at `i` stands alone in "order by", "group by" or "distinct
 * on". Only there PostgreSQL looks at the names of the fields. In an expression,
 * such as `total::text` or `total = 1`, it takes a column, if need be from outside.
 */
function isItem(written: string[], i: number, part: Part): boolean {
  const before = written[i - 1];
  const after = written[i + 1];
  if (written[part.start - 1] === '"on' && written[part.start - 2] === '"distinct') {
    return (before === '(' || before === ',') && (after === ')' || after === ',');
  }
  const isStart = before === '"by' || before === ',';
  return (
    part.isSorting === true &&
    isStart &&
    (after === undefined ||
      /^([),]|"(asc|desc|nulls|using|limit|offset|fetch|for|having|order|window|union|intersect|except))$/.test(
        after,
      ))
  );
}

/** Words of SQL that are no column without quotes, and no value either. */
export const KEYWORDS: ReadonlySet<string> = new Set(
  (
    'all and any as asc case desc distinct else end except fetch for from group having in ' +
    'intersect into limit not null offset on only or order select table then to union using when ' +
    'where window with'
  ).split(' '),
);

/**
 * Whether the bare name at `i` can be a column of a table that the text reads
 * itself, where the name sees it: in `email = 'x' and exists (select 1 from c)`
 * it cannot. Of a table that is only a name in the text nobody knows the columns.
 * Never in text without a "from": whatever else looks like a table there, such
 * as a word after "update", must not stop the check of a name.
 */
function hasOwnTable(written: string[], i: number): boolean {
  const { at, labels, items, hasFrom } = partsIn(written);
  if (!hasFrom) return false;
  const name = written[i].slice(1);
  // No column at all: `from ${contacts} email`, `order by id desc limit 1`.
  const notes = notesOf.get(written);
  if (notes?.tables.has(i - 1) || labels.has(i)) return true;
  // `(jsonb_each(data)).value`: a field of what is in the parentheses.
  if (written[i - 1] === '.' && written[i - 2] === ')') return true;
  if (KEYWORDS.has(name) && !notes?.quoted.has(i) && written[i - 1] !== '.') return true;
  if (items.has(i)) {
    const isDistinctOn = written[at[i].start - 1] === '"on';
    if ((isDistinctOn ? at[i].outside : at[i])?.fields?.has(name)) return true;
  }
  for (let part: Part | undefined = at[i]; part; part = part.outside) {
    if (part.isUnknown || part.columns?.has(name)) return true;
  }
  return false;
}

/** Where the text itself reads this table: `from users`, `join public.users`, `from orders, users`. */
const placesOf = (written: string[], name: string): number[] =>
  [...written.keys()].filter((i) => {
    const word = written[i];
    if (word !== `"${name}`) return false;
    let at = written[i - 1] === '.' ? i - 3 : i - 1;
    // The items of a list go back to their "from"; any other clause ends it.
    if (written[at] === ',') {
      const open = openBefore(written, i);
      while (at > open && !/^"(from|select|where|on|by|having|set|values)$/.test(written[at])) at--;
    }
    return written[at] === '"from' || written[at] === '"join';
  });

const readsTable = (written: string[], name: string): boolean =>
  written.includes(`"${name}`) && placesOf(written, name).length > 0;

/**
 * Whether the name at `i` has another schema in front than this table:
 * `auth.users` beside `users`. A table without a schema can be in any, by the
 * search_path; then it only counts if the text reads the other table itself.
 */
function isOtherSchema(written: string[], i: number, { key, name }: Source): boolean {
  if (written[i - 1] !== '.' || !written[i - 2]?.startsWith('"')) return false;
  const schema = written[i - 2];
  if (key !== name) return schema !== `"${key.slice(0, -name.length - 1)}`;
  return (
    schema !== '"public' &&
    placesOf(written, name).some((at) => written[at - 1] === '.' && written[at - 2] === schema)
  );
}

/** The words of the subquery that the word at `i` stands in, or all. */
function subqueryAround(written: string[], i: number): string[] {
  let start = openBefore(written, i);
  // Not `from (users u join …)`: what stands in there is visible outside.
  while (start >= 0 && !/^"(select|with)$/.test(written[start + 1])) {
    start = openBefore(written, start);
  }
  if (start < 0) return written;
  const end = written.findIndex((word, at) => word === ')' && openBefore(written, at) === start);
  return written.slice(start, end < 0 ? undefined : end + 1);
}

/** What the text calls this table, and where: `from users u`. */
const aliasesOf = (written: string[], source: Source): { alias: string; inside: string[] }[] =>
  !written.includes(`"${source.name}`)
    ? []
    : placesOf(written, source.name).flatMap((i) => {
        if (isOtherSchema(written, i, source)) return [];
        const word = written[i + 1] === '"as' ? written[i + 2] : written[i + 1];
        const isAlias = word?.startsWith('"') && !AFTER_TABLE.test(word) && !NO_ALIAS.test(word);
        return isAlias ? [{ alias: word.slice(1), inside: subqueryAround(written, i) }] : [];
      });

const TO_TEXT =
  /^"((row_)?to_jsonb?|jsonb?_(agg|build_(object|array))|array_agg|row|hstore|concat|concat_ws|format)$/;

/**
 * Whether the text uses the whole row of this source, with its encrypted
 * columns: `users.*`, `to_json(users)`, `users::text`, `'' || users`, and any
 * use of `excluded`. `isColumn`: the bare name is a column there, which comes
 * before the row, but `users.*` still is the row.
 */
function rowInText(
  written: string[],
  { key, name, outputs, columns }: Source,
  isColumn: boolean,
): boolean {
  if (!outputs?.size) return false;
  return written.some((word, i) => {
    if (word !== `"${name}`) return false;
    if (written[i + 1] === '.') {
      const isCount = written[i - 1] === '(' && written[i - 2] === '"count';
      return written[i + 2] === '*' && !isCount;
    }
    if (isColumn) return false;
    if (key === 'excluded') return true;
    const inCall = written[i - 1] === '(' ? written[i - 2] : undefined;
    // `users::text ilike …`, unless that is the name of a column.
    const isCast =
      written[i + 1] === '::' ||
      written[i + 1] === '|' ||
      written[i - 1] === '|' ||
      inCall === '"cast' ||
      (written[i - 1] === '(' &&
        inCall !== '"count' &&
        written[i + 1] === ')' &&
        written[i + 2] === '::');
    if (columns?.has(name)) return false;
    if (isCast && written[i - 1] !== '.') return true;
    // Any argument: `format('%s', users)`, `json_agg(users order by id)`.
    const isArgument = /^[(,]$/.test(written[i - 1] ?? '');
    return isArgument && TO_TEXT.test(written[openBefore(written, i) - 1] ?? '');
  });
}

/** Renders as "(node)". Not an SQL object: 0.45 relational queries rename the columns inside those. */
const parenthesized = (node: SQL): Any => ({ getSQL: () => node });

// ---------------------------------------------------------------------------
// Statements and scopes

/** What a statement returns at one position: an encrypted column, one we cannot name, NULL, or plain. */
type Output = Info | 'opaque' | 'null' | undefined;
const isSecret = (output: Output): output is Info | 'opaque' =>
  output !== undefined && output !== 'null';

/** A name of a table in SQL: `key` as it is written, `name` without the schema. */
interface TableName {
  key: string;
  name: string;
}

/** One use of a column. Without `table` it is written as a bare name, whatever table was meant. */
interface Reference {
  table: TableName | undefined;
  name: string;
  info: Info | undefined;
  /** In a select or returning list of one table, Drizzle leaves the table out. */
  bare?: boolean;
  /** A whole item of order by, group by or distinct on: there, a field can be called by its name. */
  ownName?: boolean;
  /** A whole item of order by: there, the name of a field comes before that of a column. */
  fieldFirst?: boolean;
  /** Written as a bare name, but the table here has no such column: nobody knows whose it is. */
  lost?: boolean;
  /** From a place that does not see the tables of this statement, or not all of them. */
  hidden?: boolean;
  /** From a statement inside this one. */
  nested?: boolean;
  /** `auth.users.id` where only `users` is in the query: the same table, or one outside. */
  unsure?: boolean;
  /**
   * A name in the text of a subquery that sees neither this table nor the ones
   * beside it: `lateral` was forgotten. The value next to it must not be sent.
   */
  fromText?: boolean;
  /** SQL text has exactly this table in it, but perhaps not where the column stands. */
  inText?: boolean;
}

interface Source extends TableName {
  /** The encrypted columns; undefined if not known. */
  outputs: Map<string, Output> | undefined;
  /** The names of all its columns, as far as they are known. */
  columns?: Set<string>;
  /** In SQL text, where it is not certain which part sees it: it can only lead to a refusal. */
  inText?: boolean;
}

/**
 * SQL text of a subquery. `own`: all columns of the tables there, if they are
 * known, without those that the text reads itself.
 */
interface InnerText {
  text: Words;
  own: () => Set<string> | undefined;
  /** Whether it stands where it does not see the tables of the statement around it, or not all. */
  hidden?: boolean;
  /** Whether it sees none of them: a subquery in "from" without "lateral", a CTE, a union. */
  blind?: boolean;
}

/**
 * The words of order by, group by or distinct on without the items that only
 * name a field: `total desc`. Only there; in any other place, also inside an
 * expression, the same name is a column, if need be one of the statement
 * around this one.
 */
function withoutFields(written: string[], names: Statement['names']): string[] {
  const items: string[][] = [[]];
  const starts = [0];
  let depth = 0;
  for (const [i, word] of written.entries()) {
    if (word === '(' || word === '[') depth++;
    if (word === ')' || word === ']') depth--;
    if (word === ',' && depth === 0) {
      items.push([]);
      starts.push(i + 1);
    } else items.at(-1)!.push(word);
  }
  const isField = ([name, ...rest]: string[]): boolean =>
    name?.startsWith('"') &&
    names.includes(name.slice(1)) &&
    /^("asc|"desc)?( ?"nulls "(first|last))?$/.test(rest.join(' '));
  const out: string[] = [];
  const old = notesOf.get(written);
  const notes: Notes = { unquoted: new Set(), quoted: new Set(), tables: new Map() };
  for (const [index, item] of items.entries()) {
    if (isField(item)) continue;
    out.push(',');
    for (const [i, word] of item.entries()) {
      const columns = old?.tables.get(starts[index] + i);
      if (columns) notes.tables.set(out.length, columns);
      if (old?.unquoted.has(starts[index] + i)) notes.unquoted.add(out.length);
      if (old?.quoted.has(starts[index] + i)) notes.quoted.add(out.length);
      out.push(word);
    }
  }
  notesOf.set(out, notes);
  return out;
}

/** One level of a relational query: a table, and what Drizzle calls it there. */
interface Level {
  table: Any;
  alias?: string;
  /** 1.0: the table in between of a many-to-many relation, which stands beside it. */
  through?: Level;
  /** Of a table in between: it can be inside a subquery of Drizzle, so that the SQL does not see it. */
  unsure?: boolean;
}

/** The names one statement can see, and the columns it uses. */
class Scope {
  /** What stands in from and join, by the name the SQL calls it. */
  private readonly sources = new Map<string, Source>();
  references: Reference[] = [];
  /** Tables written without a schema. A CTE of the same name would take their place. */
  tables = new Set<string>();
  /** CTEs that return encrypted columns, by name. SQL text can read them without a "from" outside of it. */
  secretCtes = new Map<string, Source>();
  /** Tables used inside the CTEs, which were checked against the CTEs before them. */
  tablesInCtes = new Set<string>();
  /** Whether anything encrypted takes part. */
  secret = false;
  /** Whether this is an insert, where `excluded` is the row that was refused. */
  upsert = false;
  /** SQL that the application wrote as text; see {@link columnInText}. */
  texts: Words[] = [];
  /** The same for the subqueries inside, which can name the tables of this statement. */
  innerTexts: InnerText[] = [];
  /** Those of {@link texts} that are a whole item of order by, group by or distinct on. */
  itemTexts = new Set<Words>();
  /** Whether a template is being checked, so that a nested one is not noted twice. */
  inTemplate = false;
  /** Whether Drizzle wrote this SQL itself (1.0 relational queries). */
  byDrizzle = false;
  /** Whether columns directly in the SQL that is checked next are written without their table. */
  bareNames = false;

  addSource(
    table: TableName,
    outputs: Map<string, Output> | undefined,
    inText = false,
    columns?: Set<string>,
  ): void {
    // Raw SQL can use one name twice; the encrypted one counts.
    if (outputs?.size === 0 && this.sources.has(table.key)) return;
    this.sources.set(table.key, { ...table, outputs, inText, columns });
    if (outputs && outputs.size > 0) this.secret = true;
  }

  use(reference: Reference): void {
    this.references.push(reference);
    if (reference.info) this.secret = true;
  }

  /** `"users"."email"` also means the table x.users, if that is the one in the query. */
  private find({ key, name }: TableName, bare = false): Source | undefined {
    const usable = (source: Source): boolean => !(bare && source.inText);
    const exact = this.sources.get(key);
    if (exact && usable(exact)) return exact;
    for (const source of this.sources.values()) {
      const oneHasNoSchema = (key === name) !== (source.key === source.name);
      if (source.name === name && oneHasNoSchema && usable(source)) return source;
    }
    return undefined;
  }

  /** Whether a source noted so far has this column. */
  sees({ table, name }: Reference): boolean {
    if (table) return this.find(table, true) !== undefined;
    return [...this.sources.values()].some((source) => !source.inText && source.columns?.has(name));
  }

  /**
   * The texts of this statement as the one around it sees them. Nothing is read
   * yet: most queries have no encrypted column, and then nobody asks.
   * `columns`: those of the tables here, if this scope does not know them.
   */
  textsForOuter(names: Statement['names'], columns?: string[]): InnerText[] {
    const own = later(() => {
      if (columns) return columns;
      const sources = [...this.sources.values()];
      const isKnown = sources.length > 0 && sources.every((source) => source.columns);
      return isKnown ? sources.flatMap((source) => [...source.columns!]) : undefined;
    });
    const outside = (text: Words, innerOwn: () => Iterable<string> | undefined): InnerText => ({
      text,
      own: later(() => {
        const inner = innerOwn();
        return own() && inner ? new Set([...own()!, ...inner]) : undefined;
      }),
    });
    return [
      ...this.texts.map((text) => {
        const read = () => text().map((written) => withoutFields(written, names));
        return outside(this.itemTexts.has(text) ? later(read) : text, () => []);
      }),
      // A subquery in "from" does not see the tables beside it, but those
      // further outside: a name it does not have can only come from there.
      ...this.innerTexts.map(({ text, own: inner, hidden }) =>
        hidden ? { text, own: inner } : outside(text, inner),
      ),
    ];
  }

  /**
   * Refuses SQL text that names an encrypted column of this table. Returns names
   * in a text that does not see the table, and that must come from further
   * outside then. `onlyIfRead`: only text with the table in its own "from".
   */
  private checkTexts(source: Source, onlyIfRead = false): string[] {
    const elsewhere: string[] = [];
    if (!source.outputs?.size) return elsewhere;
    // A column of that name comes before the row of the table.
    const isColumn = [...this.sources.values()].some(({ columns }) => columns?.has(source.name));
    const check = (written: string[], qualified: boolean, own?: Set<string>): void => {
      const name = columnInText(written, source, qualified, own);
      if (name !== undefined) refuse(`${MESSAGES.text} ("${name}")`);
      const hides = isColumn || (own?.has(source.name) === true && !partsIn(written).hasFrom);
      if (rowInText(written, source, hides)) refuse(MESSAGES.table);
      for (const { alias, inside } of aliasesOf(written, source)) {
        const column = columnInText(inside, { ...source, ...plainName(alias) }, true);
        if (column !== undefined) refuse(`${MESSAGES.text} ("${column}")`);
      }
    };
    for (const text of this.texts) {
      for (const written of text()) {
        if (!onlyIfRead || readsTable(written, source.name)) check(written, false);
      }
    }
    for (const { text, own, blind } of this.innerTexts) {
      for (const written of text()) {
        const reads = readsTable(written, source.name);
        if (reads || !(blind || onlyIfRead)) check(written, !reads, own());
        else if (blind && !onlyIfRead && own()) {
          const outputs = new Map([...source.outputs].filter(([name]) => !own()!.has(name)));
          const name = columnInText(written, { ...source, outputs }, true, own());
          if (name !== undefined) elsewhere.push(name);
        }
      }
    }
    return elsewhere;
  }

  /**
   * Takes over what a piece of SQL text inside this one uses. `open`: its
   * tables that the SQL around it may see too.
   */
  adopt(inner: Scope, open: Set<string>): void {
    for (const reference of inner.references) this.use(reference);
    for (const name of inner.tables) this.tables.add(name);
    this.innerTexts.push(...inner.innerTexts);
    if (inner.secret) this.secret = true;
    for (const source of inner.sources.values()) {
      if (open.has(source.key) && !this.sources.get(source.key)?.outputs?.size) {
        this.addSource(source, source.outputs, true, source.columns);
      }
    }
  }

  /**
   * Checks the columns whose source is here; the others belong to an outer
   * statement. `template`: this is a piece of SQL text with tables in it, not
   * a whole statement. `names`: what the statement calls its own fields.
   */
  close(template = false, names: Statement['names'] = [], outputs: Output[] = []): void {
    for (const name of this.tables) {
      if (this.secretCtes.has(name)) {
        refuse(`"${name}" is a table and also a CTE with encrypted columns. Rename the CTE`);
      }
    }
    for (const name of this.tablesInCtes) this.tables.add(name);
    const fields = names.filter((_, index) => !isSecret(outputs[index]));
    const elsewhere = [...this.sources.values()].flatMap((source) => this.checkTexts(source));
    for (const source of this.secretCtes.values()) this.checkTexts(source, true);
    this.references = this.references.filter((reference) => {
      const { table, name, info, bare, hidden = false } = reference;
      // Nothing more is known of a table that is only text: it can have the column.
      if (reference.fromText && [...this.sources.values()].some(({ columns }) => !columns)) {
        return false;
      }
      reference.hidden = false;
      const found = table && this.find(table, bare);
      if (!table || bare) {
        // Written as a bare name: PostgreSQL may take it from any source.
        for (const source of this.sources.values()) {
          // (not from the proposed row: "returning" does not see it, and in an
          // upsert PostgreSQL refuses the name as ambiguous)
          if (this.upsert && source.key === 'excluded') continue;
          if (reference.fieldFirst && fields.includes(name)) continue;
          if (source !== found && source.outputs?.has(name)) {
            refuse(`The name "${name}" also belongs to an encrypted column`);
          }
        }
        // If no table here has a column of that name, PostgreSQL silently
        // takes it from the statement around this one, whatever table the
        // query object says.
        const isHere =
          !hidden &&
          !reference.lost &&
          ((reference.ownName && names.includes(name)) ||
            this.sees({ table: undefined, name, info }));
        if (!table) return template || !isHere;
        if (!found && info && !template) {
          refuse('The table of this column is not in the query', info);
        }
        if (!info && !isHere) {
          if (!template) Object.assign(reference, { table: undefined, bare: false, lost: true });
          return true;
        }
      }
      if (!found) return true;
      if (found.outputs) {
        const output = found.outputs.get(name);
        const matches =
          output === undefined ? !info : output !== 'opaque' && same(info, output as Info);
        if (!matches) {
          // `auth.users` next to `users`: PostgreSQL looks further outside.
          // A bare name does not: it takes the column that is here.
          if (!bare && table.key !== table.name && found.key === found.name) {
            if (!reference.inText) reference.unsure = true;
            return true;
          }
          refuse(MESSAGES.otherColumn(table.key, name));
        }
      }
      if (found.key === table.key) reference.unsure = false;
      // A table in SQL text can stand in parentheses that end before this
      // column, and a subquery in "from" does not see the tables beside it.
      // PostgreSQL then takes the column from a table further outside, so it
      // must fit there too.
      if (found.inText && found.key === table.key) reference.inText = true;
      return found.inText === true || hidden;
    });
    for (const name of elsewhere) {
      this.use({ table: undefined, name, info: undefined, fromText: true });
    }
  }

  /**
   * Checks SQL parts of a relational query over one table, `columns` being its
   * encrypted ones. `alias`: what Drizzle calls this table. What stays can mean
   * a table further outside. 0.45 also renames the columns of the application,
   * so there only the name of the column counts. 1.0 does not (`isV1`).
   */
  closeRelational({ table, alias }: Level, isV1 = false): void {
    const { name: key } = tableName(table);
    const secrets = secretColumns(table);
    const all = new Set(columnNames(table));
    for (const name of new Set([key, alias ?? key])) {
      this.checkTexts({ ...plainName(name), outputs: secrets, columns: all });
    }
    this.references = this.references.filter((reference) => {
      const { table: from, name, info, nested } = reference;
      // A table in the application's own SQL text: 1.0 calls no level like that.
      if (isV1 && from && !/^[a-z]+\d+$/.test(from.key)) return false;
      const secret = secrets.get(name) as Info | undefined;
      if ((info || secret) && !(from && same(info, secret))) {
        refuse(MESSAGES.otherColumn(from?.key ?? tableName(table).key, name));
      }
      const isThis =
        from?.key === alias || (!isV1 && !nested && from?.key === tableName(table).key);
      if (isThis) return !from;
      if (reference.fromText && all.has(name)) return false; // an ordinary column of this level
      reference.nested = true;
      return true;
    });
  }
}

interface Statement {
  /** Chunks at the time it was checked. SQL objects can be appended to later. */
  length: number;
  outputs: Output[];
  names: (string | undefined)[];
  scope: Scope;
  /** The "set" of an update: its text belongs to the statement around it. */
  part?: boolean;
}

/**
 * Shared between copies of this package that use one Drizzle (its ES module
 * and CommonJS builds with 1.0): only the copy loaded first patches the
 * dialect, and it must know the SQL that the other one marked.
 */
const SHARED = Symbol.for('drizzle-encryption-decryption/shared/1');
interface Shared {
  statements: WeakMap<object, Statement>;
  excludedColumns: WeakMap<object, Any>;
  /** Every table with encrypted columns that was defined, by its name in the database. */
  tables: Map<string, { schema: string | undefined; columns: Map<string, Info> }[]>;
  /** The contexts of all columns, by the keys they use. */
  contexts: Map<() => KeyRing, Set<string>>;
  /** Whether a query went through the guard yet. */
  used: boolean;
}
if (!(SHARED in PgDialect.prototype)) {
  const value: Shared = {
    statements: new WeakMap(),
    excludedColumns: new WeakMap(),
    tables: new Map(),
    contexts: new Map(),
    used: false,
  };
  Object.defineProperty(PgDialect.prototype, SHARED, { value });
}
const shared: Shared = (PgDialect.prototype as Any)[SHARED];
const { statements, excludedColumns, tables, contexts } = shared;

/**
 * Whether a query went through the guard yet. If a value arrives before that,
 * the db was made by another copy of Drizzle, which nobody guards.
 */
export const guardWasUsed = (): boolean => shared.used;

/** Remembers an encrypted column, so that its table is known in SQL that is only text. */
export function remember(table: Any, column: string, info: ColumnInfo): void {
  const name = table[TABLE.OriginalName];
  const schema = table[TABLE.Schema];
  const list = tables.get(name) ?? [];
  tables.set(name, list);
  let entry = list.find((item) => item.schema === schema);
  if (!entry) list.push((entry = { schema, columns: new Map() }));
  entry.columns.set(column, info);
  contexts.set(info.ring, (contexts.get(info.ring) ?? new Set()).add(info.context));
}

const BEFORE_TABLE = /^(,|"(from|join|into|update|using|only))$/;
/** Words after "insert into users" if there is no list of columns. */
const NO_COLUMNS = /^"(values|select|table|with|overriding)$/;
/** Words after a table that are not a new name for it; see also AFTER_TABLE. */
const NO_ALIAS = /^"(set|values|default|select|overriding|when|do)$/;

/** All text in these chunks. Does not read anything of a subquery: it answers with its fields. */
const allText = (chunks: Any[]): string =>
  chunks
    .map((chunk) => {
      if (Array.isArray(chunk)) return allText(chunk);
      return is(chunk, SQL) ? allText((chunk as Any).queryChunks) : (textOf(chunk) ?? ' ');
    })
    .join('');

/** A quick look, because it runs for every piece of SQL of every query. */
const hasTableWord = (chunks: Any[]): boolean =>
  /\b(from|join|into|update|using|only)\b/i.test(allText(chunks));

/** `(select * from users) x where x.email = …`: a column of the table at `i`, under the name x. */
function columnOfSubselect(
  written: string[],
  i: number,
  columns: Map<string, Info>,
): string | undefined {
  const start = openBefore(written, i);
  if (start < 0 || written[start + 1] !== '"select') return undefined;
  const end = written.findIndex((word, at) => word === ')' && openBefore(written, at) === start);
  const alias = written[written[end + 1] === '"as' ? end + 2 : end + 1];
  if (end < 0 || !alias?.startsWith('"')) return undefined;
  const inside = written.slice(start, end);
  const isInside = ([name]: [string, Info]): boolean =>
    inside.some((word, at) => word === '*' || (word === `"${name}` && inside[at - 1] !== '"as'));
  const outputs = new Map([...columns].filter(isInside));
  return columnInText(written, { ...plainName(alias.slice(1)), outputs }, true);
}

/**
 * SQL text with values that names an encrypted column of a table which is only
 * text too: `select id from users where email = ${value}`. The value would be
 * sent as it is. Text without values cannot do that, and migrations need it.
 */
function checkTextTables(chunks: Any[], written: Words): void {
  if (tables.size === 0 || !hasTableWord(chunks)) return;
  const isValue = (chunk: Any): boolean =>
    is(chunk, Param) ||
    is(chunk, Placeholder) ||
    !(isWrapper(chunk) || plainText(chunk) !== undefined);
  if (!flat(chunks).some(isValue)) return;
  for (const list of written()) checkTextTablesIn(list);
}

function checkTextTablesIn(list: string[]): void {
  list.forEach((word, i) => {
    // Also `from ((users u join …`.
    let before = i;
    while (list[before] === '(') before--;
    if (!BEFORE_TABLE.test(list[before] ?? '')) return;
    const hasSchema = list[i + 2] === '.';
    const at = hasSchema ? i + 3 : i + 1;
    const table = list[at];
    if (!table?.startsWith('"')) return;
    for (const { schema, columns } of tables.get(table.slice(1)) ?? []) {
      if (hasSchema && list[i + 1] !== `"${schema ?? 'public'}`) continue;
      const nextAt = list[at + 1] === '"as' ? at + 2 : at + 1;
      const next = list[nextAt];
      const isAlias = next?.startsWith('"') && !AFTER_TABLE.test(next) && !NO_ALIAS.test(next);
      // `insert into users values (…)`: nothing says which column a value is for.
      const after = list[isAlias && !NO_COLUMNS.test(next) ? nextAt + 1 : nextAt] ?? '';
      const isBare = (at: number): boolean =>
        list[at] === '"insert' && NO_COLUMNS.test(list[at + 1] ?? '');
      const merges = list[i - 1] === '"merge' && list.some((_, at) => isBare(at));
      if (merges || (word === '"into' && NO_COLUMNS.test(after))) refuse(MESSAGES.table);
      const name = (isAlias ? next : table).slice(1);
      const column =
        columnInText(list, {
          key: isAlias || !schema ? name : `${schema}.${name}`,
          name,
          outputs: columns,
        }) ?? columnOfSubselect(list, i, columns);
      if (column !== undefined) refuse(`${MESSAGES.text} ("${column}")`);
    }
  });
}

/** The dialect and the scope of the statement being built. Only used synchronously. */
let dialect: Any;
let scope = new Scope();
/**
 * Inside a 0.45 relational query. Drizzle builds those from SQL of its own
 * around parts that were checked before, so that SQL is not checked again.
 */
let trusted = false;

/** The name of a column in the database. 0.45 can convert it while rendering ("casing"). */
const nameOf = (column: Any): string => {
  const name = dialect?.casing?.getColumnCasing?.(column) ?? column.name;
  const info = infoOf(column);
  if (info?.fromName && name !== column.name) {
    // The values would be bound to the name before the conversion, and could
    // not be read any more once the column gets its real name (or with
    // Drizzle 1.0, which converts names in another place).
    throw new EncryptionConfigError(
      `The "casing" option changes the name of the encrypted column ${info.context}. Give the ` +
        `column its name in the database: enc.text('${name}')`,
    );
  }
  return name;
};

/** The database name of a column, for SQL that is built outside a query of `db`. */
export const nameIn = (db: Any, column: Any): string =>
  db?.dialect?.casing?.getColumnCasing?.(column) ?? column.name;

const plainName = (name: string): TableName => ({ key: name, name });

/** A table as the SQL calls it: with its schema, unless it has an alias. */
const tableName = (table: Any): TableName => {
  const name = table[TABLE.Name];
  const schema = table[TABLE.Schema];
  if (schema === undefined || table[TABLE.IsAlias]) return plainName(name);
  return { key: `${schema}.${name}`, name };
};

function useColumn(column: Any, bare = false): void {
  // 1.0: a column renamed with .as() is written as its new name only.
  if (column.isAlias) {
    scope.use({ table: undefined, name: column.name, info: undefined });
    return;
  }
  const table = is(column.table, View)
    ? plainName(column.table[VIEW].name)
    : tableName(column.table);
  scope.use({ table, name: nameOf(column), info: infoOf(column), bare });
}

/** Notes a table by its real name, and what it is called here. */
function useTable(table: Any, inText = false): void {
  if (table[TABLE.Schema] === undefined) scope.tables.add(table[TABLE.OriginalName]);
  const columns = new Set(columnNames(table));
  scope.addSource(tableName(table), secretColumns(table), inText, columns);
}

const columnNames = (table: Any): string[] => Object.values(columnsOf(table)).map(nameOf);

/** Encrypted columns by database name. */
function secretColumns(table: Any): Map<string, Output> {
  const out = new Map<string, Output>();
  for (const column of Object.values(columnsOf(table))) {
    const info = infoOf(column);
    if (info) out.set(nameOf(column), info);
  }
  return out;
}

/** Runs `build` with a new scope and records its result as a checked statement. */
function statement(
  build: () => { node: Any; outputs: Output[]; names?: (string | undefined)[] },
): Any {
  const outer = scope;
  scope = new Scope();
  try {
    const { node, outputs, names = [] } = build();
    scope.close(false, names, outputs);
    statements.set(node, { length: node.queryChunks.length, outputs, names, scope });
    return node;
  } finally {
    scope = outer;
  }
}

/** Marks SQL written by this package as checked. It must not contain values. */
export function markSafe(node: SQL): SQL {
  statements.set(node, {
    length: (node as Any).queryChunks.length,
    outputs: [undefined],
    names: [undefined],
    scope: new Scope(),
  });
  return node;
}

/**
 * The statement to render, if `node` is one, and what it returns. Its open
 * column names are now looked up in the current scope. `hidden`: it stands
 * where it does not see the tables of the current statement, or not all of them;
 * `blind`: it sees none.
 */
function known(
  node: Any,
  hidden = false,
  blind = false,
): { node: SQL; outputs: Output[]; names: Statement['names'] } | undefined {
  const found = statements.get(node);
  if (!found) return undefined;
  for (const reference of found.scope.references) {
    scope.use(
      found.part
        ? { ...reference }
        : { ...reference, bare: false, ownName: false, fieldFirst: false, hidden, nested: true },
    );
  }
  for (const name of found.scope.tables) scope.tables.add(name);
  if (found.part) {
    scope.texts.push(...found.scope.texts);
    scope.innerTexts.push(...found.scope.innerTexts);
  } else {
    const inner = found.scope.textsForOuter(found.names);
    scope.innerTexts.push(...inner.map((text) => ({ ...text, hidden, blind })));
  }
  if (found.scope.secret) scope.secret = true;
  const { outputs, names, length } = found;
  if (node.queryChunks.length === length) return { node, outputs, names };
  // Something was appended after the check: check that part too.
  const rest = checkSql(make(node.queryChunks.slice(length)));
  const copy: Any = make([...node.queryChunks.slice(0, length), rest]);
  copy.decoder = node.decoder;
  if ((node as Any).shouldInlineParams) copy.inlineParams();
  return { node: copy, outputs, names };
}

/**
 * Runs `check` on SQL that does not see the tables of this statement: a
 * subquery in "from" (a lateral one sees some), a CTE, the other side of a union.
 */
function apart<T>(check: () => T): T {
  const start = scope.references.length;
  const out = check();
  for (const reference of scope.references.slice(start)) reference.hidden = true;
  return out;
}

// ---------------------------------------------------------------------------
// Checking SQL

/**
 * The search hash of an encrypted column, as SQL: the part of the stored
 * value between the first two dots. A value stored without a hash gives an
 * SQL error (an empty text is no uuid) instead of silently not matching.
 */
export function hashExpression(column: unknown): SQL {
  return make([text('((split_part('), column, text(` #>> '{}', '.', 2))::uuid)`)]);
}

function comparable(info: Info, several = false): void {
  if (!info.searchable) refuse(MESSAGES.search, info);
  const { length } = info.ring().searchKeyIds;
  if (length === 0) throw new EncryptionConfigError(MISSING_SEARCH_KEY);
  if (!several && length > 1) refuse(MESSAGES.rotating, info);
}

/**
 * The search parameters for one value: one per search key. With a cast,
 * because the AWS Data API sends every value as text, and PostgreSQL does not
 * compare a uuid with a text.
 */
function searchParams(info: Info, given: Any): SQL[] | undefined {
  let value = given;
  if (is(value, Param)) {
    const encoder = infoOf((value as Any).encoder);
    if (encoder && !same(encoder, info)) return undefined;
    value = value.value;
  }
  const encoder = (index: number): Any => ({
    mapToDriverValue(input: unknown) {
      if (input === null) return null;
      if (input === undefined) refuse('The search value is undefined', info);
      return info.hashes(input)[index];
    },
  });
  const count = info.ring().searchKeyIds.length;
  const params = Array.from({ length: count }, (_, i) =>
    make([new Param(value, encoder(i)), text('::uuid')]),
  );
  if (is(value, Placeholder)) return params;
  if (value !== null && typeof value === 'object' && (isWrapper(value) || is(value, SQL))) {
    return undefined;
  }
  // Reports a wrong value here, where the stack shows the query.
  encoder(0).mapToDriverValue(value);
  return params;
}

// What may stand before and after a comparison. Anything else could be an
// operator that binds more tightly and pulls part of the comparison to itself,
// as in `email = $1 || 'x'`.
const STARTS = /(^|[(,]|\b(and|or|not|where|on|when|then|else|having|select|by))\s*$/i;
const ENDS =
  /^\s*($|[),;]|(and|or|then|else|end|when|is|as|asc|desc|nulls|group|order|limit|offset|returning)\b)/i;

/** SQL that begins or ends with a comparison made here, without parentheses around it. */
const openEdges = new WeakMap<object, { start: boolean; end: boolean }>();

/**
 * The text that touches a place in the SQL, up to the first word: before
 * `index` with step -1, from `index` on with step 1. Empty parts and spaces
 * are passed over, so they cannot hide an operator. `edge`: there was nothing
 * but space up to the end of this SQL object. "?" stands for anything that is
 * not text.
 */
function nearText(chunks: Any[], index: number, step: 1 | -1): { text: string; edge: boolean } {
  let out = '';
  for (let i = index; i >= 0 && i < chunks.length; i += step) {
    const chunk = chunks[i];
    if (chunk === undefined) continue;
    let piece = textOf(chunk);
    if (is(chunk, SQL)) {
      const inner = (chunk as Any).queryChunks;
      piece = nearText(inner, step === 1 ? 0 : inner.length - 1, step).text;
    }
    piece ??= '?';
    // A comment could hide anything. One that is a whole piece hides nothing:
    // 1.0 writes the "comment" of a query so, directly after "where".
    if (step === 1 && isBlockComment(piece)) continue;
    if (/--|\/\*|\*\//.test(piece)) piece = '?';
    out = step === 1 ? out + piece : piece + out;
    if (piece.trim() !== '') return { text: out, edge: false };
  }
  return { text: out, edge: true };
}

/**
 * An encrypted column inside SQL, at `chunks[index]`. Returns what to render
 * instead and how many chunks that replaces, or refuses.
 */
function encryptedColumn(
  chunks: Any[],
  index: number,
  info: Info,
  bare: boolean,
): { out: Any[]; used: number } {
  const column = chunks[index];
  // Renamed with .as() in 1.0: a name that means something only in "order by".
  if (column.isAlias) return refuse(MESSAGES.use, info);
  const before = nearText(chunks, index - 1, -1).text;
  const after = index + 1 === chunks.length ? '' : textOf(chunks[index + 1]);
  if (after !== undefined) {
    if (/^\s+is\s+(not\s+)?null\b/i.test(after)) return { out: [column], used: 1 };
    if (/^\s*\)/.test(after)) {
      if (/\bcount\(\s*$/i.test(before)) return { out: [column], used: 1 };
      if (/\bcount\(\s*distinct\s+$/i.test(before)) {
        comparable(info);
        return { out: [hashExpression(column)], used: 1 };
      }
    }
    const operator = after.trim().toLowerCase().replace(/\s+/g, ' ');
    const next = nearText(chunks, index + 3, 1).text;
    if (index + 2 < chunks.length && STARTS.test(before) && ENDS.test(next)) {
      const out = comparison(column, info, operator, chunks[index + 2], bare);
      if (out) return { out, used: 3 };
    }
  }
  return refuse(info.searchable ? MESSAGES.use : `${MESSAGES.use}. ${MESSAGES.search}`, info);
}

function comparison(
  column: Any,
  info: Info,
  operator: string,
  right: Any,
  bare: boolean,
): Any[] | undefined {
  const left = hashExpression(column);
  if (operator === '=' || operator === '<>' || operator === '!=') {
    const proposed = scope.upsert ? excludedColumns.get(right) : undefined;
    if (is(right, Column) || proposed) {
      if (!same(info, infoOf(proposed ?? right))) refuse(MESSAGES.value, info);
      comparable(info);
      if (!proposed) useColumn(right, bare);
      const other = proposed ? excludedName(proposed) : right;
      return [left, text(` ${operator} `), hashExpression(other)];
    }
    comparable(info, true);
    const params = searchParams(info, right);
    if (!params) return refuse(MESSAGES.value, info);
    if (params.length === 1) return [left, text(` ${operator} `), params[0]];
    return [left, text(operator === '=' ? ' in ' : ' not in '), params];
  }
  if (operator !== 'in' && operator !== 'not in') return undefined;
  if (Array.isArray(right)) {
    comparable(info, true);
    const params = right.map((value) => searchParams(info, value) ?? refuse(MESSAGES.value, info));
    return [left, text(` ${operator} `), params.flat()];
  }
  if (isWrapper(right)) {
    comparable(info);
    const inner = known(right.getSQL());
    if (!inner || inner.outputs.length !== 1 || !isSecret(inner.outputs[0])) {
      return refuse(MESSAGES.value, info);
    }
    if (inner.outputs[0] === 'opaque' || !same(info, inner.outputs[0]))
      refuse(MESSAGES.value, info);
    const hash = text(`(select ((split_part("dfe"."v" #>> '{}', '.', 2))::uuid) from `);
    return [left, text(` ${operator} `), hash, parenthesized(inner.node), text(' as "dfe"("v"))')];
  }
  return undefined;
}

/** Reads no column, so any table may follow. */
const COUNT_FROM = /\bselect\s+(1|count\(\*\)(\s*::\s*\w+)?(\s+as\s+\w+)?)\s+from\s+$/i;
const EXPLAIN = /^\s*explain(\s+(analyze|verbose))*(\s*\([\w\s,]*\))?\s*$/i;
const EXISTS = /\bexists\s*$/i;
const MAINTENANCE = /^\s*(truncate|analyze|vacuum)(\s+table)?(\s+only)?\s+$/i;

/** Words that may follow a table. Any other is a new name for it, unknown to the checks here. */
const AFTER_TABLE =
  /^([),;]|"(where|join|inner|left|right|full|cross|natural|on|using|group|having|order|limit|offset|fetch|for|union|intersect|except|window|returning|tablesample))$/;

/** Whether the first word of these chunks, if there is one, gives the table before it no new name. */
function keepsName(chunks: Any[]): boolean {
  for (const chunk of flat(chunks)) {
    // `users "on"`: a name, not the word. Read token by token: one pattern for
    // "comments, then a quote" tries every way to divide the text, and 100
    // characters could stop the process for seconds (denial of service).
    const [first] = tokensOf(textOf(chunk) ?? '');
    if (first && /^(u&)?"/i.test(first[0])) return false;
    const [word] = words([chunk]);
    if (word !== undefined) return AFTER_TABLE.test(word);
  }
  return true;
}

/**
 * Whether this is SQL with a table and nothing else in it. That is only a
 * way to get its name (drizzle-seed 1.0 does it); as a query it is an error.
 */
const isTableName = (node: Any): boolean => {
  const chunks = is(node, SQL) ? (node as Any).queryChunks : [];
  const parts = chunks.filter((chunk: Any) => chunk !== undefined && textOf(chunk) !== '');
  return parts.length === 1 && is(parts[0], Table);
};

const isSource = (chunk: Any): boolean =>
  is(chunk, Table) || is(chunk, View) || is(chunk, Subquery);

/**
 * The chunks of SQL text with those of the pieces in it. 1.0 writes `$count`
 * as "(", a piece with the table, and ")".
 */
function flat(chunks: Any[], out: Any[] = []): Any[] {
  for (const chunk of chunks) {
    if (is(chunk, SQL) && !statements.has(chunk) && !excludedColumns.has(chunk)) {
      flat((chunk as Any).queryChunks, out); // one list: nested and() can be deep
    } else out.push(chunk);
  }
  return out;
}

/** What {@link source} calls a table, view or subquery. */
const sourceKey = (chunk: Any): string => {
  if (is(chunk, Table)) return tableName(chunk).key;
  return is(chunk, View) ? (chunk as Any)[VIEW].name : (chunk as Any)._.alias;
};

/** The tables in SQL text that do not stand in parentheses, so that the SQL around it sees them. */
function openTables(chunks: Any[]): Set<string> {
  const all = new Set<string>();
  const open = new Set<string>();
  let depth = 0;
  let balanced = true;
  for (const chunk of chunks) {
    if (isSource(chunk)) {
      all.add(sourceKey(chunk));
      if (depth < 1) open.add(sourceKey(chunk));
    }
    for (const word of words([chunk])) {
      depth += Number(word === '(') - Number(word === ')');
      if (depth < 0) balanced = false;
    }
  }
  return balanced && depth === 0 ? open : all;
}

/**
 * Whether SQL text is one subquery, `(select ... from ${table} ...)`, whose
 * tables stand in its own "from". Then a bare name in it means their column.
 */
function isOneSubquery(chunks: Any[]): boolean {
  if (!/^\s*\(/.test(nearText(chunks, 0, 1).text)) return false;
  const written = words(chunks);
  if (written[1] !== '"select' || written.at(-1) !== ')') return false;
  if (written.some((word) => /^"(union|intersect|except)$/.test(word))) return false;
  // A subquery in "from" does not see the tables beside it, "on" not those of later joins.
  if (written.slice(2).some((word) => word === '"select' || word === '"on')) return false;
  const change = (word: string): number => Number(word === '(') - Number(word === ')');
  // The first parenthesis must be closed by the last one only.
  let depth = 0;
  for (const word of written.slice(0, -1)) {
    depth += change(word);
    if (depth < 1) return false;
  }
  depth = 0;
  for (const chunk of chunks) {
    if (isSource(chunk) && depth !== 1) return false;
    for (const word of words([chunk])) depth += change(word);
  }
  return true;
}

/**
 * Checks SQL that did not come from the dialect. Returns the copy to render.
 * `enclosed`: parentheses are written around it. `noSource`: it is a piece of
 * SQL in which no table was found.
 */
function checkSql(node: Any, enclosed = false, noSource = false): SQL {
  const { bareNames: bare, inTemplate } = scope;
  scope.bareNames = false;
  const done = known(node);
  if (done) {
    if (done.outputs.some(isSecret)) refuse(MESSAGES.subquery);
    return done.node;
  }
  const proposed = excludedColumns.get(node);
  if (infoOf(proposed)) refuse(MESSAGES.use, infoOf(proposed));
  // Written again here, where the "casing" of the dialect is known.
  if (proposed && node.queryChunks.length <= 3) return excludedName(proposed);
  const chunks = node.queryChunks.filter(
    (chunk: Any) => chunk !== undefined && textOf(chunk) !== '',
  );
  if (scope.byDrizzle || noSource) return checkTemplate(node, chunks, bare, true, noSource);
  if (!scope.inTemplate) {
    const written = wordsLater(chunks);
    scope.texts.push(written);
    checkTextTables(chunks, written);
  }
  const outer = scope;
  try {
    const all = flat(chunks);
    if (!all.some(isSource)) {
      scope.inTemplate = true;
      return checkTemplate(node, chunks, bare, true, true);
    }
    // Tables in SQL text are visible in that text only.
    const { upsert } = outer;
    scope = Object.assign(new Scope(), { upsert, inTemplate: true, texts: [wordsLater(chunks)] });
    const checked = checkTemplate(node, chunks, bare, !isOneSubquery(all));
    scope.close(true);
    outer.adopt(scope, enclosed ? new Set() : openTables(all));
    return checked;
  } finally {
    scope = outer;
    scope.inTemplate = inTemplate;
  }
}

/** The chunks of a template. `inText`: see {@link Source}; `noSource`: see {@link checkSql}. */
function checkTemplate(
  node: Any,
  chunks: Any[],
  bare: boolean,
  inText: boolean,
  noSource = false,
): SQL {
  const out: Any[] = [];
  const edges = { start: false, end: false };
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index];
    if (is(chunk, Column)) {
      useColumn(chunk, bare);
      const info = infoOf(chunk);
      if (info) {
        const { out: replacement, used } = encryptedColumn(chunks, index, info, bare);
        for (const part of replacement) out.push(part);
        if (used === 3 && nearText(chunks, index - 1, -1).edge) edges.start = true;
        index += used - 1;
        if (used === 3 && nearText(chunks, index + 1, 1).edge) edges.end = true;
        continue;
      }
      out.push(chunk);
      continue;
    }
    const before = index === 0 ? '' : (textOf(chunks[index - 1]) ?? '');
    const isTable = is(chunk, Table);
    const isSubquery = is(chunk, Subquery); // its fields hide getSQL()
    const isView = is(chunk, View);
    if (isView || isTable || isSubquery || (isWrapper(chunk) && !is(chunk, SQL))) {
      // db.$count(source, filter), exists(query), truncate
      const after = index + 1 === chunks.length ? '' : (textOf(chunks[index + 1]) ?? '');
      if (COUNT_FROM.test(before) && !/^\s*(::|\.)/.test(after)) {
        if (isTable || isSubquery || isView) {
          const plain = isTable && !hasEncrypted(chunk);
          if (plain || keepsName(chunks.slice(index + 1))) {
            out.push(source(chunk, inText));
            continue;
          }
          refuse(MESSAGES.table);
        }
        const inner = known(chunk.getSQL(), true);
        if (inner) {
          out.push(parenthesized(inner.node));
          continue;
        }
      }
      if (EXISTS.test(before) && !isTable && !isSubquery) {
        const inner = known(chunk.getSQL());
        if (inner) {
          out.push(parenthesized(inner.node));
          continue;
        }
      }
      if (EXPLAIN.test(before) && index === 1 && chunks.length === 2 && !isTable && !isView) {
        const inner = known(chunk.getSQL());
        if (inner) {
          out.push({ getSQL: () => inner.node, shouldOmitSQLParens: () => true });
          continue;
        }
      }
      if (isTable && MAINTENANCE.test(before) && index === 1) {
        out.push(chunk);
        continue;
      }
    }
    if (isTable && !hasEncrypted(chunk)) {
      useTable(chunk, inText);
      out.push(chunk);
      continue;
    }
    // It may stand in the "from" of this subquery, where it does not see the tables beside it.
    const check = () =>
      noSource && is(chunk, SQL) ? checkSql(chunk, false, true) : checkChunk(chunk);
    const checked = inText ? check() : apart(check);
    const inner = openEdges.get(checked);
    if (inner?.start) {
      const { text: near, edge } = nearText(chunks, index - 1, -1);
      if (edge) edges.start = true;
      else if (!STARTS.test(near)) refuse(MESSAGES.neighbour);
    }
    if (inner?.end) {
      const { text: near, edge } = nearText(chunks, index + 1, 1);
      if (edge) edges.end = true;
      else if (!ENDS.test(near)) refuse(MESSAGES.neighbour);
    }
    out.push(checked);
  }
  const copy: Any = make(out);
  if (edges.start || edges.end) openEdges.set(copy, edges);
  copy.decoder = node.decoder;
  if (node.shouldInlineParams) copy.inlineParams();
  return copy;
}

/** Checks one part of an SQL object, on its own. */
function checkChunk(chunk: Any): Any {
  if (chunk === null || typeof chunk !== 'object') return chunk;
  if (is(chunk, StringChunk) || is(chunk, Name) || is(chunk, Placeholder)) return chunk;
  if (is(chunk, SQL)) return checkSql(chunk);
  if (Array.isArray(chunk)) return chunk.map(checkChunk);
  if (is(chunk, Column)) {
    useColumn(chunk);
    const info = infoOf(chunk);
    return info ? refuse(MESSAGES.use, info) : chunk;
  }
  if (is(chunk, Param)) {
    const { encoder, value } = chunk as Any;
    const info = infoOf(encoder);
    if (info) refuse(MESSAGES.use, info);
    if (is(value, SQL)) return checkSql(value);
    if (is(encoder, Column) || encoder === noopEncoder) return chunk;
    // An encoder can return SQL, which Drizzle then puts into the query.
    // The copy keeps the other properties, such as the codec of 1.0.
    const checking = {
      mapToDriverValue(input: unknown) {
        const mapped = encoder.mapToDriverValue(input);
        return is(mapped, SQL) ? checkSql(mapped) : mapped;
      },
    };
    return Object.create(chunk, { encoder: { value: checking } });
  }
  if (is(chunk, Table)) {
    if (hasEncrypted(chunk)) refuse(MESSAGES.table);
    useTable(chunk, true);
    return chunk;
  }
  if (is(chunk, View)) {
    if (viewOutputs(chunk)?.size) refuse(MESSAGES.table);
    return chunk;
  }
  if (is(chunk, SQL.Aliased)) {
    const { fieldAlias, isSelectionField, origin } = chunk as Any;
    if (isSelectionField) {
      // Written as its name: a field of a subquery (1.0 says which one).
      const table = origin === undefined ? undefined : plainName(origin);
      scope.use({ table, name: fieldAlias, info: undefined });
      return chunk;
    }
    // Anywhere but in a select list, Drizzle writes only the name.
    scope.use({ table: undefined, name: fieldAlias, info: undefined });
    checkSql((chunk as Any).sql);
    return chunk;
  }
  if (is(chunk, Subquery)) {
    const { sql: inner, selectedFields, alias, isWith } = (chunk as Any)._;
    if (isWith) {
      // The whole row of a CTE, by its name.
      if (statements.get(inner)?.outputs.some(isSecret)) refuse(MESSAGES.subquery);
      return chunk;
    }
    return new Subquery(checkSql(inner, true), selectedFields, alias);
  }
  if (isWrapper(chunk)) {
    const isOpen = chunk.shouldOmitSQLParens?.() === true;
    const node = checkSql(chunk.getSQL(), !isOpen);
    return isOpen ? node : parenthesized(node);
  }
  if (chunk.constructor?.[Symbol.for('drizzle:entityKind')] === 'ValueRows') {
    // 1.0 makes these while it builds an insert; nobody else should.
    refuse('Rows of values cannot be used in raw SQL');
  }
  return chunk; // a plain value, or a type name
}

const checkAny = (value: Any): Any => (value === undefined ? value : checkChunk(value));

// ---------------------------------------------------------------------------
// Parts of statements

/** The encrypted columns a view returns; undefined if the package cannot know. */
function viewOutputs(view: Any): Map<string, Output> | undefined {
  const config = view[VIEW];
  const found = config?.query && statements.get(config.query);
  if (found) return outputMap(found.outputs, found.names);
  if (is(config?.query, SQL)) {
    // Raw SQL: whatever it reads must not be encrypted, since its columns say nothing about it.
    const outer = scope;
    scope = new Scope();
    try {
      checkSql(config.query);
    } finally {
      scope = outer;
    }
  }
  // A view declared with its columns (`.existing()`, or raw SQL).
  const out = new Map<string, Output>();
  for (const field of Object.values(config?.selectedFields ?? {})) {
    const info = infoOf(field);
    if (!info) continue;
    if (info.fromName) {
      // Bound to the name of the view, so nothing in it could be found or read.
      throw new EncryptionConfigError(
        `The encrypted column ${info.context} of a view needs the option "context": the table and ` +
          'column that the values come from, for example { context: "users.email" }.',
      );
    }
    out.set(nameOf(field), info);
  }
  return out;
}

function outputMap(outputs: Output[], names: Statement['names']): Map<string, Output> {
  const out = new Map<string, Output>();
  outputs.forEach((output, index) => {
    if (isSecret(output)) out.set(names[index] ?? '', output);
  });
  return out;
}

/** What the fields of a view or a CTE are called in the database. */
const fieldNames = (fields: Any): Statement['names'] =>
  flatten(fields ?? {}).map(({ field }) =>
    is(field, Column) ? nameOf(field) : (field as Any).fieldAlias,
  );

/** `found`: the statement in it, if it is not SQL text. */
function addSubquery(
  alias: string,
  found: Pick<Statement, 'outputs' | 'names'> | undefined,
  selectedFields: Any,
  inText: boolean,
): void {
  const names = found?.names ?? fieldNames(selectedFields);
  const columns = new Set(names.filter((name) => name !== undefined));
  const outputs = found && outputMap(found.outputs, found.names);
  scope.addSource(plainName(alias), outputs, inText, columns);
}

/** A table, view, subquery or CTE after from, join or using. */
function source(given: Any, inText = false, lateral = false): Any {
  if (given === undefined) return given;
  if (is(given, Table)) {
    useTable(given, inText);
    return given;
  }
  if (is(given, View)) {
    const { name, originalName, schema } = (given as Any)[VIEW];
    if (schema === undefined) scope.tables.add(originalName ?? name);
    const columns = fieldNames((given as Any)[VIEW].selectedFields).filter((n) => n !== undefined);
    scope.addSource(plainName(name), viewOutputs(given), inText, new Set(columns));
    return given;
  }
  if (is(given, Subquery)) {
    const { sql: inner, alias, isWith, selectedFields } = (given as Any)._;
    if (isWith) {
      const found = statements.get(inner);
      addSubquery(alias, found, selectedFields, inText);
      return given;
    }
    // In SQL text, "lateral" can stand in front of it.
    const found = known(inner, true, !inText && !lateral);
    addSubquery(alias, found, selectedFields, inText);
    const node = found ? found.node : apart(() => checkSql(inner, true));
    return new Subquery(node, selectedFields, alias);
  }
  return apart(() => checkAny(given));
}

/** A CTE written as text. It does not see the tables of the statement around it. */
function textCte(node: Any): SQL {
  const outer = scope;
  scope = new Scope();
  try {
    const checked = checkSql(node, true);
    outer.adopt(scope, new Set());
    outer.innerTexts.push(...scope.texts.map((text) => ({ text, own: () => undefined })));
    return checked;
  } finally {
    scope = outer;
  }
}

/** One CTE. It sees the CTEs before it, and is itself seen by everything after it. */
function cte(given: Any): Any {
  const { sql: inner, alias } = given._;
  const outer = scope.tables;
  scope.tables = new Set();
  const found = known(inner, true, true);
  const node = found?.node ?? apart(() => textCte(inner));
  for (const name of scope.tables) {
    if (scope.secretCtes.has(name)) {
      refuse(`"${name}" is a table and also a CTE with encrypted columns. Rename the CTE`);
    }
    scope.tablesInCtes.add(name);
  }
  scope.tables = outer;
  if (found?.outputs.some(isSecret)) {
    const outputs = outputMap(found.outputs, found.names);
    scope.secretCtes.set(alias, { ...plainName(alias), outputs });
  }
  return { _: { ...given._, sql: node } };
}

const withList = (config: Any): Any => config.withList?.map(cte);
const joins = (config: Any): Any =>
  config.joins?.map((join: Any) => {
    const table = source(join.table, false, join.lateral);
    const start = scope.references.length;
    const on = checkAny(join.on);
    // "on" sees the tables up to this join. For a later one, PostgreSQL looks further outside.
    for (const reference of scope.references.slice(start)) {
      if (!scope.sees(reference)) reference.hidden = true;
    }
    return { ...join, table, on };
  });

/** Whether an item of a list such as order by is just the name of a field, perhaps with "desc". */
function isOwnName(item: Any): boolean {
  if (is(item, SQL.Aliased)) return !(item as Any).isSelectionField;
  if (is(item, Column)) return (item as Any).isAlias === true;
  if (!is(item, SQL) || statements.has(item)) return false;
  const [first, ...rest] = (item as Any).queryChunks.filter(
    (chunk: Any) => chunk !== undefined && textOf(chunk)?.trim() !== '',
  );
  const isOrder = (chunk: Any): boolean =>
    /^(asc|desc)?(\s*nulls\s+(first|last))?$/i.test((textOf(chunk) ?? '?').trim());
  return isOwnName(first) && rest.every(isOrder);
}

/**
 * Checks the items of order by, group by or distinct on. Only there PostgreSQL
 * knows the names of the fields; inside an expression, the same name is a
 * column, if need be one of the statement around this one.
 */
const keys = (
  list: Any[] | undefined,
  check: (item: Any) => Any = checkChunk,
  isOrderBy = false,
): Any[] | undefined =>
  list?.map((item) => {
    const start = scope.references.length;
    const firstText = scope.texts.length;
    const out = check(item);
    const reference = scope.references[start];
    if (is(item, SQL) && scope.texts.length === firstText + 1) {
      scope.itemTexts.add(scope.texts[firstText]);
    }
    if (reference && !reference.table && isOwnName(item)) {
      reference.ownName = true;
      reference.fieldFirst = isOrderBy;
    }
    return out;
  });

/** The start of a stored value, also inside other text. Without open-ended repetition: texts can be long. */
const HEADER = /(?=(dfe1\.[\da-f-]{0,36}\.[\da-f]{0,8}\.[\w-]{1,32}\.)[\w-]{38})dfe1/g;

/**
 * The second safety net, which does not depend on the checks in this file: a
 * value that is still encrypted is an error, not data, if it arrives through
 * an ordinary text column or `sql`. Only if a key of a known column really
 * opens it: what only looks like the format is data. Otherwise anyone who can
 * save a text could make every query fail that reads it.
 */
function plainResult(value: unknown): unknown {
  if (typeof value !== 'string' || value.length <= 45 || !value.includes('dfe1.')) return value;
  let seen = 0;
  for (const { index, 1: header } of value.matchAll(HEADER)) {
    // A text full of imitations must not keep the server busy. Trying all
    // columns costs the most, and somebody who measures the time can find
    // imitations that get that far: hence the limit for all texts together.
    if (++seen > 20 || !triesLeft()) break;
    const body = /[\w-]+/y;
    body.lastIndex = index + header.length;
    if (isOurs(header + body.exec(value)![0])) refuse(MESSAGES.encryptedResult);
  }
  return value;
}

/**
 * What may be spent on columns that do not open a text: 5000 of them at once,
 * and as many again in every second. That is a few percent of the time. Values
 * that a column opens cost nothing. Imitations use this up, and so do values of
 * columns that this process does not define; then the check pauses for a
 * moment. The checks before a query is sent do not depend on it.
 */
const TRIES = 5000;
let tries = TRIES;
let triesAt = 0;

function triesLeft(): boolean {
  const now = performance.now();
  // Never less than zero: fake timers in tests can turn the clock back.
  tries = Math.min(TRIES, tries + (Math.max(0, now - triesAt) / 1000) * TRIES);
  triesAt = now;
  return tries > 0;
}

/** Whether one of our columns opens this text. */
function isOurs(stored: string): boolean {
  for (const [ring, names] of contexts) {
    let keys: KeyRing;
    try {
      keys = ring();
    } catch {
      continue; // not loaded yet: nothing can be opened
    }
    const opened = keys.opens(stored, names, isTypeTag);
    if (opened) return true;
    // Long texts take longer. The result can be below zero: then it takes
    // more than a second until the next one is tried.
    if (opened === false) tries -= names.size * (1 + stored.length / 30_000);
  }
  return false;
}

/** The same for the result of `sql`, which can be JSON made of whole rows. */
function plainResultInside(value: unknown): unknown {
  // A list of what is left, not recursion: JSON can be nested deeper than the stack.
  const left = [value];
  while (left.length > 0) {
    const item = left.pop();
    if (Array.isArray(item)) for (const inner of item) left.push(inner);
    else if (isPlainObject(item))
      for (const inner of Object.values(item as object)) left.push(inner);
    else plainResult(item);
  }
  return value;
}

/** Drizzle passes text through functions that do nothing: one for `sql`, one for columns. */
function guardResults(): void {
  (noopDecoder as Any).mapFromDriverValue = plainResultInside;
  const value = plainResult;
  Object.defineProperty(PgColumn.prototype, 'mapFromDriverValue', {
    value,
    configurable: true,
    writable: true,
  });
  // 0.45: these have a function of their own.
  for (const { prototype } of [PgJson, PgJsonb, PgCustomColumn] as Any[]) {
    const original = prototype.mapFromDriverValue;
    if (!Object.hasOwn(prototype, 'mapFromDriverValue')) continue;
    prototype.mapFromDriverValue = function (this: Any, stored: unknown) {
      return plainResult(original.call(this, stored));
    };
  }
  // 1.0 only. Its own driver chooses how to read a column before the SQL is
  // made, so the column has to be ready when its table is defined.
  const prototype = PgColumn.prototype as Any;
  const { postBuild } = prototype;
  if (typeof postBuild !== 'function') return;
  prototype.postBuild = function (this: Any) {
    const column = postBuild.call(this);
    guardColumn(column);
    return column;
  };
}

/**
 * 1.0 gives every column that function as its own property, which hides the
 * one above. Called for the columns of a query as well, because their table
 * may be older than this patch. Numbers keep the faster path.
 */
function guardColumn(field: Any): void {
  if (!is(field, Column) || !(field as Any).mapFromDriverValue.isNoop) return;
  if (/^(number|bigint|boolean)/.test((field as Any).dataType)) return;
  const { dimensions } = field as Any;
  // Not inside json: a log table can have copies of whole rows there.
  const isJson = is(field, PgJson) || is(field, PgJsonb);
  const items = (value: Any, depth: number): Any => {
    if (depth > 0 && Array.isArray(value)) value.forEach((item) => items(item, depth - 1));
    else plainResult(value);
    return value;
  };
  if (!dimensions) (field as Any).mapFromDriverValue = plainResult;
  else {
    (field as Any).mapFromDriverValue = isJson
      ? (value: Any) => items(value, dimensions)
      : plainResultInside;
  }
}

/** A select list or a returning list. `bare`: its columns are written without their table. */
function selection(
  list: Any[],
  bare: boolean,
): { fields: Any[]; outputs: Output[]; names: Statement['names'] } {
  const outputs: Output[] = [];
  const names: Statement['names'] = [];
  const fields = list.map((entry) => {
    const { field } = entry;
    guardColumn(field);
    if (is(field, Column)) {
      // 1.0: a column renamed with .as() is written with its real name here.
      const { isAlias, name } = field as Any;
      useColumn(isAlias ? (field as Any)[ORIGINAL_COLUMN]() : field, bare);
      outputs.push(infoOf(field));
      names.push(isAlias ? name : nameOf(field));
      return entry;
    }
    const aliased = is(field, SQL.Aliased);
    const node: Any = aliased ? field.sql : field;
    outputs.push(is(node, SQL) && /^\s*null\s*$/i.test(plainText(node) ?? '') ? 'null' : undefined);
    names.push(aliased ? (field as Any).fieldAlias : undefined);
    if (aliased && (field as Any).isSelectionField) {
      const { origin, fieldAlias: name } = field as Any;
      const table = origin === undefined ? undefined : plainName(origin);
      scope.use({ table, name, info: undefined, bare });
      return entry;
    }
    // Drizzle leaves out the table of columns directly in an expression, not deeper.
    scope.bareNames = bare && is(node, SQL);
    if (aliased) {
      const copy: Any = new SQL.Aliased(checkSql(node), (field as Any).fieldAlias);
      if ((field as Any).origin !== undefined) copy.origin = (field as Any).origin;
      return { ...entry, field: copy };
    }
    return { ...entry, field: checkChunk(field) };
  });
  return { fields, outputs, names };
}

/** Grouping by the hash is right: equal values have equal hashes. */
function groupKey(key: Any): Any {
  const info = is(key, Column) ? infoOf(key) : undefined;
  if (!info) return checkAny(key);
  comparable(info);
  useColumn(key);
  return hashExpression(key);
}

/** Union and the like. Adds the encrypted columns of the other side to `outputs`. */
const setOperator = (outputs: Output[]) => (operator: Any) => {
  const given = operator.rightSelect.getSQL();
  const right = known(given, true, true);
  const node = right?.node ?? apart(() => checkSql(given));
  const others: Output[] = right?.outputs ?? [];
  if (outputs.some(isSecret) || others.some(isSecret)) {
    if (operator.type !== 'union' || !operator.isAll) {
      refuse(`${operator.type} compares encrypted values. Only unionAll works`);
    }
    const compatible =
      others.length === outputs.length &&
      outputs.every((left, index) => {
        const other = others[index];
        if (!isSecret(left) && !isSecret(other)) return true;
        if (left === 'null') {
          // Drizzle decodes every row as the first select says.
          refuse('In unionAll, put the select that has the encrypted column first, not the null');
        }
        if (left === 'opaque' || other === 'opaque') return false;
        return other === 'null' || same(left as Info | undefined, other as Info | undefined);
      });
    if (!compatible) refuse('unionAll must combine the same encrypted columns, or null');
    // The rest of the query sees the encrypted column, also where this side is null.
    others.forEach((other, index) => {
      if (isSecret(other)) outputs[index] = other;
    });
  }
  return {
    ...operator,
    rightSelect: { getSQL: () => node },
    orderBy: keys(operator.orderBy, checkChunk, true),
    limit: checkAny(operator.limit),
    offset: checkAny(operator.offset),
  };
};

/**
 * Keys of the builder configs that are handled above, or that cannot hold SQL.
 * `setFieldsFlat` and `shape` (Drizzle 1.0) only say how rows are decoded.
 */
const KNOWN_KEYS = new Set(
  (
    'withList fields fieldsFlat where having table joins orderBy groupBy limit offset lockingClause ' +
    'distinct setOperators comment set returning returningFields from values onConflict select ' +
    'overridingSystemValue_ columnList usedTables setFieldsFlat shape'
  ).split(' '),
);

/**
 * A key this version of the package does not know could carry SQL that was
 * not checked, so it is refused as soon as encrypted columns take part.
 */
function checkKeys(config: Any): void {
  if (!scope.secret) return;
  for (const [key, value] of Object.entries(config)) {
    if (
      value !== undefined &&
      value !== null &&
      typeof value === 'object' &&
      !KNOWN_KEYS.has(key)
    ) {
      refuse(`This version of the package does not know the query option "${key}"`);
    }
  }
}

function lockingClause(clause: Any): Any {
  const of = clause?.config?.of;
  if (of === undefined) return clause;
  // Tables are written as names; anything else is SQL.
  const check = (item: Any): Any => (is(item, Table) ? item : checkAny(item));
  const checked = Array.isArray(of) ? of.map(check) : check(of);
  return { ...clause, config: { ...clause.config, of: checked } };
}

// ---------------------------------------------------------------------------
// Values

/**
 * The value that an upsert tried to insert, for `set` in
 * `onConflictDoUpdate`. For encrypted columns it is the only SQL that is
 * accepted there, and only for the same column.
 *
 * @param column - The column.
 * @returns `excluded."column"` as SQL.
 * @example
 * ```ts
 * await db
 *   .insert(users)
 *   .values(rows)
 *   .onConflictDoUpdate({ target: users.email, set: { ssn: excluded(users.ssn) } });
 * ```
 * @since 1.0.0
 */
export function excluded<T extends Column>(column: T): SQL<T['_']['data']> {
  const node = sql`excluded.${sql.identifier(column.name)}`; // see excludedName()
  excludedColumns.set(node, column);
  return node as SQL<T['_']['data']>;
}

type Place = 'insert' | 'upsert' | 'update';

const excludedName = (column: Any): SQL => make([text('excluded.'), new Name(nameOf(column))]);

/** `excluded.column`, written with excluded() or as text. */
function excludedValue(column: Any, value: Any, place: Place): SQL | undefined {
  const name = nameOf(column);
  const quoted = `"${name.replace(/"/g, '""')}"`;
  const written = is(value, SQL) ? plainText(value)?.trim() : undefined;
  const marked = excludedColumns.get(value);
  const isExcluded = marked
    ? same(infoOf(marked), infoOf(column)) && (value as Any).queryChunks.length <= 3
    : written === `excluded.${quoted}` ||
      written === `"excluded".${quoted}` ||
      (written === `excluded.${name}` && /^[a-z_][a-z0-9_]*$/.test(name));
  if (!isExcluded || place !== 'upsert') return undefined;
  return make([text('excluded.'), new Name(name)]);
}

function encryptedValue(column: Any, info: Info, given: Any, place: Place): SQL {
  const value = is(given, Param) ? (given as Any).value : given;
  if (value !== null && typeof value === 'object' && !is(value, Placeholder)) {
    const node = excludedValue(column, value, place);
    if (node) return node;
    if (is(value, SQL) || isWrapper(value)) {
      if (is(value, SQL) && /^\s*null\s*$/i.test(plainText(value) ?? ''))
        return make([text('null')]);
      refuse('An SQL expression cannot be encrypted. Pass a value, null or excluded(column)', info);
    }
  }
  const encoder: Any = {
    mapToDriverValue(input: unknown) {
      if (input === null) return null;
      if (input === undefined) refuse('There is no value', info);
      return `"${info.seal(input)}"`; // the format needs no escaping in JSON
    },
  };
  // Sent as text and converted by PostgreSQL: some drivers would write a json
  // parameter as JSON a second time (1.0 with postgres.js).
  return make([new Param(value, encoder), text('::text::json')]);
}

/** One row of an insert, or the set of an update. */
function row(table: Any, values: Any, place: Place, columnList?: string[]): Any {
  const out: Record<string, Any> = {};
  for (const [key, column] of Object.entries(columnsOf(table))) {
    // 1.0: insert(table, 'a', 'b') leaves the other columns to the database.
    if (columnList && !columnList.includes(key)) continue;
    let value = values[key];
    if (is(value, Param) && (value as Any).value === undefined) value = undefined;
    const info = infoOf(column);
    if (value === undefined) {
      // Drizzle's own order: a default for inserts, else the update function.
      const makeValue =
        place === 'insert'
          ? (column.defaultFn ?? (column.default === undefined ? column.onUpdateFn : undefined))
          : column.onUpdateFn;
      if (!makeValue) continue;
      value = makeValue();
      // As Drizzle does it: through the encoder of the column. A function that
      // returns undefined gives null, not the default of the database.
      if (info) value = value === undefined ? null : value;
      else if (!is(value, SQL)) value = make([new Param(value, column)]);
    }
    if (info) {
      out[key] = encryptedValue(column, info, value, place);
    } else if (
      value !== null &&
      typeof value === 'object' &&
      (is(value, Param) || isWrapper(value))
    ) {
      out[key] = checkChunk(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** 0.45 calls onUpdateFn even when there is a value, so the columns are passed without it. */
function withoutUpdateFunctions(table: Any): Any {
  const columns = Object.fromEntries(
    Object.entries(columnsOf(table)).map(([key, column]) => [
      key,
      column.onUpdateFn ? Object.create(column, { onUpdateFn: { value: undefined } }) : column,
    ]),
  );
  return Object.create(table, { [TABLE.Columns]: { value: columns } });
}

/**
 * `on conflict ("email")`: Drizzle writes the target as text. An encrypted
 * column is replaced by its index expression, which is what
 * `uniqueIndex(name).on(searchIndex(column))` created.
 */
function conflict(table: Any, onConflict: Any): Any {
  if (onConflict === undefined) return onConflict;
  const chunks = [...onConflict.queryChunks];
  const position = chunks.findIndex((chunk) => is(chunk, SQL));
  const target = position < 0 ? undefined : plainText(chunks[position]);
  if (target !== undefined && plainText(make(chunks.slice(0, position)))?.trim() === '(') {
    const byName = new Map(
      Object.values(columnsOf(table)).map((column) => [dialect.escapeName(nameOf(column)), column]),
    );
    const names = target.match(/"(?:[^"]|"")*"/g) ?? [];
    if (names.join(',') === target.replace(/\s/g, '') || names.join(',') === target) {
      const written = names.map((name) => {
        const info = infoOf(byName.get(name));
        if (!info) return name;
        comparable(info);
        return `((split_part(${name} #>> '{}', '.', 2))::uuid)`;
      });
      chunks[position] = markSafe(make([text(written.join(','))]));
    }
  }
  return checkSql(make(chunks));
}

// ---------------------------------------------------------------------------
// Relational queries

/** What Drizzle 1.0 gives to the functions in a relational filter. */
const OPERATORS = {
  ...{ and, or, not, eq, ne, gt, gte, lt, lte, sql, isNull, isNotNull, exists, notExists },
  ...{ between, notBetween, like, notLike, ilike, notIlike, inArray, notInArray },
  ...{ arrayContains, arrayContained, arrayOverlaps },
};

const checkedRelations = new WeakSet<object>();

/** 1.0 writes the join of a relation as plain names, so its columns are checked here. */
function checkRelations(schema: Any): void {
  if (schema === null || typeof schema !== 'object' || checkedRelations.has(schema)) return;
  for (const entry of Object.values<Any>(schema)) {
    for (const [name, relation] of Object.entries<Any>(entry?.relations ?? {})) {
      const used = [
        ...(relation?.sourceColumns ?? []),
        ...(relation?.targetColumns ?? []),
        ...(relation?.through?.source ?? []),
        ...(relation?.through?.target ?? []),
      ];
      for (const item of used) {
        const info = infoOf(item?._?.column ?? item);
        if (info) refuse(`The relation "${name}" joins on an encrypted column`, info);
      }
    }
  }
  checkedRelations.add(schema);
}

/** At the end of a query: names in SQL text that no table outside of it has either. */
function refuseFromText({ references }: Scope): void {
  const text = references.find((reference) => reference.fromText);
  if (text) refuse(`${MESSAGES.text} ("${text.name}")`);
}

/** Whether a relational query returns an encrypted column, at any depth. Guards the others. */
const returnsSecret = (fields: Any): boolean =>
  Array.isArray(fields) &&
  fields
    .map(({ field, selection: nested }: Any) => {
      guardColumn(field);
      return returnsSecret(nested) || infoOf(field) !== undefined;
    })
    .includes(true);

const isPlainObject = (value: Any): boolean =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const mapObject = (given: Any, change: (value: Any, key: string) => Any): Any =>
  Object.fromEntries(Object.entries<Any>(given).map(([key, value]) => [key, change(value, key)]));

/**
 * Checks the application's SQL in a 1.0 relational query, level by level:
 * Drizzle makes one SQL object of all levels, in which it cannot be told from
 * its own any more. `levels`: this one, then those around it, with the names
 * that Drizzle gives them.
 */
function relationalTexts(
  config: Any,
  entry: Any,
  schema: Any,
  levels: Level[],
  forOuter: InnerText[],
): Any {
  if (!isPlainObject(config) || !entry?.table) return config;
  /** `fields`: the names of the fields, if the SQL is in "order by". */
  const check = (value: Any, seen: Level[], fields?: string[]): Any => {
    const node = isWrapper(value) ? value.getSQL() : value;
    if (!is(node, SQL)) return value;
    const outer = scope;
    scope = new Scope();
    try {
      checkSql(node);
      if (fields) for (const text of scope.texts) scope.itemTexts.add(text);
      const aliases = seen.map(({ alias }) => alias);
      seen.forEach((level, index) => {
        // A name in the text that the first table does not have comes from further outside.
        if (index > 0) {
          const { table, through } = seen[index - 1];
          const inside = columnNames(table);
          if (through && !through.unsure) inside.push(...columnNames(through.table));
          scope.innerTexts = scope.textsForOuter(fields ?? [], inside);
          scope.texts = [];
        }
        // The columns of the other levels are not checked against this one.
        const isOther = ({ table }: Reference): boolean =>
          table !== undefined && table.key !== level.alias && aliases.includes(table.key);
        const others = scope.references.filter(isOther);
        for (const item of [level, level.through]) {
          scope.references = scope.references.filter((reference) => !isOther(reference));
          if (item) scope.closeRelational(item, true);
        }
        scope.references.push(...others);
      });
      refuseFromText(scope);
      // What is left can name a table of a query around the relational one. As
      // "hidden", because the names of all levels here are already in "own".
      const inside = columnNames(seen.at(-1)!.table);
      const left = scope.textsForOuter(fields ?? [], inside);
      forOuter.push(...left.map((text) => ({ ...text, hidden: true })));
    } finally {
      scope = outer;
    }
    return value;
  };
  const later = (value: Any, seen: Level[], fields?: string[]): Any => {
    if (typeof value !== 'function') return check(value, seen, fields);
    return (...args: Any[]) => {
      const out = value(...args);
      for (const item of Array.isArray(out) ? out : [out]) check(item, seen, fields);
      return out;
    };
  };
  const target = (relation: Any): Any => schema?.[relation?.targetTableName];
  /** The level of a relation; its own "where" of defineRelations() is checked too. */
  const enter = (relation: Any, alias: string, through: string, around: Level[]): Level[] => {
    const { throughTable } = relation;
    const level: Level = { table: target(relation).table, alias };
    if (throughTable) level.through = { table: throughTable, alias: through };
    const inside = [level, ...around];
    // Drizzle calls its functions with the table that has the condition. They
    // are called here too, because Drizzle does not take a changed copy of them.
    const { table, alias: name = '' } = relation.isFilterReversed ? around[0] : level;
    const run = (given: Any): void => {
      if (Array.isArray(given)) given.forEach(run);
      if (!isPlainObject(given)) return;
      for (const [key, value] of Object.entries<Any>(given)) {
        if (key !== 'RAW') run(value);
        else {
          const isFunction = typeof value === 'function';
          check(isFunction ? value(aliasedTable(table, name), OPERATORS) : value, inside);
        }
      }
    };
    run(relation.where);
    return inside;
  };
  const filter = (given: Any, from: Any, seen: Level[], depth: number): Any => {
    if (Array.isArray(given)) return given.map((item) => filter(item, from, seen, depth));
    if (!isPlainObject(given)) return given;
    return mapObject(given, (value, key) => {
      if (key === 'RAW') return later(value, seen);
      const relation = from && !columnsOf(from.table)[key] && from.relations?.[key];
      if (!target(relation)) return filter(value, from, seen, depth);
      const inside = enter(relation, `f${depth}`, `ft${depth}`, seen);
      return filter(value, target(relation), inside, depth + 1);
    });
  };
  const next = { ...config };
  if (config.where) next.where = filter(config.where, entry, levels, 0);
  // With relations inside, Drizzle can put the tables and "where" in a subquery.
  const [{ through, ...own }, ...around] = levels;
  if (config.with && through)
    levels = [{ ...own, through: { ...through, unsure: true } }, ...around];
  if (typeof config.orderBy === 'function') {
    // With relations inside, Drizzle can sort in a subquery that has no extras.
    const fields = config.with ? [] : Object.keys(config.extras ?? {});
    next.orderBy = later(config.orderBy, levels, fields);
  }
  // `orderBy: { author: { name: 'asc' } }` joins relations, with their "where".
  const order = (given: Any, from: Any, seen: Level[], at: number): void => {
    if (!isPlainObject(given)) return;
    for (const [key, value] of Object.entries<Any>(given)) {
      const relation = from && !columnsOf(from.table)[key] && from.relations?.[key];
      if (!value || !target(relation)) continue;
      order(value, target(relation), enter(relation, `o${at}`, `ot${at}`, seen), at + 1);
    }
  };
  order(config.orderBy, entry, levels, 0);
  if (isPlainObject(config.extras)) {
    next.extras = mapObject(config.extras, (value) => later(value, levels));
  }
  if (isPlainObject(config.with)) {
    const depth = levels.length;
    next.with = mapObject(config.with, (value, key) => {
      const relation = entry.relations?.[key];
      if (!value || !target(relation)) return value;
      const inside = enter(relation, `d${depth}`, `tr${depth - 1}`, levels);
      return relationalTexts(value, target(relation), schema, inside, forOuter);
    });
  }
  return next;
}

/** The user's parts of one level of a 0.45 relational query over the table `own`. */
function relationalConfig(config: Any, own: Level): Any {
  if (config === null || typeof config !== 'object') return config;
  const untrusted = <T>(run: () => T): T => {
    const outer = { trusted, scope };
    trusted = false;
    scope = new Scope();
    try {
      const out = run();
      scope.closeRelational(own);
      const inner = scope;
      scope = outer.scope;
      scope.adopt(inner, new Set());
      scope.texts.push(...inner.texts);
      return out;
    } finally {
      ({ trusted, scope } = outer);
    }
  };
  const wrap = (value: Any, check: (value: Any) => Any): Any => {
    if (value === undefined) return value;
    return typeof value === 'function'
      ? (...args: Any[]) => untrusted(() => check(value(...args)))
      : untrusted(() => check(value));
  };
  const extras = (given: Any): Any =>
    Object.fromEntries(
      Object.entries<Any>(given).map(([key, value]) => [
        key,
        new SQL.Aliased(checkSql(value.sql), value.fieldAlias),
      ]),
    );
  return {
    ...config,
    where: wrap(config.where, checkAny),
    orderBy: wrap(config.orderBy, checkAny),
    limit: wrap(config.limit, checkAny),
    offset: wrap(config.offset, checkAny),
    extras: wrap(config.extras, extras),
  };
}

// ---------------------------------------------------------------------------
// Installation

const REQUIRED = [
  'sqlToQuery',
  'buildSelectQuery',
  'buildUpdateSet',
  'buildInsertQuery',
  'buildUpdateQuery',
  'buildDeleteQuery',
  'buildRefreshMaterializedViewQuery',
];

/**
 * `db.execute(query)` gives the rows of the driver, which Drizzle does not
 * decode: an encrypted column in them would reach the application as
 * ciphertext, so a query that returns one is refused there.
 */
function guardExecute(prototype: Any): void {
  const { execute } = prototype;
  prototype.execute = function (this: Any, query: Any, ...rest: Any[]) {
    const node = typeof query === 'string' ? undefined : query?.getSQL?.();
    if (node && statements.get(node)?.outputs.some(isSecret)) refuse(MESSAGES.execute);
    // Built above: a relational query would be built a second time.
    return execute.call(this, node ?? query, ...rest);
  };
}

const NOT_SUPPORTED =
  'This version of drizzle-orm is not supported: its PostgreSQL dialect changed. ' +
  'See the peerDependencies of drizzle-encryption-decryption for the supported versions.';

let tested = false;

/**
 * Tries the guard once on three small queries, which are built and not sent.
 * A later version of Drizzle can keep the names of the patched methods and use
 * them in another way. Then values would be sent unencrypted without any error.
 */
export function selfTest(dialect: Any = new PgDialect()): void {
  const { used } = shared;
  try {
    const json = customType<{ data: string }>({ dataType: () => 'json' });
    const table = pgTable('dfe_self_test', { value: json('value') });
    const info = {
      context: 'dfe_self_test.value',
      searchable: true,
      ring: () => ({ searchKeyIds: [''] }),
      seal: () => 'sealed',
      hashes: () => ['hash'],
    };
    Object.defineProperty(table.value, INFO, { value: info });
    const query = (where: SQL): Any =>
      new QueryBuilder(dialect).select().from(table).where(where).toSQL();
    const insert: Any = new PgInsertBuilder(table, undefined as Any, dialect).values({
      value: 'x',
    });
    let refused = false;
    try {
      query(like(table.value, 'x'));
    } catch (error) {
      // By its code: another copy of this package can have patched the dialect,
      // and its errors are of another class.
      refused = (error as Any)?.code === 'ERR_DFE_UNSUPPORTED';
    }
    const sent = JSON.stringify([query(eq(table.value, 'x')).params, insert.toSQL().params]);
    if (refused && sent === JSON.stringify([['hash'], [JSON.stringify('sealed')]])) return;
  } catch {
    // Also a sign that this version works differently.
  } finally {
    shared.used = used;
  }
  throw new EncryptionConfigError(NOT_SUPPORTED);
}

/** Patches the dialect class, and checks that it works. Safe to call more than once. */
export function install(prototype: Any = PgDialect.prototype): void {
  patch(prototype);
  if (tested || prototype !== PgDialect.prototype) return;
  selfTest();
  tested = true;
}

function patch(prototype: Any): void {
  if (prototype[INSTALLED]) return;
  const missing = REQUIRED.filter((name) => typeof prototype[name] !== 'function');
  const relational = ['buildRelationalQuery', 'buildRelationalQueryWithoutPK'];
  if (missing.length > 0 || !relational.some((name) => typeof prototype[name] === 'function')) {
    throw new EncryptionConfigError(NOT_SUPPORTED);
  }
  Object.defineProperty(prototype, INSTALLED, { value: true });
  if (prototype === PgDialect.prototype) {
    guardExecute(PgDatabase.prototype);
    guardResults();
  }

  /** Replaces a method. `run` gets the original, bound to the dialect in use. */
  const replace = (
    name: string,
    run: (original: (...args: Any[]) => Any, ...args: Any[]) => Any,
  ) => {
    const method = prototype[name];
    if (typeof method !== 'function') return;
    prototype[name] = function (this: Any, ...args: Any[]) {
      const outer = dialect;
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      dialect = this;
      try {
        return run((...rest) => method.apply(this, rest), ...args);
      } finally {
        dialect = outer;
      }
    };
  };

  // Every query of every driver is rendered here.
  for (const name of ['sqlToQuery', '_sqlToQuery']) {
    replace(name, (original, node, invokeSource) => {
      shared.used = true;
      // Index expressions of drizzle-kit: no values, nothing is run.
      if (invokeSource !== undefined) return original(node, invokeSource);
      if (isTableName(node)) return original(node);
      const outer = scope;
      scope = new Scope();
      try {
        const checked = known(node)?.node ?? checkSql(node);
        scope.close();
        const unsure = scope.references.find((reference) => reference.unsure);
        if (unsure?.table) refuse(MESSAGES.otherColumn(unsure.table.key, unsure.name));
        refuseFromText(scope);
        return original(checked);
      } finally {
        scope = outer;
      }
    });
  }

  replace('buildSelectQuery', (original, config) => {
    if (trusted) return statement(() => ({ node: original(config), outputs: ['opaque'] }));
    return statement(() => {
      const list = config.fieldsFlat ?? flatten(config.fields);
      const { fields, outputs, names } = selection(list, !config.joins?.length);
      if (config.distinct === true && outputs.some(isSecret)) {
        refuse('distinct compares encrypted values, so it would keep every row');
      }
      const table = source(config.table);
      const next = {
        ...config,
        fieldsFlat: fields,
        table,
        withList: withList(config),
        joins: joins(config),
        where: checkAny(config.where),
        having: checkAny(config.having),
        groupBy: keys(config.groupBy, groupKey),
        orderBy: keys(config.orderBy, checkChunk, true),
        limit: checkAny(config.limit),
        offset: checkAny(config.offset),
        lockingClause: lockingClause(config.lockingClause),
        distinct:
          config.distinct && config.distinct !== true
            ? { ...config.distinct, on: keys(config.distinct.on, groupKey) }
            : config.distinct,
        setOperators: config.setOperators.map(setOperator(outputs)),
      };
      checkKeys(config);
      return { node: original(next), outputs, names };
    });
  });

  let updating = false;
  replace('buildUpdateSet', (original, table, set) => {
    const node = statement(() => {
      // Also called for "on conflict do update".
      scope.upsert = !updating;
      const values = row(table, set, updating ? 'update' : 'upsert');
      return { node: original(withoutUpdateFunctions(table), values), outputs: [] };
    });
    (statements.get(node) as Statement).part = true;
    return node;
  });

  replace('buildInsertQuery', (original, config) =>
    statement(() => {
      const target = source(config.table);
      // The proposed row, for "on conflict".
      scope.addSource(plainName('excluded'), secretColumns(target));
      scope.upsert = true;
      let { values } = config;
      if (config.select) {
        const given = values.getSQL();
        const found = known(given, true);
        if (hasEncrypted(target))
          refuse(
            'insert ... select into a table with encrypted columns is not supported. Read the rows, then ' +
              'insert them',
          );
        if (found?.outputs.some(isSecret)) refuse(MESSAGES.subquery);
        const node = found?.node ?? checkSql(given);
        const from = values;
        values = is(from, SQL)
          ? node
          : { getSQL: () => node, getSelectedFields: () => from.getSelectedFields(), _: from._ };
      } else {
        values = values.map((entry: Any) => row(target, entry, 'insert', config.columnList));
      }
      const returning = config.returning && selection(config.returning, true);
      const next = {
        ...config,
        withList: withList(config),
        values,
        onConflict: conflict(target, config.onConflict),
        returning: returning?.fields,
      };
      checkKeys(config);
      return {
        node: original(next),
        outputs: returning?.outputs ?? [],
        names: returning?.names,
      };
    }),
  );

  replace('buildUpdateQuery', (original, config) =>
    statement(() => {
      source(config.table);
      const from = source(config.from);
      const joined = joins(config);
      const returning = config.returning && selection(config.returning, !config.from);
      const next = {
        ...config,
        withList: withList(config),
        from,
        joins: joined,
        where: checkAny(config.where),
        returning: returning?.fields,
      };
      checkKeys(config);
      updating = true;
      try {
        return {
          node: withSet(() => original(next)),
          outputs: returning?.outputs ?? [],
          names: returning?.names,
        };
      } finally {
        updating = false;
      }
    }),
  );

  replace('buildDeleteQuery', (original, config) =>
    statement(() => {
      source(config.table);
      const returning = config.returning && selection(config.returning, true);
      const next = {
        ...config,
        withList: withList(config),
        where: checkAny(config.where),
        returning: returning?.fields,
      };
      checkKeys(config);
      return {
        node: original(next),
        outputs: returning?.outputs ?? [],
        names: returning?.names,
      };
    }),
  );

  replace('buildRefreshMaterializedViewQuery', (original, config) =>
    statement(() => ({ node: original(config), outputs: [] })),
  );

  // 1.0: the select list is written as names; everything the application
  // passed is still an SQL object and is checked.
  replace('buildRelationalQuery', (original, config) => {
    checkRelations(config.schema);
    const { tableConfig, schema } = config;
    const levels = [{ table: tableConfig?.table, alias: 'd0' }];
    const forOuter: InnerText[] = [];
    const queryConfig = relationalTexts(config.queryConfig, tableConfig, schema, levels, forOuter);
    const result = original({ ...config, queryConfig });
    const node = statement(() => {
      scope.byDrizzle = true;
      const node = checkSql(result.sql);
      // These were checked by relationalTexts(), which knows the tables of each level.
      scope.references = scope.references.filter((reference) => !reference.fromText);
      return {
        node,
        outputs: returnsSecret(result.selection) ? ['opaque'] : [undefined],
      };
    });
    statements.get(node)!.scope.innerTexts.push(...forOuter);
    return { ...result, sql: node };
  });

  // 0.45: called once per level, for the outermost query and its relations.
  replace('buildRelationalQueryWithoutPK', (original, config) => {
    const outer = { trusted, scope };
    scope = new Scope();
    try {
      const { table, tableAlias } = config;
      // Drizzle writes every column in here with this alias, also one of
      // another table, so each must be the column of this table.
      const own = { table, alias: tableAlias };
      if (tableAlias) {
        const columns = new Set(columnNames(table));
        scope.addSource(plainName(tableAlias), secretColumns(table), false, columns);
      }
      const next = {
        ...config,
        queryConfig: relationalConfig(config.queryConfig, own),
        joinOn: checkAny(config.joinOn),
      };
      trusted = true;
      const result = original(next);
      // Subqueries in the relations inside can name a column of this level.
      // (The other references are those that join this level to the one around it.)
      scope.references = scope.references.filter(({ table: from, nested }) => !from || nested);
      scope.closeRelational(own);
      if (outer.trusted) {
        for (const reference of scope.references) outer.scope.use(reference);
        outer.scope.innerTexts.push(...scope.textsForOuter([], columnNames(table)));
      }
      const found = is(result.sql, SQL) && statements.get(result.sql);
      if (found) {
        found.outputs = returnsSecret(result.selection) ? ['opaque'] : [undefined];
        found.scope = scope;
      }
      return result;
    } finally {
      trusted = outer.trusted;
      scope = outer.scope;
    }
  });
}

/** buildUpdateSet runs inside buildUpdateQuery: its columns belong to this scope. */
function withSet(build: () => Any): Any {
  const node = build();
  for (const chunk of node.queryChunks) if (is(chunk, SQL) && statements.has(chunk)) known(chunk);
  return node;
}

/** Fields as Drizzle flattens them; only needed when a builder did not do it. */
function flatten(fields: Any, path: string[] = []): Any[] {
  return Object.entries<Any>(fields).flatMap(([name, field]) => {
    if (typeof name !== 'string') return [];
    const here = [...path, name];
    const isField =
      is(field, Column) || is(field, SQL) || is(field, SQL.Aliased) || is(field, Subquery);
    if (isField) return [{ path: here, field }];
    return flatten(is(field, Table) ? columnsOf(field) : field, here);
  });
}
