import { createHash, randomBytes } from 'node:crypto';
import {
  BREAK_TYPES,
  CURRENCY,
  captureHold,
  generateStatement as makeStatement,
  isCalendarDate,
  reconcile as matchStatement,
  workingDaysBefore,
  type BankLine,
  type BreakType,
  type CalendarDate,
  type ItemType,
  type Movement,
  deposit,
  payout,
  placeHold,
  releaseHold,
  reverse,
  transfer,
  type Account,
  type Hold,
  type Line,
  type Posting,
  type Result,
} from '@ledger/domain';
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
  kind: Operation['kind'];
  amount: string;
  /** The entry it wrote. Null for placing or releasing a hold, which move no money. */
  entryId: string | null;
  /** The hold it placed, captured or released. Null for the other operations. */
  holdId: string | null;
  /** The reference the bank will show for this entry. Only entries that move money at the bank have one. */
  bankRef: string | null;
  /** Each touched account straight after the posting, in account id order. Amounts are kobo, as strings. */
  accounts: { id: string; posted: string; held: string }[];
}

export type PostingOutcome = { ok: true; receipt: Receipt } | { ok: false; code: PostingErrorCode };

export interface Balance {
  id: string;
  name: string;
  type: Account['type'];
  /** Kobo, as strings. Held counts only holds that are active and haven't expired yet. */
  posted: string;
  held: string;
  available: string;
}

export type BalancesOutcome = { ok: true; accounts: Balance[] } | { ok: false; code: PostingErrorCode };

export interface NewBook {
  bookId: string;
  /** Shown once. Only its SHA-256 is stored. */
  token: string;
  /** Corner Shop only in a book made with history. */
  accounts: { cash: string; ada: string; bola: string; cornerShop: string | null };
}

export interface Statement {
  id: string;
  closingDate: CalendarDate;
  lines: number;
  /** What was planted. The matcher never reads it. Lines are named by their place on the statement. */
  planted: { type: BreakType; entryId: string | null; lineNo: number | null }[];
}

export type StatementOutcome = { ok: true; statement: Statement } | { ok: false; code: PostingErrorCode };

export interface RunItem {
  type: ItemType;
  entryId: string | null;
  lineId: string | null;
  /** Ours minus the bank's, kobo as a string. */
  difference: string;
}

export interface Run {
  id: string;
  statementId: string;
  asOf: CalendarDate;
  status: 'clean' | 'breaks';
  ledgerTotal: string;
  bankTotal: string;
  items: RunItem[];
}

export type RunOutcome = { ok: true; run: Run } | { ok: false; code: PostingErrorCode };

/**
 * Corner Shop's history, oldest first: working days before today, the kind, and the amount in kobo. It gives
 * the matcher movements old enough to be late or missing. Ada and Bola aren't touched, so every race still
 * starts from exactly NGN 20,000. The shop's balance never goes below zero along the way.
 */
const HISTORY: [bigint, 'deposit' | 'payout', bigint][] = [
  [10n, 'deposit', 4_500_000n],
  [9n, 'payout', 750_000n],
  [8n, 'deposit', 1_230_000n],
  [8n, 'payout', 412_500n],
  [7n, 'deposit', 2_675_000n],
  [6n, 'payout', 1_890_000n],
  [5n, 'deposit', 864_200n],
  [4n, 'payout', 1_003_400n],
  [4n, 'deposit', 3_120_000n],
  [3n, 'payout', 2_250_000n],
  [2n, 'deposit', 745_500n],
  [1n, 'payout', 1_318_900n],
];

/** The points a test can pause a posting at, in the order a posting reaches them. */
export type PostingStep = 'key-claimed' | 'prepared' | 'balances-locked' | 'decided';

export interface PostingOptions {
  /** How long a posting waits for a lock before giving up with BUSY. 10 seconds by default. */
  lockTimeoutMs?: number;
  log?: ErrorLog;
  /**
   * Tests only: called after each step of a posting, so a test can pause one at an exact point.
   * 'prepared' comes after the unlocked reads and before any balance lock. 'decided' comes after the
   * rules said yes and before anything but the key is written. Only the hold operations reach it.
   */
  onStep?: (step: PostingStep) => Promise<void>;
}

/** Ada starts every demo book on exactly NGN 20,000, through a real deposit. */
export const STARTING_BALANCE_KOBO = 2_000_000n;

/** A book lives 24 hours, so a hold that outlasts it makes no sense. */
export const MAX_HOLD_SECONDS = 86_400;

interface LockedRow {
  account_id: string;
  type: Account['type'];
  posted_minor: string;
  held_minor: string;
}

interface HoldRow {
  id: string;
  payer_account_id: string;
  receiver_account_id: string;
  amount_minor: string;
  captured_minor: string;
  state: Hold['state'];
  expires_ms: number;
  now_ms: number;
}

/** What one operation adds to the shared steps: what to lock, then what to decide and write. */
interface Plan {
  /** Reads that need no lock, because what they read never changes. Returns the accounts to lock. */
  prepare(client: PoolClient): Promise<string[]>;
  /** Runs with the balances locked and overdue holds expired. Returns the receipt to save. */
  act(client: PoolClient, get: (id: string) => Account): Promise<Receipt>;
}

/**
 * Posts every movement, one database transaction each, through the same steps in the same order:
 *
 * 1. Claim the idempotency key. A copy of the same request waits here for the first one.
 * 2. If the key was already there, return its saved response, or KEY_REUSED if the request differs.
 * 3. Check the book hasn't expired.
 * 4. Read what never changes, without a lock: a hold's wallets, an entry's lines, the cash account.
 * 5. Lock the balance rows, sorted by account id, in one statement.
 * 6. Expire overdue holds on those accounts, then read the balances again.
 * 7. The operation's own part: lock a hold or check a reversal if it needs to, ask the rules in
 *    packages/domain, then write, checking the database's balances against the rules' answer.
 * 8. Save the response on the key, and commit.
 *
 * Every operation goes through `run`, so there is one locking order to get right, not seven.
 *
 * The key comes first so that the expired-book cleanup skips this book instead of deadlocking with it:
 * the key's foreign key locks the book row before any balance is touched. Balances are locked before a
 * hold, always: a transfer expiring a hold locks the balance first too, so the two can't wait on each
 * other. A refusal rolls everything back, key included, so a retry is judged afresh.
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
    return this.movement(bookId, key, { kind: 'deposit', walletId, amount });
  }

  transfer(
    bookId: string,
    key: string,
    fromId: string,
    toId: string,
    amount: bigint,
  ): Promise<PostingOutcome> {
    return this.movement(bookId, key, { kind: 'transfer', fromId, toId, amount });
  }

  payout(bookId: string, key: string, walletId: string, amount: bigint): Promise<PostingOutcome> {
    return this.movement(bookId, key, { kind: 'payout', walletId, amount });
  }

  /**
   * Reserves money in the payer's wallet for the receiver, for whole seconds from 1 to 86,400. The
   * money stays in the payer's posted balance and stops being available.
   */
  placeHold(
    bookId: string,
    key: string,
    payerId: string,
    receiverId: string,
    amount: bigint,
    expiresInSeconds: number,
  ): Promise<PostingOutcome> {
    const refused = this.refuseBadInput(bookId, key, [payerId, receiverId], 'ACCOUNT_NOT_FOUND');
    if (refused) return Promise.resolve(refused);
    // `% 1` rather than Number.isInteger, which the money lint rule bans here. NaN and Infinity fail it too.
    const wholeSeconds =
      typeof expiresInSeconds === 'number' &&
      expiresInSeconds % 1 === 0 &&
      expiresInSeconds >= 1 &&
      expiresInSeconds <= MAX_HOLD_SECONDS;
    if (!wholeSeconds) return Promise.resolve({ ok: false, code: 'INVALID_EXPIRY' });
    const operation: Operation = { kind: 'hold', payerId, receiverId, amount, expiresInSeconds };
    return this.run(bookId, key, operation, {
      prepare: () => Promise.resolve([payerId, receiverId]),
      act: async (client, get) => {
        const payer = get(payerId);
        // The rules only compare the two times, so the hold's length is all they need.
        const decided = placeHold(
          { id: 'new', payer, receiver: get(receiverId), amount, expiresAt: expiresInSeconds * 1000 },
          0,
        );
        if (!decided.ok) throw new PostingRefused(decided.code);
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO ledger.holds (book_id, payer_account_id, receiver_account_id, amount_minor, expires_at)
           VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5))
           RETURNING id`,
          [bookId, payerId, receiverId, amount.toString(), expiresInSeconds],
        );
        await checkHeld(client, [decided.value.payer]);
        return receipt(operation, amount, null, rows[0]!.id, [decided.value.payer]);
      },
    });
  }

  /** Moves some or all of an active hold to its receiver. Whatever isn't captured is free again. */
  captureHold(bookId: string, key: string, holdId: string, amount: bigint): Promise<PostingOutcome> {
    const refused = this.refuseBadInput(bookId, key, [holdId], 'HOLD_NOT_FOUND');
    if (refused) return Promise.resolve(refused);
    const operation: Operation = { kind: 'capture', holdId, amount };
    return this.run(bookId, key, operation, {
      prepare: (client) => holdWallets(client, bookId, holdId),
      act: async (client, get) => {
        const hold = await lockHold(client, bookId, holdId);
        const decided = captureHold(
          toHold(hold),
          get(hold.payer_account_id),
          get(hold.receiver_account_id),
          amount,
          hold.now_ms,
        );
        if (!decided.ok) throw new PostingRefused(decided.code);
        await this.options.onStep?.('decided');
        // The hold first: it frees the held money, and only then can the payer's posted balance drop.
        // The lines first would overdraw a hold on the whole balance.
        await client.query("UPDATE ledger.holds SET state = 'captured', captured_minor = $2 WHERE id = $1", [
          holdId,
          amount.toString(),
        ]);
        const written = await writeEntry(client, bookId, decided.value.posting, { holdId });
        return receipt(operation, amount, written, holdId, decided.value.posting.accounts);
      },
    });
  }

  /** Frees an active hold's money without moving it. */
  releaseHold(bookId: string, key: string, holdId: string): Promise<PostingOutcome> {
    const refused = this.refuseBadInput(bookId, key, [holdId], 'HOLD_NOT_FOUND');
    if (refused) return Promise.resolve(refused);
    const operation: Operation = { kind: 'release', holdId };
    return this.run(bookId, key, operation, {
      prepare: (client) => holdWallets(client, bookId, holdId),
      act: async (client, get) => {
        const hold = await lockHold(client, bookId, holdId);
        const decided = releaseHold(toHold(hold), get(hold.payer_account_id), hold.now_ms);
        if (!decided.ok) throw new PostingRefused(decided.code);
        await this.options.onStep?.('decided');
        await client.query("UPDATE ledger.holds SET state = 'released' WHERE id = $1", [holdId]);
        await checkHeld(client, [decided.value.payer]);
        return receipt(operation, BigInt(hold.amount_minor), null, holdId, [decided.value.payer]);
      },
    });
  }

  /**
   * Undoes an entry with a new one, every line's side swapped. History isn't edited. A capture can be
   * reversed too, as a refund: the money goes back and the hold stays captured.
   */
  reverse(bookId: string, key: string, entryId: string): Promise<PostingOutcome> {
    const refused = this.refuseBadInput(bookId, key, [entryId], 'ENTRY_NOT_FOUND');
    if (refused) return Promise.resolve(refused);
    const operation: Operation = { kind: 'reversal', entryId };
    let original: { kind: Posting['kind']; reverses_entry_id: string | null } | undefined;
    let lines: Line[] = [];
    return this.run(bookId, key, operation, {
      // An entry and its lines never change once committed, so they're read before any lock.
      prepare: async (client) => {
        const entry = await client.query<{ kind: Posting['kind']; reverses_entry_id: string | null }>(
          'SELECT kind, reverses_entry_id FROM ledger.journal_entries WHERE book_id = $1 AND id = $2',
          [bookId, entryId],
        );
        original = entry.rows[0];
        if (!original) throw new PostingRefused('ENTRY_NOT_FOUND');
        const { rows } = await client.query<{
          account_id: string;
          direction: Line['side'];
          amount_minor: string;
        }>(
          'SELECT account_id, direction, amount_minor FROM ledger.postings WHERE entry_id = $1 ORDER BY id',
          [entryId],
        );
        lines = rows.map((row) => ({
          accountId: row.account_id,
          side: row.direction,
          amount: BigInt(row.amount_minor),
          currency: CURRENCY,
        }));
        return [...new Set(lines.map((line) => line.accountId))];
      },
      act: async (client, get) => {
        // Whether it's already reversed does change, so it's read only now, with the balances locked.
        // A second reversal waits on those same locks, and this new statement sees what the first committed.
        const reversal = await client.query<{ id: string }>(
          'SELECT id FROM ledger.journal_entries WHERE reverses_entry_id = $1',
          [entryId],
        );
        const decided = reverse(
          {
            id: entryId,
            kind: original!.kind,
            lines,
            reversesEntryId: original!.reverses_entry_id,
            reversedById: reversal.rows[0]?.id ?? null,
          },
          [...new Set(lines.map((line) => line.accountId))].map(get),
        );
        if (!decided.ok) throw new PostingRefused(decided.code);
        const amount = lines
          .filter((line) => line.side === 'debit')
          .reduce((sum, line) => sum + line.amount, 0n);
        const written = await writeEntry(client, bookId, decided.value, { reversesEntryId: entryId });
        return receipt(operation, amount, written, null, decided.value.accounts);
      },
    });
  }

  /**
   * Every account in the book, read in one statement with no key and no lock. Available is posted minus
   * the holds that are active and haven't expired by now. held_minor isn't used: a hold that ran out
   * still counts there until the next write to that wallet expires it.
   */
  async accounts(bookId: string): Promise<BalancesOutcome> {
    if (!UUID.test(bookId)) return { ok: false, code: 'BOOK_NOT_FOUND' };
    return this.read(async (client) => {
      const { rows } = await client.query<{
        live: boolean;
        id: string | null;
        name: string;
        type: Account['type'];
        posted: string;
        held: string;
        available: string;
      }>(
        `SELECT bk.expires_at > clock_timestamp() AS live, a.id, a.name, a.type,
                b.posted_minor::text AS posted, h.live_held::text AS held,
                (b.posted_minor - h.live_held)::text AS available
           FROM ledger.books bk
           LEFT JOIN ledger.accounts a ON a.book_id = bk.id
           LEFT JOIN ledger.account_balances b ON b.account_id = a.id
           LEFT JOIN LATERAL (
                SELECT coalesce(sum(amount_minor), 0) AS live_held
                  FROM ledger.holds
                 WHERE payer_account_id = a.id AND state = 'active' AND expires_at > clock_timestamp()
                ) h ON true
          WHERE bk.id = $1
          ORDER BY a.id`,
        [bookId],
      );
      if (!rows[0]) throw new PostingRefused('BOOK_NOT_FOUND');
      if (!rows[0].live) throw new PostingRefused('BOOK_EXPIRED');
      return {
        ok: true,
        accounts: rows.flatMap((row) =>
          row.id
            ? [
                {
                  id: row.id,
                  name: row.name,
                  type: row.type,
                  posted: row.posted,
                  held: row.held,
                  available: row.available,
                },
              ]
            : [],
        ),
      };
    });
  }

  /**
   * Makes a demo book: cash at bank, Ada and Bola, with Ada on NGN 20,000. Expired books are cleaned up
   * first, in their own transaction. A failed cleanup is logged and the new book is made anyway.
   */
  async createBook(options: { history?: boolean } = {}): Promise<NewBook> {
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
      const cornerShop = options.history ? await this.writeHistory(client, bookId, starting.value) : null;
      await client.query('COMMIT');
      return { bookId, token, accounts: { cash, ada, bola, cornerShop } };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Corner Shop and its backdated deposits and payouts, in the book's own transaction. Each goes through the
   * same rules and the same writeEntry as any posting. Dates come from the database's clock in Lagos, so none
   * is ever in the future.
   */
  private async writeHistory(client: PoolClient, bookId: string, starting: Posting): Promise<string> {
    const { rows } = await client.query<{ id: string; today: string }>(
      `INSERT INTO ledger.accounts (book_id, name, type) VALUES ($1, 'Corner Shop', 'wallet')
       RETURNING id, ${lagosDate('clock_timestamp()')} AS today`,
      [bookId],
    );
    const shopId = rows[0]!.id;
    let cash = starting.accounts.find((account) => account.type === 'cash_at_bank')!;
    let shop: Account = { id: shopId, type: 'wallet', posted: 0n, held: 0n };
    for (const [daysBack, kind, amount] of HISTORY) {
      const decided = kind === 'deposit' ? deposit(cash, shop, amount) : payout(shop, cash, amount);
      if (!decided.ok) throw new Error(`Corner Shop's history was refused: ${decided.code}`);
      const effectiveDate = workingDaysBefore(rows[0]!.today, daysBack);
      await writeEntry(client, bookId, decided.value, { effectiveDate });
      cash = decided.value.accounts.find((account) => account.id === cash.id)!;
      shop = decided.value.accounts.find((account) => account.id === shopId)!;
    }
    return shopId;
  }

  /**
   * A pretend bank statement for the book, closing on today's Lagos date by the database's clock, with the
   * chosen breaks planted. The same history, seed and breaks give the same statement.
   */
  generateStatement(bookId: string, seed: number, breaks: readonly BreakType[]): Promise<StatementOutcome> {
    if (!UUID.test(bookId)) return Promise.resolve({ ok: false, code: 'BOOK_NOT_FOUND' });
    // `% 1` rather than Number.isInteger, which the money lint rule bans here.
    if (typeof seed !== 'number' || seed % 1 !== 0 || seed < 0 || seed > 2_147_483_647) {
      return Promise.resolve({ ok: false, code: 'INVALID_SEED' });
    }
    const known = new Set<string>(BREAK_TYPES);
    if (!breaks.every((type) => known.has(type)) || new Set(breaks).size !== breaks.length) {
      return Promise.resolve({ ok: false, code: 'INVALID_BREAKS' });
    }
    return this.transaction(async (client): Promise<StatementOutcome> => {
      await liveBook(client, bookId);
      const today = await client.query<{ today: string }>(
        `SELECT ${lagosDate('clock_timestamp()')} AS today`,
      );
      const closingDate = today.rows[0]!.today;
      const made = makeStatement({
        movements: await readMovements(client, bookId),
        closingDate,
        seed,
        breaks,
      });
      if (!made.ok) throw new PostingRefused(made.code);
      const lineNo = (id: string | null): number | null => (id === null ? null : lineNumber(id));
      const planted = made.value.planted.map((item) => ({
        type: item.type,
        entryId: item.entryId,
        lineNo: lineNo(item.lineId),
      }));
      const statement = await client.query<{ id: string }>(
        `INSERT INTO ledger.statements (book_id, closing_date, seed, planted) VALUES ($1, $2, $3, $4) RETURNING id`,
        [bookId, closingDate, seed, JSON.stringify(planted)],
      );
      const statementId = statement.rows[0]!.id;
      const lines = made.value.lines;
      await client.query(
        `INSERT INTO ledger.statement_lines
           (book_id, statement_id, line_no, bank_ref, direction, amount_minor, value_date)
         SELECT $1, $2, line_no, bank_ref, direction::ledger.bank_direction, amount_minor::bigint, value_date::date
           FROM unnest($3::int[], $4::text[], $5::text[], $6::text[], $7::text[])
                AS l(line_no, bank_ref, direction, amount_minor, value_date)`,
        [
          bookId,
          statementId,
          lines.map((line) => lineNumber(line.id)),
          lines.map((line) => line.bankRef),
          lines.map((line) => (line.amount > 0n ? 'in' : 'out')),
          lines.map((line) => (line.amount > 0n ? line.amount : -line.amount).toString()),
          lines.map((line) => line.date),
        ],
      );
      return { ok: true, statement: { id: statementId, closingDate, lines: lines.length, planted } };
    });
  }

  /**
   * Matches the book against one of its statements as of a date, by default the statement's closing date,
   * and saves the run. A repeat only adds another run, so there is no idempotency key: nothing moves money.
   * Both totals come from the rows the matcher was given, never from posted_minor.
   */
  reconcile(bookId: string, statementId: string, asOf?: string): Promise<RunOutcome> {
    if (!UUID.test(bookId)) return Promise.resolve({ ok: false, code: 'BOOK_NOT_FOUND' });
    if (!UUID.test(statementId)) return Promise.resolve({ ok: false, code: 'STATEMENT_NOT_FOUND' });
    if (asOf !== undefined && !isCalendarDate(asOf))
      return Promise.resolve({ ok: false, code: 'INVALID_AS_OF' });
    return this.transaction(async (client): Promise<RunOutcome> => {
      await liveBook(client, bookId);
      const statement = await client.query<{ closing_date: string }>(
        'SELECT closing_date::text FROM ledger.statements WHERE book_id = $1 AND id = $2',
        [bookId, statementId],
      );
      if (!statement.rows[0]) throw new PostingRefused('STATEMENT_NOT_FOUND');
      const closingDate = statement.rows[0].closing_date;
      const date = asOf ?? closingDate;
      // The statement says nothing about days after it closed.
      if (date > closingDate) throw new PostingRefused('INVALID_AS_OF');

      const stored = await client.query<{
        id: string;
        line_no: number;
        bank_ref: string;
        direction: 'in' | 'out';
        amount_minor: string;
        value_date: string;
      }>(
        `SELECT id, line_no, bank_ref, direction, amount_minor, value_date::text
           FROM ledger.statement_lines WHERE book_id = $1 AND statement_id = $2`,
        [bookId, statementId],
      );
      const lineIds = new Map<string, string>();
      const lines: BankLine[] = stored.rows.map((row) => {
        const id = lineLabel(row.line_no);
        lineIds.set(id, row.id);
        const amount = BigInt(row.amount_minor);
        return {
          id,
          bankRef: row.bank_ref,
          amount: row.direction === 'in' ? amount : -amount,
          date: row.value_date,
        };
      });
      const result = matchStatement(await readMovements(client, bookId), lines, date);

      const run = await client.query<{ id: string }>(
        `INSERT INTO ledger.recon_runs (book_id, statement_id, as_of, status, ledger_total_minor, bank_total_minor)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [
          bookId,
          statementId,
          date,
          result.status,
          result.ledgerTotal.toString(),
          result.bankTotal.toString(),
        ],
      );
      const runId = run.rows[0]!.id;
      const items = result.items.map((item) => ({
        type: item.type,
        entryId: item.entryId,
        lineId: item.lineId === null ? null : lineIds.get(item.lineId)!,
        difference: item.difference.toString(),
      }));
      await client.query(
        `INSERT INTO ledger.recon_items
           (book_id, statement_id, run_id, type, entry_id, statement_line_id, difference_minor)
         SELECT $1, $2, $3, type::ledger.recon_type, entry_id, line_id, difference::bigint
           FROM unnest($4::text[], $5::uuid[], $6::uuid[], $7::text[]) WITH ORDINALITY
                AS i(type, entry_id, line_id, difference, n)
          ORDER BY n`,
        [
          bookId,
          statementId,
          runId,
          items.map((item) => item.type.toLowerCase()),
          items.map((item) => item.entryId),
          items.map((item) => item.lineId),
          items.map((item) => item.difference),
        ],
      );
      return {
        ok: true,
        run: {
          id: runId,
          statementId,
          asOf: date,
          status: result.status,
          ledgerTotal: result.ledgerTotal.toString(),
          bankTotal: result.bankTotal.toString(),
          items,
        },
      };
    });
  }

  /** A saved run and its items, in the order the matcher gave them. */
  readRun(bookId: string, runId: string): Promise<RunOutcome> {
    if (!UUID.test(bookId)) return Promise.resolve({ ok: false, code: 'BOOK_NOT_FOUND' });
    if (!UUID.test(runId)) return Promise.resolve({ ok: false, code: 'RUN_NOT_FOUND' });
    return this.read(async (client): Promise<RunOutcome> => {
      await liveBook(client, bookId);
      const run = await client.query<{
        statement_id: string;
        as_of: string;
        status: 'clean' | 'breaks';
        ledger_total_minor: string;
        bank_total_minor: string;
      }>(
        `SELECT statement_id, as_of::text, status, ledger_total_minor::text, bank_total_minor::text
           FROM ledger.recon_runs WHERE book_id = $1 AND id = $2`,
        [bookId, runId],
      );
      const found = run.rows[0];
      if (!found) throw new PostingRefused('RUN_NOT_FOUND');
      const items = await client.query<{
        type: string;
        entry_id: string | null;
        statement_line_id: string | null;
        difference_minor: string;
      }>(
        `SELECT type::text, entry_id, statement_line_id, difference_minor::text
           FROM ledger.recon_items WHERE run_id = $1 ORDER BY id`,
        [runId],
      );
      return {
        ok: true,
        run: {
          id: runId,
          statementId: found.statement_id,
          asOf: found.as_of,
          status: found.status,
          ledgerTotal: found.ledger_total_minor,
          bankTotal: found.bank_total_minor,
          items: items.rows.map((row) => ({
            type: row.type.toUpperCase() as ItemType,
            entryId: row.entry_id,
            lineId: row.statement_line_id,
            difference: row.difference_minor,
          })),
        },
      };
    });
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

  /** Deposits, transfers and payouts: lock the wallets (and cash at bank), ask the rules, write. */
  private movement(
    bookId: string,
    key: string,
    operation: Extract<Operation, { kind: 'deposit' | 'transfer' | 'payout' }>,
  ): Promise<PostingOutcome> {
    const ids = operation.kind === 'transfer' ? [operation.fromId, operation.toId] : [operation.walletId];
    const refused = this.refuseBadInput(bookId, key, ids, 'ACCOUNT_NOT_FOUND');
    if (refused) return Promise.resolve(refused);
    let cashId: string | null = null;
    return this.run(bookId, key, operation, {
      prepare: async (client) => {
        if (operation.kind === 'transfer') return ids;
        cashId = await cashAccount(client, bookId);
        return [...ids, cashId];
      },
      act: async (client, get) => {
        const decided: Result<Posting> =
          operation.kind === 'deposit'
            ? deposit(get(cashId!), get(operation.walletId), operation.amount)
            : operation.kind === 'payout'
              ? payout(get(operation.walletId), get(cashId!), operation.amount)
              : transfer(get(operation.fromId), get(operation.toId), operation.amount);
        if (!decided.ok) throw new PostingRefused(decided.code);
        const written = await writeEntry(client, bookId, decided.value);
        return receipt(operation, operation.amount, written, null, decided.value.accounts);
      },
    });
  }

  /**
   * A connection from the pool, or null when there is none. A full pool, or a database that can't be
   * reached, means nothing was written, so the caller is told BUSY and can try again. Any failure to get
   * a connection counts, so nothing depends on pg's message text.
   */
  private async connect(): Promise<PoolClient | null> {
    try {
      return await this.pool.connect();
    } catch (error) {
      this.log.error(`no database connection: ${error instanceof Error ? error.message : 'unknown error'}`);
      return null;
    }
  }

  /**
   * A read with no key and no transaction, with the same two steps as `run`: no connection is BUSY, and
   * once connected, every error goes through postingErrorCode. A missing grant or a broken query is then
   * INTERNAL and logged, not BUSY, which would have the caller retry something that can never work.
   */
  private async read<T extends { ok: boolean }>(
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T | { ok: false; code: PostingErrorCode }> {
    const client = await this.connect();
    if (!client) return { ok: false, code: 'BUSY' };
    try {
      return await work(client);
    } catch (error) {
      return { ok: false, code: postingErrorCode(error, this.log) };
    } finally {
      client.release();
    }
  }

  /** Checks that cost nothing, before a connection is taken. A bad key can't fill the log this way. */
  private refuseBadInput(
    bookId: string,
    key: string,
    ids: string[],
    missing: PostingErrorCode,
  ): PostingOutcome | null {
    if (!UUID.test(bookId)) return { ok: false, code: 'BOOK_NOT_FOUND' };
    // A malformed id is reported as missing, the same as one in another book.
    if (!ids.every((id) => UUID.test(id))) return { ok: false, code: missing };
    if (!IDEMPOTENCY_KEY.test(key)) return { ok: false, code: 'INVALID_KEY' };
    return null;
  }

  /** The steps every operation shares, in the order the class comment gives. */
  private async run(bookId: string, key: string, operation: Operation, plan: Plan): Promise<PostingOutcome> {
    const hash = requestHash(operation);
    return this.transaction(async (client): Promise<PostingOutcome> => {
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
        // Nothing was written: the commit that ends this transaction commits nothing.
        const row = saved.rows[0];
        if (!row || row.request_hash !== hash) return { ok: false, code: 'KEY_REUSED' };
        if (!row.response) throw new Error(`key ${key} was saved without a response`);
        return { ok: true, receipt: row.response };
      }

      // 3. The book must still be live. The cleanup only runs now and then, so the database alone would
      //    still accept postings to an expired book until it's removed.
      await liveBook(client, bookId);

      // 4. What never changes, read without a lock.
      const lockIds = await plan.prepare(client);
      await this.options.onStep?.('prepared');

      // 5. Lock the balances in one statement, sorted by Postgres. Two transfers in opposite directions
      //    then always lock in the same order, so neither can hold one row while waiting for the other.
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

      // 6. Holds that ran out since the last write still count in held_minor. Free them before judging.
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

      // 7. The operation's own part: the rules decide, then it writes.
      const answer = await plan.act(client, get);

      // 8. Save the response, then commit. The key and the entry commit together, or not at all.
      //    The answer is the stored value, not the object built above. jsonb keeps keys in its own
      //    order, so this is the only way the first answer and every retry are the same text.
      const stored = await client.query<{ response: Receipt }>(
        'UPDATE ledger.idempotency_keys SET response = $3 WHERE book_id = $1 AND key = $2 RETURNING response',
        [bookId, key, JSON.stringify(answer)],
      );
      return { ok: true, receipt: stored.rows[0]!.response };
    });
  }

  /**
   * One transaction, with the same handling for every operation that writes. No connection is BUSY. Any
   * error rolls everything back and goes through postingErrorCode. The work's own answer is committed,
   * a refusal included, because a refusal throws before it writes anything.
   */
  private async transaction<T extends { ok: boolean }>(
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T | { ok: false; code: PostingErrorCode }> {
    const client = await this.connect();
    if (!client) return { ok: false, code: 'BUSY' };
    // Set when the connection itself has failed, so it's thrown away instead of going back to the pool.
    let broken = false;
    try {
      await client.query('BEGIN');
      // SET LOCAL lasts until this transaction ends. A posting stuck behind one slow transaction then
      // can't hold a pooled connection for ever.
      await client.query(`SET LOCAL lock_timeout = '${Math.trunc(this.lockTimeoutMs)}ms'`);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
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
}

/**
 * The SQL for a timestamp's date in Lagos, as 'YYYY-MM-DD' text. Written once and used for the statement's
 * closing date, Corner Shop's "today" and every movement's date, so the one test that pins it down covers all
 * three. Between midnight and 1 a.m. in Lagos, the UTC date is still the day before. Text, because pg would turn
 * a date into a JavaScript Date at local midnight. Only ever called with a fixed SQL expression, never input.
 */
export function lagosDate(timestamp: 'clock_timestamp()' | 'e.effective_at'): string {
  return `(${timestamp} AT TIME ZONE 'Africa/Lagos')::date::text`;
}

/**
 * Refuses a book that doesn't exist or has expired. The cleanup only runs now and then, so the database alone
 * would still accept work on an expired book until it's removed.
 */
async function liveBook(client: PoolClient, bookId: string): Promise<void> {
  const book = await client.query<{ live: boolean }>(
    'SELECT expires_at > clock_timestamp() AS live FROM ledger.books WHERE id = $1',
    [bookId],
  );
  if (!book.rows[0]) throw new PostingRefused('BOOK_NOT_FOUND');
  if (!book.rows[0].live) throw new PostingRefused('BOOK_EXPIRED');
}

/**
 * Our movements, in one statement: every entry's net effect on cash at bank, whatever its kind, plus in and
 * minus out. Choosing entries by kind would miss a "transfer" that touched the bank. The date is the Lagos
 * date the entry took effect, as text: pg would turn a date into a JavaScript Date at local midnight, and on
 * a machine in Lagos 4 January would come back as 3 January at 23:00 UTC.
 */
export async function readMovements(client: Pick<PoolClient, 'query'>, bookId: string): Promise<Movement[]> {
  const { rows } = await client.query<{
    entry_id: string;
    bank_ref: string | null;
    net: string;
    date: string;
  }>(
    `SELECT e.id AS entry_id, e.bank_ref,
            sum(CASE p.direction WHEN 'debit' THEN p.amount_minor ELSE -p.amount_minor END)::text AS net,
            ${lagosDate('e.effective_at')} AS date
       FROM ledger.journal_entries e
       JOIN ledger.postings p ON p.entry_id = e.id
       JOIN ledger.accounts a ON a.id = p.account_id AND a.type = 'cash_at_bank'
      WHERE e.book_id = $1
      GROUP BY e.id
     HAVING sum(CASE p.direction WHEN 'debit' THEN p.amount_minor ELSE -p.amount_minor END) <> 0`,
    [bookId],
  );
  return rows.map((row) => ({
    entryId: row.entry_id,
    bankRef: row.bank_ref,
    amount: BigInt(row.net),
    date: row.date,
  }));
}

/** A statement line's label for the matcher, from its place on the statement: 1 is L0001. */
function lineLabel(lineNo: number): string {
  return `L${lineNo.toString().padStart(4, '0')}`;
}

function lineNumber(label: string): number {
  // Built from digits only, so the unary plus can't produce NaN here. Number() is banned in this folder.
  const digits = /^L(\d{4,})$/.exec(label);
  if (!digits) throw new Error(`not a line label: ${label}`);
  return +digits[1]!;
}

function receipt(
  operation: Operation,
  amount: bigint,
  entry: WrittenEntry | null,
  holdId: string | null,
  accounts: readonly Account[],
): Receipt {
  return {
    kind: operation.kind,
    amount: amount.toString(),
    entryId: entry?.id ?? null,
    holdId,
    bankRef: entry?.bankRef ?? null,
    accounts: [...accounts]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((account) => ({
        id: account.id,
        posted: account.posted.toString(),
        held: account.held.toString(),
      })),
  };
}

async function cashAccount(client: PoolClient, bookId: string): Promise<string> {
  // Migration 0002 allows one cash at bank per book, so this can't pick between two.
  const { rows } = await client.query<{ id: string }>(
    "SELECT id FROM ledger.accounts WHERE book_id = $1 AND type = 'cash_at_bank'",
    [bookId],
  );
  if (!rows[0]) throw new PostingRefused('ACCOUNT_NOT_FOUND');
  return rows[0].id;
}

/** A hold's two wallets never change, so they're read without a lock, before the balances are locked. */
async function holdWallets(client: PoolClient, bookId: string, holdId: string): Promise<string[]> {
  const { rows } = await client.query<{ payer_account_id: string; receiver_account_id: string }>(
    'SELECT payer_account_id, receiver_account_id FROM ledger.holds WHERE book_id = $1 AND id = $2',
    [bookId, holdId],
  );
  // Another book's hold is reported as missing, the same as one that never existed.
  if (!rows[0]) throw new PostingRefused('HOLD_NOT_FOUND');
  return [rows[0].payer_account_id, rows[0].receiver_account_id];
}

/**
 * Locks the hold itself and reads its state. This comes after the balances are locked, never before:
 * a transfer that expires this hold has already locked the payer's balance when it reaches the hold.
 */
async function lockHold(client: PoolClient, bookId: string, holdId: string): Promise<HoldRow> {
  const { rows } = await client.query<HoldRow>(
    `SELECT id, payer_account_id, receiver_account_id, amount_minor, captured_minor, state,
            (extract(epoch FROM expires_at) * 1000)::float8 AS expires_ms,
            (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms
       FROM ledger.holds WHERE book_id = $1 AND id = $2
        FOR UPDATE`,
    [bookId, holdId],
  );
  if (!rows[0]) throw new PostingRefused('HOLD_NOT_FOUND');
  return rows[0];
}

function toHold(row: HoldRow): Hold {
  return {
    id: row.id,
    payerId: row.payer_account_id,
    receiverId: row.receiver_account_id,
    amount: BigInt(row.amount_minor),
    captured: BigInt(row.captured_minor),
    state: row.state,
    expiresAt: row.expires_ms,
  };
}

/** The database's held balance must equal the rules' answer, as writeEntry checks the posted one. */
async function checkHeld(client: Pick<PoolClient, 'query'>, accounts: readonly Account[]): Promise<void> {
  const { rows } = await client.query<{ account_id: string; held_minor: string }>(
    'SELECT account_id, held_minor FROM ledger.account_balances WHERE account_id = ANY ($1::uuid[])',
    [accounts.map((account) => account.id)],
  );
  for (const account of accounts) {
    const actual = rows.find((row) => row.account_id === account.id)?.held_minor;
    if (actual === undefined || BigInt(actual) !== account.held) {
      throw new Error(
        `account ${account.id}: the database holds ${String(actual)} kobo, the rules say ${account.held}`,
      );
    }
  }
}

/** An entry as written: its id, and its bank reference if it moved money at the bank. */
export interface WrittenEntry {
  id: string;
  bankRef: string | null;
}

// Readable on a statement and in a phone call: no I, L, O or U, which are easy to misread.
const REF_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const REF_PREFIX: Record<Posting['kind'], string> = {
  deposit: 'DEP',
  payout: 'PAY',
  reversal: 'REV',
  transfer: 'TRF',
  capture: 'CAP',
};

/**
 * A new bank reference, such as DEP-7K2M9QX4TB: 10 random characters, 50 bits. A clash with another entry in
 * the same book is refused by the unique index, and the posting then fails as INTERNAL.
 */
export function newBankRef(kind: Posting['kind']): string {
  const bytes = randomBytes(10);
  let code = '';
  for (const byte of bytes) code += REF_ALPHABET[byte % 32];
  return `${REF_PREFIX[kind]}-${code}`;
}

/**
 * Writes the entry and its lines. After each line, the database's balance must equal the one the rules
 * worked out, and at the end the held balances must too. If they differ, the two copies of the rules
 * disagree, and nothing is committed.
 *
 * A capture names its hold and a reversal names its original. Migration 0002 refuses either without it.
 * Every entry that touches cash at bank gets a bank reference, whatever its kind: that's how the bank's
 * statement finds it. `effectiveDate` backdates the entry to 10:00 Lagos time on that day, for history only.
 */
export async function writeEntry(
  client: Pick<PoolClient, 'query'>,
  bookId: string,
  posting: Posting,
  links: { holdId?: string; reversesEntryId?: string; effectiveDate?: string } = {},
): Promise<WrittenEntry> {
  const bankRef = posting.accounts.some((account) => account.type === 'cash_at_bank')
    ? newBankRef(posting.kind)
    : null;
  const entry = await client.query<{ id: string }>(
    `INSERT INTO ledger.journal_entries (book_id, kind, hold_id, reverses_entry_id, bank_ref, effective_at)
     VALUES ($1, $2, $3, $4, $5,
             coalesce(($6::date + time '10:00') AT TIME ZONE 'Africa/Lagos', now()))
     RETURNING id`,
    [
      bookId,
      posting.kind,
      links.holdId ?? null,
      links.reversesEntryId ?? null,
      bankRef,
      links.effectiveDate ?? null,
    ],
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
  await checkHeld(client, posting.accounts);
  return { id: entryId, bankRef };
}
