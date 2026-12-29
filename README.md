# Double-entry ledger with bank reconciliation

A service that records money the way a bank does. Every movement is written as at least two lines that cancel
out, history is never edited, and the books are checked against a bank statement.

**Status: in progress, step 2 of 10.** The repository, the tool chain and CI are in place, and the ledger's rules
exist as tested pure functions. Nothing talks to a database yet. This README says what exists today, and grows
with each step.

## What it will show

1. Fifty transfers hit one wallet at once, and the balance never drifts by a kobo.
2. Every entry sums to zero, and history can only be reversed, never edited.
3. A bank statement arrives with planted errors, and reconciliation catches and names each one.

## Stack

Parts marked planned arrive with their step.

| Part     | Choice                                                                                   |
| -------- | ---------------------------------------------------------------------------------------- |
| API      | NestJS on Node, TypeScript                                                               |
| Database | PostgreSQL 18, plain SQL through `pg`, no ORM. Hosted on Neon: planned (step 7)          |
| Rules    | `packages/domain`, pure functions with no database                                       |
| Web      | Vue 3 and Vite. Vue Router and Pinia: planned (step 9). Static hosting: planned (step 7) |
| Tests    | Vitest everywhere                                                                        |
| CI       | GitHub Actions on Linux and Windows                                                      |

Why each choice was made, and what it costs, is in [docs/DECISIONS.md](docs/DECISIONS.md).

## The rules

`packages/domain` holds every rule as a pure function. Amounts are whole kobo as `bigint`, and travel in JSON as
strings. Each movement posts through one check: two or more lines, one currency, debits equal credits, and no wallet
below zero. A refusal comes back as a code, such as `INSUFFICIENT_FUNDS`, never as an exception.

## Layout

```
apps/api          NestJS API (today: GET /health)
apps/web          Vue app (today: one component)
packages/domain   The ledger's rules as pure functions
scripts           The checks CI runs
docs              Decisions and the build log
```

## Running it

Needs Node 22.13 or newer.

```bash
npm ci
npm run format:check
npm run lint
npm run typecheck
npm run build
npm test
```

`npm test` needs no database. `npm run test:db` needs `DATABASE_URL` pointing at a Postgres 18 server (see
`.env.example`). Without one it fails rather than skipping, so a missing database can't hide.

## What CI checks on every push

| Job       | Checks                                                                                               |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `linux`   | Format, lint, type check, build, `npm test`, and `npm run test:db` against Postgres 18.7, on Node 24 |
| `windows` | Format, lint, type check, build and `npm test`, on Node 22.22.3                                      |
| `counts`  | Both systems passed the same number of tests, and no suite skipped anything                          |
| `history` | Every commit's author, every commit message and every tracked file, across the whole history         |

## Licence

MIT. See [LICENSE](LICENSE).

## Build log

What I built at each step, and why, is in [docs/BUILD_LOG.md](docs/BUILD_LOG.md).
