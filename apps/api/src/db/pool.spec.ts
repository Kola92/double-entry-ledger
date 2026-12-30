import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createPool } from './pool';

// No database needed: a pool doesn't connect until it's first used.
describe('createPool', () => {
  it('keeps no idle connections for long, so Neon can sleep, and caps the pool at 10', async () => {
    const pool = createPool({ connectionString: 'postgres://nobody@localhost:1/none' });
    expect(pool.options).toMatchObject({
      max: 10,
      min: 0,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
    });
    await pool.end();
  });

  it("handles an idle connection's error instead of crashing the process", async () => {
    const seen: string[] = [];
    const pool = createPool({
      connectionString: 'postgres://nobody@localhost:1/none',
      onIdleError: (error) => seen.push(error.message),
    });
    // An 'error' event with no listener throws. With the handler it is only reported.
    expect(() => pool.emit('error', new Error('server closed the connection'))).not.toThrow();
    expect(seen).toEqual(['server closed the connection']);
    await pool.end();
  });

  it('gives every new connection its own error listener, so losing one in use does not crash the process', async () => {
    // pg-pool takes its listener off a connection while it's handed out. This one stays on.
    const pool = createPool({ connectionString: 'postgres://nobody@localhost:1/none' });
    const connection = new EventEmitter();
    pool.emit('connect', connection);
    expect(connection.listenerCount('error')).toBe(1);
    expect(() => connection.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
    await pool.end();
  });
});
