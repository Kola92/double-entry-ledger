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
    for (const outcome of outcomes) expect(outcome).toEqual(outcomes[0]);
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
      300,
    );
    expect(await ledger.transfer(bookId, 'before', accounts.ada, accounts.bola, NGN(1_000))).toEqual({
      ok: false,
      code: 'INSUFFICIENT_FUNDS',
    });
    await db.app.query('SELECT pg_sleep(0.4)');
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
