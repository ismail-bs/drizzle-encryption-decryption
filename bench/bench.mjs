/**
 * Encrypted columns compared with the same table without encryption.
 *
 *   npm run bench                         on PGlite (PostgreSQL in the process)
 *   DFE_PG_URL=postgres://... npm run bench     on a server (a throwaway database)
 *
 * Tables of 3 text columns (email, phone, note) and an id. Reads and writes in
 * bulk give the cost per row; single queries give the latency an application
 * sees. Run it on an idle computer, at least twice. Needs "npm run build".
 */
import { createEncryption, generateKey, searchIndex } from 'drizzle-encryption-decryption';
import { eq } from 'drizzle-orm';
import { integer, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';

const ROWS = 5000;
const BATCH = 500;
const SINGLE = 1000;
const WARM_UP = 300;
const ROUNDS = 7;

const enc = createEncryption({
  keys: [{ id: 'k1', key: generateKey() }],
  searchKey: generateKey(),
});
const plain = pgTable(
  'bench_plain',
  {
    id: integer('id').primaryKey(),
    email: text('email'),
    phone: text('phone'),
    note: text('note'),
  },
  (t) => [uniqueIndex('bench_plain_i').on(t.email)],
);
const encrypted = pgTable(
  'bench_encrypted',
  {
    id: integer('id').primaryKey(),
    email: enc.text('email', { searchable: true }),
    phone: enc.text('phone'),
    note: enc.text('note'),
  },
  (t) => [uniqueIndex('bench_encrypted_i').on(searchIndex(t.email))],
);
const tables = { plain, encrypted };
const DDL = `
  drop table if exists bench_plain, bench_encrypted;
  create table bench_plain (id int primary key, email text, phone text, note text);
  create unique index bench_plain_i on bench_plain (email);
  create table bench_encrypted (id int primary key, email json, phone json, note json);
  create unique index bench_encrypted_i on bench_encrypted (((split_part(email #>> '{}', '.', 2))::uuid));`;

async function open() {
  if (process.env.DFE_PG_URL) {
    const { default: pg } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const client = new pg.Client({ connectionString: process.env.DFE_PG_URL });
    await client.connect();
    return { db: drizzle({ client }), run: (q) => client.query(q), close: () => client.end() };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const client = new PGlite();
  return { db: drizzle({ client }), run: (q) => client.exec(q), close: () => client.close() };
}

const { db, run, close } = await open();
await run(DDL);
const rows = Array.from({ length: ROWS }, (_, id) => ({
  id,
  email: `user${id}@example.com`,
  phone: `+44 20 0000 ${String(id).padStart(4, '0')}`,
  note: `note ${id} `.repeat(12),
}));

const median = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
async function time(work) {
  const start = performance.now();
  await work();
  return performance.now() - start;
}
/**
 * Latency of one query at a time: median and 95th percentile in ms, for every
 * table. The tables take turns, so that warm-up and noise hit both alike; the
 * first queries are not counted.
 */
async function latency(work) {
  const all = Object.fromEntries(Object.keys(tables).map((name) => [name, []]));
  for (let i = -WARM_UP; i < SINGLE; i++) {
    for (const [name, table] of Object.entries(tables)) {
      const took = await time(() => work(table, ((i + WARM_UP) * 7919) % ROWS));
      if (i >= 0) all[name].push(took);
    }
  }
  return Object.fromEntries(
    Object.entries(all).map(([name, list]) => {
      list.sort((a, b) => a - b);
      return [name, { p50: list[SINGLE / 2], p95: list[Math.floor(SINGLE * 0.95)] }];
    }),
  );
}
/** Bytes in use, after everything that can be freed is freed. */
async function heapUsed() {
  for (let i = 0; i < 5; i++) {
    globalThis.gc();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return process.memoryUsage().heapUsed;
}

/** In a function of its own: in the loop below, the rows of the last table would still be held. */
async function heapPerRow(table) {
  const before = await heapUsed();
  const held = await db.select().from(table);
  return Math.round(((await heapUsed()) - before) / held.length);
}

const samples = { plain: { insert: [], read: [] }, encrypted: { insert: [], read: [] } };
// Both variants in every round, the order swapped, so that warm-up and noise
// hit both alike. The first round is not counted.
for (let round = 0; round <= ROUNDS; round++) {
  for (const name of round % 2 ? ['plain', 'encrypted'] : ['encrypted', 'plain']) {
    const table = tables[name];
    await run(`truncate bench_${name}`);
    const insert = await time(async () => {
      for (let i = 0; i < ROWS; i += BATCH) {
        await db.insert(table).values(rows.slice(i, i + BATCH));
      }
    });
    const read = await time(() => db.select().from(table));
    if (round > 0) {
      samples[name].insert.push(insert);
      samples[name].read.push(read);
    }
  }
}
await run('analyze');
const find = await latency((table, i) =>
  db
    .select()
    .from(table)
    .where(eq(table.email, `user${i}@example.com`)),
);
const update = await latency((table, i) =>
  db
    .update(table)
    .set({ phone: `+44 ${i}` })
    .where(eq(table.id, i)),
);
const result = {};
for (const [name, table] of Object.entries(tables)) {
  const memory = globalThis.gc ? await heapPerRow(table) : 'run with --expose-gc';
  const size = await run(`select pg_total_relation_size('bench_${name}') as size`);
  result[name] = {
    'insert rows/s': Math.round((ROWS / median(samples[name].insert)) * 1000),
    'read rows/s': Math.round((ROWS / median(samples[name].read)) * 1000),
    'find by email p50 ms': +find[name].p50.toFixed(3),
    'find by email p95 ms': +find[name].p95.toFixed(3),
    'update by id p50 ms': +update[name].p50.toFixed(3),
    'update by id p95 ms': +update[name].p95.toFixed(3),
    'heap bytes/row read': memory,
    'table + indexes, bytes/row': Math.round(
      Number((Array.isArray(size) ? size[0] : size).rows[0].size) / ROWS,
    ),
  };
}
// Turned, so that it fits in a terminal: one line per measurement.
console.table(
  Object.fromEntries(
    Object.keys(result.plain).map((key) => [
      key,
      { plain: result.plain[key], encrypted: result.encrypted[key] },
    ]),
  ),
);
await run('drop table bench_plain, bench_encrypted');
await close();
