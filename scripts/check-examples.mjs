/**
 * Example gate: every file in examples/ runs, and every ts sample in README.md
 * and docs/ type-checks against the built package, with Drizzle 0.45. A broken
 * example fails the release. Run "npm run build" first.
 *
 * A sample that does not import this package is a fragment: it gets the names
 * that the text around it talks about (PRELUDE). js samples are tested
 * elsewhere (test/golden.spec.ts).
 * Examples import the package by its own name: Node.js resolves that to this
 * repository through "exports", so they run against dist/ as a user's code does.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const env = { ...process.env };
delete env.FIELD_KEY;

let failed = 0;
const run = (label, command, args, extraEnv = {}) => {
  try {
    const out = execFileSync(command, args, {
      cwd: root,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    console.log(`✔ ${label}${out.trim() ? `\n    ${out.trim().split('\n').join('\n    ')}` : ''}`);
  } catch (error) {
    failed++;
    console.error(`✘ ${label}\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
  }
};

// 1. TypeScript sources: the example and the documentation samples.
const work = join(root, '.examples-check');
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const docs = [
  'README.md',
  ...readdirSync(join(root, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`),
];
// What fragments use without defining it: the schema of the quick start.
const PRELUDE = `
import { createEncryption, encryptionStatus, excluded, reencrypt, searchIndex } from 'drizzle-encryption-decryption';
import { count, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, serial, text, unionAll } from 'drizzle-orm/pg-core';
const enc = createEncryption({ keys: () => [], searchKey: () => '' });
const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name'),
  email: enc.text('email', { searchable: true }).notNull(),
  ssn: enc.text('ssn'),
});
const db = drizzle('');
declare const email: string;
`;
// The KMS client is not a dependency; the samples use only this much of it.
writeFileSync(
  join(work, 'aws.d.ts'),
  `declare module '@aws-sdk/client-kms' {
  export class DecryptCommand { constructor(input: { CiphertextBlob: Uint8Array }); }
  export class KMSClient {
    constructor(config: object);
    send(command: DecryptCommand): Promise<{ Plaintext?: Uint8Array }>;
  }
}
`,
);
let samples = 0;
for (const file of docs) {
  const text = readFileSync(join(root, file), 'utf8');
  const blocks = [...text.matchAll(/```ts\n([\s\S]*?)```/g)];
  blocks.forEach(([, code], index) => {
    const complete = /from 'drizzle-encryption-decryption'/.test(code);
    samples++;
    // Each sample is a module of its own; top-level await is allowed.
    writeFileSync(
      join(work, `${file.replace(/[/.]/g, '_')}_${index}.mts`),
      `${complete ? '' : PRELUDE}${code}\nexport {};\n`,
    );
  });
}
writeFileSync(
  join(work, 'typescript-example.mts'),
  readFileSync(join(root, 'examples/typescript.ts'), 'utf8'),
);
writeFileSync(
  join(work, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      rootDir: work,
      module: 'node16',
      moduleResolution: 'node16',
      target: 'es2022',
      strict: true,
      noEmit: false,
      outDir: 'out',
      skipLibCheck: true,
      types: ['node'],
      typeRoots: [join(root, 'node_modules/@types')],
    },
    include: ['*.mts', '*.d.ts'],
  }),
);
run(`type-check ${samples} documentation samples and examples/typescript.ts`, 'npx', [
  'tsc',
  '-p',
  work,
]);

// 2. Run every example.
for (const file of readdirSync(join(root, 'examples')).sort()) {
  const target = file.endsWith('.ts')
    ? join(work, 'out', 'typescript-example.mjs')
    : `examples/${file}`;
  run(`examples/${file}`, 'node', [target]);
}
rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
