import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDatabase, inTransaction, tokenHash, type TestDatabase } from './helpers';
import { SqlLedger } from './sql-ledger';

// What the vault must still let through. A schema that refuses everything would pass every attack test.

let db: TestDatabase;
let sql: SqlLedger;
let book: string;
let cash: string;

async function wallet(name: string): Promise<string> {
  return sql.account(book, name, 'wallet');
}

beforeAll(async () => {
  db = await freshDatabase('allowed');
  sql = new SqlLedger(db.app);
  book = await sql.book();
  cash = await sql.account(book, 'Cash at bank', 'cash_at_bank');
});
afterAll(async () => {
  await db?.drop();
});

describe('allowed', () => {
  it('makes each balance row at zero when the account is made', async () => {
    const ada = await wallet('Ada');
    const { rows } = await db.app.query(
      'SELECT book_id, posted_minor, held_minor, allow_negative FROM ledger.account_balances WHERE account_id = $1',
      [ada],
    );
    expect(rows).toEqual([{ book_id: book, posted_minor: '0', held_minor: '0', allow_negative: false }]);
    const { rows: cashRow } = await db.app.query(
      'SELECT allow_negative FROM ledger.account_balances WHERE account_id = $1',
      [cash],
    );
    expect(cashRow).toEqual([{ allow_negative: true }]);
  });

  it('posts a deposit: both accounts grow, and each line records the balance after it', async () => {
    const ada = await wallet('Ada');
    const before = (await sql.balance(cash)).posted;
    const entry = await sql.deposit(book, cash, ada, 2_000_000n);
    expect(await sql.balance(ada)).toEqual({ posted: 2_000_000n, held: 0n });
    expect((await sql.balance(cash)).posted).toBe(before + 2_000_000n);
    const { rows } = await db.app.query(
      'SELECT account_id, balance_after_minor FROM ledger.postings WHERE entry_id = $1 ORDER BY id',
      [entry],
    );
    expect(rows).toEqual([
      { account_id: cash, balance_after_minor: (before + 2_000_000n).toString() },
      { account_id: ada, balance_after_minor: '2000000' },
    ]);
  });

  it('gives each entry its own transaction id and a time the app did not choose', async () => {
    const ada = await wallet('Ada');
    const first = await sql.deposit(book, cash, ada, 1n);
    const second = await sql.deposit(book, cash, ada, 1n);
    const { rows } = await db.app.query<{ different: boolean }>(
      'SELECT (SELECT created_xid FROM ledger.journal_entries WHERE id = $1) <> (SELECT created_xid FROM ledger.journal_entries WHERE id = $2) AS different',
      [first, second],
    );
    expect(rows[0]?.different).toBe(true);
  });

  it('posts a three-line entry', async () => {
    const ada = await wallet('Ada');
    const bola = await wallet('Bola');
    const chidi = await wallet('Chidi');
    await sql.deposit(book, cash, ada, 5_000n);
    await sql.post(book, 'transfer', [
      { accountId: ada, side: 'debit', amount: 5_000n },
      { accountId: bola, side: 'credit', amount: 3_000n },
      { accountId: chidi, side: 'credit', amount: 2_000n },
    ]);
    expect((await sql.balance(ada)).posted).toBe(0n);
    expect((await sql.balance(bola)).posted).toBe(3_000n);
    expect((await sql.balance(chidi)).posted).toBe(2_000n);
  });

  it('posts an entry that recovers from a failed line with a savepoint', async () => {
    const ada = await wallet('Ada');
    const bola = await wallet('Bola');
    await sql.deposit(book, cash, ada, 1_000n);
    await inTransaction(db.app, async () => {
      const entry = await sql.entry(book, 'transfer');
      await db.app.query('SAVEPOINT try_big');
      // Too much: the balance CHECK refuses it, and only the savepoint is rolled back.
      await expect(sql.line(book, entry, { accountId: ada, side: 'debit', amount: 1_001n })).rejects.toThrow(
        'account_balances_available_not_negative',
      );
      await db.app.query('ROLLBACK TO SAVEPOINT try_big');
      await sql.line(book, entry, { accountId: ada, side: 'debit', amount: 1_000n });
      await sql.line(book, entry, { accountId: bola, side: 'credit', amount: 1_000n });
    });
    expect((await sql.balance(ada)).posted).toBe(0n);
    expect((await sql.balance(bola)).posted).toBe(1_000n);
  });

  it('locks balance rows with SELECT ... FOR UPDATE', async () => {
    const ada = await wallet('Ada');
    const { rows } = await inTransaction(db.app, () =>
      db.app.query<{ account_id: string }>(
        'SELECT account_id FROM ledger.account_balances WHERE account_id = $1 FOR UPDATE',
        [ada],
      ),
    );
    expect(rows).toEqual([{ account_id: ada }]);
  });

  it('captures a hold on the whole balance, with the hold updated before the lines', async () => {
    const ada = await wallet('Ada');
    const hotel = await wallet('Hotel');
    await sql.deposit(book, cash, ada, 500_000n);
    const hold = await sql.placeHold(book, ada, hotel, 500_000n);
    expect(await sql.balance(ada)).toEqual({ posted: 500_000n, held: 500_000n });
    await sql.capture(book, hold, 500_000n);
    expect(await sql.balance(ada)).toEqual({ posted: 0n, held: 0n });
    expect((await sql.balance(hotel)).posted).toBe(500_000n);
  });

  it('captures part of a hold and frees the rest, or releases it whole', async () => {
    const ada = await wallet('Ada');
    const hotel = await wallet('Hotel');
    await sql.deposit(book, cash, ada, 1_000_000n);
    const part = await sql.placeHold(book, ada, hotel, 500_000n);
    await sql.capture(book, part, 300_000n);
    expect(await sql.balance(ada)).toEqual({ posted: 700_000n, held: 0n });
    const whole = await sql.placeHold(book, ada, hotel, 200_000n);
    await sql.release(whole);
    expect(await sql.balance(ada)).toEqual({ posted: 700_000n, held: 0n });
  });

  it('cleans up an expired book with everything in it, and leaves other books alone', async () => {
    const doomed = await sql.book();
    const keep = book;
    const cashDoomed = await sql.account(doomed, 'Cash at bank', 'cash_at_bank');
    const ada = await sql.account(doomed, 'Ada', 'wallet');
    const bola = await sql.account(doomed, 'Bola', 'wallet');
    await sql.deposit(doomed, cashDoomed, ada, 10_000n);
    const transfer = await sql.transfer(doomed, ada, bola, 1_000n);
    await sql.reverse(doomed, transfer);
    const captured = await sql.placeHold(doomed, ada, bola, 2_000n);
    await sql.capture(doomed, captured, 2_000n);
    await sql.placeHold(doomed, ada, bola, 3_000n);
    await db.app.query(
      'INSERT INTO ledger.idempotency_keys (book_id, key, request_hash) VALUES ($1, $2, $3)',
      [doomed, 'k', tokenHash()],
    );
    const keptPostings = await db.app.query(
      'SELECT count(*)::int AS n FROM ledger.postings WHERE book_id = $1',
      [keep],
    );

    // Only the owner can move a book's expiry. Here it stands in for 24 hours passing.
    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      doomed,
    ]);
    const { rows } = await db.app.query<{ removed: number }>(
      'SELECT ledger.delete_expired_books() AS removed',
    );
    expect(rows[0]?.removed).toBe(1);

    for (const table of [
      'idempotency_keys',
      'postings',
      'holds',
      'journal_entries',
      'account_balances',
      'accounts',
    ]) {
      const left = await db.app.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ledger.${table} WHERE book_id = $1`,
        [doomed],
      );
      expect({ table, left: left.rows[0]?.n }).toEqual({ table, left: 0 });
    }
    const gone = await db.app.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM ledger.books WHERE id = $1',
      [doomed],
    );
    expect(gone.rows[0]?.n).toBe(0);
    const stillThere = await db.app.query(
      'SELECT count(*)::int AS n FROM ledger.postings WHERE book_id = $1',
      [keep],
    );
    expect(stillThere.rows[0]).toEqual(keptPostings.rows[0]);
  });

  it('runs no function but cleanup: every other function is closed to PUBLIC', async () => {
    const { rows } = await db.app.query<{ name: string }>(
      `SELECT p.proname AS name FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ledger' AND has_function_privilege('ledger_app', p.oid, 'EXECUTE') ORDER BY 1`,
    );
    expect(rows.map((row) => row.name)).toEqual(['delete_expired_books']);
  });

  it('defines every function with an empty search_path, and only the writers run as the owner', async () => {
    const { rows } = await db.app.query<{ name: string; definer: boolean; config: string[] | null }>(
      `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config
         FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ledger' ORDER BY 1`,
    );
    for (const row of rows)
      expect({ name: row.name, config: row.config }).toEqual({ name: row.name, config: ['search_path=""'] });
    expect(rows.filter((row) => row.definer).map((row) => row.name)).toEqual([
      'apply_hold',
      'apply_posting',
      'create_balance_row',
      'delete_expired_books',
    ]);
  });
});
