// Test helpers only. Not exported from the package.
import type { Account } from './accounts.js';
import type { Kobo } from './money.js';

export function wallet(id: string, posted: Kobo = 0n, held: Kobo = 0n): Account {
  return { id, type: 'wallet', posted, held };
}

export function cash(id = 'cash', posted: Kobo = 0n): Account {
  return { id, type: 'cash_at_bank', posted, held: 0n };
}

export function find(accounts: readonly Account[], id: string): Account {
  const account = accounts.find((candidate) => candidate.id === id);
  if (!account) throw new Error(`no account ${id}`);
  return account;
}
