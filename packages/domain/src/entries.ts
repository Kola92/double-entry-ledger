import { available, canGoNegative, normalSide, type Account, type Side } from './accounts.js';
import { checkAmount, type Kobo } from './money.js';
import { accept, refuse, type Result } from './result.js';

export const CURRENCY = 'NGN' as const;

export type EntryKind = 'deposit' | 'transfer' | 'payout' | 'capture' | 'reversal';

export interface Line {
  accountId: string;
  side: Side;
  amount: Kobo;
  currency: string;
}

export interface Posting {
  kind: EntryKind;
  lines: Line[];
  /** Every account the lines touch, with its new posted balance. */
  accounts: Account[];
}

/** The one check every entry passes: two or more lines, every amount above zero, one currency, debits equal credits. */
export function checkBalanced(lines: readonly Line[]): Result<readonly Line[]> {
  if (lines.length < 2) return refuse('UNBALANCED_ENTRY');
  let debits = 0n;
  let credits = 0n;
  for (const line of lines) {
    // The same 1 kobo to NGN 1 billion rule as every movement, so a line passed straight to post can't break ADR-003.
    const checked = checkAmount(line.amount);
    if (!checked.ok) return refuse(checked.code);
    if (line.currency !== CURRENCY) return refuse('UNBALANCED_ENTRY');
    if (line.side === 'debit') debits += line.amount;
    else credits += line.amount;
  }
  if (debits !== credits) return refuse('UNBALANCED_ENTRY');
  return accept(lines);
}

/**
 * Applies balanced lines to the accounts they touch and refuses the entry if any wallet would be overdrawn.
 * Shared by every movement, reversals included, so no path can skip the overdraft check.
 */
export function post(kind: EntryKind, lines: Line[], accounts: readonly Account[]): Result<Posting> {
  const balanced = checkBalanced(lines);
  if (!balanced.ok) return refuse(balanced.code);

  // A negative held figure is a caller's mistake, and it would hide an overdraft: posted -5,000 and held -5,000
  // still give available 0. Refuse to work with it at all.
  for (const account of accounts) {
    if (account.held < 0n) throw new Error(`account ${account.id} arrived with held below zero`);
  }
  const byId = new Map(accounts.map((account) => [account.id, { ...account }]));
  for (const line of lines) {
    const account = byId.get(line.accountId);
    if (!account) throw new Error(`line names an account that wasn't passed in: ${line.accountId}`);
    // A line on the account's normal side grows it. The other side shrinks it.
    account.posted += line.side === normalSide(account.type) ? line.amount : -line.amount;
  }

  const touched = [...byId.values()];
  for (const account of touched) {
    if (!canGoNegative(account) && available(account) < 0n) return refuse('INSUFFICIENT_FUNDS');
  }
  return accept({ kind, lines, accounts: touched });
}

function line(accountId: string, side: Side, amount: Kobo): Line {
  return { accountId, side, amount, currency: CURRENCY };
}

/** Money arrives at the bank for a customer: debit cash at bank, credit the wallet. */
export function deposit(cash: Account, wallet: Account, amount: Kobo): Result<Posting> {
  if (cash.type !== 'cash_at_bank' || wallet.type !== 'wallet') return refuse('WRONG_ACCOUNT_TYPE');
  const checked = checkAmount(amount);
  if (!checked.ok) return refuse(checked.code);
  return post('deposit', [line(cash.id, 'debit', amount), line(wallet.id, 'credit', amount)], [cash, wallet]);
}

/** One customer pays another: debit the sender's wallet, credit the receiver's. */
export function transfer(from: Account, to: Account, amount: Kobo): Result<Posting> {
  if (from.type !== 'wallet' || to.type !== 'wallet') return refuse('WRONG_ACCOUNT_TYPE');
  if (from.id === to.id) return refuse('SAME_ACCOUNT');
  const checked = checkAmount(amount);
  if (!checked.ok) return refuse(checked.code);
  return post('transfer', [line(from.id, 'debit', amount), line(to.id, 'credit', amount)], [from, to]);
}

/** Money leaves for the customer's bank: debit the wallet, credit cash at bank. */
export function payout(wallet: Account, cash: Account, amount: Kobo): Result<Posting> {
  if (wallet.type !== 'wallet' || cash.type !== 'cash_at_bank') return refuse('WRONG_ACCOUNT_TYPE');
  const checked = checkAmount(amount);
  if (!checked.ok) return refuse(checked.code);
  return post('payout', [line(wallet.id, 'debit', amount), line(cash.id, 'credit', amount)], [wallet, cash]);
}
