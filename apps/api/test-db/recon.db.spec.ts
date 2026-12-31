import { dayNumber, fromDayNumber, BREAK_TYPES } from '@ledger/domain';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../src/db/pool';
import {
  PostingService,
  readMovements,
  type PostingOutcome,
  type Run,
  type Statement,
} from '../src/ledger/posting.service';
import { expectRefused, freshDatabase, inTransaction, type TestDatabase } from './helpers';
import { SqlLedger } from './sql-ledger';

// Bank statements and reconciliation, through the service as ledger_app, plus direct SQL attacks on the
// tables migration 0003 adds.

const NGN = (naira: number): bigint => BigInt(naira) * 100n;
const pools: Pool[] = [];
let db: TestDatabase;
let sql: SqlLedger;
let logged: string[];

function service() {
  const pool = createPool({ connectionString: db.appUrl, max: 5 });
  pools.push(pool);
  return new PostingService(pool, { log: { error: (message) => logged.push(message) } });
}

function ok<T extends { ok: boolean }>(outcome: T | { ok: false; code: string }): Extract<T, { ok: true }> {
  if (!outcome.ok) throw new Error(`expected success, got ${'code' in outcome ? outcome.code : '?'}`);
  return outcome as Extract<T, { ok: true }>;
}

function entryOf(outcome: PostingOutcome): { id: string; bankRef: string | null } {
  if (!outcome.ok || !outcome.receipt.entryId) throw new Error('expected an entry');
  return { id: outcome.receipt.entryId, bankRef: outcome.receipt.bankRef };
}

/** The planted list with each line named by its database id, to compare with a run's items. */
async function plantedWithIds(statement: Statement): Promise<string[]> {
  const { rows } = await db.owner.query<{ line_no: number; id: string }>(
    'SELECT line_no, id FROM ledger.statement_lines WHERE statement_id = $1',
    [statement.id],
  );
  const ids = new Map(rows.map((row) => [row.line_no, row.id]));
  return statement.planted
    .map((item) => `${item.type} ${item.entryId} ${item.lineNo === null ? null : ids.get(item.lineNo)}`)
    .sort();
}

const found = (run: Run): string[] =>
  run.items
    .filter((item) => item.type !== 'MATCHED')
    .map((item) => `${item.type} ${item.entryId} ${item.lineId}`)
    .sort();

const dayBefore = (date: string): string => fromDayNumber(dayNumber(date) - 1n);

beforeAll(async () => {
  db = await freshDatabase('recon');
  sql = new SqlLedger(db.app);
});
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.end();
});
afterAll(async () => {
  await db?.drop();
});

describe('a statement and a run', () => {
  it('finds all six planted breaks, and our total equals the stored cash balance', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook({ history: true });
    expect(accounts.cornerShop).not.toBeNull();
    const statement = ok(await ledger.generateStatement(bookId, 42, [...BREAK_TYPES])).statement;
    expect(statement.planted.map((item) => item.type).sort()).toEqual([...BREAK_TYPES].sort());

    const run = ok(await ledger.reconcile(bookId, statement.id)).run;
    expect(run.asOf).toBe(statement.closingDate);
    expect(run.status).toBe('breaks');
    expect(found(run)).toEqual(await plantedWithIds(statement));

    // Every entry so far is dated today or earlier, so the matcher's total is the whole cash balance.
    const cash = await db.owner.query<{ posted_minor: string }>(
      'SELECT posted_minor::text FROM ledger.account_balances WHERE account_id = $1',
      [accounts.cash],
    );
    expect(run.ledgerTotal).toBe(cash.rows[0]!.posted_minor);
    const explained = run.items.reduce((sum, item) => sum + BigInt(item.difference), 0n);
    expect(explained).toBe(BigInt(run.ledgerTotal) - BigInt(run.bankTotal));

    expect(ok(await ledger.readRun(bookId, run.id)).run).toEqual(run);

    // What was saved is what was returned.
    const saved = await db.owner.query<{ seed: number; planted: unknown; closing: string; lines: number }>(
      `SELECT seed, planted, closing_date::text AS closing,
              (SELECT count(*)::int FROM ledger.statement_lines WHERE statement_id = s.id) AS lines
         FROM ledger.statements s WHERE id = $1`,
      [statement.id],
    );
    expect(saved.rows[0]).toEqual({
      seed: 42,
      planted: statement.planted,
      closing: statement.closingDate,
      lines: statement.lines,
    });
    expect(logged).toEqual([]);
  });

  it('is clean when nothing is planted, and each break alone is found alone', async () => {
    logged = [];
    const ledger = service();
    const { bookId } = await ledger.createBook({ history: true });
    const clean = ok(await ledger.generateStatement(bookId, 7, [])).statement;
    expect(ok(await ledger.reconcile(bookId, clean.id)).run.status).toBe('clean');
    for (const [i, type] of BREAK_TYPES.entries()) {
      const one = ok(await ledger.generateStatement(bookId, 100 + i, [type])).statement;
      const run = ok(await ledger.reconcile(bookId, one.id)).run;
      expect(found(run), type).toEqual(await plantedWithIds(one));
    }
    expect(logged).toEqual([]);
  });

  it('refuses breaks a book without history can not hold', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    expect(accounts.cornerShop).toBeNull();
    expect(await ledger.generateStatement(bookId, 1, ['LATE'])).toEqual({
      ok: false,
      code: 'NOT_ENOUGH_HISTORY',
    });
    expect(logged).toEqual([]);
  });

  it('gives the same items twice, with a payout posted in between, as of yesterday', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook({ history: true });
    const statement = ok(await ledger.generateStatement(bookId, 9, [...BREAK_TYPES])).statement;
    const yesterday = dayBefore(statement.closingDate);
    const first = ok(await ledger.reconcile(bookId, statement.id, yesterday)).run;
    expect((await ledger.payout(bookId, 'between', accounts.ada, NGN(1_000))).ok).toBe(true);
    const second = ok(await ledger.reconcile(bookId, statement.id, yesterday)).run;
    expect(second.id).not.toBe(first.id);
    expect(second.items).toEqual(first.items);
    expect([second.ledgerTotal, second.bankTotal]).toEqual([first.ledgerTotal, first.bankTotal]);
  });
});

describe('what counts as a movement', () => {
  it('reports a "transfer" that moved money at the bank, which choosing by kind would miss', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const entry = await sql.post(bookId, 'transfer', [
      { accountId: accounts.cash, side: 'debit', amount: 1_000n },
      { accountId: accounts.bola, side: 'credit', amount: 1_000n },
    ]);
    const statement = ok(await ledger.generateStatement(bookId, 3, [])).statement;
    const run = ok(await ledger.reconcile(bookId, statement.id)).run;
    // No reference, so the bank can never show it: missing, not in transit, even though it's today.
    expect(run.items.filter((item) => item.entryId === entry)).toEqual([
      { type: 'MISSING_FROM_BANK', entryId: entry, lineId: null, difference: '1000' },
    ]);
    expect(run.status).toBe('breaks');
  });

  it('counts a deposit and its reversal as two movements with two references', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook();
    const deposit = entryOf(await ledger.deposit(bookId, 'd', accounts.bola, NGN(300)));
    const reversal = entryOf(await ledger.reverse(bookId, 'r', deposit.id));
    expect(deposit.bankRef).toMatch(/^DEP-[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(reversal.bankRef).toMatch(/^REV-[0-9A-HJKMNP-TV-Z]{10}$/);
    const movements = await readMovements(db.app, bookId);
    expect(movements.filter((m) => m.entryId === deposit.id || m.entryId === reversal.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entryId: deposit.id, bankRef: deposit.bankRef, amount: NGN(300) }),
        expect.objectContaining({ entryId: reversal.id, bankRef: reversal.bankRef, amount: -NGN(300) }),
      ]),
    );
    // A transfer between wallets never touches the bank: no reference, and not a movement.
    const transfer = entryOf(await ledger.transfer(bookId, 't', accounts.ada, accounts.bola, NGN(1)));
    expect(transfer.bankRef).toBeNull();
    expect(movements.some((m) => m.entryId === transfer.id)).toBe(false);
  });

  it('dates an entry at 23:30 UTC on the next day, which it already is in Lagos', async () => {
    const book = await sql.book();
    const cash = await sql.account(book, 'Cash at bank', 'cash_at_bank');
    const wallet = await sql.account(book, 'Wallet', 'wallet');
    const entry = await inTransaction(db.app, async () => {
      const { rows } = await db.app.query<{ id: string }>(
        `INSERT INTO ledger.journal_entries (book_id, kind, bank_ref, effective_at)
         VALUES ($1, 'deposit', 'DEP-LATENIGHT', '2026-12-29 23:30:00+00') RETURNING id`,
        [book],
      );
      await sql.line(book, rows[0]!.id, { accountId: cash, side: 'debit', amount: 500n });
      await sql.line(book, rows[0]!.id, { accountId: wallet, side: 'credit', amount: 500n });
      return rows[0]!.id;
    });
    expect(await readMovements(db.app, book)).toEqual([
      { entryId: entry, bankRef: 'DEP-LATENIGHT', amount: 500n, date: '2026-12-30' },
    ]);
  });

  it('dates Corner Shop history on working days in the past, never the future', async () => {
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook({ history: true });
    const { rows } = await db.owner.query<{ late: number; weekend: number; n: number }>(
      `SELECT count(*) FILTER (WHERE effective_at > clock_timestamp())::int AS late,
              count(*) FILTER (WHERE extract(isodow FROM effective_at AT TIME ZONE 'Africa/Lagos') > 5)::int AS weekend,
              count(*)::int AS n
         FROM ledger.journal_entries e
        WHERE book_id = $1 AND EXISTS (SELECT 1 FROM ledger.postings p WHERE p.entry_id = e.id AND p.account_id = $2)`,
      [bookId, accounts.cornerShop],
    );
    expect(rows[0]).toEqual({ late: 0, weekend: 0, n: 12 });
    // Ada and Bola are just as they are in a book without history.
    const balances = await db.owner.query<{ posted_minor: string }>(
      'SELECT posted_minor::text FROM ledger.account_balances WHERE account_id = ANY ($1::uuid[]) ORDER BY account_id',
      [[accounts.ada, accounts.bola]],
    );
    expect(balances.rows.map((row) => row.posted_minor).sort()).toEqual(['0', '2000000']);
  });
});

describe('refusals from the service', () => {
  it('reports other books, malformed ids, a bad asOf, a bad seed and bad breaks', async () => {
    logged = [];
    const ledger = service();
    const mine = await ledger.createBook({ history: true });
    const theirs = await ledger.createBook({ history: true });
    const statement = ok(await ledger.generateStatement(theirs.bookId, 1, [])).statement;
    const run = ok(await ledger.reconcile(theirs.bookId, statement.id)).run;

    expect(await ledger.reconcile(mine.bookId, statement.id)).toEqual({
      ok: false,
      code: 'STATEMENT_NOT_FOUND',
    });
    expect(await ledger.reconcile(mine.bookId, 'nope')).toEqual({ ok: false, code: 'STATEMENT_NOT_FOUND' });
    expect(await ledger.readRun(mine.bookId, run.id)).toEqual({ ok: false, code: 'RUN_NOT_FOUND' });
    expect(await ledger.readRun(mine.bookId, 'nope')).toEqual({ ok: false, code: 'RUN_NOT_FOUND' });

    const tomorrow = fromDayNumber(dayNumber(statement.closingDate) + 1n);
    expect(await ledger.reconcile(theirs.bookId, statement.id, tomorrow)).toEqual({
      ok: false,
      code: 'INVALID_AS_OF',
    });
    for (const bad of ['2027-02-30', '31-12-2026', '']) {
      expect(await ledger.reconcile(theirs.bookId, statement.id, bad)).toEqual({
        ok: false,
        code: 'INVALID_AS_OF',
      });
    }
    for (const seed of [-1, 1.5, 2_147_483_648, Number.NaN]) {
      expect(await ledger.generateStatement(mine.bookId, seed, [])).toEqual({
        ok: false,
        code: 'INVALID_SEED',
      });
    }
    expect(await ledger.generateStatement(mine.bookId, 1, ['LATE', 'LATE'])).toEqual({
      ok: false,
      code: 'INVALID_BREAKS',
    });
    expect(await ledger.generateStatement(mine.bookId, 1, ['NOT_A_BREAK' as never])).toEqual({
      ok: false,
      code: 'INVALID_BREAKS',
    });

    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      theirs.bookId,
    ]);
    expect(await ledger.generateStatement(theirs.bookId, 2, [])).toEqual({ ok: false, code: 'BOOK_EXPIRED' });
    expect(await ledger.reconcile(theirs.bookId, statement.id)).toEqual({ ok: false, code: 'BOOK_EXPIRED' });
    expect(await ledger.readRun(theirs.bookId, run.id)).toEqual({ ok: false, code: 'BOOK_EXPIRED' });
    expect(logged).toEqual([]);
  });
});

describe('direct SQL on the new tables, as ledger_app', () => {
  /** A book with one movement, a statement with one line for it, and a run with its matched item. */
  async function setup() {
    const book = await sql.book();
    const cash = await sql.account(book, 'Cash at bank', 'cash_at_bank');
    const wallet = await sql.account(book, 'Wallet', 'wallet');
    const entry = await inTransaction(db.app, async () => {
      const { rows } = await db.app.query<{ id: string }>(
        `INSERT INTO ledger.journal_entries (book_id, kind, bank_ref) VALUES ($1, 'deposit', $2) RETURNING id`,
        [book, `DEP-${book.slice(-10)}`],
      );
      await sql.line(book, rows[0]!.id, { accountId: cash, side: 'debit', amount: 500n });
      await sql.line(book, rows[0]!.id, { accountId: wallet, side: 'credit', amount: 500n });
      return rows[0]!.id;
    });
    const made = await inTransaction(db.app, async () => {
      const statement = await db.app.query<{ id: string }>(
        `INSERT INTO ledger.statements (book_id, closing_date, seed, planted) VALUES ($1, '2027-01-08', 1, '[]')
         RETURNING id`,
        [book],
      );
      const statementId = statement.rows[0]!.id;
      const line = await db.app.query<{ id: string }>(
        `INSERT INTO ledger.statement_lines (book_id, statement_id, line_no, bank_ref, direction, amount_minor, value_date)
         VALUES ($1, $2, 1, $3, 'in', 500, '2027-01-08') RETURNING id`,
        [book, statementId, `DEP-${book.slice(-10)}`],
      );
      const run = await db.app.query<{ id: string }>(
        `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
         VALUES ($1, $2, '2027-01-08', 'clean', 500, 500) RETURNING id`,
        [book, statementId],
      );
      await db.app.query(
        `INSERT INTO ledger.recon_items (book_id, statement_id, run_id, type, entry_id, statement_line_id, difference_minor)
         VALUES ($1, $2, $3, 'matched', $4, $5, 0)`,
        [book, statementId, run.rows[0]!.id, entry, line.rows[0]!.id],
      );
      return { statementId, lineId: line.rows[0]!.id, runId: run.rows[0]!.id };
    });
    return { book, cash, wallet, entry, ...made };
  }

  it('cannot edit or delete a statement, a line, a run or an item', async () => {
    const { statementId, runId } = await setup();
    for (const [statement, params] of [
      ["UPDATE ledger.statements SET planted = '[{}]' WHERE id = $1", [statementId]],
      ['DELETE FROM ledger.statements WHERE id = $1', [statementId]],
      ['UPDATE ledger.statement_lines SET amount_minor = 1 WHERE statement_id = $1', [statementId]],
      ['DELETE FROM ledger.statement_lines WHERE statement_id = $1', [statementId]],
      ["UPDATE ledger.recon_runs SET status = 'breaks' WHERE id = $1", [runId]],
      ['DELETE FROM ledger.recon_runs WHERE id = $1', [runId]],
      ['UPDATE ledger.recon_items SET difference_minor = 5 WHERE run_id = $1', [runId]],
      ['DELETE FROM ledger.recon_items WHERE run_id = $1', [runId]],
    ] as const) {
      await expectRefused(db.app.query(statement, [...params]), '42501', { message: /permission denied/ });
    }
  });

  it('cannot add an item to a finished run, or a line to a finished statement', async () => {
    const { book, statementId, runId, entry, lineId } = await setup();
    await expectRefused(
      db.app.query(
        `INSERT INTO ledger.recon_items (book_id, statement_id, run_id, type, entry_id, statement_line_id, difference_minor)
         VALUES ($1, $2, $3, 'matched', $4, $5, 0)`,
        [book, statementId, runId, entry, lineId],
      ),
      'LG011',
      { message: /run .* was made in an earlier transaction and is closed/ },
    );
    await expectRefused(
      db.app.query(
        `INSERT INTO ledger.statement_lines (book_id, statement_id, line_no, bank_ref, direction, amount_minor, value_date)
         VALUES ($1, $2, 2, 'CHG-1', 'out', 5000, '2027-01-08')`,
        [book, statementId],
      ),
      'LG011',
      { message: /statement .* was made in an earlier transaction and is closed/ },
    );
  });

  it('refuses an item of the wrong shape, and an entry or a line twice in one run', async () => {
    const { book, statementId, entry, lineId } = await setup();
    const inNewRun = (items: [string, string | null, string | null, number][]) =>
      inTransaction(db.app, async () => {
        const run = await db.app.query<{ id: string }>(
          `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
           VALUES ($1, $2, '2027-01-08', 'breaks', 0, 0) RETURNING id`,
          [book, statementId],
        );
        for (const [type, entryId, line, difference] of items) {
          await db.app.query(
            `INSERT INTO ledger.recon_items (book_id, statement_id, run_id, type, entry_id, statement_line_id, difference_minor)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [book, statementId, run.rows[0]!.id, type, entryId, line, difference],
          );
        }
      });
    const shape = { constraint: 'recon_items_shape' };
    await expectRefused(inNewRun([['matched', entry, lineId, 7]]), '23514', shape);
    await expectRefused(inNewRun([['wrong_amount', entry, lineId, 0]]), '23514', shape);
    await expectRefused(inNewRun([['missing_from_bank', entry, lineId, 500]]), '23514', shape);
    await expectRefused(inNewRun([['missing_from_ledger', entry, lineId, -500]]), '23514', shape);
    await expectRefused(inNewRun([['in_transit', entry, null, 0]]), '23514', shape);
    await expectRefused(inNewRun([['missing_from_ledger', null, lineId, 0]]), '23514', shape);
    await expectRefused(inNewRun([['matched', entry, null, 0]]), '23514', shape);
    await expectRefused(
      inNewRun([
        ['in_transit', entry, null, 500],
        ['missing_from_bank', entry, null, 500],
      ]),
      '23505',
      { constraint: 'recon_items_entry_once' },
    );
    await expectRefused(
      inNewRun([
        ['missing_from_ledger', null, lineId, -500],
        ['duplicate_at_bank', null, lineId, -500],
      ]),
      '23505',
      { constraint: 'recon_items_line_once' },
    );
  });

  it("refuses a run on another book's statement, and an item naming another book's entry", async () => {
    const mine = await setup();
    const theirs = await setup();
    await expectRefused(
      inTransaction(db.app, () =>
        db.app.query(
          `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
           VALUES ($1, $2, '2027-01-08', 'clean', 0, 0)`,
          [mine.book, theirs.statementId],
        ),
      ),
      '23503',
      { constraint: 'recon_runs_statement_same_book' },
    );
    await expectRefused(
      inTransaction(db.app, async () => {
        const run = await db.app.query<{ id: string }>(
          `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
           VALUES ($1, $2, '2027-01-08', 'breaks', 0, 0) RETURNING id`,
          [mine.book, mine.statementId],
        );
        await db.app.query(
          `INSERT INTO ledger.recon_items (book_id, statement_id, run_id, type, entry_id, difference_minor)
           VALUES ($1, $2, $3, 'missing_from_bank', $4, 500)`,
          [mine.book, mine.statementId, run.rows[0]!.id, theirs.entry],
        );
      }),
      '23503',
      { constraint: 'recon_items_entry_same_book' },
    );
  });

  it('refuses a line number twice on a statement, and lines or items that cross books or statements', async () => {
    const mine = await setup();
    const theirs = await setup();
    const line = (book: string, statementId: string, lineNo: number) =>
      db.app.query(
        `INSERT INTO ledger.statement_lines (book_id, statement_id, line_no, bank_ref, direction, amount_minor, value_date)
         VALUES ($1, $2, $3, 'CHG-1', 'out', 5000, '2027-01-08')`,
        [book, statementId, lineNo],
      );
    const newStatement = (book: string) =>
      db.app.query<{ id: string }>(
        `INSERT INTO ledger.statements (book_id, closing_date, seed, planted) VALUES ($1, '2027-01-08', 1, '[]')
         RETURNING id`,
        [book],
      );
    await expectRefused(
      inTransaction(db.app, async () => {
        const statement = await newStatement(mine.book);
        await line(mine.book, statement.rows[0]!.id, 1);
        await line(mine.book, statement.rows[0]!.id, 1);
      }),
      '23505',
      { constraint: 'statement_lines_line_no_once' },
    );
    await expectRefused(
      inTransaction(db.app, async () => {
        const statement = await newStatement(theirs.book);
        await line(mine.book, statement.rows[0]!.id, 1);
      }),
      '23503',
      { constraint: 'statement_lines_statement_same_book' },
    );
    // A run on one statement can't name a line from another statement, even in the same book.
    await expectRefused(
      inTransaction(db.app, async () => {
        const statement = await newStatement(mine.book);
        const run = await db.app.query<{ id: string }>(
          `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
           VALUES ($1, $2, '2027-01-08', 'breaks', 0, 0) RETURNING id`,
          [mine.book, statement.rows[0]!.id],
        );
        await db.app.query(
          `INSERT INTO ledger.recon_items (book_id, statement_id, run_id, type, statement_line_id, difference_minor)
           VALUES ($1, $2, $3, 'missing_from_ledger', $4, -500)`,
          [mine.book, statement.rows[0]!.id, run.rows[0]!.id, mine.lineId],
        );
      }),
      '23503',
      { constraint: 'recon_items_line_same_statement' },
    );
    // Their run is made in the same transaction, so only the foreign key can be what refuses it.
    await expectRefused(
      inTransaction(db.app, async () => {
        const run = await db.app.query<{ id: string }>(
          `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
           VALUES ($1, $2, '2027-01-08', 'breaks', 0, 0) RETURNING id`,
          [theirs.book, theirs.statementId],
        );
        await db.app.query(
          `INSERT INTO ledger.recon_items (book_id, statement_id, run_id, type, entry_id, difference_minor)
           VALUES ($1, $2, $3, 'missing_from_bank', $4, 500)`,
          [mine.book, mine.statementId, run.rows[0]!.id, mine.entry],
        );
      }),
      '23503',
      { constraint: 'recon_items_run_same_book' },
    );
  });

  it('refuses a second entry with the same bank reference in one book, and a chosen created_xid', async () => {
    const { book, cash, wallet } = await setup();
    await expectRefused(
      inTransaction(db.app, async () => {
        const { rows } = await db.app.query<{ id: string }>(
          `INSERT INTO ledger.journal_entries (book_id, kind, bank_ref) VALUES ($1, 'deposit', $2) RETURNING id`,
          [book, `DEP-${book.slice(-10)}`],
        );
        await sql.line(book, rows[0]!.id, { accountId: cash, side: 'debit', amount: 1n });
        await sql.line(book, rows[0]!.id, { accountId: wallet, side: 'credit', amount: 1n });
      }),
      '23505',
      { constraint: 'journal_entries_one_bank_ref' },
    );
  });

  it('cannot choose created_xid on a statement or a run', async () => {
    const { book, statementId } = await setup();
    for (const statement of [
      `INSERT INTO ledger.statements (book_id, closing_date, seed, planted, created_xid)
       VALUES ($1, '2027-01-08', 1, '[]', '1')`,
      `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor, created_xid)
       VALUES ($1, $2, '2027-01-08', 'clean', 0, 0, '1')`,
    ]) {
      const params = statement.includes('recon_runs') ? [book, statementId] : [book];
      await expectRefused(db.app.query(statement, params), '42501', { message: /permission denied/ });
    }
  });

  it('refuses a bad line number, reference, amount or run status, each by its own check', async () => {
    const { book, statementId } = await setup();
    const line = (lineNo: number, ref: string, amount: number | string) =>
      inTransaction(db.app, async () => {
        const statement = await db.app.query<{ id: string }>(
          `INSERT INTO ledger.statements (book_id, closing_date, seed, planted) VALUES ($1, '2027-01-08', 1, '[]')
           RETURNING id`,
          [book],
        );
        await db.app.query(
          `INSERT INTO ledger.statement_lines (book_id, statement_id, line_no, bank_ref, direction, amount_minor, value_date)
           VALUES ($1, $2, $3, $4, 'in', $5, '2027-01-08')`,
          [book, statement.rows[0]!.id, lineNo, ref, amount],
        );
      });
    await expectRefused(line(0, 'DEP-A', 1), '23514', { constraint: 'statement_lines_line_no_check' });
    await expectRefused(line(1, '', 1), '23514', { constraint: 'statement_lines_bank_ref_check' });
    await expectRefused(line(1, 'X'.repeat(65), 1), '23514', {
      constraint: 'statement_lines_bank_ref_check',
    });
    await expectRefused(line(1, 'DEP-A', 0), '23514', { constraint: 'statement_lines_amount_minor_check' });
    await expectRefused(line(1, 'DEP-A', '100000000001'), '23514', {
      constraint: 'statement_lines_amount_minor_check',
    });
    await expectRefused(
      inTransaction(db.app, () =>
        db.app.query(
          `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
           VALUES ($1, $2, '2027-01-08', 'maybe', 0, 0)`,
          [book, statementId],
        ),
      ),
      '23514',
      { constraint: 'recon_runs_status_check' },
    );
  });
});

describe('cleanup', () => {
  it('skips an expired book while its run is still being saved, then removes it', async () => {
    logged = [];
    const ledger = service();
    const { bookId } = await ledger.createBook({ history: true });
    const statement = ok(await ledger.generateStatement(bookId, 11, [])).statement;
    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      bookId,
    ]);
    // A run being saved: inserted, and its transaction still open.
    const saving = await db.connectApp();
    await saving.query('BEGIN');
    await saving.query(
      `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
       VALUES ($1, $2, $3, 'clean', 0, 0)`,
      [bookId, statement.id, statement.closingDate],
    );
    await db.owner.query("SET lock_timeout = '1s'");
    try {
      // The run's key to the book holds a lock on the book's row, so the cleanup skips it rather than waiting.
      await db.owner.query('SELECT ledger.delete_expired_books()');
      expect((await db.owner.query('SELECT 1 FROM ledger.books WHERE id = $1', [bookId])).rowCount).toBe(1);
      await saving.query('COMMIT');
      await db.owner.query('SELECT ledger.delete_expired_books()');
      expect((await db.owner.query('SELECT 1 FROM ledger.books WHERE id = $1', [bookId])).rowCount).toBe(0);
    } finally {
      await db.owner.query('RESET lock_timeout');
    }
  });

  it('leaves nothing of an expired book in any table that has a book_id, read from the catalog', async () => {
    logged = [];
    const ledger = service();
    const { bookId, accounts } = await ledger.createBook({ history: true });
    const hold = await ledger.placeHold(bookId, 'h', accounts.ada, accounts.bola, NGN(500), 3_600);
    if (!hold.ok || !hold.receipt.holdId) throw new Error('no hold');
    const capture = entryOf(await ledger.captureHold(bookId, 'c', hold.receipt.holdId, NGN(500)));
    expect((await ledger.reverse(bookId, 'r', capture.id)).ok).toBe(true);
    const statement = ok(await ledger.generateStatement(bookId, 5, [...BREAK_TYPES])).statement;
    expect((await ledger.reconcile(bookId, statement.id)).ok).toBe(true);
    const other = await ledger.createBook();

    // Every table with a book_id column, so a table added later is checked without anyone remembering to.
    const tables = await db.owner.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'ledger' AND column_name = 'book_id' ORDER BY table_name`,
    );
    expect(tables.rows.length).toBeGreaterThanOrEqual(10);
    const count = async (table: string, book: string): Promise<number> => {
      const { rows } = await db.owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ledger.${table} WHERE book_id = $1`,
        [book],
      );
      return rows[0]!.n;
    };
    // The book must really have something in every table, or the check after cleanup proves nothing.
    for (const { table_name } of tables.rows)
      expect(await count(table_name, bookId), table_name).toBeGreaterThan(0);

    await db.owner.query("UPDATE ledger.books SET expires_at = now() - interval '1 second' WHERE id = $1", [
      bookId,
    ]);
    expect(await ledger.cleanUpExpiredBooks()).toBeGreaterThanOrEqual(1);
    expect(logged).toEqual([]);
    for (const { table_name } of tables.rows) expect(await count(table_name, bookId), table_name).toBe(0);
    const book = await db.owner.query('SELECT 1 FROM ledger.books WHERE id = $1', [bookId]);
    expect(book.rowCount).toBe(0);
    // Another book is left alone.
    expect(await count('accounts', other.bookId)).toBe(3);
  });
});
