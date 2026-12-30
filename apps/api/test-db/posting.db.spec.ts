import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/db/pool';
import { PostingService, STARTING_BALANCE_KOBO, type PostingOutcome } from '../src/ledger/posting.service';
import { expectBooksBalance, freshDatabase, type TestDatabase } from './helpers';
import { SqlLedger } from './sql-ledger';

// The posting service against a real Postgres, as ledger_app through a pool, the way the API will run it.

const NGN = (naira: number): bigint => BigInt(naira) * 100n;
const pools: Pool[] = [];
let db: TestDatabase;
let logged: string[];
let bookIdForClock = '';

function service(options: { max?: number; lockTimeoutMs?: number; connectionTimeoutMillis?: number } = {}) {
  const pool = createPool({
    connectionString: db.appUrl,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
  pools.push(pool);
  return new PostingService(pool, {
    lockTimeoutMs: options.lockTimeoutMs ?? 10_000,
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

async function posted(bookId: string, accountId: string): Promise<bigint> {
  const { rows } = await db.owner.query<{ posted_minor: string }>(
    'SELECT posted_minor FROM ledger.account_balances WHERE book_id = $1 AND account_id = $2',
    [bookId, accountId],
  );
  return BigInt(rows[0]!.posted_minor);
}

/** Sleeps until the database's clock is past the hold's expiry, however long the test took to get here. */
async function waitUntilExpired(holdId: string): Promise<void> {
  await db.app.query(
    `SELECT pg_sleep(greatest(0, extract(epoch FROM expires_at - clock_timestamp())) + 0.05)
       FROM ledger.holds WHERE id = $1`,
    [holdId],
  );
}

/** An onStep hook that pauses the first posting to reach `step`, runs `during`, then lets it go on. */
function pauseAt(step: string, during: () => Promise<void>) {
  let done = false;
  return async (reached: string): Promise<void> => {
    if (done || reached !== step) return;
    done = true;
    await during();
  };
}

/** Ends the one ledger_app session that's idle inside a transaction: the paused posting. */
async function killPausedPosting(): Promise<number> {
  const { rows } = await db.app.query<{ n: number }>(
    `SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND usename = 'ledger_app'
        AND state = 'idle in transaction' AND pid <> pg_backend_pid()`,
  );
  return rows[0]?.n ?? 0;
}

beforeAll(async () => {
  db = await freshDatabase('posting');
});
// Each test's pools close when it ends. Left open, their idle connections add up past the server's limit.
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.end();
});
afterAll(async () => {
  await db?.drop();
});

describe('races', () => {
  for (const max of [10, 50]) {
    it(`50 transfers of NGN 1,000 from NGN 20,000 at once, pool of ${max}: exactly 20 post`, async () => {
      logged = [];
      const ledger = service({ max });
      const { bookId, accounts } = await ledger.createBook();
      const outcomes = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          ledger.transfer(bookId, `t${i}`, accounts.ada, accounts.bola, NGN(1_000)),
        ),
      );
      expect(tally(outcomes)).toEqual({ posted: 20, INSUFFICIENT_FUNDS: 30 });
      expect(logged).toEqual([]);
      expect(await posted(bookId, accounts.ada)).toBe(0n);
      expect(await posted(bookId, accounts.bola)).toBe(STARTING_BALANCE_KOBO);
      await expectBooksBalance(db.owner, bookId);
    });
  }

  it('50 transfers in opposite directions at once: all post, no deadlock', async () => {
    logged = [];
    const ledger = service({ max: 50 });
    const { bookId, accounts } = await ledger.createBook();
    expect((await ledger.deposit(bookId, 'fund-bola', accounts.bola, NGN(20_000))).ok).toBe(true);
    const outcomes = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        i % 2 === 0
          ? ledger.transfer(bookId, `o${i}`, accounts.ada, accounts.bola, NGN(100))
          : ledger.transfer(bookId, `o${i}`, accounts.bola, accounts.ada, NGN(100)),
      ),
    );
    expect(tally(outcomes)).toEqual({ posted: 50 });
    expect(logged).toEqual([]);
    expect(await posted(bookId, accounts.ada)).toBe(NGN(20_000));
    await expectBooksBalance(db.owner, bookId);
  });
});

describe('safe retries', () => {
  it('20 copies of one request at once: one entry, and 20 identical responses', async () => {
    const ledger = service({ max: 20 });
    const { bookId, accounts } = await ledger.createBook();
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () =>
        ledger.transfer(bookId, 'same', accounts.ada, accounts.bola, NGN(1_000)),
      ),
    );
    expect(tally(outcomes)).toEqual({ posted: 20 });
    // The same text, not only the same values: a client that hashes or signs the response would see a
    // difference in key order.
    for (const outcome of outcomes) expect(JSON.stringify(outcome)).toBe(JSON.stringify(outcomes[0]));
    const { rows } = await db.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM ledger.journal_entries WHERE book_id = $1 AND kind = 'transfer'",
      [bookId],
    );
    expect(rows[0]?.n).toBe(1);
    expect(await posted(bookId, accounts.ada)).toBe(NGN(19_000));
    await expectBooksBalance(db.owner, bookId);
  });

  it('20 copies when there is not enough money: 20 refusals, and no key saved', async () => {
    const ledger = service({ max: 20 });
    const { bookId, accounts } = await ledger.createBook();
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () =>
        ledger.transfer(bookId, 'short', accounts.ada, accounts.bola, NGN(30_000)),
      ),
    );
    expect(tally(outcomes)).toEqual({ INSUFFICIENT_FUNDS: 20 });
    const { rows } = await db.owner.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM ledger.idempotency_keys WHERE book_id = $1',
      [bookId],
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('refused, topped up, same key again: posted', async () => {
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    expect(await ledger.transfer(bookId, 'later', accounts.ada, accounts.bola, NGN(25_000))).toEqual({
      ok: false,
      code: 'INSUFFICIENT_FUNDS',
    });
    expect((await ledger.deposit(bookId, 'top-up', accounts.ada, NGN(5_000))).ok).toBe(true);
    const retried = await ledger.transfer(bookId, 'later', accounts.ada, accounts.bola, NGN(25_000));
    expect(retried.ok).toBe(true);
    expect(await posted(bookId, accounts.ada)).toBe(0n);
  });

  it('same key with a different amount, or a different operation: KEY_REUSED', async () => {
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    expect((await ledger.transfer(bookId, 'k', accounts.ada, accounts.bola, NGN(1_000))).ok).toBe(true);
    expect(await ledger.transfer(bookId, 'k', accounts.ada, accounts.bola, NGN(2_000))).toEqual({
      ok: false,
      code: 'KEY_REUSED',
    });
    // A deposit and a payout of the same amount to the same wallet have the same fields. Only the
    // operation's name tells them apart.
    expect((await ledger.deposit(bookId, 'op', accounts.ada, NGN(1_000))).ok).toBe(true);
    expect(await ledger.payout(bookId, 'op', accounts.ada, NGN(1_000))).toEqual({
      ok: false,
      code: 'KEY_REUSED',
    });
    expect(await posted(bookId, accounts.ada)).toBe(NGN(20_000));
  });

  it('the same key in two books: both post', async () => {
    const ledger = service();
    const first = await ledger.createBook();
    const second = await ledger.createBook();
    const a = await ledger.transfer(
      first.bookId,
      'shared',
      first.accounts.ada,
      first.accounts.bola,
      NGN(1_000),
    );
    const b = await ledger.transfer(
      second.bookId,
      'shared',
      second.accounts.ada,
      second.accounts.bola,
      NGN(1_000),
    );
    expect(a.ok && b.ok && a.receipt.entryId !== b.receipt.entryId).toBe(true);
  });
});

describe('holds, books and accounts', () => {
  it('money held by a hold is refused, and posts once the hold has expired', async () => {
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const hold = await new SqlLedger(db.app).placeHold(
      bookId,
      accounts.ada,
      accounts.bola,
      STARTING_BALANCE_KOBO,
      // 1.5 seconds, so a slow moment on CI can't let it expire before the first transfer.
      1_500,
    );
    expect(await ledger.transfer(bookId, 'before', accounts.ada, accounts.bola, NGN(1_000))).toEqual({
      ok: false,
      code: 'INSUFFICIENT_FUNDS',
    });
    await waitUntilExpired(hold);
    expect((await ledger.transfer(bookId, 'after', accounts.ada, accounts.bola, NGN(1_000))).ok).toBe(true);
    const { rows } = await db.owner.query<{ state: string }>('SELECT state FROM ledger.holds WHERE id = $1', [
      hold,
    ]);
    expect(rows[0]?.state).toBe('expired');
    await expectBooksBalance(db.owner, bookId);
  });

  it("refuses another book's account as ACCOUNT_NOT_FOUND, and a malformed id the same way", async () => {
    const ledger = service();
    const mine = await ledger.createBook();
    const theirs = await ledger.createBook();
    expect(await ledger.transfer(mine.bookId, 'x', mine.accounts.ada, theirs.accounts.bola, NGN(1))).toEqual({
      ok: false,
      code: 'ACCOUNT_NOT_FOUND',
    });
    expect(await ledger.transfer(mine.bookId, 'y', mine.accounts.ada, 'not-an-id', NGN(1))).toEqual({
      ok: false,
      code: 'ACCOUNT_NOT_FOUND',
    });
    expect(await posted(theirs.bookId, theirs.accounts.bola)).toBe(0n);
  });

  it('refuses a deposit in a book with no cash at bank account', async () => {
    const ledger = service();
    const sql = new SqlLedger(db.app);
    const bookId = await sql.book();
    const wallet = await sql.account(bookId, 'Lonely', 'wallet');
    expect(await ledger.deposit(bookId, 'd', wallet, NGN(1))).toEqual({
      ok: false,
      code: 'ACCOUNT_NOT_FOUND',
    });
  });

  it('refuses an expired book, and a book that does not exist', async () => {
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      bookId,
    ]);
    expect(await ledger.transfer(bookId, 'late', accounts.ada, accounts.bola, NGN(1))).toEqual({
      ok: false,
      code: 'BOOK_EXPIRED',
    });
    expect(
      await ledger.transfer('01a2c6d0-0000-7000-8000-000000000000', 'x', accounts.ada, accounts.bola, NGN(1)),
    ).toEqual({ ok: false, code: 'BOOK_NOT_FOUND' });
    expect(await ledger.transfer('not-a-book', 'x', accounts.ada, accounts.bola, NGN(1))).toEqual({
      ok: false,
      code: 'BOOK_NOT_FOUND',
    });
  });

  it("passes the rules' own refusal codes through", async () => {
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    expect(await ledger.transfer(bookId, 'self', accounts.ada, accounts.ada, NGN(1))).toEqual({
      ok: false,
      code: 'SAME_ACCOUNT',
    });
    expect(await ledger.payout(bookId, 'zero', accounts.ada, 0n)).toEqual({
      ok: false,
      code: 'INVALID_AMOUNT',
    });
    expect(await ledger.transfer(bookId, 'cash', accounts.cash, accounts.ada, NGN(1))).toEqual({
      ok: false,
      code: 'WRONG_ACCOUNT_TYPE',
    });
  });
});

describe('locks and connections', () => {
  it('gives up with BUSY when another transaction holds the lock too long', async () => {
    const ledger = service({ lockTimeoutMs: 200 });
    const { bookId, accounts } = await ledger.createBook();
    const other = await db.connectApp();
    await other.query('BEGIN');
    await other.query('SELECT account_id FROM ledger.account_balances WHERE account_id = $1 FOR UPDATE', [
      accounts.ada,
    ]);
    try {
      expect(await ledger.transfer(bookId, 'blocked', accounts.ada, accounts.bola, NGN(1))).toEqual({
        ok: false,
        code: 'BUSY',
      });
    } finally {
      await other.query('ROLLBACK');
    }
    expect((await ledger.transfer(bookId, 'blocked', accounts.ada, accounts.bola, NGN(1))).ok).toBe(true);
  });

  it('100 refusals, then a good transfer: posted, so no connection leaked', async () => {
    // A pool of 10 that waits at most 2 seconds for a connection. One leak per refusal would empty it after 10.
    const ledger = service({ max: 10, connectionTimeoutMillis: 2_000 });
    const { bookId, accounts } = await ledger.createBook();
    for (let i = 0; i < 100; i += 1) {
      expect(await ledger.transfer(bookId, `no${i}`, accounts.ada, accounts.bola, NGN(30_000))).toEqual({
        ok: false,
        code: 'INSUFFICIENT_FUNDS',
      });
    }
    expect((await ledger.transfer(bookId, 'yes', accounts.ada, accounts.bola, NGN(1_000))).ok).toBe(true);
  });

  it('a cleanup during a posting on an expired book: no deadlock, the posting is refused, the book is skipped', async () => {
    // Pause the posting right after its first step, run the cleanup on another connection, then let the
    // posting go on. The key is claimed first, so its foreign key already holds the book row and the
    // cleanup skips the book. Lock a balance first instead and the two deadlock.
    let resume: () => void = () => undefined;
    let paused: () => void = () => undefined;
    const isPaused = new Promise<void>((resolve) => (paused = resolve));
    let first = true;
    const pool = createPool({ connectionString: db.appUrl, max: 2 });
    pools.push(pool);
    const ledger = new PostingService(pool, {
      log: { error: (message) => logged.push(message) },
      onStep: async () => {
        if (!first) return;
        first = false;
        paused();
        await new Promise<void>((resolve) => (resume = resolve));
      },
    });
    logged = [];
    const setup = service();
    const { bookId, accounts } = await setup.createBook();
    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      bookId,
    ]);

    const posting = ledger.transfer(bookId, 'racing', accounts.ada, accounts.bola, NGN(1_000));
    await isPaused;
    const cleaner = await db.connectApp();
    await cleaner.query("SET statement_timeout = '5s'");
    const cleanup = cleaner.query<{ removed: number }>('SELECT ledger.delete_expired_books() AS removed');
    await new Promise((resolve) => setTimeout(resolve, 300));
    resume();
    const [outcome, removed] = await Promise.all([
      posting,
      cleanup.then((result) => result.rows[0]?.removed),
    ]);
    expect(outcome).toEqual({ ok: false, code: 'BOOK_EXPIRED' });
    expect(removed).toBe(0);
    expect(logged).toEqual([]);
    const after = await cleaner.query<{ removed: number }>('SELECT ledger.delete_expired_books() AS removed');
    expect(after.rows[0]?.removed).toBe(1);
  });
});

describe('creating a book', () => {
  it('makes cash at bank, Ada on exactly NGN 20,000 through a real deposit, and Bola on zero', async () => {
    const ledger = service();
    const { bookId, token, accounts } = await ledger.createBook();
    expect(await posted(bookId, accounts.ada)).toBe(STARTING_BALANCE_KOBO);
    expect(await posted(bookId, accounts.bola)).toBe(0n);
    expect(await posted(bookId, accounts.cash)).toBe(STARTING_BALANCE_KOBO);
    const { rows } = await db.owner.query<{ token_hash: string; entries: number }>(
      `SELECT token_hash, (SELECT count(*)::int FROM ledger.journal_entries WHERE book_id = b.id AND kind = 'deposit') AS entries
         FROM ledger.books b WHERE id = $1`,
      [bookId],
    );
    // Only the hash is stored, never the token itself.
    expect(rows[0]).toEqual({ token_hash: createHash('sha256').update(token).digest('hex'), entries: 1 });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expectBooksBalance(db.owner, bookId);
  });

  it('cleans up expired books first, and still makes the book when the cleanup fails', async () => {
    logged = [];
    const ledger = service();
    const old = await ledger.createBook();
    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      old.bookId,
    ]);
    await ledger.createBook();
    const gone = await db.owner.query('SELECT 1 FROM ledger.books WHERE id = $1', [old.bookId]);
    expect(gone.rowCount).toBe(0);

    await db.owner.query('REVOKE EXECUTE ON FUNCTION ledger.delete_expired_books(integer) FROM ledger_app');
    try {
      const made = await ledger.createBook();
      expect(await posted(made.bookId, made.accounts.ada)).toBe(STARTING_BALANCE_KOBO);
      expect(logged.some((line) => line.startsWith('cleanup of expired books failed'))).toBe(true);
    } finally {
      await db.owner.query('GRANT EXECUTE ON FUNCTION ledger.delete_expired_books(integer) TO ledger_app');
    }
  });
});

describe('failures in the middle of a posting', () => {
  it('a connection lost while the balances are locked: INTERNAL, the process stays up, and the same key then posts', async () => {
    logged = [];
    let killed = 0;
    const pool = createPool({ connectionString: db.appUrl, max: 2 });
    pools.push(pool);
    const ledger = new PostingService(pool, {
      log: { error: (message) => logged.push(message) },
      onStep: pauseAt('balances-locked', async () => {
        killed = await killPausedPosting();
      }),
    });
    const { bookId, accounts } = await service().createBook();
    expect(await ledger.transfer(bookId, 'cut', accounts.ada, accounts.bola, NGN(1_000))).toEqual({
      ok: false,
      code: 'INTERNAL',
    });
    expect(killed).toBe(1);
    expect(logged.length).toBeGreaterThan(0);
    // The broken connection was thrown away, so the next posting gets a working one.
    expect((await ledger.transfer(bookId, 'cut', accounts.ada, accounts.bola, NGN(1_000))).ok).toBe(true);
    expect(await posted(bookId, accounts.ada)).toBe(NGN(19_000));
    await expectBooksBalance(db.owner, bookId);
  });

  it('a full pool answers BUSY to everyone instead of throwing', async () => {
    // Two connections, both stuck behind a lock held elsewhere. The other three requests can't get a
    // connection within 300 ms. All five must still come back as an outcome.
    logged = [];
    const pool = createPool({ connectionString: db.appUrl, max: 2, connectionTimeoutMillis: 300 });
    pools.push(pool);
    const ledger = new PostingService(pool, {
      lockTimeoutMs: 2_000,
      log: { error: (message) => logged.push(message) },
    });
    const { bookId, accounts } = await service().createBook();
    const other = await db.connectApp();
    await other.query('BEGIN');
    await other.query('SELECT 1 FROM ledger.account_balances WHERE account_id = $1 FOR UPDATE', [
      accounts.ada,
    ]);
    try {
      const outcomes = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          ledger.transfer(bookId, `full${i}`, accounts.ada, accounts.bola, NGN(1)),
        ),
      );
      expect(tally(outcomes)).toEqual({ BUSY: 5 });
      expect(logged.filter((line) => line.startsWith('no database connection')).length).toBe(3);
    } finally {
      await other.query('ROLLBACK');
    }
  });

  it('a hold that expires while the posting waits for a lock is judged by the clock after the wait', async () => {
    // now() would be the transaction's start, before the wait, when the hold was still live.
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const hold = await new SqlLedger(db.app).placeHold(
      bookId,
      accounts.ada,
      accounts.bola,
      STARTING_BALANCE_KOBO,
      1_500,
    );
    const other = await db.connectApp();
    await other.query('BEGIN');
    await other.query('SELECT 1 FROM ledger.account_balances WHERE account_id = $1 FOR UPDATE', [
      accounts.ada,
    ]);
    const transfer = ledger.transfer(bookId, 'waited', accounts.ada, accounts.bola, NGN(1_000));
    await other.query('SELECT pg_sleep(2)');
    await other.query('ROLLBACK');
    expect((await transfer).ok).toBe(true);
    const { rows } = await db.owner.query<{ state: string }>('SELECT state FROM ledger.holds WHERE id = $1', [
      hold,
    ]);
    expect(rows[0]?.state).toBe('expired');
  });

  it('a book that expires during the posting is refused, judged by the clock, not the transaction start', async () => {
    const ledger = new PostingService(
      (() => {
        const pool = createPool({ connectionString: db.appUrl, max: 2 });
        pools.push(pool);
        return pool;
      })(),
      {
        onStep: pauseAt('key-claimed', async () => {
          await db.owner.query('UPDATE ledger.books SET expires_at = clock_timestamp() WHERE id = $1', [
            bookIdForClock,
          ]);
        }),
      },
    );
    const made = await service().createBook();
    bookIdForClock = made.bookId;
    expect(
      await ledger.transfer(made.bookId, 'ending', made.accounts.ada, made.accounts.bola, NGN(1)),
    ).toEqual({
      ok: false,
      code: 'BOOK_EXPIRED',
    });
  });

  it('a retry that returns a saved receipt leaves no transaction open on its connection', async () => {
    // One connection, so the retry runs on the same one as the first posting.
    const pool = createPool({ connectionString: db.appUrl, max: 1 });
    pools.push(pool);
    const ledger = new PostingService(pool);
    const { bookId, accounts } = await service().createBook();
    const first = await ledger.transfer(bookId, 'again', accounts.ada, accounts.bola, NGN(1_000));
    const retry = await ledger.transfer(bookId, 'again', accounts.ada, accounts.bola, NGN(1_000));
    expect(JSON.stringify(retry)).toBe(JSON.stringify(first));
    // As ledger_app: Postgres shows another role's session state only to that role or a superuser.
    const { rows } = await db.app.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND usename = 'ledger_app' AND state = 'idle in transaction'`,
    );
    expect(rows[0]?.n).toBe(0);
  });
});

describe('idempotency keys from the caller', () => {
  it('refuses an empty key, one of 256 characters, one with a zero byte and one with a space, as INVALID_KEY', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    for (const key of ['', 'k'.repeat(256), 'a\u0000b', 'a b']) {
      expect(await ledger.transfer(bookId, key, accounts.ada, accounts.bola, NGN(1))).toEqual({
        ok: false,
        code: 'INVALID_KEY',
      });
    }
    expect(logged).toEqual([]);
    expect((await ledger.transfer(bookId, '~'.repeat(255), accounts.ada, accounts.bola, NGN(1))).ok).toBe(
      true,
    );
  });
});
