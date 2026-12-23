import { drizzle } from 'drizzle-orm/pglite';

/** What the values in fixtures/golden.json decrypt to. Never changed. */
export const GOLDEN_VALUES: Record<string, unknown> = {
  text: 'Zoë 👋 "quoted"',
  number: -12.5,
  boolean: true,
  bigint: 12345678901234567890n,
  date: new Date('2026-01-02T03:04:05.678Z'),
  bytes: Buffer.from([0, 1, 254, 255]),
  json: { a: [1, 'two', null], b: { c: true } },
};

/** What an insert sends for the column `c` of a table. */
export const storedValue = (table: any, value: unknown): string =>
  JSON.parse((drizzle as any).mock().insert(table).values({ c: value }).toSQL().params[0]);
