import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Client, DatabaseError } from 'pg';
import { expect } from 'vitest';
import { migrate } from '../src/db/migrate';

export const MIGRATIONS = join(__dirname, '..', 'migrations');

export function databaseUrl(): URL {
  const url = process.env.DATABASE_URL;
  // No DATABASE_URL means a failed test, never a skipped one, so a missing database can't hide.
  if (!url) throw new Error('DATABASE_URL is not set: test:db needs a Postgres 18 server');
  return new URL(url);
}

export interface TestDatabase {
  name: string;
  /** Connected as the owner role, which ran the migrations. */
  owner: Client;
  /** Connected as ledger_app, the role the API will use. */
  app: Client;
  /** A second ledger_app connection, for tests that need two transactions at once. */
  connectApp(): Promise<Client>;
  /** The connection string for ledger_app, for a pool. */
  appUrl: string;
  drop(): Promise<void>;
}

function urlFor(database: string, user?: string): string {
  const url = databaseUrl();
  url.pathname = `/${database}`;
  if (user) {
    url.username = user;
    url.password = '';
  }
  return url.toString();
}

async function connect(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

/**
 * Creates an empty database owned by the DATABASE_URL role (never a superuser in CI), runs every
 * migration as that role, and connects as ledger_app. Each test file gets its own database, so a
 * broken schema in one mutant run can't leak into another.
 */
export async function freshDatabase(label: string, migrations = MIGRATIONS): Promise<TestDatabase> {
  const name = `ledger_t_${label}_${randomBytes(4).toString('hex')}`;
  const admin = await connect(databaseUrl().toString());
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const owner = await connect(urlFor(name));
  await migrate(owner, migrations);
  // ledger_app has no LOGIN in the migration. A test server logs it in without a password (trust
  // authentication), the same way Kola adds the login by hand on Neon.
  await owner.query('ALTER ROLE ledger_app LOGIN');

  const clients: Client[] = [owner];
  const connectApp = async (): Promise<Client> => {
    const client = await connect(urlFor(name, 'ledger_app'));
    clients.push(client);
    return client;
  };
  const app = await connectApp();
  const { rows } = await app.query<{ user: string; superuser: string }>(
    "SELECT current_user AS user, current_setting('is_superuser') AS superuser",
  );
  if (rows[0]?.user !== 'ledger_app' || rows[0]?.superuser !== 'off') {
    throw new Error('the app connection is not plain ledger_app');
  }

  return {
    name,
    owner,
    app,
    connectApp,
    appUrl: urlFor(name, 'ledger_app'),
    async drop() {
      for (const client of clients) await client.end().catch(() => undefined);
      const cleanup = await connect(databaseUrl().toString());
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

export function tokenHash(): string {
  return createHash('sha256').update(randomBytes(32)).digest('hex');
}

/**
 * Expects the action to be refused for one stated reason: the SQLSTATE code, and the constraint or a
 * part of the message. A refusal proves nothing until you check why it was refused.
 */
export async function expectRefused(
  action: Promise<unknown>,
  code: string,
  reason: { constraint?: string; message?: string | RegExp },
): Promise<DatabaseError> {
  let caught: unknown;
  try {
    await action;
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof DatabaseError)) {
    const got =
      caught === undefined ? 'success' : caught instanceof Error ? caught.message : 'a non-error throw';
    throw new Error(`expected a database error ${code}, got ${got}`);
  }
  expect({ code: caught.code, message: caught.message }).toMatchObject({ code });
  if (reason.constraint !== undefined) expect(caught.constraint).toBe(reason.constraint);
  if (reason.message !== undefined) expect(caught.message).toMatch(reason.message);
  return caught;
}

/** Runs the body in one transaction and commits, or rolls back and rethrows. */
export async function inTransaction<T>(client: Client, body: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await body();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * Checks a book from scratch, as the owner: every stored balance equals the sum of its lines, the last
 * line's balance_after equals it, held equals the active holds, and total debits equal total credits.
 */
export async function expectBooksBalance(owner: Client, bookId: string): Promise<void> {
  const { rows } = await owner.query<{
    account_id: string;
    stored: string;
    from_lines: string;
    last_after: string | null;
    held: string;
    active_holds: string;
  }>(
    `SELECT b.account_id,
            b.posted_minor::text AS stored,
            coalesce(sum(CASE WHEN p.direction = a.normal_side THEN p.amount_minor ELSE -p.amount_minor END), 0)::text AS from_lines,
            (SELECT balance_after_minor::text FROM ledger.postings WHERE account_id = b.account_id ORDER BY id DESC LIMIT 1) AS last_after,
            b.held_minor::text AS held,
            (SELECT coalesce(sum(amount_minor), 0)::text FROM ledger.holds WHERE payer_account_id = b.account_id AND state = 'active') AS active_holds
       FROM ledger.account_balances b
       JOIN ledger.accounts a ON a.id = b.account_id
       LEFT JOIN ledger.postings p ON p.account_id = b.account_id
      WHERE b.book_id = $1
      GROUP BY b.account_id, b.posted_minor, b.held_minor`,
    [bookId],
  );
  for (const row of rows) {
    expect({ account: row.account_id, stored: row.stored, held: row.held }).toEqual({
      account: row.account_id,
      stored: row.from_lines,
      held: row.active_holds,
    });
    if (row.last_after !== null) expect(row.last_after).toBe(row.stored);
  }
  const totals = await owner.query<{ debits: string; credits: string }>(
    `SELECT coalesce(sum(amount_minor) FILTER (WHERE direction = 'debit'), 0)::text AS debits,
            coalesce(sum(amount_minor) FILTER (WHERE direction = 'credit'), 0)::text AS credits
       FROM ledger.postings WHERE book_id = $1`,
    [bookId],
  );
  expect(totals.rows[0]?.debits).toBe(totals.rows[0]?.credits);

  // A captured hold has one entry: the payer debited and the receiver credited, each for the captured
  // amount. A hold in any other state has none.
  const holds = await owner.query<{
    id: string;
    state: string;
    captured: string;
    payer: string;
    receiver: string;
    entries: number;
    lines: string | null;
  }>(
    `SELECT h.id, h.state::text, h.captured_minor::text AS captured,
            h.payer_account_id AS payer, h.receiver_account_id AS receiver,
            (SELECT count(*)::int FROM ledger.journal_entries e WHERE e.hold_id = h.id) AS entries,
            (SELECT string_agg(p.account_id || ' ' || p.direction || ' ' || p.amount_minor, ', ' ORDER BY p.direction)
               FROM ledger.postings p JOIN ledger.journal_entries e ON e.id = p.entry_id
              WHERE e.hold_id = h.id) AS lines
       FROM ledger.holds h WHERE h.book_id = $1`,
    [bookId],
  );
  for (const hold of holds.rows) {
    const expected =
      hold.state === 'captured'
        ? {
            entries: 1,
            lines: `${hold.payer} debit ${hold.captured}, ${hold.receiver} credit ${hold.captured}`,
          }
        : { entries: 0, lines: null };
    expect({ hold: hold.id, entries: hold.entries, lines: hold.lines }).toEqual({
      hold: hold.id,
      ...expected,
    });
  }

  // A reversal's lines are its original's with the sides swapped, line for line.
  const crooked = await owner.query<{ id: string }>(
    `SELECT r.id FROM ledger.journal_entries r
      WHERE r.book_id = $1 AND r.reverses_entry_id IS NOT NULL
        AND (EXISTS (SELECT account_id, direction::text, amount_minor FROM ledger.postings WHERE entry_id = r.id
                     EXCEPT ALL
                     SELECT account_id, CASE direction WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount_minor
                       FROM ledger.postings WHERE entry_id = r.reverses_entry_id)
          OR EXISTS (SELECT account_id, CASE direction WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount_minor
                       FROM ledger.postings WHERE entry_id = r.reverses_entry_id
                     EXCEPT ALL
                     SELECT account_id, direction::text, amount_minor FROM ledger.postings WHERE entry_id = r.id))`,
    [bookId],
  );
  expect(crooked.rows).toEqual([]);
}
