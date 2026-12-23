import { defineConfig } from 'vitest/config';

// DFE_DRIZZLE=1 runs the same tests on Drizzle 1.0 (installed as drizzle-orm-v1).
// DFE_DRIVER and DFE_PG_URL choose the database; see test/support/connect.ts.
// Any other value is an older version unpacked by scripts/test-matrix.mjs.
const version = process.env.DFE_DRIZZLE ?? '0';
// One of the two runs of scripts/coverage.sh, which measures them together.
const part = process.env.DFE_COVERAGE_PART;
const name = { 0: 'drizzle-orm', 1: 'drizzle-orm-v1' }[version] ?? `drizzle-orm-${version}`;

export default defineConfig({
  resolve: {
    alias: version === '0' ? [] : [{ find: /^drizzle-orm(\/.*)?$/, replacement: `${name}$1` }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.spec.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: part ? [] : ['text', 'json', 'lcov'],
      reportsDirectory: `coverage/${part ? `part-${part}` : 'all'}`,
      // Release gate (docs/RELEASING.md): at least 90% everywhere.
      thresholds: part ? {} : { lines: 90, statements: 90, functions: 90, branches: 90 },
    },
  },
});
