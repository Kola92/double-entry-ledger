import { describe, expect, it } from 'vitest';
import type { Account } from './accounts.js';
import { deposit, payout, transfer, type Posting } from './entries.js';
import { cash, wallet } from './test-fixtures.js';
import { MAX_AMOUNT_KOBO } from './money.js';
import type { Result } from './result.js';

// A tiny seeded generator, so every run makes the same 1,000 movements and a failure can be replayed.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('1,000 random movements from a fixed seed', () => {
  it('keeps debits equal to credits and every wallet at or above zero, after every movement', () => {
    const next = mulberry32(20261229);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const book = new Map<string, Account>([
      ['cash', cash()],
      ...['ada', 'bola', 'chidi', 'dami'].map((id) => [id, wallet(id)] as [string, Account]),
    ]);
    const wallets = ['ada', 'bola', 'chidi', 'dami'];
    let debits = 0n;
    let credits = 0n;
    const tally = {
      deposit: { accepted: 0, refused: 0 },
      transfer: { accepted: 0, refused: 0 },
      payout: { accepted: 0, refused: 0 },
    };

    for (let i = 0; i < 1_000; i += 1) {
      const kind = pick(['deposit', 'transfer', 'payout'] as const);
      // Mostly 1 kobo to NGN 5,000, so some movements outrun the balance. A few are 0 or over the cap,
      // so deposits get refused too.
      const roll = next();
      const amount =
        roll < 0.03 ? 0n : roll < 0.06 ? MAX_AMOUNT_KOBO + 1n : BigInt(1 + Math.floor(next() * 500_000));
      const a = book.get(pick(wallets));
      const b = book.get(pick(wallets));
      const bank = book.get('cash');
      if (!a || !b || !bank) throw new Error('missing account');
      let result: Result<Posting>;
      if (kind === 'deposit') result = deposit(bank, a, amount);
      else if (kind === 'payout') result = payout(a, bank, amount);
      else result = transfer(a, b, amount);

      if (result.ok) {
        tally[kind].accepted += 1;
        for (const account of result.value.accounts) book.set(account.id, account);
        for (const line of result.value.lines) {
          if (line.side === 'debit') debits += line.amount;
          else credits += line.amount;
        }
      } else {
        tally[kind].refused += 1;
      }

      expect(debits).toBe(credits);
      for (const id of wallets) expect(book.get(id)?.posted ?? -1n).toBeGreaterThanOrEqual(0n);
      // Cash at bank always equals what the wallets hold between them.
      const owed = wallets.reduce((sum, id) => sum + (book.get(id)?.posted ?? 0n), 0n);
      expect(book.get('cash')?.posted).toBe(owed);
    }

    // Without these, a run that refused everything would pass.
    for (const { accepted, refused } of Object.values(tally)) {
      expect(accepted).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
    }
  });
});
