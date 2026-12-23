/**
 * The same random operations on an encrypted and an ordinary table, compared
 * after every step. DFE_SEED and DFE_OPS repeat or extend a run.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { excluded } from '../src/index';
import { TRANSACTIONS, openSide, orm, pg, type Side } from './support/twin';
import { sentText } from './support/connect';

const { and, count, countDistinct, eq, inArray, isNotNull, isNull, lt, ne, not, notInArray, or } =
  orm;
const seed = Number(process.env.DFE_SEED ?? Math.floor(Math.random() * 1e6));
const OPERATIONS = Number(process.env.DFE_OPS ?? 1500);
let state = seed;
// mulberry32. A plain "state * factor % 2^31" goes above 2^53, where JavaScript
// rounds, and falls into a loop of the same few operations.
const random = (): number => {
  state = (state + 0x6d2b79f5) | 0;
  let x = Math.imul(state ^ (state >>> 15), 1 | state);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];

const VALUES = [
  ...['', 'aa', 'AA', 'ää', 'aa ', '..', "o'x", '🙂', '%%', 'null', 'x'.repeat(3000)],
  ...[
    'dfe1...k1.AAAA',
    '{"a":1}',
    '"q"',
    '\\',
    'dfe1.00000000-0000-0000-0000-000000000000.00000000.k1.AA',
  ],
];
type Where = (t: any) => any;

/** A condition that can be built for either table. */
function condition(depth = 0): Where {
  if (depth < 3 && random() < 0.4) {
    const [a, b] = [condition(depth + 1), condition(depth + 1)];
    return pick<Where>([(t) => and(a(t), b(t)), (t) => or(a(t), b(t)), (t) => not(a(t))]);
  }
  const [x, y] = [pick(VALUES), pick(VALUES)];
  const id = Math.floor(random() * 40);
  const column = pick(['email', 'phone']);
  return pick<Where>([
    (t) => eq(t[column], x),
    (t) => ne(t[column], x),
    (t) => inArray(t[column], [x, y]),
    (t) => notInArray(t[column], [x, y]),
    (t) => isNull(t[column]),
    (t) => isNotNull(t[column]),
    (t) => lt(t.id, id),
    (t) => eq(t.role, String(id % 5)),
    (t) => inArray(t[column], []),
  ]);
}

let E: Side;
let P: Side;
beforeAll(async () => {
  [E, P] = await Promise.all([openSide(true), openSide(false)]);
});
afterAll(async () => {
  for (const side of [E, P]) {
    await side?.raw(`drop schema ${side.schema} cascade; select 1`);
    await side?.close();
  }
});

type Operation = (db: any, t: any) => Promise<any[]>;
function operation(): [string, Operation] {
  const id = Math.floor(random() * 40);
  const [v, w] = [pick([...VALUES, null]), pick([...VALUES, null])];
  const email = random() < 0.5 ? null : `${v}${id}`;
  const role = String(id % 5);
  const where = condition();
  const back = (t: any) => ({ id: t.id, e: t.email, p: t.phone });
  const rows = (d: any, t: any) => d.select(back(t)).from(t);
  return pick<[string, Operation]>([
    [
      'upsert by id',
      (d, { users: t }) =>
        d
          .insert(t)
          .values({ id, role, phone: v })
          .onConflictDoUpdate({ target: t.id, set: { phone: w } })
          .returning(back(t)),
    ],
    [
      'upsert by email',
      (d, { users: t }) =>
        d
          .insert(t)
          .values([
            { id: id + 100, email: `m${id}`, phone: v },
            { id: id + 200, email: `n${id}`, phone: w },
          ])
          .onConflictDoUpdate({ target: t.email, set: { phone: excluded(t.phone) } })
          .returning({ e: t.email, p: t.phone }),
    ],
    [
      'insert or nothing',
      (d, { users: t }) =>
        d.insert(t).values({ id, email, phone: v }).onConflictDoNothing().returning(back(t)),
    ],
    [
      'update',
      (d, { users: t }) =>
        d
          .update(t)
          .set({ phone: v })
          .where(and(where(t), lt(t.id, 30)))
          .returning(back(t)),
    ],
    [
      'delete',
      (d, { users: t }) =>
        d
          .delete(t)
          .where(and(where(t), eq(t.id, id)))
          .returning(back(t)),
    ],
    ['select', (d, { users: t }) => rows(d, t).where(where(t))],
    ['select', (d, { users: t }) => rows(d, t).where(where(t))],
    [
      'self join',
      (d, { users: t }) => {
        const u: any = pg.alias(t, 'u');
        return d
          .select({ a: t.id, b: u.id })
          .from(t)
          .innerJoin(u, eq(t.phone, u.phone))
          .where(lt(t.id, 12));
      },
    ],
    [
      'in subquery',
      (d, { users: t }) =>
        rows(d, t).where(inArray(t.phone, d.select({ p: t.phone }).from(t).where(where(t)))),
    ],
    [
      'subquery field',
      (d, { users: t }) => {
        const s = d.select(back(t)).from(t).where(where(t)).as('s');
        return d
          .select()
          .from(s)
          .where(ne(s.p, v ?? 'aa'));
      },
    ],
    [
      'group',
      (d, { users: t }) =>
        d
          .select({ n: count(), u: countDistinct(t.email) })
          .from(t)
          .where(where(t))
          .groupBy(t.phone),
    ],
    [
      'rollback',
      async (d, { users: t }) => {
        if (TRANSACTIONS) {
          await d
            .transaction(async (tx: any) => {
              await tx.update(t).set({ phone: v }).where(where(t));
              tx.rollback();
            })
            .catch(() => {});
        }
        return rows(d, t);
      },
    ],
  ]);
}

it(`${OPERATIONS} random operations give the same results (seed ${seed})`, async () => {
  const sorted = (list: any[]) => list.map((row) => JSON.stringify(row)).sort();
  const outcome = async (side: Side, run: Operation) => {
    try {
      return sorted(await run(side.db, side.t));
    } catch (error: any) {
      // Both sides must fail for the same reason: the unique email.
      const text = `${error.message}${error.cause?.message ?? ''}`;
      if (/unique|second time/.test(text)) return 'conflict';
      throw error;
    }
  };
  const counts: Record<string, number> = {};
  for (let step = 0; step < OPERATIONS; step++) {
    const [name, run] = operation();
    const [got, wanted] = [await outcome(E, run), await outcome(P, run)];
    expect(got, `step ${step}: ${name}, seed ${seed}`).toEqual(wanted);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  expect(Object.keys(counts).length).toBeGreaterThan(9);
  const all = await E.raw(`select email #>> '{}' as e, phone #>> '{}' as p from ${E.schema}.users`);
  for (const { e, p } of all) {
    if (e !== null) expect(e).toMatch(/^dfe1\.[0-9a-f-]{36}\.[0-9a-f]{8}\.k1\./);
    if (p !== null) expect(p).toMatch(/^dfe1\.[0-9a-f-]{36}\.[0-9a-f]{8}\.k1\./);
  }
  expect(sentText(E.sent)).not.toContain("o'x");
}, 300_000);
