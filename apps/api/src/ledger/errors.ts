import type { RefusalCode } from '@ledger/domain';
import { DatabaseError } from 'pg';

/** Every way a posting can be refused, as the API will report it. */
export type PostingErrorCode =
  | RefusalCode
  | 'ACCOUNT_NOT_FOUND'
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

export interface ErrorLog {
  error(message: string): void;
}

/**
 * Turns anything that went wrong inside a posting into one code.
 *
 * Only a lock wait that ran out of time becomes BUSY. Every other database error is INTERNAL and gets
 * logged, the balance CHECK most of all: the lock and the rules should have refused an overdraft long
 * before the CHECK saw it, so a CHECK error here means a lock was missed. Reporting it as
 * INSUFFICIENT_FUNDS would hide that, and would let the race test pass with the lock removed.
 * Deadlocks aren't retried for the same reason: with the lock order right there are none.
 */
export function postingErrorCode(error: unknown, log: ErrorLog): PostingErrorCode {
  if (error instanceof PostingRefused) return error.code;
  if (error instanceof DatabaseError && error.code === '55P03') return 'BUSY';
  // The key is the first row a posting writes, so its foreign key is what notices a book that doesn't exist.
  if (error instanceof DatabaseError && error.constraint === 'idempotency_keys_book_id_fkey')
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
