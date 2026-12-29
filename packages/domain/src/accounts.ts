import type { Kobo } from './money.js';

export type AccountType = 'wallet' | 'cash_at_bank';
export type Side = 'debit' | 'credit';

/**
 * A wallet is money the company owes its customer, so it's a liability and grows with a credit.
 * Cash at bank is money the company holds, so it's an asset and grows with a debit.
 */
export function normalSide(type: AccountType): Side {
  return type === 'wallet' ? 'credit' : 'debit';
}

export interface Account {
  id: string;
  type: AccountType;
  /** The posted balance, on the account's normal side. */
  posted: Kobo;
  /** Money reserved by active, unexpired holds. Reserving writes no entry. */
  held: Kobo;
}

/** What a wallet can spend now. It never goes below zero; exactly zero is allowed. */
export function available(account: Account): Kobo {
  return account.posted - account.held;
}

/** Only wallets have a floor. Cash at bank is never overdrawn by customers, who can't spend more than it holds. */
export function canGoNegative(account: Account): boolean {
  return account.type !== 'wallet';
}
