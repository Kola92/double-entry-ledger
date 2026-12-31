import type { RefusalCode } from '@ledger/domain';
import { DatabaseError } from 'pg';

/** Every way a posting can be refused, as the API will report it. */
export type PostingErrorCode =
  | RefusalCode
  | 'ACCOUNT_NOT_FOUND'
  | 'HOLD_NOT_FOUND'
  | 'ENTRY_NOT_FOUND'
  | 'INVALID_EXPIRY'
  | 'STATEMENT_NOT_FOUND'
  | 'RUN_NOT_FOUND'
  | 'INVALID_AS_OF'
  | 'INVALID_SEED'
  | 'INVALID_BREAKS'
  | 'BOOK_NOT_FOUND'
  | 'BOOK_EXPIRED'
  | 'KEY_REUSED'
  | 'INVALID_KEY'
  | 'BUSY'
  | 'INTERNAL';

/** A refusal the posting code decided on, so the transaction is rolled back and the code returned. */
export class PostingRefused extends Error {
  constructor(readonly code: PostingErrorCode) {
    super(code);
  }
}

const BOOK_KEYS = new Set([
  'idempotency_keys_book_id_fkey',
  'statements_book_id_fkey',
  'recon_runs_book_id_fkey',
]);

export interface ErrorLog {
  error(message: string): void;
}

/**
 * Turns anything that went wrong inside a posting into one code.
 *
 * Only a lock wait that ran out of time becomes BUSY, and only a hold that expired mid-posting (LG006)
 * becomes HOLD_NOT_ACTIVE. LG004, LG009, LG010 and a second reversal of one entry are INTERNAL: the locks
 * should have stopped each of them first. Every other database error is INTERNAL and gets
 * logged, the balance CHECK most of all: the lock and the rules should have refused an overdraft long
 * before the CHECK saw it, so a CHECK error here means a lock was missed. Reporting it as
 * INSUFFICIENT_FUNDS would hide that, and would let the race test pass with the lock removed.
 * Deadlocks aren't retried for the same reason: with the lock order right there are none.
 */
export function postingErrorCode(error: unknown, log: ErrorLog): PostingErrorCode {
  if (error instanceof PostingRefused) return error.code;
  if (error instanceof DatabaseError && error.code === '55P03') return 'BUSY';
  // A hold can expire in the instant between the rules saying yes and the write. No lock stops a clock,
  // so this one is an honest refusal, not a missed lock, and isn't logged.
  if (error instanceof DatabaseError && error.code === 'LG006') return 'HOLD_NOT_ACTIVE';
  // The first row each write makes has its own key to the book: a posting's idempotency key, a statement and a
  // run. That key is what notices a book that doesn't exist, or one the cleanup removed a moment ago.
  if (error instanceof DatabaseError && error.constraint !== undefined && BOOK_KEYS.has(error.constraint))
    return 'BOOK_NOT_FOUND';
  const detail =
    error instanceof DatabaseError
      ? `${error.code ?? '?'} ${error.constraint ?? ''} ${error.message}`
      : error instanceof Error
        ? error.message
        : 'a non-error was thrown';
  log.error(`posting failed with an unexpected error: ${detail}`);
  return 'INTERNAL';
}
