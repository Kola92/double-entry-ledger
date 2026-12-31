// A refused movement is a normal outcome, so it comes back as a value, not an exception. TypeScript then makes
// every caller look at `ok` before it can reach the value. Exceptions are kept for programming mistakes.

export type RefusalCode =
  | 'INVALID_AMOUNT'
  | 'AMOUNT_TOO_LARGE'
  | 'INSUFFICIENT_FUNDS'
  | 'SAME_ACCOUNT'
  | 'WRONG_ACCOUNT_TYPE'
  | 'UNBALANCED_ENTRY'
  | 'ALREADY_REVERSED'
  | 'CANNOT_REVERSE_REVERSAL'
  | 'HOLD_NOT_ACTIVE'
  | 'CAPTURE_TOO_LARGE'
  | 'NOT_ENOUGH_HISTORY';

export type Result<T> = { ok: true; value: T } | { ok: false; code: RefusalCode };

export function accept<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function refuse<T = never>(code: RefusalCode): Result<T> {
  return { ok: false, code };
}
