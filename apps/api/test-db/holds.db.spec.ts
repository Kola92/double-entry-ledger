import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/db/pool';
import {
  PostingService,
  STARTING_BALANCE_KOBO,
  type PostingOptions,
  type PostingOutcome,
} from '../src/ledger/posting.service';
import { expectBooksBalance, freshDatabase, type TestDatabase } from './helpers';

// Holds, captures, releases, reversals and the balance read, through the posting service as ledger_app.

const NGN = (naira: number): bigint => BigInt(naira) * 100n;
const HOUR = 3_600;
const pools: Pool[] = [];
let db: TestDatabase;
let logged: string[];

function service(options: Omit<PostingOptions, 'log'> = {}, max = 10) {
  const pool = createPool({ connectionString: db.appUrl, max });
  pools.push(pool);
  return new PostingService(pool, {
    lockTimeoutMs: 10_000,
    ...options,
    log: { error: (message) => logged.push(message) },
  });
}

function tally(outcomes: PostingOutcome[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const outcome of outcomes) {
    const label = outcome.ok ? 'posted' : outcome.code;
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}

/** The id of a posting that worked, or a test failure naming the code it was refused with. */
function idOf(outcome: PostingOutcome, field: 'holdId' | 'entryId'): string {
  if (!outcome.ok) throw new Error(`expected it to post, got ${outcome.code}`);
  const id = outcome.receipt[field];
  if (!id) throw new Error(`the receipt has no ${field}`);
  return id;
}

async function balance(accountId: string): Promise<{ posted: bigint; held: bigint }> {
  const { rows } = await db.owner.query<{ posted_minor: string; held_minor: string }>(
    'SELECT posted_minor, held_minor FROM ledger.account_balances WHERE account_id = $1',
    [accountId],
  );
  return { posted: BigInt(rows[0]!.posted_minor), held: BigInt(rows[0]!.held_minor) };
}

async function holdState(holdId: string): Promise<string> {
  const { rows } = await db.owner.query<{ state: string }>('SELECT state FROM ledger.holds WHERE id = $1', [
    holdId,
  ]);
  return rows[0]!.state;
}

/** Sleeps until the database's clock is past the hold's expiry, however long the test took to get here. */
async function waitUntilExpired(holdId: string): Promise<void> {
  await db.owner.query(
    `SELECT pg_sleep(greatest(0, extract(epoch FROM expires_at - clock_timestamp())) + 0.05)
       FROM ledger.holds WHERE id = $1`,
    [holdId],
  );
}

/** An onStep hook that pauses the first posting to reach `step`, runs `during`, then lets it go on. */
function pauseAt(step: string, during: () => Promise<void>): NonNullable<PostingOptions['onStep']> {
  let done = false;
  return async (reached) => {
    if (done || reached !== step) return;
    done = true;
    await during();
  };
}

beforeAll(async () => {
  db = await freshDatabase('holds');
});
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.end();
});
afterAll(async () => {
  await db?.drop();
});

describe('holds', () => {
  it('holds the whole balance, then captures all of it, with the hold freed before the lines', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const hold = idOf(
      await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, STARTING_BALANCE_KOBO, HOUR),
      'holdId',
    );
    expect(await balance(accounts.ada)).toEqual({
      posted: STARTING_BALANCE_KOBO,
      held: STARTING_BALANCE_KOBO,
    });

    const captured = await ledger.captureHold(bookId, 'c', hold, STARTING_BALANCE_KOBO);
    expect(captured.ok).toBe(true);
    expect(await balance(accounts.ada)).toEqual({ posted: 0n, held: 0n });
    expect(await balance(accounts.bola)).toEqual({ posted: STARTING_BALANCE_KOBO, held: 0n });
    expect(logged).toEqual([]);
    await expectBooksBalance(db.owner, bookId);
  });

  it('holds NGN 5,000 and captures NGN 3,000: the rest is free again', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const hold = idOf(
      await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(5_000), HOUR),
      'holdId',
    );
    const captured = await ledger.captureHold(bookId, 'c', hold, NGN(3_000));
    expect(captured.ok && captured.receipt).toMatchObject({
      kind: 'capture',
      amount: '300000',
      holdId: hold,
    });
    expect(await balance(accounts.ada)).toEqual({ posted: NGN(17_000), held: 0n });
    expect(await balance(accounts.bola)).toEqual({ posted: NGN(3_000), held: 0n });
    expect(await holdState(hold)).toBe('captured');
    await expectBooksBalance(db.owner, bookId);
  });

  it('refuses a capture too big, a second capture, and a capture after release or expiry', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const place = (key: string, seconds = HOUR) =>
      ledger.placeHold(bookId, key, accounts.ada, accounts.bola, NGN(1_000), seconds);

    const first = idOf(await place('h1'), 'holdId');
    expect(await ledger.captureHold(bookId, 'big', first, NGN(1_001))).toEqual({
      ok: false,
      code: 'CAPTURE_TOO_LARGE',
    });
    expect((await ledger.captureHold(bookId, 'c1', first, NGN(1_000))).ok).toBe(true);
    expect(await ledger.captureHold(bookId, 'c2', first, NGN(1))).toEqual({
      ok: false,
      code: 'HOLD_NOT_ACTIVE',
    });

    const second = idOf(await place('h2'), 'holdId');
    expect((await ledger.releaseHold(bookId, 'r1', second)).ok).toBe(true);
    expect(await ledger.captureHold(bookId, 'c3', second, NGN(1))).toEqual({
      ok: false,
      code: 'HOLD_NOT_ACTIVE',
    });
    expect(await ledger.releaseHold(bookId, 'r2', second)).toEqual({ ok: false, code: 'HOLD_NOT_ACTIVE' });

    const third = idOf(await place('h3', 1), 'holdId');
    await waitUntilExpired(third);
    expect(await ledger.captureHold(bookId, 'c4', third, NGN(1))).toEqual({
      ok: false,
      code: 'HOLD_NOT_ACTIVE',
    });
    // The refusal rolls back the whole posting, the expiry with it. The hold is still active in storage,
    // and still counted as held, until a write that commits expires it.
    expect(await holdState(third)).toBe('active');
    expect(await balance(accounts.ada)).toEqual({ posted: NGN(19_000), held: NGN(1_000) });
    expect(logged).toEqual([]);
    await expectBooksBalance(db.owner, bookId);
  });

  it('refuses a bad hold: too long, too short, not whole seconds, too big, to cash, to yourself', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const place = (seconds: number, amount = NGN(1), to = accounts.bola) =>
      ledger.placeHold(bookId, `h${seconds}${to}${amount}`, accounts.ada, to, amount, seconds);
    for (const seconds of [0, -1, 1.5, 86_401, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await place(seconds)).toEqual({ ok: false, code: 'INVALID_EXPIRY' });
    }
    expect((await place(86_400)).ok).toBe(true);
    expect(await place(HOUR, STARTING_BALANCE_KOBO)).toEqual({ ok: false, code: 'INSUFFICIENT_FUNDS' });
    expect(await place(HOUR, NGN(1), accounts.cash)).toEqual({ ok: false, code: 'WRONG_ACCOUNT_TYPE' });
    expect(await place(HOUR, NGN(1), accounts.ada)).toEqual({ ok: false, code: 'SAME_ACCOUNT' });
    expect(logged).toEqual([]);
  });
});

describe('races on one hold or one entry', () => {
  it('50 captures of one hold with 50 keys: 1 posts, 49 HOLD_NOT_ACTIVE, nothing logged', async () => {
    logged = [];
    const ledger = service({}, 50);
    const { bookId, accounts } = await ledger.createBook();
    const hold = idOf(
      await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(5_000), HOUR),
      'holdId',
    );
    const outcomes = await Promise.all(
      Array.from({ length: 50 }, (_, i) => ledger.captureHold(bookId, `c${i}`, hold, NGN(1_000))),
    );
    expect(tally(outcomes)).toEqual({ posted: 1, HOLD_NOT_ACTIVE: 49 });
    expect(logged).toEqual([]);
    expect(await balance(accounts.bola)).toEqual({ posted: NGN(1_000), held: 0n });
    await expectBooksBalance(db.owner, bookId);
  });

  it('25 captures against 25 releases of one hold: 1 wins, 49 HOLD_NOT_ACTIVE, nothing logged', async () => {
    logged = [];
    const ledger = service({}, 50);
    const { bookId, accounts } = await ledger.createBook();
    const hold = idOf(
      await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(5_000), HOUR),
      'holdId',
    );
    const outcomes = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        i % 2 === 0
          ? ledger.captureHold(bookId, `c${i}`, hold, NGN(5_000))
          : ledger.releaseHold(bookId, `r${i}`, hold),
      ),
    );
    expect(tally(outcomes)).toEqual({ posted: 1, HOLD_NOT_ACTIVE: 49 });
    expect(logged).toEqual([]);
    const winner = outcomes.find((outcome) => outcome.ok);
    const state = await holdState(hold);
    expect(winner?.ok && winner.receipt.kind).toBe(state === 'captured' ? 'capture' : 'release');
    expect(await balance(accounts.bola)).toEqual({
      posted: state === 'captured' ? NGN(5_000) : 0n,
      held: 0n,
    });
    await expectBooksBalance(db.owner, bookId);
  });

  it('50 reversals of one entry with 50 keys: 1 posts, 49 ALREADY_REVERSED, nothing logged', async () => {
    logged = [];
    const ledger = service({}, 50);
    const { bookId, accounts } = await ledger.createBook();
    const entry = idOf(
      await ledger.transfer(bookId, 't', accounts.ada, accounts.bola, NGN(1_000)),
      'entryId',
    );
    const outcomes = await Promise.all(
      Array.from({ length: 50 }, (_, i) => ledger.reverse(bookId, `r${i}`, entry)),
    );
    expect(tally(outcomes)).toEqual({ posted: 1, ALREADY_REVERSED: 49 });
    expect(logged).toEqual([]);
    expect(await balance(accounts.ada)).toEqual({ posted: STARTING_BALANCE_KOBO, held: 0n });
    await expectBooksBalance(db.owner, bookId);
  });

  it('20 copies of each new operation with one key: one effect, and 20 answers with the same text', async () => {
    logged = [];
    const ledger = service({}, 20);
    const { bookId, accounts } = await ledger.createBook();
    const copies = async (send: () => Promise<PostingOutcome>): Promise<PostingOutcome> => {
      const outcomes = await Promise.all(Array.from({ length: 20 }, send));
      expect(new Set(outcomes.map((outcome) => JSON.stringify(outcome))).size).toBe(1);
      expect(outcomes[0]!.ok).toBe(true);
      return outcomes[0]!;
    };
    const hold = idOf(
      await copies(() => ledger.placeHold(bookId, 'place', accounts.ada, accounts.bola, NGN(5_000), HOUR)),
      'holdId',
    );
    const other = idOf(
      await copies(() => ledger.placeHold(bookId, 'place2', accounts.ada, accounts.bola, NGN(1_000), HOUR)),
      'holdId',
    );
    const capture = idOf(await copies(() => ledger.captureHold(bookId, 'cap', hold, NGN(3_000))), 'entryId');
    await copies(() => ledger.releaseHold(bookId, 'rel', other));
    await copies(() => ledger.reverse(bookId, 'rev', capture));

    const counts = await db.owner.query<{ holds: number; captures: number; reversals: number }>(
      `SELECT (SELECT count(*)::int FROM ledger.holds WHERE book_id = $1) AS holds,
              (SELECT count(*)::int FROM ledger.journal_entries WHERE book_id = $1 AND kind = 'capture') AS captures,
              (SELECT count(*)::int FROM ledger.journal_entries WHERE book_id = $1 AND kind = 'reversal') AS reversals`,
      [bookId],
    );
    expect(counts.rows[0]).toEqual({ holds: 2, captures: 1, reversals: 1 });
    expect(await balance(accounts.ada)).toEqual({ posted: STARTING_BALANCE_KOBO, held: 0n });
    expect(logged).toEqual([]);
    await expectBooksBalance(db.owner, bookId);
  });

  it('refuses a key used for a capture when it comes back as a hold for the same amount', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const hold = idOf(
      await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(1_000), HOUR),
      'holdId',
    );
    expect((await ledger.captureHold(bookId, 'k', hold, NGN(1_000))).ok).toBe(true);
    expect(await ledger.placeHold(bookId, 'k', accounts.ada, accounts.bola, NGN(1_000), HOUR)).toEqual({
      ok: false,
      code: 'KEY_REUSED',
    });
  });
});

describe('a hold and the clock', () => {
  it('refuses a capture when the hold expires after the rules said yes, without logging it', async () => {
    logged = [];
    const setup = service();
    const { bookId, accounts } = await setup.createBook();
    const hold = idOf(
      await setup.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(1_000), 1),
      'holdId',
    );
    // The capture is judged while the hold is live, then waits until it isn't, then writes.
    const ledger = service({ onStep: pauseAt('decided', () => waitUntilExpired(hold)) });
    expect(await ledger.captureHold(bookId, 'late', hold, NGN(1_000))).toEqual({
      ok: false,
      code: 'HOLD_NOT_ACTIVE',
    });
    expect(logged).toEqual([]);
    expect(await holdState(hold)).toBe('active');
    expect(await balance(accounts.bola)).toEqual({ posted: 0n, held: 0n });
  });

  it('does not deadlock when a transfer expires a hold that a paused capture is about to lock', async () => {
    logged = [];
    const setup = service();
    const { bookId, accounts } = await setup.createBook();
    const hold = idOf(
      await setup.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(1_000), 1),
      'holdId',
    );
    await waitUntilExpired(hold);
    let transfer: Promise<PostingOutcome> = Promise.resolve({ ok: false, code: 'INTERNAL' });
    // The capture has read the hold's wallets and locked nothing. A transfer from Ada starts, locks Ada's
    // balance and expires the hold. The capture then goes on.
    const ledger = service({
      lockTimeoutMs: 5_000,
      onStep: pauseAt('prepared', async () => {
        transfer = setup.transfer(bookId, 't', accounts.ada, accounts.bola, NGN(1));
        await new Promise((resolve) => setTimeout(resolve, 300));
      }),
    });
    const capture = await ledger.captureHold(bookId, 'c', hold, NGN(1_000));
    expect(capture).toEqual({ ok: false, code: 'HOLD_NOT_ACTIVE' });
    expect((await transfer).ok).toBe(true);
    expect(logged).toEqual([]);
    expect(await holdState(hold)).toBe('expired');
    await expectBooksBalance(db.owner, bookId);
  });

  it('shows the money as available once a hold expires, though nothing has written since', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const hold = idOf(
      await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(5_000), 1),
      'holdId',
    );
    const ada = async () => {
      const read = await ledger.accounts(bookId);
      if (!read.ok) throw new Error(read.code);
      return read.accounts.find((account) => account.id === accounts.ada);
    };
    expect(await ada()).toMatchObject({ posted: '2000000', held: '500000', available: '1500000' });
    await waitUntilExpired(hold);
    expect(await ada()).toMatchObject({ posted: '2000000', held: '0', available: '2000000' });
    // The stored column still counts it until the next write to Ada's wallet expires the hold.
    expect(await balance(accounts.ada)).toEqual({ posted: STARTING_BALANCE_KOBO, held: NGN(5_000) });
    expect(await holdState(hold)).toBe('active');
  });

  it('reads every account in the book, and refuses an unknown or malformed book', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const read = await ledger.accounts(bookId);
    expect(read.ok && read.accounts.map((account) => account.id).sort()).toEqual(
      [accounts.cash, accounts.ada, accounts.bola].sort(),
    );
    expect(await ledger.accounts('not-a-book')).toEqual({ ok: false, code: 'BOOK_NOT_FOUND' });
    expect(await ledger.accounts('00000000-0000-7000-8000-000000000000')).toEqual({
      ok: false,
      code: 'BOOK_NOT_FOUND',
    });
    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      bookId,
    ]);
    expect(await ledger.accounts(bookId)).toEqual({ ok: false, code: 'BOOK_EXPIRED' });
  });
});

describe('reversals', () => {
  it('reverses a transfer, a deposit, a payout and a capture, and puts every balance back', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const before = {
      ada: await balance(accounts.ada),
      bola: await balance(accounts.bola),
      cash: await balance(accounts.cash),
    };
    const entries = [
      idOf(await ledger.transfer(bookId, 't', accounts.ada, accounts.bola, NGN(1_000)), 'entryId'),
      idOf(await ledger.deposit(bookId, 'd', accounts.bola, NGN(500)), 'entryId'),
      idOf(await ledger.payout(bookId, 'p', accounts.ada, NGN(200)), 'entryId'),
    ];
    const hold = idOf(
      await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(300), HOUR),
      'holdId',
    );
    entries.push(idOf(await ledger.captureHold(bookId, 'c', hold, NGN(300)), 'entryId'));

    for (const [i, entry] of entries.entries()) {
      const outcome = await ledger.reverse(bookId, `r${i}`, entry);
      expect(outcome.ok && outcome.receipt.kind).toBe('reversal');
    }
    expect({
      ada: await balance(accounts.ada),
      bola: await balance(accounts.bola),
      cash: await balance(accounts.cash),
    }).toEqual(before);
    // A refund doesn't reopen the hold.
    expect(await holdState(hold)).toBe('captured');
    expect(logged).toEqual([]);
    await expectBooksBalance(db.owner, bookId);
  });

  it('refuses reversing a deposit already spent, and reversing a reversal', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const deposit = idOf(await ledger.deposit(bookId, 'd', accounts.bola, NGN(100)), 'entryId');
    expect((await ledger.transfer(bookId, 't', accounts.bola, accounts.ada, NGN(100))).ok).toBe(true);
    expect(await ledger.reverse(bookId, 'r1', deposit)).toEqual({ ok: false, code: 'INSUFFICIENT_FUNDS' });

    const transfer = idOf(
      await ledger.transfer(bookId, 't2', accounts.ada, accounts.bola, NGN(10)),
      'entryId',
    );
    const reversal = idOf(await ledger.reverse(bookId, 'r2', transfer), 'entryId');
    expect(await ledger.reverse(bookId, 'r3', reversal)).toEqual({
      ok: false,
      code: 'CANNOT_REVERSE_REVERSAL',
    });
    expect(logged).toEqual([]);
  });
});

describe('other books', () => {
  it("reports another book's hold and entry, and malformed ids, as not found", async () => {
    logged = [];
    const ledger = service();
    const mine = await ledger.createBook();
    const theirs = await ledger.createBook();
    const theirHold = idOf(
      await ledger.placeHold(theirs.bookId, 'h', theirs.accounts.ada, theirs.accounts.bola, NGN(1), HOUR),
      'holdId',
    );
    const theirEntry = idOf(
      await ledger.transfer(theirs.bookId, 't', theirs.accounts.ada, theirs.accounts.bola, NGN(1)),
      'entryId',
    );
    expect(await ledger.captureHold(mine.bookId, 'c', theirHold, NGN(1))).toEqual({
      ok: false,
      code: 'HOLD_NOT_FOUND',
    });
    expect(await ledger.releaseHold(mine.bookId, 'r', theirHold)).toEqual({
      ok: false,
      code: 'HOLD_NOT_FOUND',
    });
    expect(await ledger.reverse(mine.bookId, 'v', theirEntry)).toEqual({
      ok: false,
      code: 'ENTRY_NOT_FOUND',
    });
    expect(await ledger.captureHold(mine.bookId, 'c2', 'nope', NGN(1))).toEqual({
      ok: false,
      code: 'HOLD_NOT_FOUND',
    });
    expect(await ledger.reverse(mine.bookId, 'v2', 'nope')).toEqual({ ok: false, code: 'ENTRY_NOT_FOUND' });
    expect(
      await ledger.placeHold(mine.bookId, 'h2', mine.accounts.ada, theirs.accounts.bola, NGN(1), HOUR),
    ).toEqual({ ok: false, code: 'ACCOUNT_NOT_FOUND' });
    expect(await holdState(theirHold)).toBe('active');
    expect(logged).toEqual([]);
  });
});

describe('cleanup', () => {
  it('removes an expired book with a captured hold and a reversal in it', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const hold = idOf(
      await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(500), HOUR),
      'holdId',
    );
    const capture = idOf(await ledger.captureHold(bookId, 'c', hold, NGN(500)), 'entryId');
    expect((await ledger.reverse(bookId, 'r', capture)).ok).toBe(true);
    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      bookId,
    ]);
    expect(await ledger.cleanUpExpiredBooks()).toBeGreaterThanOrEqual(1);
    const left = await db.owner.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM ledger.books WHERE id = $1)
            + (SELECT count(*) FROM ledger.holds WHERE book_id = $1)
            + (SELECT count(*) FROM ledger.journal_entries WHERE book_id = $1) AS n`,
      [bookId],
    );
    expect(Number(left.rows[0]!.n)).toBe(0);
    expect(logged).toEqual([]);
  });
});

describe('the balance read and the receipts', () => {
  it('reports no connection as BUSY, and a missing grant as INTERNAL, both logged', async () => {
    logged = [];
    const ledger = service();
    const { bookId } = await ledger.createBook();

    const closed = createPool({ connectionString: db.appUrl, max: 1 });
    await closed.end();
    const cut = new PostingService(closed, { log: { error: (message) => logged.push(message) } });
    expect(await cut.accounts(bookId)).toEqual({ ok: false, code: 'BUSY' });
    expect(logged.filter((line) => line.startsWith('no database connection'))).toHaveLength(1);

    // Retrying can't fix a missing grant, so it must not be reported as BUSY.
    logged = [];
    await db.owner.query('REVOKE SELECT ON ledger.holds FROM ledger_app');
    try {
      expect(await ledger.accounts(bookId)).toEqual({ ok: false, code: 'INTERNAL' });
    } finally {
      await db.owner.query('GRANT SELECT ON ledger.holds TO ledger_app');
    }
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/permission denied/);
    expect((await ledger.accounts(bookId)).ok).toBe(true);
  });

  it('shows nothing held after a capture and after a release', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const held = async () => {
      const read = await ledger.accounts(bookId);
      if (!read.ok) throw new Error(read.code);
      return read.accounts.find((account) => account.id === accounts.ada);
    };
    const first = idOf(
      await ledger.placeHold(bookId, 'h1', accounts.ada, accounts.bola, NGN(5_000), HOUR),
      'holdId',
    );
    expect((await ledger.captureHold(bookId, 'c', first, NGN(3_000))).ok).toBe(true);
    expect(await held()).toMatchObject({ posted: '1700000', held: '0', available: '1700000' });
    const second = idOf(
      await ledger.placeHold(bookId, 'h2', accounts.ada, accounts.bola, NGN(2_000), HOUR),
      'holdId',
    );
    expect(await held()).toMatchObject({ held: '200000', available: '1500000' });
    expect((await ledger.releaseHold(bookId, 'r', second)).ok).toBe(true);
    expect(await held()).toMatchObject({ posted: '1700000', held: '0', available: '1700000' });
  });

  it('gives the right amount on hold, capture, release and reversal receipts', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const amount = (outcome: PostingOutcome) => (outcome.ok ? outcome.receipt.amount : outcome.code);

    const placed = await ledger.placeHold(bookId, 'h1', accounts.ada, accounts.bola, NGN(5_000), HOUR);
    expect(amount(placed)).toBe('500000');
    expect(amount(await ledger.captureHold(bookId, 'c', idOf(placed, 'holdId'), NGN(3_000)))).toBe('300000');
    const other = idOf(
      await ledger.placeHold(bookId, 'h2', accounts.ada, accounts.bola, NGN(700), HOUR),
      'holdId',
    );
    expect(amount(await ledger.releaseHold(bookId, 'r', other))).toBe('70000');
    const transfer = idOf(
      await ledger.transfer(bookId, 't', accounts.ada, accounts.bola, NGN(1_000)),
      'entryId',
    );
    expect(amount(await ledger.reverse(bookId, 'v', transfer))).toBe('100000');
  });

  it('refuses a hold or a release when the database and the rules disagree about held money', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const hold = idOf(
      await ledger.placeHold(bookId, 'h1', accounts.ada, accounts.bola, NGN(1_000), HOUR),
      'holdId',
    );
    // Without the trigger, placing or releasing a hold no longer moves held_minor, so the two disagree.
    await db.owner.query('ALTER TABLE ledger.holds DISABLE TRIGGER holds_apply');
    try {
      expect(await ledger.placeHold(bookId, 'h2', accounts.ada, accounts.bola, NGN(1), HOUR)).toEqual({
        ok: false,
        code: 'INTERNAL',
      });
      expect(await ledger.releaseHold(bookId, 'r', hold)).toEqual({ ok: false, code: 'INTERNAL' });
    } finally {
      await db.owner.query('ALTER TABLE ledger.holds ENABLE TRIGGER holds_apply');
    }
    expect(logged).toHaveLength(2);
    expect(logged.every((line) => /the database holds .* kobo, the rules say/.test(line))).toBe(true);
    expect(await holdState(hold)).toBe('active');
  });
});
