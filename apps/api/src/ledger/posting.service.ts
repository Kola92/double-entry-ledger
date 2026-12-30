import { createHash, randomBytes } from 'node:crypto';
import { deposit, payout, transfer, type Account, type Posting, type Result } from '@ledger/domain';
import type { Pool, PoolClient } from 'pg';
import { PostingRefused, postingErrorCode, type ErrorLog, type PostingErrorCode } from './errors';
import { requestHash, type Operation } from './request-hash';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The key arrives in an HTTP header: 1 to 255 visible ASCII characters, no spaces or control characters.
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

/**
 * What a posting returns. A retry with the same key gets back the same stored value, so the JSON text is
 * identical too.
 */
export interface Receipt {
  entryId: string;
  kind: Operation['kind'];
  amount: string;
  /** Each touched account straight after the posting, in account id order. Amounts are kobo, as strings. */
  accounts: { id: string; posted: string; held: string }[];
}

export type PostingOutcome = { ok: true; receipt: Receipt } | { ok: false; code: PostingErrorCode };

export interface NewBook {
  bookId: string;
  /** Shown once. Only its SHA-256 is stored. */
  token: string;
  accounts: { cash: string; ada: string; bola: string };
}

export interface PostingOptions {
  /** How long a posting waits for a lock before giving up with BUSY. 10 seconds by default. */
  lockTimeoutMs?: number;
  log?: ErrorLog;
  /**
   * Tests only: called after each step of a posting, so a test can pause one at an exact point. Step
   * names: 'key-claimed', 'balances-locked'.
   */
  onStep?: (step: 'key-claimed' | 'balances-locked') => Promise<void>;
}

/** Ada starts every demo book on exactly NGN 20,000, through a real deposit. */
export const STARTING_BALANCE_KOBO = 2_000_000n;

interface LockedRow {
  account_id: string;
  type: Account['type'];
  posted_minor: string;
  held_minor: string;
}

/**
 * Posts deposits, transfers and payouts, one database transaction each, in this order:
 *
 * 1. Claim the idempotency key. A copy of the same request waits here for the first one.
 * 2. If the key was already there, return its saved response, or KEY_REUSED if the request differs.
 * 3. Check the book hasn't expired.
 * 4. Lock the balance rows, sorted by account id, in one statement.
 * 5. Expire overdue holds on those accounts, then read the balances again.
 * 6. Ask the rules in packages/domain.
 * 7. Write the entry and its lines, and check the database's balance after each line against the rules.
 * 8. Save the response on the key, and commit.
 *
 * The key comes first so that the expired-book cleanup skips this book instead of deadlocking with it:
 * the key's foreign key locks the book row before any balance is touched. A refusal rolls everything
 * back, key included, so a retry is judged afresh.
 */
export class PostingService {
  private readonly lockTimeoutMs: number;
  private readonly log: ErrorLog;

  constructor(
    private readonly pool: Pool,
    private readonly options: PostingOptions = {},
  ) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
    this.log = options.log ?? { error: (message) => console.error(message) };
  }

  deposit(bookId: string, key: string, walletId: string, amount: bigint): Promise<PostingOutcome> {
    return this.post(bookId, key, { kind: 'deposit', walletId, amount });
  }

  transfer(
    bookId: string,
    key: string,
    fromId: string,
    toId: string,
    amount: bigint,
  ): Promise<PostingOutcome> {
    return this.post(bookId, key, { kind: 'transfer', fromId, toId, amount });
  }

  payout(bookId: string, key: string, walletId: string, amount: bigint): Promise<PostingOutcome> {
    return this.post(bookId, key, { kind: 'payout', walletId, amount });
  }

  /**
   * Makes a demo book: cash at bank, Ada and Bola, with Ada on NGN 20,000. Expired books are cleaned up
   * first, in their own transaction. A failed cleanup is logged and the new book is made anyway.
   */
  async createBook(): Promise<NewBook> {
    await this.cleanUpExpiredBooks();
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const book = await client.query<{ id: string }>(
        'INSERT INTO ledger.books (token_hash) VALUES ($1) RETURNING id',
        [tokenHash],
      );
      const bookId = book.rows[0]!.id;
      const account = async (name: string, type: Account['type']): Promise<string> => {
        const { rows } = await client.query<{ id: string }>(
          'INSERT INTO ledger.accounts (book_id, name, type) VALUES ($1, $2, $3) RETURNING id',
          [bookId, name, type],
        );
        return rows[0]!.id;
      };
      const cash = await account('Cash at bank', 'cash_at_bank');
      const ada = await account('Ada', 'wallet');
      const bola = await account('Bola', 'wallet');
      const starting = deposit(
        { id: cash, type: 'cash_at_bank', posted: 0n, held: 0n },
        { id: ada, type: 'wallet', posted: 0n, held: 0n },
        STARTING_BALANCE_KOBO,
      );
      if (!starting.ok) throw new Error(`the starting deposit was refused: ${starting.code}`);
      await writeEntry(client, bookId, starting.value);
      await client.query('COMMIT');
      return { bookId, token, accounts: { cash, ada, bola } };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Removes expired books. Returns how many, or 0 if the cleanup failed (it is logged). */
  async cleanUpExpiredBooks(): Promise<number> {
    try {
      const { rows } = await this.pool.query<{ removed: number }>(
        'SELECT ledger.delete_expired_books() AS removed',
      );
      return rows[0]?.removed ?? 0;
    } catch (error) {
      this.log.error(
        `cleanup of expired books failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return 0;
    }
  }

  private async post(bookId: string, key: string, operation: Operation): Promise<PostingOutcome> {
    const ids = operation.kind === 'transfer' ? [operation.fromId, operation.toId] : [operation.walletId];
    if (!UUID.test(bookId)) return { ok: false, code: 'BOOK_NOT_FOUND' };
    if (!ids.every((id) => UUID.test(id))) return { ok: false, code: 'ACCOUNT_NOT_FOUND' };
    // A bad key is the caller's mistake. Refuse it before taking a connection, so it can't fill the log.
    if (!IDEMPOTENCY_KEY.test(key)) return { ok: false, code: 'INVALID_KEY' };
    const hash = requestHash(operation);

    // A full pool, or a database that can't be reached, means nothing was written. Saying BUSY lets the
    // caller try again. Any failure to get a connection counts, so nothing depends on pg's message text.
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      this.log.error(
        `no database connection for a posting: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return { ok: false, code: 'BUSY' };
    }
    // Set when the connection itself has failed, so it's thrown away instead of going back to the pool.
    let broken = false;
    try {
      await client.query('BEGIN');
      // SET LOCAL lasts until this transaction ends. A posting stuck behind one slow transaction then
      // can't hold a pooled connection for ever.
      await client.query(`SET LOCAL lock_timeout = '${Math.trunc(this.lockTimeoutMs)}ms'`);

      // 1. Claim the key. ON CONFLICT DO NOTHING waits for a copy that's still in flight, then inserts
      //    nothing if that copy committed. A plain INSERT would raise a duplicate-key error instead.
      const claimed = await client.query(
        `INSERT INTO ledger.idempotency_keys (book_id, key, request_hash) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [bookId, key, hash],
      );
      await this.options.onStep?.('key-claimed');

      // 2. Already used: a new statement sees the row the other transaction committed.
      if (claimed.rowCount === 0) {
        const saved = await client.query<{ request_hash: string; response: Receipt | null }>(
          'SELECT request_hash, response FROM ledger.idempotency_keys WHERE book_id = $1 AND key = $2',
          [bookId, key],
        );
        // Ends the transaction before the connection goes back to the pool. Without it, the next posting
        // to use this connection would inherit an open transaction.
        await client.query('ROLLBACK');
        const row = saved.rows[0];
        if (!row || row.request_hash !== hash) return { ok: false, code: 'KEY_REUSED' };
        if (!row.response) throw new Error(`key ${key} was saved without a response`);
        return { ok: true, receipt: row.response };
      }

      // 3. The book must still be live. The cleanup only runs now and then, so the database alone would
      //    still accept postings to an expired book until it's removed.
      const book = await client.query<{ live: boolean }>(
        'SELECT expires_at > clock_timestamp() AS live FROM ledger.books WHERE id = $1',
        [bookId],
      );
      if (!book.rows[0]) throw new PostingRefused('BOOK_NOT_FOUND');
      if (!book.rows[0].live) throw new PostingRefused('BOOK_EXPIRED');

      // 4. Lock the balances in one statement, sorted by Postgres. Two transfers in opposite directions
      //    then always lock in the same order, so neither can hold one row while waiting for the other.
      const cashId = operation.kind === 'transfer' ? null : await this.cashAccount(client, bookId);
      const lockIds = cashId ? [...ids, cashId] : ids;
      const locked = await client.query<LockedRow>(
        `SELECT b.account_id, a.type, b.posted_minor, b.held_minor
           FROM ledger.account_balances b
           JOIN ledger.accounts a ON a.id = b.account_id
          WHERE b.book_id = $1 AND b.account_id = ANY ($2::uuid[])
          ORDER BY b.account_id
            FOR UPDATE OF b`,
        [bookId, lockIds],
      );
      // An account in another book is reported as missing. The caller learns nothing about other books.
      if (locked.rows.length !== new Set(lockIds).size) throw new PostingRefused('ACCOUNT_NOT_FOUND');
      await this.options.onStep?.('balances-locked');

      // 5. Holds that ran out since the last write still count in held_minor. Free them before judging.
      //    clock_timestamp(), not now(): now() is the transaction's start, before any lock wait.
      const expired = await client.query(
        `UPDATE ledger.holds SET state = 'expired'
          WHERE payer_account_id = ANY ($1::uuid[]) AND state = 'active' AND expires_at <= clock_timestamp()`,
        [lockIds],
      );
      const rows =
        (expired.rowCount ?? 0) > 0
          ? (
              await client.query<LockedRow>(
                `SELECT b.account_id, a.type, b.posted_minor, b.held_minor
                   FROM ledger.account_balances b JOIN ledger.accounts a ON a.id = b.account_id
                  WHERE b.account_id = ANY ($1::uuid[])
                  ORDER BY b.account_id`,
                [lockIds],
              )
            ).rows
          : locked.rows;
      const accounts = new Map<string, Account>(
        rows.map((row) => [
          row.account_id,
          {
            id: row.account_id,
            type: row.type,
            posted: BigInt(row.posted_minor),
            held: BigInt(row.held_minor),
          },
        ]),
      );
      const get = (id: string): Account => {
        const account = accounts.get(id);
        if (!account) throw new PostingRefused('ACCOUNT_NOT_FOUND');
        return account;
      };

      // 6. The rules decide. Nothing has been written yet apart from the key.
      const decided: Result<Posting> =
        operation.kind === 'deposit'
          ? deposit(get(cashId!), get(operation.walletId), operation.amount)
          : operation.kind === 'payout'
            ? payout(get(operation.walletId), get(cashId!), operation.amount)
            : transfer(get(operation.fromId), get(operation.toId), operation.amount);
      if (!decided.ok) throw new PostingRefused(decided.code);

      // 7. Write it. The triggers move the balances.
      const entryId = await writeEntry(client, bookId, decided.value);

      // 8. Save the response, then commit. The key and the entry commit together, or not at all.
      const receipt: Receipt = {
        entryId,
        kind: operation.kind,
        amount: operation.amount.toString(),
        accounts: [...decided.value.accounts]
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .map((account) => ({
            id: account.id,
            posted: account.posted.toString(),
            held: account.held.toString(),
          })),
      };
      // The answer is the stored value, not the object built above. jsonb keeps keys in its own order,
      // so this is the only way the first answer and every retry are the same text.
      const stored = await client.query<{ response: Receipt }>(
        'UPDATE ledger.idempotency_keys SET response = $3 WHERE book_id = $1 AND key = $2 RETURNING response',
        [bookId, key, JSON.stringify(receipt)],
      );
      await client.query('COMMIT');
      return { ok: true, receipt: stored.rows[0]!.response };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true;
      }
      return { ok: false, code: postingErrorCode(error, this.log) };
    } finally {
      // Every path gives the connection back, a refusal included. A leak here empties the pool. A
      // connection that couldn't even roll back is closed instead of reused.
      client.release(broken);
    }
  }

  private async cashAccount(client: PoolClient, bookId: string): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      "SELECT id FROM ledger.accounts WHERE book_id = $1 AND type = 'cash_at_bank' ORDER BY id LIMIT 1",
      [bookId],
    );
    if (!rows[0]) throw new PostingRefused('ACCOUNT_NOT_FOUND');
    return rows[0].id;
  }
}

/**
 * Writes the entry and its lines. After each line, the database's balance must equal the one the rules
 * worked out. If they differ, the two copies of the rules disagree, and nothing is committed.
 */
export async function writeEntry(
  client: Pick<PoolClient, 'query'>,
  bookId: string,
  posting: Posting,
): Promise<string> {
  const entry = await client.query<{ id: string }>(
    'INSERT INTO ledger.journal_entries (book_id, kind) VALUES ($1, $2) RETURNING id',
    [bookId, posting.kind],
  );
  const entryId = entry.rows[0]!.id;
  for (const line of posting.lines) {
    const written = await client.query<{ balance_after_minor: string }>(
      `INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor)
       VALUES ($1, $2, $3, $4, $5) RETURNING balance_after_minor`,
      [bookId, entryId, line.accountId, line.side, line.amount.toString()],
    );
    const expected = posting.accounts.find((account) => account.id === line.accountId)?.posted;
    const actual = BigInt(written.rows[0]!.balance_after_minor);
    if (expected !== actual) {
      throw new Error(
        `account ${line.accountId}: the database says ${actual} kobo after the line, the rules say ${String(expected)}`,
      );
    }
  }
  return entryId;
}
