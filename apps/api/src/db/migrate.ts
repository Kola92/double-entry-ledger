import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClientBase } from 'pg';

// Any fixed number works, as long as nothing else in the database uses it. Two runs that ask for the same
// advisory lock queue up, so they can't both apply the same file.
const LOCK_KEY = 2026_1230_0001n;
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

export class MigrationError extends Error {}

interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    if (!FILE_NAME.test(name))
      throw new MigrationError(`migration file ${name} isn't named like 0001_some_name.sql`);
    // Line endings don't count, so a Windows checkout gives the same checksum as Linux.
    const sql = (await readFile(join(dir, name), 'utf8')).replace(/\r\n/g, '\n');
    files.push({ name, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  return files;
}

/**
 * Applies every .sql file in `dir` that hasn't been applied yet, in name order, each in its own
 * transaction. Refuses to run at all if a file that was already applied has changed or gone missing,
 * because the database would no longer match the files in the repository.
 *
 * Runs as whoever `client` is connected as. That role owns everything the files create.
 */
export async function migrate(client: ClientBase, dir: string): Promise<MigrationResult> {
  const files = await readMigrations(dir);
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY.toString()]);
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM public.schema_migrations ORDER BY name',
    );
    const recorded = new Map(rows.map((row) => [row.name, row.checksum]));

    for (const [name, checksum] of recorded) {
      const file = files.find((candidate) => candidate.name === name);
      if (!file) throw new MigrationError(`migration ${name} was applied but its file is missing`);
      if (file.checksum !== checksum) {
        throw new MigrationError(`migration ${name} has changed since it was applied (checksum differs)`);
      }
    }

    const result: MigrationResult = { applied: [], alreadyApplied: [] };
    for (const file of files) {
      if (recorded.has(file.name)) {
        result.alreadyApplied.push(file.name);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query('INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)', [
          file.name,
          file.checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      result.applied.push(file.name);
    }
    return result;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY.toString()]);
  }
}
