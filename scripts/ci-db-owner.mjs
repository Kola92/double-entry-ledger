// CI only. Creates the role that owns the schema and runs the migrations, so nothing runs as the
// superuser. A superuser ignores every permission, so a missing grant would never show.
//
// Connects once as the container's superuser (ADMIN_DATABASE_URL). Everything after this step uses
// DATABASE_URL, which is the new owner role.
import pg from 'pg';

const url = process.env.ADMIN_DATABASE_URL;
if (!url) throw new Error('ADMIN_DATABASE_URL is not set');

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('CREATE ROLE ledger_owner LOGIN NOSUPERUSER CREATEROLE CREATEDB');
  await client.query('ALTER DATABASE ledger_test OWNER TO ledger_owner');
  const { rows } = await client.query(
    "SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'ledger_owner'",
  );
  console.log(`ledger_owner: ${JSON.stringify(rows[0])}`);
} finally {
  await client.end();
}
