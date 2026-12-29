import { describe, expect, it } from 'vitest';
import { deposit, transfer } from './entries.js';
import { cash, find, wallet } from './test-fixtures.js';
import { reverse, type PostedEntry } from './reversals.js';

function posted(id: string, result: ReturnType<typeof transfer>): PostedEntry {
  if (!result.ok) throw new Error('setup failed');
  return {
    id,
    kind: result.value.kind,
    lines: result.value.lines,
    reversesEntryId: null,
    reversedById: null,
  };
}

describe('reverse', () => {
  it('swaps every line and puts both balances back', () => {
    const entry = posted('e1', transfer(wallet('ada', 100_000n), wallet('bola'), 30_000n));
    const result = reverse(entry, [wallet('ada', 70_000n), wallet('bola', 30_000n)]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.kind).toBe('reversal');
    expect(result.value.lines.map((line) => [line.accountId, line.side])).toEqual([
      ['ada', 'credit'],
      ['bola', 'debit'],
    ]);
    expect(find(result.value.accounts, 'ada').posted).toBe(100_000n);
    expect(find(result.value.accounts, 'bola').posted).toBe(0n);
  });

  it('refuses to reverse an entry twice', () => {
    const entry = { ...posted('e1', transfer(wallet('ada', 100n), wallet('bola'), 50n)), reversedById: 'e2' };
    expect(reverse(entry, [wallet('ada', 50n), wallet('bola', 50n)])).toEqual({
      ok: false,
      code: 'ALREADY_REVERSED',
    });
  });

  it('refuses to reverse a reversal', () => {
    const entry = {
      ...posted('e2', transfer(wallet('bola', 50n), wallet('ada'), 50n)),
      reversesEntryId: 'e1',
    };
    expect(reverse(entry, [wallet('ada', 100n), wallet('bola', 0n)])).toEqual({
      ok: false,
      code: 'CANNOT_REVERSE_REVERSAL',
    });
  });

  it('refuses to reverse a deposit once the money has been spent', () => {
    const dep = deposit(cash(), wallet('ada'), 100_000n);
    if (!dep.ok) throw new Error('setup failed');
    const entry: PostedEntry = {
      id: 'd1',
      kind: 'deposit',
      lines: dep.value.lines,
      reversesEntryId: null,
      reversedById: null,
    };
    // Ada spent 1 kobo of it, so taking the whole deposit back would leave her at -1.
    expect(reverse(entry, [cash('cash', 100_000n), wallet('ada', 99_999n)])).toEqual({
      ok: false,
      code: 'INSUFFICIENT_FUNDS',
    });
    // With all of it still there, the reversal goes through and Ada ends on zero.
    const back = reverse(entry, [cash('cash', 100_000n), wallet('ada', 100_000n)]);
    expect(back.ok).toBe(true);
    if (back.ok) expect(find(back.value.accounts, 'ada').posted).toBe(0n);
  });
});
