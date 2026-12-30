import { join } from 'node:path';
import { Client } from 'pg';
import { migrate } from './migrate';

// Usage: DATABASE_URL=postgres://owner@host/db npm run migrate -w @ledger/api
// Connect as the owner role, never as ledger_app and never as a superuser.
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const result = await migrate(client, join(__dirname, '..', '..', 'migrations'));
    console.log(`applied: ${result.applied.join(', ') || 'none'}`);
    console.log(`already applied: ${result.alreadyApplied.join(', ') || 'none'}`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
