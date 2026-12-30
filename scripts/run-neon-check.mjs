// CI only. Runs docs/neon-check.sql the way Neon's SQL Editor will, on a fresh database owned by the
// owner role, and fails unless every check passes and nothing is left behind afterwards.
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is not set');

const admin = new pg.Client({ connectionString: url });
await admin.connect();
await admin.query('DROP DATABASE IF EXISTS neon_check');
await admin.query('CREATE DATABASE neon_check');
await admin.end();

const target = new URL(url);
target.pathname = '/neon_check';
const client = new pg.Client({ connectionString: target.toString() });
await client.connect();
let failed;
try {
  const results = await client.query(
    await readFile(new URL('../docs/neon-check.sql', import.meta.url), 'utf8'),
  );
  const report = [...results]
    .reverse()
    .find((result) => result.command === 'SELECT' && result.fields.length === 5);
  if (!report) throw new Error('the script printed no report');
  console.table(report.rows);
  const summary = report.rows.at(-1);
  const left = await client.query(
    "SELECT (SELECT count(*) FROM pg_namespace WHERE nspname = 'ledger')::int AS schemas",
  );
  console.log(`left behind: ${JSON.stringify(left.rows[0])}`);
  failed = summary?.result !== 'PASS' || left.rows[0].schemas !== 0;
} finally {
  await client.end();
}
if (failed) {
  console.error('the Neon check did not pass');
  process.exitCode = 1;
}
