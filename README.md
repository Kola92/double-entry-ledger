# Double-entry ledger with bank reconciliation

A service that records money the way a bank does. Every movement is written as at least two lines that cancel
out, history is never edited, and the books are checked against a bank statement.

**Status: in progress, step 6 of 10.** The ledger's rules exist as tested pure functions, the database enforces them too,
and deposits, transfers, payouts, holds, captures, releases and reversals post with row locks and safe retries. A demo
book can make a pretend bank statement with mistakes planted in it, and reconcile against it. There are no HTTP routes
yet. This README says what exists today, and grows with each step.

## What it will show

1. Fifty transfers hit one wallet at once, and the balance never drifts by a kobo.
2. Every entry sums to zero, and history can only be reversed, never edited.
3. A bank statement arrives with planted errors, and reconciliation catches and names each one.

## Stack

Parts marked planned arrive with their step.

| Part     | Choice                                                                                                               |
| -------- | -------------------------------------------------------------------------------------------------------------------- |
| API      | NestJS on Node, TypeScript. Hosting on Render: planned (step 7)                                                      |
| Database | PostgreSQL 18, plain SQL through `pg`, no ORM. Hosted on Neon (Frankfurt). Schema checked there, installed in step 7 |
| Rules    | `packages/domain`, pure functions with no database                                                                   |
| Web      | Vue 3 and Vite. Vue Router and Pinia: planned (step 9). Static hosting: planned (step 7)                             |
| Tests    | Vitest everywhere                                                                                                    |
| CI       | GitHub Actions on Linux and Windows                                                                                  |

Why each choice was made, and what it costs, is in [docs/DECISIONS.md](docs/DECISIONS.md).

## The rules

`packages/domain` holds every rule as a pure function. Amounts are whole kobo as `bigint`, and travel in JSON as
strings. Each movement posts through one check: two or more lines, one currency, debits equal credits, and no wallet
below zero. A refusal comes back as a code, such as `INSUFFICIENT_FUNDS`, never as an exception.

## The database

The schema is three plain SQL migrations in `apps/api/migrations`. The app connects as `ledger_app`, which can read
everything and add rows, and nothing more:

- A balance moves only through triggers. The app can't insert or update one.
- Entries and lines are never updated or deleted. A mistake is fixed by a reversal, once per entry.
- At commit, every entry has two or more lines, and its debits equal its credits.
- A line can only join an entry made in the same transaction.
- Every foreign key includes the book, so nothing can reach into another visitor's demo ledger.
- At commit, a captured hold has exactly one entry, moving the captured amount from the payer to the receiver.
- At commit, a reversal's lines are its original's lines with the sides swapped, line for line.

**The one exception:** whole demo books are deleted 24 hours after they're made, by a single function that only
accepts expired books. History inside a live book can't be changed.

## Posting money

Every operation is one transaction, through the same steps in the same order: claim the idempotency key, check the book is
live, lock the balance rows sorted by account id, expire overdue holds, then the operation's own part, save the response,
commit. A capture or release locks the hold only after the balances. A reversal checks for an earlier reversal only after
them.

- **Fifty transfers at once** from a wallet that can afford twenty: exactly twenty post.
- **Fifty captures of one hold** with fifty keys: one posts, the rest are told the hold isn't active.
- **Fifty reversals of one entry:** one posts, the rest are told it's already reversed.
- **The same request twice,** with the same key, posts once and returns the same receipt.
- **A hold that expires mid-capture** is refused honestly. No lock can stop a clock.
- **A raw database error** is reported as `INTERNAL` and logged, never dressed up as a refusal.

The balance read takes no lock. Available money is posted minus the holds that are active and not yet expired, so a hold
that ran out frees its money at once, even before anything writes to that wallet.

## Reconciling against the bank

Think of ticking off your bank app against your own notebook. What's left over is the interesting part: something you
wrote that the bank never saw, or something the bank did that you never wrote.

A demo book made with history has a third wallet, Corner Shop, with deposits and payouts over the last 10 working days.
A pretend statement for it can have any of six mistakes planted, each on a different movement. The matcher, a pure
function, is never shown what was planted. It pairs our movements with the bank's lines by reference only, and names
each one:

| Item                  | Meaning                                                                     |
| --------------------- | --------------------------------------------------------------------------- |
| `MATCHED`             | Same amount, settled on time                                                |
| `IN_TRANSIT`          | Not at the bank yet, but at most 1 working day old                          |
| `MISSING_FROM_BANK`   | Not at the bank, and older than that                                        |
| `MISSING_FROM_LEDGER` | At the bank with a reference we never wrote, such as a bank charge          |
| `DUPLICATE_AT_BANK`   | The bank has a second copy                                                  |
| `WRONG_AMOUNT`        | The bank has a different signed amount, money in where we said out included |
| `LATE`                | Right amount, settled more than 1 working day later                         |

Every item carries ours minus the bank's, and those differences add up to the whole gap between the two totals. So every
kobo of the gap is explained. A movement is any entry's net effect on cash at bank, whatever its kind, and its date is
the Lagos date it took effect.

Out of scope: public holidays, and fixing a break from the screen.

## Layout

```
apps/api          NestJS API (today: GET /health), migrations and the migration runner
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

To apply the migrations, connect as the role that will own the schema, never as `ledger_app` and never as a superuser:

```bash
npm run build
DATABASE_URL=postgres://owner@host/db npm run migrate -w @ledger/api
```

It applies each new file once, in order, and refuses to run if a file it already applied has changed.

`npm test` needs no database. `npm run test:db` needs `DATABASE_URL` pointing at a Postgres 18 server (see
`.env.example`). Without one it fails rather than skipping, so a missing database can't hide.

## What CI checks on every push

| Job       | Checks                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linux`   | Format, lint, type check, build, `npm test`, and `npm run test:db` against Postgres 18.7, on Node 24. Migrations run as an owner role, not the superuser |
| `windows` | Format, lint, type check, build and `npm test`, on Node 22.22.3                                                                                          |
| `counts`  | Both systems passed the same number of tests, and no suite skipped anything                                                                              |
| `history` | Every commit's author, every commit message and every tracked file, across the whole history                                                             |

## Licence

MIT. See [LICENSE](LICENSE).

## Build log

What I built at each step, and why, is in [docs/BUILD_LOG.md](docs/BUILD_LOG.md).
