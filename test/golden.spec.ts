/**
 * Golden values: stored once, never changed. If a test here fails, existing
 * data of users can no longer be read or found: fix the code, not the file.
 */
import { createDecipheriv, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { createEncryption } from '../src/index';
import { GOLDEN_VALUES, storedValue } from './support/golden-values';

const golden: { column: string; type: string; stored: string }[] = JSON.parse(
  readFileSync(new URL('./fixtures/golden.json', import.meta.url), 'utf8'),
);
const KEYS: Record<string, Buffer> = { k1: Buffer.alloc(32, 1), k2: Buffer.alloc(32, 2) };
const SEARCH_KEY = Buffer.alloc(32, 9);
const enc: any = createEncryption({
  keys: Object.entries(KEYS).map(([id, key]) => ({ id, key })),
  searchKey: SEARCH_KEY,
});

// Values are read here without a query, which is otherwise a sign of a wrong setup.
beforeAll(() => {
  new pg.PgDialect().sqlToQuery(sql`select 1`);
});

describe('golden values', () => {
  it('cover every type, with and without a hash, and two keys', () => {
    expect(new Set(golden.map((g) => g.type))).toEqual(new Set(Object.keys(GOLDEN_VALUES)));
    expect(golden.some((g) => g.stored.includes('...k2.'))).toBe(true);
    expect(golden.some((g) => /^dfe1\.[0-9a-f-]{36}\.[0-9a-f]{8}\.k1\./.test(g.stored))).toBe(true);
  });
  for (const { column, type, stored } of golden) {
    it(`reads ${column} ${stored.slice(0, 12)}`, () => {
      const searchable = !stored.startsWith('dfe1...');
      const table: any = pg.pgTable('golden', { c: enc[type](column, { searchable }) });
      expect(table.c.mapFromDriverValue(stored)).toEqual(GOLDEN_VALUES[type]);
      if (!searchable) return;
      const again = storedValue(table, GOLDEN_VALUES[type]);
      expect(again.split('.').slice(0, 4)).toEqual(stored.split('.').slice(0, 4));
    });
  }
});

describe('the format as docs/ARCHITECTURE.md describes it', () => {
  const doc = readFileSync(new URL('../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
  const code = /```js\n([\s\S]*?function decryptStored[\s\S]*?)```/.exec(doc)?.[1] ?? '';
  const decryptStored = new Function(
    'createDecipheriv',
    `${code.replace(/^import .*$/m, '')}; return decryptStored;`,
  )(createDecipheriv);

  it('can be read with the code in the document, without the package', () => {
    for (const { column, type, stored } of golden) {
      const [, , , keyId] = stored.split('.');
      const [letter, text] = decryptStored(stored, KEYS[keyId], `golden.${column}`);
      if (type === 'text') expect([letter, text]).toEqual(['s', GOLDEN_VALUES.text]);
      if (type === 'number') expect([letter, Number(text)]).toEqual(['n', GOLDEN_VALUES.number]);
      if (type === 'json') expect([letter, JSON.parse(text)]).toEqual(['j', GOLDEN_VALUES.json]);
      expect('snbidjB').toContain(letter);
    }
  });
  it('has the hash it says', () => {
    const { column, stored } = golden.find(
      (g) => g.type === 'text' && !/^dfe1\.\./.test(g.stored),
    )!;
    const hmac = (data: string) => createHmac('sha256', SEARCH_KEY).update(data).digest('hex');
    const [, hash, searchKeyId] = stored.split('.');
    const plaintext = `s${GOLDEN_VALUES.text}`;
    expect(hash.replaceAll('-', '')).toBe(
      hmac(`dfe1\0golden.${column}\0${plaintext}`).slice(0, 32),
    );
    expect(searchKeyId).toBe(hmac('dfe1 search key id').slice(0, 8));
  });
});
