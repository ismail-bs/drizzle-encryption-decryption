# Contributing

Thanks for helping. Security problems: please report them privately, see
[SECURITY.md](SECURITY.md).

## Setup

```bash
yarn install
npm test
```

No database server is needed: the tests run PostgreSQL inside the process
(PGlite).

| Task                                          | Command                                                                      |
| --------------------------------------------- | ---------------------------------------------------------------------------- |
| Lint, format, types                           | `npm run lint`, `npm run format`, `npm run typecheck`                        |
| Tests on Drizzle 0.45                         | `npm test`                                                                   |
| Tests on Drizzle 1.0                          | `DFE_DRIZZLE=1 npm test`                                                     |
| With another driver and a real server         | `DFE_DRIVER=pg DFE_PG_URL=postgres://… npm test`                             |
| Every Node.js, Drizzle, PostgreSQL and driver | `npm run test:matrix` (needs Docker, and nvm with Node.js 20, 22, 24 and 26) |
| Types of the build, on both Drizzle versions  | `npm run build && npm run test:types`                                        |
| Examples and code samples of the docs         | `npm run build && npm run test:examples`                                     |
| Bun, Deno, Next.js, bundlers                  | `npm run build && node scripts/runtimes.mjs`                                 |
| Benchmark                                     | `npm run build && npm run bench`                                             |
| API reference                                 | `npm run docs` (writes `docs/api/`)                                          |
| Every release gate                            | `npm run gates`                                                              |

The drivers are `pglite`, `pg`, `postgres-js`, `pg-proxy`, `neon-http`,
`neon-serverless` and, for Drizzle 1.0, `drizzle-postgres`. The two Neon drivers
use a local stand-in for the service (`test/support/neon-proxy.ts`), or the
service itself if the address ends in `.neon.tech`. The tests create and drop schemas of their own; still, never
use a database that holds real data.

## The one rule

A query on an encrypted column gives the right result or an error. So:

- The guard (`src/guard.ts`) is an allow-list. Allow a new query shape only when
  you can show that it is right on both Drizzle versions.
- Every new shape needs a test in the twin harness (`test/support/twin.ts`):
  `same()` runs the query on an encrypted and an ordinary table and compares the
  results, `refused()` expects an error with nothing sent, `fails()` accepts an
  error from PostgreSQL too.
- A wrong refusal is a bug. A wrong result is a security problem.

`test/random.spec.ts` compares random operations, `test/shapes.spec.ts` random
query shapes with confusing names. After a change to the guard, run both for
longer, with another seed: `DFE_SEED=7 DFE_OPS=20000 npx vitest run random` and
`DFE_SEED=7 DFE_SHAPES=50000 npx vitest run shapes`, on both Drizzle versions.

## Changes that need extra care

- **Stored format** (`src/crypto.ts`): never change how existing values are
  read. A new format gets a new prefix (`dfe2`), golden values in the tests and
  a decision in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Golden values are
  never changed to make a test pass.
- **New Drizzle versions:** the guard uses parts of Drizzle that are not public
  API. The list is at the top of `src/guard.ts`. The `canary` workflow runs the
  tests on the newest versions twice a week.
- **Dependencies:** the package has none at run time, and stays so.

## Comments and docs

Explain why, not what. Every module starts with a header: responsibility, what
it depends on, what uses it. Security code says which attack it prevents. Every
export has TSDoc with `@param`, `@returns`, `@throws` with the code, `@example`
and `@since`. TODO only with a reason and an issue link. No secrets and no
real-looking personal data anywhere.

## Commits and pull requests

Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`), each passing
build, lint and tests. Add a changeset for changes that users notice
(`npx changeset`).

CI tests a pull request on the oldest and newest Node.js and PostgreSQL. Pushes
to `main`, a weekly run and a manual run test every combination.
