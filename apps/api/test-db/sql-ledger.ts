import type { Client } from 'pg';
import { inTransaction, tokenHash } from './helpers';

// Plain SQL for each movement, run as ledger_app. Step 4's posting code does the same writes with
// locks and refusal codes. Here the point is what the database itself allows.

export type Side = 'debit' | 'credit';
export interface SqlLine {
  accountId: string;
  side: Side;
  amount: bigint;
}
export interface Balance {
  posted: bigint;
  held: bigint;
}

export class SqlLedger {
  constructor(private readonly db: Client) {}

  async book(): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      'INSERT INTO ledger.books (token_hash) VALUES ($1) RETURNING id',
      [tokenHash()],
    );
    return rows[0]!.id;
  }

  async account(bookId: string, name: string, type: 'wallet' | 'cash_at_bank'): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      'INSERT INTO ledger.accounts (book_id, name, type) VALUES ($1, $2, $3) RETURNING id',
      [bookId, name, type],
    );
    return rows[0]!.id;
  }

  /** Inserts the entry row only, inside whatever transaction is open. */
  async entry(
    bookId: string,
    kind: string,
    reversesEntryId: string | null = null,
    holdId: string | null = null,
  ): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      'INSERT INTO ledger.journal_entries (book_id, kind, reverses_entry_id, hold_id) VALUES ($1, $2, $3, $4) RETURNING id',
      [bookId, kind, reversesEntryId, holdId],
    );
    return rows[0]!.id;
  }

  /** Inserts one line, inside whatever transaction is open. */
  async line(bookId: string, entryId: string, line: SqlLine): Promise<void> {
    await this.db.query(
      'INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor) VALUES ($1, $2, $3, $4, $5)',
      [bookId, entryId, line.accountId, line.side, line.amount.toString()],
    );
  }

  /** One entry and its lines, in one transaction. */
  async post(
    bookId: string,
    kind: string,
    lines: SqlLine[],
    reversesEntryId: string | null = null,
  ): Promise<string> {
    return inTransaction(this.db, async () => {
      const entryId = await this.entry(bookId, kind, reversesEntryId);
      for (const line of lines) await this.line(bookId, entryId, line);
      return entryId;
    });
  }

  deposit(bookId: string, cash: string, wallet: string, amount: bigint): Promise<string> {
    return this.post(bookId, 'deposit', [
      { accountId: cash, side: 'debit', amount },
      { accountId: wallet, side: 'credit', amount },
    ]);
  }

  transfer(bookId: string, from: string, to: string, amount: bigint): Promise<string> {
    return this.post(bookId, 'transfer', [
      { accountId: from, side: 'debit', amount },
      { accountId: to, side: 'credit', amount },
    ]);
  }

  payout(bookId: string, wallet: string, cash: string, amount: bigint): Promise<string> {
    return this.post(bookId, 'payout', [
      { accountId: wallet, side: 'debit', amount },
      { accountId: cash, side: 'credit', amount },
    ]);
  }

  /** The mirror entry: every line of the original with its side swapped. */
  async reverse(bookId: string, entryId: string): Promise<string> {
    const { rows } = await this.db.query<{ account_id: string; direction: Side; amount_minor: string }>(
      'SELECT account_id, direction, amount_minor FROM ledger.postings WHERE entry_id = $1 ORDER BY id',
      [entryId],
    );
    const lines = rows.map((row) => ({
      accountId: row.account_id,
      side: row.direction === 'debit' ? ('credit' as const) : ('debit' as const),
      amount: BigInt(row.amount_minor),
    }));
    return this.post(bookId, 'reversal', lines, entryId);
  }

  async placeHold(
    bookId: string,
    payer: string,
    receiver: string,
    amount: bigint,
    expiresInMs = 3_600_000,
  ): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5 / 1000.0)) RETURNING id`,
      [bookId, payer, receiver, amount.toString(), expiresInMs],
    );
    return rows[0]!.id;
  }

  /**
   * Capture updates the hold first, then writes the lines. Releasing the hold frees the money, and the
   * lines then spend it. The other way round, the money is briefly both held and gone, and the balance
   * CHECK refuses a capture of the whole balance.
   */
  async capture(bookId: string, holdId: string, amount: bigint): Promise<string> {
    return inTransaction(this.db, async () => {
      const hold = await this.lockHold(holdId);
      await this.db.query("UPDATE ledger.holds SET state = 'captured', captured_minor = $2 WHERE id = $1", [
        holdId,
        amount.toString(),
      ]);
      const entryId = await this.entry(bookId, 'capture', null, holdId);
      await this.line(bookId, entryId, { accountId: hold.payer, side: 'debit', amount });
      await this.line(bookId, entryId, { accountId: hold.receiver, side: 'credit', amount });
      return entryId;
    });
  }

  async release(holdId: string): Promise<void> {
    await inTransaction(this.db, async () => {
      await this.lockHold(holdId);
      await this.db.query("UPDATE ledger.holds SET state = 'released' WHERE id = $1", [holdId]);
    });
  }

  async expire(holdId: string): Promise<void> {
    await this.db.query("UPDATE ledger.holds SET state = 'expired' WHERE id = $1", [holdId]);
  }

  /** Locks the payer's and receiver's balance rows in id order, then the hold row. */
  private async lockHold(holdId: string): Promise<{ payer: string; receiver: string }> {
    const { rows } = await this.db.query<{ payer: string; receiver: string }>(
      'SELECT payer_account_id AS payer, receiver_account_id AS receiver FROM ledger.holds WHERE id = $1',
      [holdId],
    );
    const hold = rows[0];
    if (!hold) throw new Error(`no hold ${holdId}`);
    await this.db.query(
      'SELECT account_id FROM ledger.account_balances WHERE account_id IN ($1, $2) ORDER BY account_id FOR UPDATE',
      [hold.payer, hold.receiver],
    );
    await this.db.query('SELECT id FROM ledger.holds WHERE id = $1 FOR UPDATE', [holdId]);
    return hold;
  }

  async balance(accountId: string): Promise<Balance> {
    const { rows } = await this.db.query<{ posted_minor: string; held_minor: string }>(
      'SELECT posted_minor, held_minor FROM ledger.account_balances WHERE account_id = $1',
      [accountId],
    );
    const row = rows[0];
    if (!row) throw new Error(`no balance row for ${accountId}`);
    return { posted: BigInt(row.posted_minor), held: BigInt(row.held_minor) };
  }
}
