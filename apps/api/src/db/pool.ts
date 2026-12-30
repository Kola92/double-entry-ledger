import { Pool } from 'pg';

export interface PoolOptions {
  connectionString: string;
  /** Most connections at once. 10 by default. */
  max?: number;
  /** How long a caller waits for a free connection before giving up. 10 seconds by default. */
  connectionTimeoutMillis?: number;
  /** Called when an idle connection fails, for example when Neon closes it while it sleeps. */
  onIdleError?: (error: Error) => void;
}

/**
 * The API's connections. No minimum, and idle ones close after 10 seconds, so Neon can sleep once
 * traffic stops: an open connection keeps it awake.
 */
export function createPool(options: PoolOptions): Pool {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    min: 0,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
  // Without a handler, an idle connection that the server closes raises an 'error' event with no
  // listener, and that crashes the whole process. The pool drops the dead connection by itself.
  pool.on(
    'error',
    options.onIdleError ??
      ((error) => console.error(`database pool: idle connection failed: ${error.message}`)),
  );
  // The pool stops listening for errors on a connection while it's handed out. Losing that connection
  // (Neon restarting, a network drop) then raises an 'error' event with no listener, and the whole
  // process exits. This listener keeps it alive. The query on that connection still fails, and the
  // posting reports and logs that failure.
  pool.on('connect', (client) => {
    client.on('error', () => undefined);
  });
  return pool;
}
