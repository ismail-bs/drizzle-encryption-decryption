/**
 * Runs the tests over Node.js x Drizzle x PostgreSQL x driver.
 *
 *   node scripts/test-matrix.mjs                 everything, three runs at a time
 *   node scripts/test-matrix.mjs --only pg       combinations whose name has "pg"
 *                                                (several: --only "pg-proxy,0.45.2")
 *   node scripts/test-matrix.mjs --list          print the combinations
 *
 * Needs Docker (one PostgreSQL container per version, data in memory, removed
 * at the end) and the Node.js versions below in nvm. The full product would
 * be mostly repetition, so: every driver on every PostgreSQL with one Node.js
 * version, every Node.js version with every Drizzle version, and every older
 * Drizzle version of the supported range.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const POSTGRES = { 15: '15-alpine', 16: '16', 17: '17-alpine', 18: '18', 19: '19-alpine' };
const NODES = ['20', '22', '24', '26'];
// From 0.45.2: earlier versions have an SQL injection advisory (GHSA-gpj5-g38j-94v9).
const OLDER = ['0.45.2', '0.45.3'];
const DRIVERS = ['pg', 'postgres-js', 'pg-proxy'];
const PARALLEL = 3;
// A run takes about 20 seconds, or 2 minutes with Neon's WebSocket driver, and more on a
// busy computer. An endless loop in the code must not block the matrix.
const LIMIT_MS = 15 * 60_000;
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : '';
const root = join(import.meta.dirname, '..');

/** @type {{ node: string, drizzle: string, driver: string, pg?: string }[]} */
const all = [];
for (const node of NODES) {
  for (const drizzle of ['0', '1']) all.push({ node, drizzle, driver: 'pglite' });
  if (node !== '24')
    for (const drizzle of ['0', '1']) all.push({ node, drizzle, driver: 'pg', pg: '18' });
}
for (const drizzle of OLDER) {
  all.push(
    { node: '24', drizzle, driver: 'pglite' },
    { node: '24', drizzle, driver: 'pg', pg: '18' },
  );
}
for (const pg of Object.keys(POSTGRES)) {
  for (const driver of DRIVERS) {
    for (const drizzle of ['0', '1']) all.push({ node: '24', drizzle, driver, pg });
  }
  all.push({ node: '24', drizzle: '1', driver: 'drizzle-postgres', pg });
}
// Neon's driver through a local stand-in for its service, see test/support/neon-proxy.ts.
for (const driver of ['neon-http', 'neon-serverless']) {
  for (const drizzle of ['0', '1']) all.push({ node: '24', drizzle, driver, pg: '17' });
}
const label = ({ node, drizzle, driver, pg }) =>
  `node ${node} | drizzle ${{ 0: '0.45', 1: '1.0' }[drizzle] ?? drizzle} | ${driver}${pg ? ` | postgres ${pg}` : ''}`;
const runs = all.filter((run) => only.split(',').some((part) => label(run).includes(part)));
if (args.includes('--list')) {
  for (const run of runs) console.log(label(run));
  process.exit(0);
}

const nvm = join(process.env.NVM_DIR ?? join(homedir(), '.nvm'), 'versions/node');
const compare = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const nodeBinary = (major) => {
  const found = readdirSync(nvm)
    .filter((name) => name.startsWith(`v${major}.`))
    .sort(compare)
    .pop();
  if (!found) throw new Error(`Node.js ${major} is not installed: nvm install ${major}`);
  return join(nvm, found, 'bin/node');
};

/** Unpacks an older drizzle-orm next to the installed one. */
function installOlder(version) {
  const target = join(root, 'node_modules', `drizzle-orm-${version}`);
  if (existsSync(join(target, 'package.json'))) return;
  const out = execFileSync('npm', ['pack', `drizzle-orm@${version}`, '--silent'], {
    cwd: tmpdir(),
  });
  const file = join(tmpdir(), out.toString().trim().split('\n').pop());
  mkdirSync(target, { recursive: true });
  execFileSync('tar', ['-xzf', file, '-C', target, '--strip-components=1']);
  rmSync(file);
}

const port = (version) => 25500 + Number(version);
const container = (version) => `dfe-matrix-${process.pid}-${version}`;
const versions = [...new Set(runs.map((run) => run.pg).filter(Boolean))];
const docker = (...rest) => execFileSync('docker', rest, { stdio: ['ignore', 'pipe', 'pipe'] });
const started = [];

async function startPostgres(version) {
  const data = Number(version) >= 18 ? '/var/lib/postgresql' : '/var/lib/postgresql/data';
  const options = ['--tmpfs', data, '-e', 'POSTGRES_PASSWORD=test'];
  const publish = ['-p', `127.0.0.1:${port(version)}:5432`];
  docker(
    'run',
    '-d',
    '--rm',
    '--name',
    container(version),
    ...options,
    ...publish,
    `postgres:${POSTGRES[version]}`,
  );
  started.push(container(version));
  for (let i = 0; i < 60; i++) {
    try {
      // Over TCP: the server of the setup phase listens on the socket only.
      docker('exec', container(version), 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`PostgreSQL ${version} did not start`);
}

/** The specs that use a database driver; pglite runs everything. */
const DATABASE_SPECS = [
  'ordinary',
  'refused',
  'names',
  'reserved',
  'maintenance',
  'existing-data',
  'random',
  'shapes',
  'levels',
  'net',
].map((n) => `test/${n}.spec.ts`);

/** Process groups of the runs: a test runner has worker processes of its own. */
const running = new Set();
const stop = (pid) => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // It has ended already.
  }
};
const cleanUp = () => {
  for (const pid of running) stop(pid);
  for (const name of started.splice(0)) docker('stop', '-t', '1', name);
};
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanUp();
    process.exit(130);
  });
}

function test(run) {
  const env = { ...process.env, DFE_DRIZZLE: run.drizzle, DFE_DRIVER: run.driver, NO_COLOR: '1' };
  if (run.pg) env.DFE_PG_URL = `postgres://postgres:test@127.0.0.1:${port(run.pg)}/postgres`;
  const specs = run.driver === 'pglite' ? [] : DATABASE_SPECS;
  const vitest = join(root, 'node_modules/vitest/vitest.mjs');
  return new Promise((resolve) => {
    const child = spawn(nodeBinary(run.node), [vitest, 'run', ...specs], {
      cwd: root,
      env,
      detached: true, // a process group of its own, see stop()
    });
    running.add(child.pid);
    let output = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      stop(child.pid);
    }, LIMIT_MS);
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child.pid);
      const result = /Tests +(.*)/.exec(output)?.[1] ?? 'no result';
      const summary = late ? `stopped after ${LIMIT_MS / 60_000} minutes` : result;
      const ok = code === 0 && !/failed|skipped/.test(summary);
      console.log(`${ok ? 'pass' : 'FAIL'}  ${label(run)}: ${summary}`);
      if (!ok)
        console.log(
          output
            .split('\n')
            .filter((l) => /FAIL|Error/.test(l))
            .slice(0, 12)
            .join('\n'),
        );
      resolve(ok);
    });
  });
}

let failed = 0;
try {
  for (const run of runs) if (OLDER.includes(run.drizzle)) installOlder(run.drizzle);
  for (const version of versions) await startPostgres(version);
  const queue = [...runs];
  const worker = async () => {
    for (let run = queue.shift(); run; run = queue.shift()) if (!(await test(run))) failed += 1;
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
} finally {
  cleanUp();
}
console.log(`${runs.length - failed} of ${runs.length} combinations pass`);
process.exitCode = failed > 0 ? 1 : 0;
