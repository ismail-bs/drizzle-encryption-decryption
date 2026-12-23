// Runtime and bundler test: installs the packed tarball into fresh projects and
// loads it through every tool users run it with. Each tool has its own way to
// mix ES modules and CommonJS, and removes code it thinks is unused: here that
// could be the guard itself. So each tool is run, not assumed.
//
//   node scripts/runtimes.mjs                       # packs this build first
//   node scripts/runtimes.mjs --from-registry 1.0.0 # a published version
//   node scripts/runtimes.mjs --only bun,webpack    # some targets
//   node scripts/runtimes.mjs --drizzle 1.0.0-rc.6  # another Drizzle version
//   node scripts/runtimes.mjs --all                 # also the early-warning targets
//
// Needs no database: the check runs queries through Drizzle's pg-proxy driver
// with a function that answers from memory; the target "pglite" uses a real
// PostgreSQL in the process. Install scripts are disabled in the projects, so
// Bun and Deno run from their platform packages. Used by: ci.yml, canary.yml,
// release.yml, prepublish-gates.sh.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};
// The real name of the folder: on Windows runners the temporary folder has a
// short name (RUNNER~1). Vite then sees one file under two names and bundles
// the package twice.
const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'dfe-runtimes-'));

// Resolves with the output; rejects, with the start and end of it, on failure.
function run(cmd, args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5 * 60 * 1000,
      // On Windows npm and npx are .cmd files, which only a shell can start.
      shell: process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx'),
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', DENO_NO_UPDATE_CHECK: '1', ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve(output);
      const lines = output.split('\n').map((line) => line.slice(0, 300));
      const shown = lines.length > 60 ? [...lines.slice(0, 20), '…', ...lines.slice(-40)] : lines;
      reject(new Error(`${cmd} ${args.join(' ')}\n${shown.join('\n')}`));
    });
  });
}

let spec;
if (option('--from-registry')) {
  spec = `drizzle-encryption-decryption@${option('--from-registry')}`;
} else {
  // npm packs a folder without its build too, and every target then fails
  // with "Cannot find module", which looks like a bug of the package.
  for (const file of ['index.js', 'index.mjs', 'index.d.ts']) {
    if (!existsSync(join(root, 'dist', file))) {
      console.error(`dist/${file} is missing: run "npm run build" first.`);
      process.exit(1);
    }
  }
  const packed = await run(
    'npm',
    ['pack', '--silent', '--ignore-scripts', '--pack-destination', work],
    root,
  );
  spec = join(work, packed.trim().split('\n').pop());
}

const drizzle = option('--drizzle') ?? '0.45';

// What every target loads: a table, a write, a read, a search and a refused
// query. If the guard were missing, the search would send the plain value.
const body = `
const enc = createEncryption({ keys: [{ id: 'k1', key: generateKey() }], searchKey: generateKey() });
const users = pgTable('users', { id: integer('id'), email: enc.text('email', { searchable: true }) }, (t) => [
  uniqueIndex('i').on(searchIndex(t.email)),
]);
async function check() {
  const failed = [];
  const sent = [];
  let rows = [];
  const db = drizzle(async (sql, params) => { sent.push({ sql, params }); return { rows }; });
  await db.insert(users).values({ id: 1, email: 'ada@example.com' });
  const stored = JSON.parse(sent[0].params.find((p) => String(p).includes('dfe1.')));
  rows = [[1, stored]];
  const found = await db.select().from(users).where(eq(users.email, 'ada@example.com'));
  if (found[0].email !== 'ada@example.com') failed.push('round trip');
  if (!sent[1].sql.includes('split_part') || sent[1].params[0] !== stored.split('.')[1]) failed.push('search: ' + sent[1].sql);
  if (JSON.stringify(sent).includes('ada@')) failed.push('PLAINTEXT SENT');
  try {
    await db.select().from(users).where(like(users.email, 'ada%'));
    failed.push('like was not refused');
  } catch (error) {
    if (!((error.cause ?? error) instanceof UnsupportedQueryError)) failed.push('like: ' + error.message);
  }
  if (sent.length !== 2) failed.push('a refused query was sent');
  if (failed.length) throw new Error('RUNTIME CHECK FAILED: ' + failed.join('; '));
  console.log('RUNTIME CHECK OK');
  return 'ok';
}
`;
const names4 = {
  'drizzle-encryption-decryption':
    'createEncryption, generateKey, searchIndex, UnsupportedQueryError',
  'drizzle-orm': 'eq, like',
  'drizzle-orm/pg-core': 'integer, pgTable, uniqueIndex',
  'drizzle-orm/pg-proxy': 'drizzle',
};
const imports = Object.entries(names4);
const app = {
  'esm.mjs': `${imports.map(([from, names]) => `import { ${names} } from '${from}';`).join('\n')}\n${body}export { check };\n`,
  'cjs.cjs': `${imports.map(([from, names]) => `const { ${names} } = require('${from}');`).join('\n')}\n${body}module.exports = { check };\n`,
  'main.mjs': `import { check } from './esm.mjs';\nexport default await check();\n`,
  // For CommonJS output, which has no top-level await.
  'entry.mjs': `import { check } from './esm.mjs';\ncheck().catch((error) => { console.error(error); process.exit(1); });\n`,
  'cjs-main.cjs': `require('./cjs.cjs').check().catch((error) => { console.error(error); process.exit(1); });\n`,
};

const bundle = (config) =>
  `module.exports = { mode: 'production', target: 'node', entry: './entry.mjs', output: { path: __dirname + '/out', filename: 'out.cjs' }${config} };\n`;

const nextApp = {
  'app/layout.tsx':
    'export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n',
  'app/page.tsx':
    "// @ts-ignore plain JavaScript\nimport ok from '../main.mjs';\nexport default function Page() { return <p>{ok}</p>; }\n",
  'app/api/check/route.ts':
    "// @ts-ignore plain JavaScript\nimport ok from '../../../main.mjs';\nexport async function GET() { return new Response(ok); }\n",
};
const nextDeps = (major, react) => [
  `next@${major}`,
  `react@${react}`,
  `react-dom@${react}`,
  'typescript@5',
  `@types/react@${react}`,
  '@types/node@22',
];

// The binary of a tool that ships one package per platform.
function platformBinary(dir, scope, prefix, file) {
  const base = join(dir, 'node_modules', scope);
  for (const name of existsSync(base) ? readdirSync(base) : []) {
    const path = join(base, name, file);
    if (name.startsWith(prefix) && existsSync(path)) return path;
  }
  throw new Error(`no ${scope}/${prefix}* binary was installed for this platform`);
}
const bun = (dir) => platformBinary(dir, '@oven', 'bun-', 'bin/bun');
const deno = (dir) => platformBinary(dir, '@deno', '', 'deno');
const expectOk = (output) => {
  if (!output.includes('RUNTIME CHECK OK')) throw new Error(`the check did not run\n${output}`);
};

const targets = {
  node: { run: async (dir) => expectOk(await run('node', ['main.mjs'], dir)) },
  'node-require': { run: async (dir) => expectOk(await run('node', ['cjs-main.cjs'], dir)) },
  pglite: {
    deps: ['@electric-sql/pglite@0.3'],
    files: {
      'db.mjs': `import { createEncryption, encryptionStatus, generateKey, searchIndex } from 'drizzle-encryption-decryption';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { integer, pgTable } from 'drizzle-orm/pg-core';
// The CommonJS build in the same process, loaded and used first: with Drizzle
// 1.0 both builds share one copy of Drizzle.
createRequire(import.meta.url)('drizzle-encryption-decryption').createEncryption({ keys: [{ id: 'k0', key: generateKey() }] });
const enc = createEncryption({ keys: [{ id: 'k1', key: generateKey() }], searchKey: generateKey() });
const users = pgTable('users', { id: integer('id').primaryKey(), email: enc.text('email', { searchable: true }) });
const client = new PGlite();
await client.exec('create table users(id int primary key, email json)');
const db = drizzle({ client });
await db.insert(users).values([{ id: 1, email: 'ada@example.com' }, { id: 2, email: 'bob@example.com' }]);
const [row] = await db.select().from(users).where(eq(users.email, 'bob@example.com'));
const raw = JSON.stringify((await client.query('select * from users')).rows);
const status = await encryptionStatus(db, users);
if (row.id !== 2 || raw.includes('@') || status.email.keys.k1 !== 2 || !searchIndex(users.email)) throw new Error('failed: ' + raw);
console.log('RUNTIME CHECK OK');
`,
    },
    run: async (dir) => expectOk(await run('node', ['db.mjs'], dir)),
  },
  tsx: {
    deps: ['tsx@4'],
    run: async (dir) => expectOk(await run('npx', ['tsx', 'main.mjs'], dir)),
  },
  bun: { deps: ['bun@1'], run: async (dir) => expectOk(await run(bun(dir), ['main.mjs'], dir)) },
  'bun-build': {
    deps: ['bun@1'],
    run: async (dir) => {
      const args = ['build', 'entry.mjs', '--target=node', '--minify'];
      await run(bun(dir), [...args, '--outfile=out/out.mjs'], dir);
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  deno: {
    // Another version for the day on which a new one is broken on npm.
    deps: [`deno@${process.env.DENO_VERSION ?? 2}`],
    run: async (dir) =>
      expectOk(await run(deno(dir), ['run', '-A', '--node-modules-dir=manual', 'main.mjs'], dir)),
  },
  webpack: {
    deps: ['webpack@5', 'webpack-cli@6'],
    files: { 'webpack.config.cjs': bundle(', optimization: { minimize: false }') },
    run: async (dir) => {
      await run('npx', ['webpack'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  // Early warning only: webpack 5.114 replaced Terser with a minifier of its
  // own that gives two variables one name in some code. 5.113 works.
  'webpack-minified': {
    early: true,
    deps: ['webpack@5', 'webpack-cli@6'],
    files: { 'webpack.config.cjs': bundle('') },
    run: async (dir) => {
      await run('npx', ['webpack'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  rspack: {
    deps: ['@rspack/core@2', '@rspack/cli@2'],
    files: { 'rspack.config.cjs': bundle('') },
    run: async (dir) => {
      await run('npx', ['rspack', 'build'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  rollup: {
    deps: ['rollup@4', '@rollup/plugin-node-resolve@16', '@rollup/plugin-commonjs@28'],
    files: {
      'rollup.config.mjs': `import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
export default { input: 'main.mjs', output: { file: 'out/out.mjs', format: 'es' }, plugins: [resolve(), commonjs()] };
`,
    },
    run: async (dir) => {
      await run('npx', ['rollup', '-c'], dir);
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  'vite-ssr': {
    deps: ['vite@7'],
    files: {
      'vite.config.mjs':
        "export default { build: { ssr: 'main.mjs', outDir: 'out' }, ssr: { noExternal: true } };\n",
    },
    run: async (dir) => {
      await run('npx', ['vite', 'build'], dir);
      expectOk(await run('node', ['out/main.mjs'], dir));
    },
  },
  esbuild: {
    deps: ['esbuild@0'],
    run: async (dir) => {
      const args = ['entry.mjs', '--bundle', '--platform=node', '--minify', '--tree-shaking=true'];
      await run('npx', ['esbuild', ...args, '--format=cjs', '--outfile=out/out.cjs'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
      await run('npx', ['esbuild', ...args, '--format=esm', '--outfile=out/out.mjs'], dir);
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  jest: {
    deps: ['jest@30'],
    files: {
      'esm.test.mjs':
        "import { check } from './esm.mjs';\ntest('loads', async () => expect(await check()).toBe('ok'));\n",
      // Jest cannot require() ES modules, which is all that Drizzle 1.0 has.
      ...(drizzle.startsWith('0.') && {
        'cjs.test.cjs':
          "test('loads', async () => expect(await require('./cjs.cjs').check()).toBe('ok'));\n",
      }),
    },
    run: async (dir) =>
      await run('npx', ['jest', '--testMatch', '**/*.test.?js'], dir, {
        NODE_OPTIONS: '--experimental-vm-modules',
      }),
  },
  vitest: {
    deps: ['vitest@4'],
    files: {
      'app.test.mjs':
        "import { expect, test } from 'vitest';\nimport ok from './main.mjs';\ntest('loads', () => expect(ok).toBe('ok'));\n",
      'inline.config.mjs':
        "export default { test: { server: { deps: { inline: ['drizzle-encryption-decryption', /drizzle-orm/] } } } };\n",
    },
    run: async (dir) => {
      await run('npx', ['vitest', 'run'], dir);
      await run('npx', ['vitest', 'run', '-c', 'inline.config.mjs'], dir);
    },
  },
  // Next.js 14 has Turbopack only in `next dev`; its build uses webpack.
  next14: {
    deps: nextDeps(14, 18),
    files: nextApp,
    run: async (dir) => run('npx', ['next', 'build'], dir),
  },
  next15: {
    deps: nextDeps(15, 19),
    files: nextApp,
    run: async (dir) => {
      await run('npx', ['next', 'build', '--turbopack'], dir);
      await run('npx', ['next', 'build'], dir);
    },
  },
  next16: {
    deps: nextDeps(16, 19),
    files: nextApp,
    run: async (dir) => {
      await run('npx', ['next', 'build'], dir);
      await run('npx', ['next', 'build', '--webpack'], dir);
    },
  },
};

const all = process.argv.includes('--all');
const names =
  option('--only')?.split(',') ??
  Object.keys(targets).filter((name) => all || !targets[name].early);
for (const name of names) {
  if (!targets[name]) {
    throw new Error(`Unknown target "${name}": ${Object.keys(targets).join(', ')}`);
  }
}

async function test(name) {
  const target = targets[name];
  const dir = join(work, name);
  const files = { 'package.json': '{ "private": true }\n', ...app, ...target.files };
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), code);
  }
  // --legacy-peer-deps: npm's resolver crashes on Vitest's optional peers
  // ("Cannot read properties of null (reading 'edgesOut')").
  const install = ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund'];
  await run('npm', [...install, `drizzle-orm@${drizzle}`, spec, ...(target.deps ?? [])], dir);
  await target.run(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

// A few at a time: each target is an install and a build of its own.
const failures = [];
const queue = [...names];
async function worker() {
  for (let name = queue.shift(); name; name = queue.shift()) {
    const started = Date.now();
    try {
      await test(name);
      console.log(`✔ ${name} (${Math.round((Date.now() - started) / 1000)} s)`);
    } catch (error) {
      failures.push(name);
      console.error(`✘ ${name}\n${error.message}`);
    }
  }
}
await Promise.all(Array.from({ length: Math.min(3, availableParallelism()) }, worker));
rmSync(work, { recursive: true, force: true, maxRetries: 5 });
console.log(
  failures.length
    ? `failed: ${failures.join(', ')}`
    : `all ${names.length} runtimes and bundlers load the package (Drizzle ${drizzle}, node ${process.version})`,
);
process.exit(failures.length ? 1 : 0);
