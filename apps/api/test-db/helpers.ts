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
