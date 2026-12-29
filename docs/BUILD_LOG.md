# Build log

One entry per step: what I built, why, and one question an interview panel could ask about it.

## Step 1: the repository, the tools and CI

**What I built.** An npm workspace with three packages: a NestJS API that answers `GET /health`, a Vue app
with one component, and an empty rules package. Format, lint, type check, build and two test suites, run on
Linux and Windows on every push.

**Why first.** Every later step relies on CI to say "this is safe to merge". It has to work before there's any
money code to protect.

**The part worth explaining: why a green check can still be wrong.** I check every commit in the history, not
just the newest push. A worked example:

| Push | Contains                    | Check only the new commits | Check the whole history |
| ---- | --------------------------- | -------------------------- | ----------------------- |
| 2    | A commit that breaks a rule | Fails                      | Fails                   |
| 3    | A clean commit on top       | **Passes**                 | Fails                   |

After push 3, "only the new commits" goes green while the bad commit is still in the branch. Checking
everything costs a second on a repo this size and closes the gap.

The same idea is behind the `counts` job. A test that runs on Linux and silently skips on Windows still shows
green on both. So CI compares the number of passed tests on the two systems, and fails on any skip.

**Analogy.** A bank teller who checks only today's deposits can miss a forged cheque from yesterday that's
still in the drawer. Reconcile the whole drawer, not just the latest slip.

**Panel question.** _Your Postgres test fails when there's no database. Why not skip it?_
A skipped test shows up as green, so a CI job that lost its database would look healthy. A failure forces
someone to look. Skips are only safe when something else counts them, and here the `counts` job fails on any
skip anyway.

## Step 2: the money rules

**What I built.** The ledger's rules as plain functions in `packages/domain`: money, deposits, transfers, payouts,
reversals and holds. No database, no clock, no network. 61 tests run in about a second on any machine.

**The idea: a referee.** The referee doesn't move the ball. You tell it what happened, and it says "allowed", or "not
allowed, and here's why". Postgres and the row locks come in step 4 and ask the referee before they write.

A refusal comes back as a value, `{ ok: false, code: 'INSUFFICIENT_FUNDS' }`, not as an exception. A refused transfer is
a normal outcome, and TypeScript then makes every caller look at `ok` before it can touch the result.

**Why both wallets in a transfer are liabilities.** A wallet balance isn't the company's money. It's money the company
owes the customer, and the customer can ask for it back at any time. Debts the company owes are liabilities, and a
liability grows with a credit. So when Ada sends Bola NGN 1,000:

| Account       | Debit | Credit | What it means                        |
| ------------- | ----- | ------ | ------------------------------------ |
| Ada's wallet  | 1,000 |        | The company owes Ada NGN 1,000 less  |
| Bola's wallet |       | 1,000  | The company owes Bola NGN 1,000 more |

The company's total debt to its customers hasn't changed, and no money appeared or vanished. Cash at bank is the
opposite: it's something the company holds, an asset, and it grows with a debit. A deposit debits cash at bank and
credits the wallet, so both go up by the same amount.

**Amounts are strings in JSON, `bigint` in code.** A JavaScript `number` stops being exact past 2^53. In kobo that's
about NGN 90 trillion, which sounds far away, but the rule is simpler than the exception: no `number` ever holds money.
The parser checks the text before `BigInt` sees it, because `BigInt(" 12 ")` is 12 and `BigInt("")` is 0.

**Panel question.** _A hold reserves NGN 5,000 of a wallet that has exactly NGN 5,000. How does the capture not
fail its own balance check?_
The capture releases the hold first, then writes the lines. Done the other way round, the money is counted twice for
a moment, as held and as spent, and the wallet looks NGN 5,000 overdrawn. There's a test for exactly this case, and
it fails if the order is swapped.
