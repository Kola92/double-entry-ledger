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
