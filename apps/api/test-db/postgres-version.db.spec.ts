import { Client } from 'pg';
import { describe, expect, it } from 'vitest';

describe('Postgres', () => {
  // No DATABASE_URL means a failed test, never a skipped one, so a missing database can't hide.
  it('is reachable and runs major version 18', async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set: test:db needs a Postgres 18 server');

    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      const result = await client.query<{ num: string; full: string }>(
        "SELECT current_setting('server_version_num') AS num, version() AS full",
      );
      const row = result.rows[0];
      if (!row) throw new Error('version query returned no row');
      // Neon applies minor updates itself, so only the major version is pinned. The full string is
      // printed so a status file can quote it.
      console.log(`Postgres server: ${row.full}`);
      expect(Math.floor(Number(row.num) / 10000)).toBe(18);
    } finally {
      await client.end();
    }
  });
});
