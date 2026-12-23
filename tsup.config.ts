// Real ESM and CommonJS builds, not one that re-exports the other: drizzle-orm
// 0.45 loads separate copies for `import` and `require`, and the guard must be
// installed in the copy the application uses.
import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['cjs', 'esm'],
    dts: true,
    clean: true,
    target: 'node20',
    outExtension: ({ format }) => ({ js: format === 'esm' ? '.mjs' : '.js' }),
  },
  { entry: ['src/cli.ts'], format: ['cjs'], target: 'node20' },
]);
