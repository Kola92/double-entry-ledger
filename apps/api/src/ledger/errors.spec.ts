import { DatabaseError } from 'pg';
import { describe, expect, it } from 'vitest';
import { PostingRefused, postingErrorCode } from './errors';

function dbError(code: string, constraint?: string): DatabaseError {
  const error = new DatabaseError('from the database', 0, 'error');
  error.code = code;
  if (constraint) error.constraint = constraint;
  return error;
}

describe('postingErrorCode', () => {
  const quiet = () => {
    const logged: string[] = [];
    return { log: { error: (message: string) => logged.push(message) }, logged };
  };

  it('reports the balance CHECK as INTERNAL and logs it, never as INSUFFICIENT_FUNDS', () => {
    // If this ever fires, a lock was missed. Calling it INSUFFICIENT_FUNDS would let the 50-transfer race
    // pass with the lock removed, because the final numbers would look right.
    const { log, logged } = quiet();
    expect(postingErrorCode(dbError('23514', 'account_balances_available_not_negative'), log)).toBe(
      'INTERNAL',
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('account_balances_available_not_negative');
  });

  it('reports a deadlock as INTERNAL: with the lock order right there are none, so one is a bug', () => {
    const { log, logged } = quiet();
    expect(postingErrorCode(dbError('40P01'), log)).toBe('INTERNAL');
    expect(logged).toHaveLength(1);
  });

  it('reports a lock timeout as BUSY, without logging', () => {
    const { log, logged } = quiet();
    expect(postingErrorCode(dbError('55P03'), log)).toBe('BUSY');
    expect(logged).toHaveLength(0);
  });

  it("reports a missing book as BOOK_NOT_FOUND, through each first row's key to the book, without logging", () => {
    const { log, logged } = quiet();
    for (const key of [
      'idempotency_keys_book_id_fkey',
      'statements_book_id_fkey',
      'recon_runs_book_id_fkey',
    ]) {
      expect(postingErrorCode(dbError('23503', key), log), key).toBe('BOOK_NOT_FOUND');
    }
    expect(logged).toHaveLength(0);
    // Any other foreign key is a bug, not a missing book.
    expect(postingErrorCode(dbError('23503', 'recon_items_entry_same_book'), log)).toBe('INTERNAL');
  });

  it("passes a refusal's own code through", () => {
    const { log, logged } = quiet();
    expect(postingErrorCode(new PostingRefused('INSUFFICIENT_FUNDS'), log)).toBe('INSUFFICIENT_FUNDS');
    expect(postingErrorCode(new PostingRefused('KEY_REUSED'), log)).toBe('KEY_REUSED');
    expect(logged).toHaveLength(0);
  });

  it('reports anything else as INTERNAL', () => {
    const { log } = quiet();
    expect(postingErrorCode(new Error('boom'), log)).toBe('INTERNAL');
    expect(postingErrorCode('a string', log)).toBe('INTERNAL');
  });
});
