# Decisions

Each decision answers three questions: what problem does it solve, what was traded away, and what breaks if it
changes.

## ADR-001: The stack

Date: 28 Dec 2026. Status: accepted.

### Decision

| Part            | Choice                                                                    | Version                |
| --------------- | ------------------------------------------------------------------------- | ---------------------- |
| Layout          | npm workspaces: `apps/api`, `apps/web`, `packages/domain`                 | npm 10                 |
| Language        | TypeScript, `strict` on                                                   | 6.0.3, pinned `~6.0.3` |
| API             | NestJS                                                                    | 12.7                   |
| Database access | `pg`, plain SQL, no ORM or query builder                                  | 8.23                   |
| Migrations      | Numbered plain `.sql` files and a small runner, run as the database owner | no package             |
| Database        | PostgreSQL on Neon Free, in Frankfurt                                     | 18                     |
| Rules           | `packages/domain`, pure functions with no runtime dependencies            | n/a                    |
| Web             | Vue 3 with `<script setup>`, Vite, Vue Router, Pinia                      | Vue 3.5, Vite 8.4      |
| Tests           | Vitest for all three packages                                             | 5.1                    |
| Component tests | `@vue/test-utils` with `happy-dom`                                        | 2.6, 21.0              |
| Lint            | ESLint with `typescript-eslint` (typed rules) and `eslint-plugin-vue`     | 10.17, 8.78, 10.14     |
| Format          | Prettier                                                                  | 3.10                   |
| Vue type check  | `vue-tsc`                                                                 | 3.4                    |
| Hosting         | API on Render Free in Frankfurt; web as static files on Vercel            | n/a                    |
| Node            | 22 on Windows, 24 on Linux and Render                                     | engines `>=22.13`      |

### Why, part by part

**NestJS.**

- Solves: a typed API with modules and dependency injection, close to how Angular is built, with interactive
  API docs generated from the same code.
- Traded away: more boilerplate than a minimal framework.
- Breaks if it changes: only `apps/api`. The rules and the database don't know NestJS exists.

**`pg` and plain SQL.**

- Solves: the row locks, the lock order, `ON CONFLICT DO NOTHING` and the transaction boundary are the point of
  this project. They have to be visible in the code, where a reader can check them.
- Traded away: no types generated from the schema. Each query has a hand-written row type, checked by tests
  against a real database.
- Breaks if it changes: an ORM would hide the locks and the transaction, which is the thing being proven.

**A small migration runner instead of a package.**

- Solves: migrations create roles, triggers and grants, and must run as the owner. Plain numbered files show
  exactly what runs.
- Traded away: no down migrations. A mistake is fixed by a new migration, the same rule the ledger follows.
- Breaks if it changes: only `apps/api/migrations`.

**Pure rules in `packages/domain`.**

- Solves: posting rules, money parsing, hold maths and the reconciliation matcher can be tested on any machine
  with no database.
- Traded away: some rules exist twice, in TypeScript and as database constraints. That's deliberate: the code
  gives a clear error, and the database is the safety net if the code is wrong.
- Breaks if it changes: those tests would need Postgres to run.

**Vue 3, as static files.**

- Solves: I want depth in Vue to go with Angular and React. A static site loads at once, even while the free API
  is asleep, so the first visit can show a recorded run.
- Traded away: build speed, since Vue isn't my deepest framework, and no server rendering, which this app
  doesn't need.
- Breaks if it changes: only `apps/web`. The API contract doesn't care.

**Vitest for everything.**

- Solves: one runner and one way to count tests on every system, so "the same number passed" means something.
- Traded away: NestJS's own guides assume Jest, so its testing examples need small changes.
- Breaks if it changes: the `counts` job, which reads Vitest's JSON report.

**TypeScript 6.0, not 7.**

- Solves: `typescript-eslint` 8.78 supports TypeScript below 6.1 only. On 7.1, typed linting stops, and the lint
  gate could never pass.
- Traded away: TypeScript 7's faster compiler, which a project this size won't miss.
- Breaks if it changes: lint. It moves to 7 when `typescript-eslint` supports it.

**No extra compiler for decorators.** Vitest 5.1 compiles Nest's decorators, including their type metadata,
from `apps/api/tsconfig.json` alone. The injection test proves it: it passes with `emitDecoratorMetadata` on,
and fails with it off. One less native binary to install.

**Two test settings that protect the counts.**

- Tests run from `src` only. After a build, `dist` holds compiled copies, and counting them made one test
  report as two.
- Vitest's disk cache (`fsModuleCache`) is off in every project. With it on, a `tsconfig` change wasn't
  noticed, so a broken setting still passed. Setting it once in the root config isn't enough: each project
  keeps its own.

**ESLint with typed rules, Prettier and `vue-tsc`.**

- Solves: typed rules catch mistakes that compile fine, such as a Promise that's never awaited. Prettier ends
  formatting debates, and `vue-tsc` type-checks templates, which `tsc` can't read.
- Traded away: linting is slower, because it runs the type checker.
- Breaks if it changes: the gates in CI.

**Node 22 on Windows, 24 on Linux and Render.**

- Solves: one of my machines runs Node 22, and the Windows job matches it, so a pass there means a pass on that
  machine. Linux and the host run the current LTS. The code is tested on both majors.
- Traded away: Node 22's support ends in April 2027. Moving up is a one-line change in CI.
- Breaks if it changes: Vitest 5.1 needs Node 22.12 or newer and ESLint 10 needs 22.13, so `engines` says
  `>=22.13`.

**Postgres 18.** Neon's default for new projects. CI runs `postgres:18.7`. Neon applies minor updates itself, so
the database test pins the major version and prints the full one.

**Neon, Render and Vercel.**

- Solves: all three are free with no card. The API and the database are both in Frankfurt, so each query stays
  short. Vercel serves the static site from its global network.
- Traded away: the API and the database sleep when idle. The first visit is designed around that.
- Breaks if it changes: the free-tier budget.

**`ignore-scripts=true` in `.npmrc`.** Install scripts in dependencies don't run. None of the current packages
need one, and it closes a common way for a compromised package to run code on install.

### Known issues

`npm audit` on 28 Dec 2026: 5 moderate findings, all through `@vue/test-utils` 2.6.0, which runs only in tests.
`npm audit fix --force` would downgrade it, so it isn't used. Revisit when a fixed version is released.

## ADR-002: Captured money goes to a wallet named when the hold is placed

Date: 28 Dec 2026. Status: accepted.

**Decision.** A hold names two wallets: the payer, whose money is reserved, and the receiver. Capturing it posts a
transfer from the payer to the receiver, for up to the held amount, and releases the rest.

Example: Ada books a hotel. NGN 5,000 of hers is held for the hotel's wallet. At checkout the hotel captures NGN 3,000.
NGN 3,000 moves to the hotel, and the other NGN 2,000 is Ada's to spend again.

- **Solves:** every entry needs a second side, and the design didn't say who receives captured money. Naming the
  receiver up front also means Ada knows who can take the money before it's reserved.
- **Traded away:** a capture can't pay out to a bank. A payout does that, as its own movement.
- **Breaks if it changes:** only deposits and payouts touch the bank, so only they are reconciled against the bank
  statement. A capture to the bank would add a third kind of bank movement to reconciliation. The `holds` table also
  gets a receiver column in step 3.

## ADR-003: The largest single movement is NGN 1 billion

Date: 28 Dec 2026. Status: accepted.

**Decision.** Every amount is from 1 kobo to 100,000,000,000 kobo (NGN 1 billion). Anything larger is refused with
`AMOUNT_TOO_LARGE`, before any balance is touched.

- **Solves:** a Postgres `bigint` stops at about 9.2 quintillion kobo. With this cap, a full demo book of 500 entries
  moves at most NGN 500 billion, far below that ceiling, so no balance can overflow.
- **Traded away:** one more rule to explain.
- **Breaks if it changes:** a cap near the ceiling would let a balance overflow, and the visitor would see a raw
  database error instead of a clear refusal.

## ADR-004: The database owns the balances, the clocks and the cap

Date: 30 Dec 2026. Status: accepted.

**Decision.** Four rules from the step 3 schema, on top of the design's:

1. **The database makes each balance row, at zero,** when an account is made. The app can't insert one.
2. **`held_minor` can't go below zero,** checked on its own as well as in `posted - held >= 0`.
3. **The database sets `created_xid`, `created_at`, a book's `expires_at` and each line's `balance_after_minor`.** The
   app has no right to write any of them.
4. **The NGN 1 billion cap from ADR-003 is a `CHECK`** on lines and holds, and the triggers check it before they move a
   balance.

- **Solves:**
  1. Stopping the app from updating a balance isn't enough if it can insert one that already says NGN 1 million.
  2. Posted -5,000 and held -5,000 pass `posted - held >= 0`. Two wrong numbers can cancel out.
  3. If the app could choose `created_xid`, it could reopen an old entry. If it could choose `expires_at`, it could keep
     a demo book alive for ever.
  4. ADR-003 holds even if the app forgets it. Checking the amount first means an over-cap payout is refused for its
     amount, not reported as an overdraft.
- **Traded away:** each rule lives in two places, `packages/domain` and the schema. A test runs the same 400 movements
  through both and fails if they ever disagree, including on the reason for a refusal.
- **Breaks if it changes:** drop any of the four and a bug in the API could write a balance the lines don't explain.
  Each one has a test that fails when it's removed.

The statement and reconciliation tables wait for step 6, when they're first used.

## ADR-005: A capture names its hold, and a reversal mirrors its original

Date: 30 Dec 2026. Status: accepted.

**Decision.** Migration `0002` adds three rules the database checks at commit, and one index:

1. **A capture entry names its hold** (`journal_entries.hold_id`), and no other kind of entry names one. A hold is captured
   once.
2. **A captured hold has exactly one entry with two lines:** the payer debited and the receiver credited, each for the
   captured amount. An entry naming a hold that isn't captured is refused (`LG009`).
3. **A reversal's lines are the original's lines with the sides swapped,** compared as a list of account, side, amount and
   count (`LG010`).
4. **One cash at bank per book,** as a unique partial index.

- **Solves:** before this, the app could mark a hold captured without moving any money, or "reverse" a NGN 10 transfer with
  7 kobo. The books still balanced, but they told a false story, and history can't be edited afterwards.
- **Traded away:** three more checks at commit, and one more column on entries.
- **Breaks if it changes:** the checks fire on entries, lines and holds. Drop the one on lines, and the app could run the
  checks early with `SET CONSTRAINTS ALL IMMEDIATE`, then add lines after them. Each check on holds and lines has a test
  that fails without it. The two on entries back them up, and removing one alone changes nothing, because an entry with
  no lines is already refused.

The cleanup function is replaced in the same migration: entries now point at holds, so entries are deleted first.

## ADR-006: Reconciling against a pretend bank statement

Date: 31 Dec 2026. Status: accepted.

**Decision.** A demo book can make pretend bank statements with mistakes planted in them, and reconcile against them.
The matcher in `packages/domain` pairs our movements with the bank's lines by reference only. Migration `0003` stores
statements, their lines, runs and the items of each run.

- **History comes from a third wallet, Corner Shop,** with 12 deposits and payouts backdated over the last 10 working
  days. "Missing" and "late" need movements that are days old, and a new book is minutes old. Ada and Bola don't change,
  so the races still start from exactly NGN 20,000.
- **Money the bank shows going the other way is a wrong amount,** not a seventh kind of break. Amounts are compared
  signed, so +1,000 and -1,000 differ by 2,000.
- **A movement is an entry's net effect on cash at bank, whatever its kind.** A "transfer" written straight into the
  database that touched the bank still shows up. This replaces ADR-002's "only deposits and payouts are reconciled".
- **Every item has a difference, ours minus the bank's, and they add up to our total minus the bank's.** Every kobo of
  the gap is explained, or there's a bug. The matcher throws if they don't, and its tests check it on 1,200 statements.
- **An entry with no reference never matches,** however recent. Matching by amount and date was turned down: two
  customers paying NGN 5,000 on one day would be paired at random.
- **One more table than the design: `statements`.** Each one needs its closing date, seed and the list of what was
  planted, which the matcher never reads.
- **Lines carry their place on the statement, `line_no`.** The planted list is written with the statement, before the
  lines have ids, so it names them by number. The matcher also breaks ties between copies by it.
- **`in` and `out`, not debit and credit.** A bank prints a deposit as a credit, but on our cash account it's a debit.
- **One bank reference per entry in a book,** as a unique index. Two entries sharing one couldn't be told apart.
- **A run has its own key to its book,** not only one through its statement. Its first insert locks the book's row,
  so the expired-book cleanup skips the book instead of deadlocking with a run that's still being saved. A posting
  already does this through its idempotency key, and a statement through its own key.
- **A finished run can't be edited, and neither can a statement.** `ledger_app` can only add and read, and a line or an
  item can join only in the transaction that made its statement or run (`LG011`), as a posting line joins its entry.
- **The database checks each item's shape,** for example that a matched item has both sides and no difference.
- **Not checked by the database: that the differences add up.** The matcher and its tests do that. A third copy of the
  same rule in SQL was turned down.

- **Solves:** the ledger can balance perfectly and still be wrong about the outside world. This is the only part that
  checks it against someone else's record.
- **Traded away:** four tables and a cleanup that deletes from four more. Public holidays and fixing breaks from the
  screen are out of scope.
- **Breaks if it changes:** dates are `YYYY-MM-DD` strings everywhere, read with `::text` and taken in Lagos time. `pg`
  turns a `date` into a JavaScript `Date` at local midnight, and 23:30 UTC on the 4th is already the 5th in Lagos.

The cleanup function is replaced again: the four new tables are deleted first. Its test now reads every table with a
`book_id` column from the catalog, so a table added later can't be forgotten.
