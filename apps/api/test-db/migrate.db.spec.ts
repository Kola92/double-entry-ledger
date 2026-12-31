import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate';
import { freshDatabase, MIGRATIONS, type TestDatabase } from './helpers';

let db: TestDatabase;
let copy: string;

beforeAll(async () => {
  db = await freshDatabase('migrate');
  // A copy of the migrations folder, so the test can edit a file without touching the real one.
  copy = await mkdtemp(join(tmpdir(), 'ledger-migrations-'));
  await cp(MIGRATIONS, copy, { recursive: true });
});
afterAll(async () => {
  await db?.drop();
  if (copy) await rm(copy, { recursive: true, force: true });
});

describe('the migration runner', () => {
  it('records each file with its checksum, as the owner role, not a superuser', async () => {
    const { rows } = await db.owner.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM public.schema_migrations ORDER BY name',
    );
    expect(rows.map((row) => row.name)).toEqual([
      '0001_ledger_schema.sql',
      '0002_capture_and_reversal_checks.sql',
      '0003_bank_statements_and_reconciliation.sql',
    ]);
    expect(rows[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
    const who = await db.owner.query<{ superuser: string }>(
      "SELECT current_setting('is_superuser') AS superuser",
    );
    expect(who.rows[0]?.superuser).toBe('off');
  });

  it('does nothing the second time', async () => {
    const result = await migrate(db.owner, MIGRATIONS);
    expect(result).toEqual({
      applied: [],
      alreadyApplied: [
        '0001_ledger_schema.sql',
        '0002_capture_and_reversal_checks.sql',
        '0003_bank_statements_and_reconciliation.sql',
      ],
    });
  });

  it('lets two runs at once queue on the lock, so only one applies a new file', async () => {
    await writeFile(join(copy, '0098_note.sql'), "COMMENT ON SCHEMA ledger IS 'two at once';\n");
    const ownerTwo = new Client({
      host: db.owner.host,
      port: db.owner.port,
      user: db.owner.user,
      database: db.owner.database,
    });
    await ownerTwo.connect();
    try {
      const [a, b] = await Promise.all([migrate(db.owner, copy), migrate(ownerTwo, copy)]);
      expect([...a.applied, ...b.applied]).toEqual(['0098_note.sql']);
    } finally {
      await ownerTwo.end();
    }
  });

  it('refuses to run when an applied file has changed, and applies nothing', async () => {
    const file = join(copy, '0001_ledger_schema.sql');
    await writeFile(file, `${await readFile(file, 'utf8')}\n-- an edit after the fact\n`);
    await writeFile(join(copy, '0099_later.sql'), 'CREATE TABLE ledger.never_made (id int);\n');
    await expect(migrate(db.owner, copy)).rejects.toThrow(
      'migration 0001_ledger_schema.sql has changed since it was applied (checksum differs)',
    );
    const made = await db.owner.query<{ t: string | null }>("SELECT to_regclass('ledger.never_made') AS t");
    expect(made.rows[0]?.t).toBeNull();
  });

  it('refuses to run when an applied file is missing', async () => {
    await expect(migrate(db.owner, MIGRATIONS)).rejects.toThrow(
      'migration 0098_note.sql was applied but its file is missing',
    );
  });
});
