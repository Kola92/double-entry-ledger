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

## Step 3: the database rules

**What I built.** The tables, the app's role and the triggers, as one plain SQL migration in `apps/api/migrations`, with a
small runner that applies it. The app connects as `ledger_app`, which can add rows and read them, and nothing else. 44
database tests check what it can't do, what it still can, and that the database and `packages/domain` agree.

**The idea: a vault.** Step 2 trained a careful cashier. Step 3 builds a vault that a careless cashier still can't break.
The app can ask for a line to be added. It can't touch a balance, edit history or post half an entry.

**One trigger, up close.** When the app adds a line, a trigger runs before the row is written:

```sql
UPDATE ledger.account_balances
   SET posted_minor = posted_minor + CASE WHEN NEW.direction = account_side THEN NEW.amount_minor
                                          ELSE -NEW.amount_minor END
 WHERE account_id = NEW.account_id
RETURNING posted_minor INTO NEW.balance_after_minor;
```

The app has no right to update `posted_minor`. The trigger runs as the owner, so it can, and it's the only thing that
does. A line on the account's normal side grows it: a credit grows a wallet, a debit grows cash at bank. If the result
breaks `posted_minor - held_minor >= 0` on a wallet, the `CHECK` refuses the line and the whole entry goes with it.

The trigger also runs with an empty `search_path` and writes every table name in full. Without that, a caller could make
a table of their own called `account_balances` earlier on the path, and the trigger would quietly write to it instead.

**Panel question.** _Your app already checks the balance. Why check it again in the database?_
Because the app's check is only as good as the code path that runs it. Step 4 adds locks so two requests can't both pass
the app's check against the same stale balance, but any path that forgets the lock, or a bug in the check itself, would
still write an overdraft. The database check can't be skipped by any path: the app's role has no other way to move a
balance. The app gives the clear answer, `INSUFFICIENT_FUNDS`. The database is the safety net that makes a wrong answer
impossible to store.

**Every refusal checks its reason.** A test that only expects an error can pass for the wrong reason. In an early version
of the over-cap test, a hold for NGN 1 billion and 1 kobo was refused, but as an overdraft: the trigger moved the balance
before the row's own `CHECK` ran. The test that runs the same movements through both sides caught it, and the trigger
now checks the amount first.

**What I proved.** I broke the schema 30 ways, one at a time, on a throwaway database each time, and checked that a test
failed for each one: the 8 from the plan, and 22 more for other rules. Two survived at first, and each led to a new test.
That wasn't every rule: three more had no test until step 4, the hold expiry check, the token format check and
`SKIP LOCKED` in the cleanup.

**Not in this step.** The posting code, the locks and the race test (step 4). The statement and reconciliation tables
(step 6).

## Step 4: posting money, with locks and safe retries

**What I built.** The code that posts a deposit, transfer or payout in one database transaction:
`apps/api/src/ledger/posting.service.ts`, with a connection pool and a function that makes a demo book. There are no HTTP
routes yet. They come in step 7.

**The idea: one cashier, one ledger page.** Fifty people want to spend from Ada's wallet at once. Whoever holds the page
finishes before the next person sees it. That's the lock: `SELECT ... FOR UPDATE` on the balance rows. Without it, all
fifty read "NGN 20,000", and all fifty believe they can spend it.

```sql
SELECT b.account_id, a.type, b.posted_minor, b.held_minor
  FROM ledger.account_balances b
  JOIN ledger.accounts a ON a.id = b.account_id
 WHERE b.book_id = $1 AND b.account_id = ANY ($2::uuid[])
 ORDER BY b.account_id
   FOR UPDATE OF b
```

The test fires 50 transfers of NGN 1,000 at Ada's NGN 20,000 at the same moment. Exactly 20 post, exactly 30 come back
`INSUFFICIENT_FUNDS`, and nothing else happens. I ran it with a pool of 10 connections and a pool of 50.

**A safe retry is a ticket number.** If your phone loses signal after you press Send, you press again with the same
idempotency key. The first thing a posting does is claim that key with `INSERT ... ON CONFLICT DO NOTHING`. A copy that
arrives while the first is still running waits there, then finds the key taken and returns the saved response. Twenty
copies of one request post one entry and return twenty identical receipts. A refused posting rolls back with its key, so
a retry after a top-up is judged afresh.

**Panel question.** _Two transfers go in opposite directions at the same moment. What could go wrong, and what stops it?_
Ada sends to Bola while Bola sends to Ada. If each transfer locks its sender first, the first locks Ada and waits for Bola,
and the second locks Bola and waits for Ada. Neither can move: a deadlock. Postgres notices after a second and kills one of
them. What stops it is locking both rows in one statement, sorted by account id. Both transfers then ask for the same row
first, so one simply waits its turn. I tried the other way on purpose: locking the sender first deadlocked the test of 50
opposite transfers every time I ran it.

**Why the key comes before the lock.** The cleanup that deletes expired demo books locks the book row, then deletes
everything in it. If a posting locked a balance first and then wrote its key, each would hold what the other needed. Writing
the key first locks the book row through the key's foreign key, so the cleanup sees the book is busy and skips it. A test
pauses a posting at exactly that point and runs the cleanup alongside it.

**A raw `CHECK` error is a bug, not a refusal.** If the balance `CHECK` ever fires, a lock was missed. So it's reported as
`INTERNAL` and logged, never as `INSUFFICIENT_FUNDS`. I broke the code both ways at once, removing the lock and hiding the
error, to see whether anything would still notice. Three things did: the posting compares the database's balance after
each line with the rules' answer, the books check found lines out of order, and a unit test on the error codes.

**What I proved, and what I missed.** I listed 11 ways to break this step, and each one fails a test. I ran the ones
that are races 5 times each, because a race can pass by luck. Then I broke 12 more things of my own, and 11 failed a test.

That wasn't everything. On a second pass, four more lines could be broken with every test still passing: using `now()` instead of
`clock_timestamp()`, once when expiring holds and once when checking the book, leaving out the `ROLLBACK` before a retry
returns its saved receipt, and the claim that a retry's receipt was identical text. Each now has a test that fails without
it. Two guards still can't be caught on their own, because a second check backs each one: the check that every named
account was locked, and closing a connection whose rollback failed, which `pg-pool` also does by itself.

**The crash I didn't see coming.** The pool had an `error` handler, for connections that die while idle. But `pg-pool` takes
its listener off a connection while it's handed out. So if the database dropped a connection in the middle of a posting,
the error had nowhere to go, and Node ended the whole process. One visitor's dropped connection would have taken the API
down for everyone. The fix is one listener on every connection as it's made. The posting then just fails with `INTERNAL`,
and the same key posts on the next try. The test ends the database session while a posting has its balances locked.

One more trap: without the fix, that database test still counted as passed. Vitest reported the crash separately as an
unhandled error and exited with code 1. So there's a plain unit test as well, and I read the exit code, not only the count.

## Step 5: holds, captures, releases and reversals

A hotel deposit is the easiest way to picture a hold. At check-in the hotel reserves NGN 50,000 on your card. The money
is still yours, but you can't spend it. At check-out the hotel takes what you owe, say NGN 30,000, and the other
NGN 20,000 is free again. If the hotel never takes anything, the hold runs out on its own. A refund later is a new entry
that undoes the charge, not an edit to the old one.

**Two ways the books could tell a false story.** Before this step, the database made every entry balance, but it didn't
check what an entry claimed. The app could mark a hold captured without writing any entry, so the hotel would look paid
while no money moved. Or it could "reverse" a NGN 10 transfer with 7 kobo from another wallet. Both still balanced. So
migration `0002` adds two checks that run at commit: a captured hold has exactly one entry moving the captured amount from
the payer to the receiver (`LG009`), and a reversal's lines are its original's lines with the sides swapped (`LG010`).
I tried 18 ways around them directly in SQL as the app's role, and checked each one was refused for the right reason.

**One order for everything.** Seven operations now share one set of steps: claim the key, check the book, read what
never changes, lock the balances, expire overdue holds, then the operation's own part. A capture locks the hold only
after the balances. A transfer that expires that same hold has locked the payer's balance first too, so the two queue
up instead of waiting on each other. I tested that by pausing a capture just before its locks while a transfer expired
its hold. With the hold locked first instead, that test deadlocked 5 times out of 5.

**Panel question.** _A customer's hold expires at the exact moment the hotel captures it. Who wins, and how do you know?_
The clock wins, and the database decides it, not the app. If the hold expired before the capture is judged, the capture
expires it first and then reads it as expired: refused. The harder case is when it expires after the rules said yes but
before the write. No lock can stop a clock. So the hold's own trigger compares `clock_timestamp()` with the expiry at the
moment of the update, and refuses it (`LG006`). The posting reports that as `HOLD_NOT_ACTIVE`, rolls everything back, and
logs nothing, because it's an honest refusal, not a bug. I know because a test pauses a capture right after the rules
said yes, sleeps until the database's clock passes the expiry, then lets it go on. The hold is still untouched and no
money moved. When I removed the line that turns `LG006` into `HOLD_NOT_ACTIVE`, that test failed 5 times out of 5.

**What I broke, and what survived.** I broke 8 things in the posting code and 11 in the migration. Each race ran 5 times.
Four survived, and each one survives for a reason I can name:

- Removing only the hold's row lock. The balance lock already lines up every capture of that hold.
- Removing the capture check on entries, or the reversal check on entries. The same checks on lines cover them,
  because an entry with no lines is already refused.
- Counting the payer's and receiver's lines together in the capture check. The balance check refuses the two-payer-lines
  case anyway.

One more survived the first time: removing the reversal check on lines. My test added lines to an original after its
reversal, but the check on the entry still ran at commit and caught it. The check on lines only matters when the app forces
the checks to run early with `SET CONSTRAINTS ALL IMMEDIATE` and then adds lines. I added that test, and it now fails
without the trigger.

**A refusal undoes its own clean-up.** I expected a capture of an expired hold to leave the hold marked expired. It doesn't:
the refusal rolls back the whole transaction, the expiry with it. The money is still free in the balance read, which
counts only holds that are active and not yet expired, and the next write that commits on that wallet marks it.

## Step 6: the bank statement and the matcher

Think of checking your bank app against your own notebook. You tick off every line that appears in both. What's left
over is the interesting part: something you wrote that the bank never saw, or something the bank did that you never wrote.

So a demo book can now make a pretend bank statement with mistakes planted in it, and a matcher finds and names each one:
in transit, missing from the bank, missing from my ledger, a duplicate, a wrong amount, or late. The matcher is a pure
function and never sees what was planted. Only the tests compare the two.

**Panel question.** _Your books balance. Why would you still reconcile against the bank?_ Because balancing only proves
the ledger agrees with itself. Every entry's debits equal its credits, but that says nothing about whether the bank saw
the same thing. A deposit I recorded that never arrived still balances. So does a bank charge I never recorded, a
payment the bank took twice, or an amount someone typed with two digits swapped. Reconciliation is the only check against
someone else's record. Every item carries ours minus the bank's, and those differences add up to the whole gap between the
two totals, so every kobo is explained or there's a bug.

**Where the history comes from.** "Missing" and "late" need movements that are days old, and a new demo book is minutes
old. So a book can be made with a third wallet, Corner Shop, and 12 deposits and payouts backdated over the last 10 working
days. Ada and Bola are untouched, so every race still starts from exactly NGN 20,000.

**The same rule on both sides hides its own mistakes.** The generator and the matcher both use the working-day rule, so a
mistake in it would cancel out and "found what it planted" would still pass. That's why the hand-written cases matter more
than the 1,200 generated statements: Friday to Monday is 1 working day, so an entry from Friday is in transit on Monday and
missing on Tuesday. The calendar itself uses whole numbers only, and a test checks it against `Date` for every day of a
century.

**Dates are text.** `pg` turns a `date` into a JavaScript `Date` at local midnight, so on a machine set to Lagos time,
4 January comes back as 3 January at 23:00 UTC. Every date is read with `::text` and kept as `YYYY-MM-DD`. An entry's
date is its Lagos date, because 23:30 UTC on the 4th is already the 5th in Lagos. CI runs both suites again in Lagos time
and in New York time.

**Choosing by kind would miss things.** A movement is any entry's net effect on cash at bank. When I wrote a "transfer"
from cash to a wallet straight into the database, it still showed up as missing from the bank. Picking deposits and
payouts by kind would have hidden it.

**What I broke, and what a second look found.** I broke 25 things first: the calendar, the matcher's rules, the date
handling, the cleanup and each new constraint and trigger. 24 failed a test. The one that survived is removing the check
inside the matcher that the differences add up, which only fires if the matcher itself is wrong.

That wasn't enough. Another 21 breaks still passed every test. The worst was the meaning of "clean" itself: if an item
still in transit had turned the status to "breaks", nothing would have noticed. Others were in the statement generator,
which I hadn't broken at all: ignoring the seed, always settling on the same day, planting a NGN 500 charge, or giving a
line to a movement dated after closing. Each now has a test, and each of the 21 fails it. My lesson: a test that only
compares two of my own parts can't show that either is right, so each needs checking against fixed values too.

**The cleanup race I didn't see.** The expired-book cleanup skips a book only when something has locked the book's row.
A posting does that through its idempotency key. A reconciliation run didn't: it pointed at its statement, not the book.
So a run being saved while its book expired could deadlock with the cleanup. A run now has its own key to the book, which
locks the row first, and a test holds a run open while the cleanup runs: the book is skipped, then removed once the run
commits.

**One rule, written once.** The SQL that turns a time into a Lagos date was written three times: for each movement's date,
the statement's closing date and Corner Shop's "today". Only the first had a test. Now there's one helper, and the test
for 23:30 UTC covers all three. Between midnight and 1 a.m. in Lagos the UTC date is still yesterday, so a statement made
then would have closed a day early.

Before running any of them, I found four constraints with no test at all: a line number used twice on one statement, a
line on another book's statement, an item naming a line from another statement, and an item on another book's run. They
have tests now.
