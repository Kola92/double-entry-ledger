import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectRefused, freshDatabase, inTransaction, tokenHash, type TestDatabase } from './helpers';
import { SqlLedger } from './sql-ledger';

// Every attack in the step 3 list, run as ledger_app on its own connection. Each one checks the reason
// it was refused, not only that it was. A wallet is always funded first, so a refusal can't come from
// a lack of money unless that is the point of the test.

let db: TestDatabase;
let sql: SqlLedger;
let book: string;
let cash: string;
let otherBook: string;
let eve: string;

/** A new wallet in the main book with this much money on it. */
async function funded(amount: bigint, name = 'wallet'): Promise<string> {
  const id = await sql.account(book, name, 'wallet');
  if (amount > 0n) await sql.deposit(book, cash, id, amount);
  return id;
}

beforeAll(async () => {
  db = await freshDatabase('attacks');
  sql = new SqlLedger(db.app);
  book = await sql.book();
  cash = await sql.account(book, 'Cash at bank', 'cash_at_bank');
  otherBook = await sql.book();
  eve = await sql.account(otherBook, 'Eve', 'wallet');
});
afterAll(async () => {
  await db?.drop();
});

describe('the commit-time check', () => {
  it('refuses an entry with no lines', async () => {
    await expectRefused(
      inTransaction(db.app, () => sql.entry(book, 'transfer')),
      'LG001',
      { message: /has 0 line\(s\), and an entry needs at least 2/ },
    );
  });

  it('refuses an entry with one line', async () => {
    const ada = await funded(10_000n);
    await expectRefused(
      inTransaction(db.app, async () => {
        const entry = await sql.entry(book, 'payout');
        await sql.line(book, entry, { accountId: ada, side: 'debit', amount: 5n });
      }),
      'LG001',
      { message: /has 1 line\(s\)/ },
    );
    expect((await sql.balance(ada)).posted).toBe(10_000n);
  });

  it('refuses debits 5 and credits 4, with plenty of money in the wallet', async () => {
    const ada = await funded(10_000n);
    const bola = await funded(0n);
    await expectRefused(
      sql.post(book, 'transfer', [
        { accountId: ada, side: 'debit', amount: 5n },
        { accountId: bola, side: 'credit', amount: 4n },
      ]),
      'LG001',
      { message: /is unbalanced: debits 5 and credits 4/ },
    );
    expect(await sql.balance(ada)).toEqual({ posted: 10_000n, held: 0n });
  });
});

describe('the line trigger on its own', () => {
  it('catches an unbalanced entry even with the entry trigger switched off', async () => {
    // Normally both triggers check every entry, so this one never gets to refuse anything first. The
    // owner switches the entry trigger off inside the transaction to show that the line trigger works
    // alone. The refusal rolls the switch back too.
    const ada = await funded(10_000n);
    const bola = await funded(0n);
    const owner = new SqlLedger(db.owner);
    await expectRefused(
      inTransaction(db.owner, async () => {
        await db.owner.query('ALTER TABLE ledger.journal_entries DISABLE TRIGGER journal_entries_balanced');
        const entry = await owner.entry(book, 'transfer');
        await owner.line(book, entry, { accountId: ada, side: 'debit', amount: 5n });
        await owner.line(book, entry, { accountId: bola, side: 'credit', amount: 4n });
      }),
      'LG001',
      { message: /is unbalanced: debits 5 and credits 4/ },
    );
    const { rows } = await db.owner.query<{ enabled: string }>(
      "SELECT tgenabled AS enabled FROM pg_catalog.pg_trigger WHERE tgname = 'journal_entries_balanced'",
    );
    expect(rows).toEqual([{ enabled: 'O' }]);
  });
});

describe('the closed-entry check', () => {
  it('refuses a balanced pair added to an entry from an earlier transaction', async () => {
    const ada = await funded(10_000n);
    const bola = await funded(0n);
    const old = await sql.transfer(book, ada, bola, 100n);
    await expectRefused(
      inTransaction(db.app, async () => {
        await sql.line(book, old, { accountId: ada, side: 'debit', amount: 1_000n });
        await sql.line(book, old, { accountId: bola, side: 'credit', amount: 1_000n });
      }),
      'LG002',
      { message: /was made in an earlier transaction and is closed to new lines/ },
    );
    expect((await sql.balance(ada)).posted).toBe(9_900n);
  });
});

describe('the balance CHECK', () => {
  it('refuses an overdraft of 1 kobo, and allows the exact balance', async () => {
    const ada = await funded(10_000n);
    const bola = await funded(0n);
    await expectRefused(sql.transfer(book, ada, bola, 10_001n), '23514', {
      constraint: 'account_balances_available_not_negative',
    });
    await sql.transfer(book, ada, bola, 10_000n);
    expect((await sql.balance(ada)).posted).toBe(0n);
  });

  it('refuses a hold for more than is available', async () => {
    const ada = await funded(10_000n);
    const hotel = await funded(0n);
    await sql.placeHold(book, ada, hotel, 6_000n);
    await expectRefused(sql.placeHold(book, ada, hotel, 4_001n), '23514', {
      constraint: 'account_balances_available_not_negative',
    });
    expect(await sql.balance(ada)).toEqual({ posted: 10_000n, held: 6_000n });
  });

  it('refuses held below zero even from the owner, who can write the column', async () => {
    const ada = await funded(10_000n);
    await expectRefused(
      db.owner.query(
        'UPDATE ledger.account_balances SET held_minor = -5000, posted_minor = -5000 WHERE account_id = $1',
        [ada],
      ),
      '23514',
      { constraint: 'account_balances_held_not_negative' },
    );
  });

  it('refuses a payout over the cap for its amount, not as an overdraft', async () => {
    // The row's own CHECK runs after the trigger has moved the balance, so the trigger checks the amount first.
    const ada = await funded(10_000n);
    await expectRefused(sql.payout(book, ada, cash, 100_000_000_001n), '23514', {
      constraint: 'postings_amount_in_range',
      message: /outside 1 kobo to NGN 1 billion/,
    });
  });

  it('refuses a line over the NGN 1 billion cap, and a line of 0', async () => {
    const big = 100_000_000_001n;
    await expectRefused(sql.deposit(book, cash, await funded(0n), big), '23514', {
      constraint: 'postings_amount_in_range',
    });
    await expectRefused(sql.deposit(book, cash, await funded(0n), 0n), '23514', {
      constraint: 'postings_amount_in_range',
    });
  });
});

describe('the foreign keys that include book_id', () => {
  it("refuses a line on another visitor's account", async () => {
    const ada = await funded(10_000n);
    await expectRefused(sql.transfer(book, ada, eve, 100n), '23503', {
      constraint: 'postings_account_same_book',
    });
    expect((await sql.balance(eve)).posted).toBe(0n);
  });

  it("refuses a line that names another visitor's entry", async () => {
    const ada = await funded(10_000n);
    const bola = await funded(0n);
    const mine = await sql.transfer(book, ada, bola, 100n);
    await expectRefused(
      inTransaction(db.app, () => sql.line(otherBook, mine, { accountId: eve, side: 'credit', amount: 1n })),
      // The entry was made in an earlier transaction, so the closed-entry check fires first. Make it in
      // this transaction instead to reach the foreign key.
      'LG002',
      {},
    );
    await expectRefused(
      inTransaction(db.app, async () => {
        const entry = await sql.entry(book, 'transfer');
        await sql.line(otherBook, entry, { accountId: eve, side: 'credit', amount: 1n });
      }),
      '23503',
      { constraint: 'postings_entry_same_book' },
    );
  });

  it("refuses a hold or a reversal that reaches into another visitor's book", async () => {
    const ada = await funded(10_000n);
    await expectRefused(sql.placeHold(book, ada, eve, 100n), '23503', {
      constraint: 'holds_receiver_same_book',
    });
    const deposit = await sql.deposit(book, cash, await funded(0n), 100n);
    await expectRefused(
      inTransaction(db.app, () => sql.entry(otherBook, 'reversal', deposit)),
      '23503',
      { constraint: 'journal_entries_reversal_same_book' },
    );
  });
});

describe('what the app role is not allowed to do', () => {
  const denied = (table: string) => ({ message: `permission denied for table ${table}` });

  it('cannot set or insert a balance', async () => {
    const ada = await funded(10_000n);
    await expectRefused(
      db.app.query('UPDATE ledger.account_balances SET posted_minor = 100000000 WHERE account_id = $1', [
        ada,
      ]),
      '42501',
      denied('account_balances'),
    );
    await expectRefused(
      db.app.query('UPDATE ledger.account_balances SET held_minor = 0 WHERE account_id = $1', [ada]),
      '42501',
      denied('account_balances'),
    );
    await expectRefused(
      db.app.query(
        'INSERT INTO ledger.account_balances (account_id, book_id, posted_minor, held_minor, allow_negative) VALUES (gen_random_uuid(), $1, 100000000, 0, true)',
        [book],
      ),
      '42501',
      denied('account_balances'),
    );
  });

  it('cannot choose created_xid, created_at, expires_at or balance_after_minor', async () => {
    await expectRefused(
      db.app.query(
        "INSERT INTO ledger.journal_entries (book_id, kind, created_xid) VALUES ($1, 'transfer', '1')",
        [book],
      ),
      '42501',
      denied('journal_entries'),
    );
    await expectRefused(
      db.app.query(
        "INSERT INTO ledger.journal_entries (book_id, kind, created_at) VALUES ($1, 'transfer', now())",
        [book],
      ),
      '42501',
      denied('journal_entries'),
    );
    await expectRefused(
      db.app.query("INSERT INTO ledger.books (token_hash, expires_at) VALUES ($1, '2099-01-01')", [
        tokenHash(),
      ]),
      '42501',
      denied('books'),
    );
    await expectRefused(
      db.app.query("UPDATE ledger.books SET expires_at = '2099-01-01' WHERE id = $1", [book]),
      '42501',
      denied('books'),
    );
    const ada = await funded(10_000n);
    await expectRefused(
      inTransaction(db.app, async () => {
        const entry = await sql.entry(book, 'payout');
        await db.app.query(
          "INSERT INTO ledger.postings (book_id, entry_id, account_id, direction, amount_minor, balance_after_minor) VALUES ($1, $2, $3, 'debit', 1, 999)",
          [book, entry, ada],
        );
      }),
      '42501',
      denied('postings'),
    );
  });

  it('cannot edit, delete or truncate entries or lines', async () => {
    const ada = await funded(10_000n);
    const entry = await sql.payout(book, ada, cash, 100n);
    const attempts: [string, string][] = [
      ["UPDATE ledger.journal_entries SET kind = 'deposit' WHERE id = $1", 'journal_entries'],
      ['DELETE FROM ledger.journal_entries WHERE id = $1', 'journal_entries'],
      ['UPDATE ledger.postings SET amount_minor = 1 WHERE entry_id = $1', 'postings'],
      ['DELETE FROM ledger.postings WHERE entry_id = $1', 'postings'],
      ['DELETE FROM ledger.holds WHERE id = $1', 'holds'],
      ['DELETE FROM ledger.accounts WHERE id = $1', 'accounts'],
      ['DELETE FROM ledger.books WHERE id = $1', 'books'],
    ];
    for (const [statement, table] of attempts) {
      await expectRefused(db.app.query(statement, [entry]), '42501', denied(table));
    }
    await expectRefused(db.app.query('TRUNCATE ledger.postings'), '42501', denied('postings'));
    await expectRefused(db.app.query('TRUNCATE ledger.journal_entries'), '42501', denied('journal_entries'));
    expect((await sql.balance(ada)).posted).toBe(9_900n);
  });

  it('cannot switch the triggers off, or run the trigger functions itself', async () => {
    await expectRefused(db.app.query("SET session_replication_role = 'replica'"), '42501', {
      message: 'permission denied to set parameter "session_replication_role"',
    });
    await expectRefused(db.app.query('ALTER TABLE ledger.postings DISABLE TRIGGER USER'), '42501', {
      message: 'must be owner of table postings',
    });
    await expectRefused(db.app.query('SELECT ledger.create_balance_row()'), '42501', {
      message: 'permission denied for function create_balance_row',
    });
  });
});

describe('holds', () => {
  it('cannot move a captured hold back to active, or change its amount', async () => {
    const ada = await funded(10_000n);
    const hotel = await funded(0n);
    const hold = await sql.placeHold(book, ada, hotel, 5_000n);
    await sql.capture(book, hold, 3_000n);

    await expectRefused(
      db.app.query("UPDATE ledger.holds SET state = 'active', captured_minor = 0 WHERE id = $1", [hold]),
      'LG004',
      { message: /cannot move from captured to active/ },
    );
    await expectRefused(
      db.app.query("UPDATE ledger.holds SET state = 'released', captured_minor = 0 WHERE id = $1", [hold]),
      'LG004',
      { message: /cannot move from captured to released/ },
    );
    // The app has no right to the amount column at all. The owner does, and the trigger stops it.
    await expectRefused(
      db.app.query('UPDATE ledger.holds SET amount_minor = 1 WHERE id = $1', [hold]),
      '42501',
      {
        message: 'permission denied for table holds',
      },
    );
    await expectRefused(
      db.owner.query('UPDATE ledger.holds SET amount_minor = 1 WHERE id = $1', [hold]),
      'LG005',
      {
        message: /only its state and captured amount can change/,
      },
    );
    await expectRefused(
      db.owner.query("UPDATE ledger.holds SET expires_at = expires_at + interval '1 day' WHERE id = $1", [
        hold,
      ]),
      'LG005',
      {},
    );
    expect(await sql.balance(ada)).toEqual({ posted: 7_000n, held: 0n });
  });

  it('cannot be placed in a non-active state, or with state and captured amount chosen', async () => {
    const ada = await funded(10_000n);
    const hotel = await funded(0n);
    await expectRefused(
      db.app.query(
        "INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at, state) VALUES ($1, $2, $3, 1, now() + interval '1 hour', 'released')",
        [book, ada, hotel],
      ),
      '42501',
      { message: 'permission denied for table holds' },
    );
    await expectRefused(
      db.owner.query(
        "INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at, state) VALUES ($1, $2, $3, 1, now() + interval '1 hour', 'released')",
        [book, ada, hotel],
      ),
      'LG004',
      { message: /a new hold must be active/ },
    );
  });

  it('refuses a hold to cash at bank, a hold to yourself, and a capture over the hold', async () => {
    const ada = await funded(10_000n);
    const hotel = await funded(0n);
    await expectRefused(sql.placeHold(book, ada, cash, 100n), 'LG007', {
      message: 'a hold must name two wallets',
    });
    await expectRefused(sql.placeHold(book, ada, ada, 100n), '23514', { constraint: 'holds_two_wallets' });
    const hold = await sql.placeHold(book, ada, hotel, 5_000n);
    await expectRefused(sql.capture(book, hold, 5_001n), '23514', { constraint: 'holds_captured_amount' });
    await expectRefused(sql.capture(book, hold, 0n), '23514', { constraint: 'holds_captured_amount' });
    expect(await sql.balance(ada)).toEqual({ posted: 10_000n, held: 5_000n });
  });

  it('can be captured or released only before it expires, and expired only after', async () => {
    const ada = await funded(10_000n);
    const hotel = await funded(0n);
    const soon = await sql.placeHold(book, ada, hotel, 1_000n, 300);
    await expectRefused(sql.expire(soon), 'LG006', { message: /does not expire until/ });
    await db.app.query('SELECT pg_sleep(0.4)');
    await expectRefused(sql.capture(book, soon, 1_000n), 'LG006', { message: /can no longer be captured/ });
    await expectRefused(sql.release(soon), 'LG006', { message: /can no longer be released/ });
    expect((await sql.balance(ada)).held).toBe(1_000n);
    await sql.expire(soon);
    expect(await sql.balance(ada)).toEqual({ posted: 10_000n, held: 0n });
    await expectRefused(sql.expire(soon), 'LG004', { message: /cannot move from expired to expired/ });
  });
});

describe('reversals', () => {
  it('refuses reversing twice, and reversing a reversal', async () => {
    const ada = await funded(10_000n);
    const bola = await funded(0n);
    const original = await sql.transfer(book, ada, bola, 2_500n);
    const reversal = await sql.reverse(book, original);
    expect(await sql.balance(ada)).toEqual({ posted: 10_000n, held: 0n });

    await expectRefused(sql.reverse(book, original), '23505', {
      constraint: 'journal_entries_reversed_once',
    });
    await expectRefused(sql.reverse(book, reversal), 'LG003', {
      message: /is itself a reversal, and a reversal cannot be reversed/,
    });
  });

  it('refuses a reversal that names no entry, and an ordinary entry that names one', async () => {
    const entry = await sql.deposit(book, cash, await funded(0n), 100n);
    await expectRefused(
      inTransaction(db.app, () => sql.entry(book, 'reversal')),
      '23514',
      {
        constraint: 'journal_entries_reversal_names_target',
      },
    );
    await expectRefused(
      inTransaction(db.app, () => sql.entry(book, 'transfer', entry)),
      '23514',
      {
        constraint: 'journal_entries_reversal_names_target',
      },
    );
  });

  it('refuses a reversal that would overdraw the receiver', async () => {
    const ada = await funded(10_000n);
    const bola = await funded(0n);
    const original = await sql.transfer(book, ada, bola, 2_500n);
    await sql.payout(book, bola, cash, 2_000n);
    await expectRefused(sql.reverse(book, original), '23514', {
      constraint: 'account_balances_available_not_negative',
    });
  });
});

describe('format and time checks', () => {
  it('refuses a token hash that is not 64 lowercase hex characters', async () => {
    for (const bad of ['abc', 'A'.repeat(64), `${'a'.repeat(63)}g`, 'a'.repeat(65)]) {
      await expectRefused(db.app.query('INSERT INTO ledger.books (token_hash) VALUES ($1)', [bad]), '23514', {
        constraint: 'books_token_hash_check',
      });
    }
  });

  it('refuses a hold that expires at or before the moment it is made', async () => {
    const ada = await funded(10_000n);
    const hotel = await funded(0n);
    const insert = (expiresAt: string) =>
      inTransaction(db.app, () =>
        db.app.query(
          `INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at)
           VALUES ($1, $2, $3, 100, ${expiresAt})`,
          [book, ada, hotel],
        ),
      );
    // created_at is now(), the start of the transaction, so now() itself is the boundary.
    await expectRefused(insert('now()'), '23514', { constraint: 'holds_expire_after_created' });
    await expectRefused(insert("now() - interval '1 hour'"), '23514', {
      constraint: 'holds_expire_after_created',
    });
    expect((await sql.balance(ada)).held).toBe(0n);
  });
});

describe('idempotency keys', () => {
  it('saves a response once, and never changes it or the request', async () => {
    const hash = tokenHash();
    await db.app.query(
      'INSERT INTO ledger.idempotency_keys (book_id, key, request_hash) VALUES ($1, $2, $3)',
      [book, 'k1', hash],
    );
    const again = await db.app.query(
      'INSERT INTO ledger.idempotency_keys (book_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [book, 'k1', hash],
    );
    expect(again.rowCount).toBe(0);
    await db.app.query(
      "UPDATE ledger.idempotency_keys SET response = '{\"status\":201}' WHERE book_id = $1 AND key = 'k1'",
      [book],
    );
    await expectRefused(
      db.app.query(
        "UPDATE ledger.idempotency_keys SET response = '{\"status\":500}' WHERE book_id = $1 AND key = 'k1'",
        [book],
      ),
      'LG008',
      { message: /has already been written/ },
    );
    await expectRefused(
      db.app.query("UPDATE ledger.idempotency_keys SET request_hash = $2 WHERE book_id = $1 AND key = 'k1'", [
        book,
        tokenHash(),
      ]),
      '42501',
      { message: 'permission denied for table idempotency_keys' },
    );
  });
});

describe('cleanup', () => {
  it('skips an expired book that another transaction is using, without waiting for it', async () => {
    // A posting claims its idempotency key first. The key's foreign key locks the book row, so a
    // cleanup running at the same time skips that book instead of waiting on it or deadlocking.
    const busy = await sql.book();
    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      busy,
    ]);
    const posting = await db.connectApp();
    await posting.query('BEGIN');
    await posting.query(
      'INSERT INTO ledger.idempotency_keys (book_id, key, request_hash) VALUES ($1, $2, $3)',
      [busy, 'k-busy', tokenHash()],
    );
    try {
      // Without SKIP LOCKED this would wait for the posting, and the timeout would fail it.
      await db.app.query("SET statement_timeout = '2s'");
      const { rows } = await db.app.query<{ removed: number }>(
        'SELECT ledger.delete_expired_books() AS removed',
      );
      expect(rows[0]?.removed).toBe(0);
    } finally {
      await db.app.query('RESET statement_timeout');
      await posting.query('ROLLBACK');
    }
    const { rows } = await db.app.query<{ removed: number }>(
      'SELECT ledger.delete_expired_books() AS removed',
    );
    expect(rows[0]?.removed).toBe(1);
  });

  it('deletes nothing from a live book', async () => {
    const ada = await funded(10_000n);
    const before = await db.app.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM ledger.postings WHERE book_id = $1',
      [book],
    );
    const { rows } = await db.app.query<{ removed: number }>(
      'SELECT ledger.delete_expired_books() AS removed',
    );
    expect(rows[0]?.removed).toBe(0);
    const after = await db.app.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM ledger.postings WHERE book_id = $1',
      [book],
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect((await sql.balance(ada)).posted).toBe(10_000n);
  });
});
