import { describe, expect, it } from 'vitest';
import { checkBalanced, deposit, payout, post, transfer, type Line } from './entries.js';
import { cash, find, wallet } from './test-fixtures.js';
import { MAX_AMOUNT_KOBO } from './money.js';

const line = (accountId: string, side: 'debit' | 'credit', amount: bigint, currency = 'NGN'): Line => ({
  accountId,
  side,
  amount,
  currency,
});

describe('checkBalanced', () => {
  it('accepts two lines whose debits equal credits', () => {
    expect(checkBalanced([line('a', 'debit', 500n), line('b', 'credit', 500n)]).ok).toBe(true);
  });

  it('accepts more than two lines when they balance', () => {
    const lines = [line('a', 'debit', 500n), line('b', 'credit', 200n), line('c', 'credit', 300n)];
    expect(checkBalanced(lines).ok).toBe(true);
  });

  it('refuses unbalanced lines', () => {
    expect(checkBalanced([line('a', 'debit', 500n), line('b', 'credit', 499n)])).toEqual({
      ok: false,
      code: 'UNBALANCED_ENTRY',
    });
  });

  it('refuses fewer than two lines', () => {
    expect(checkBalanced([])).toEqual({ ok: false, code: 'UNBALANCED_ENTRY' });
    expect(checkBalanced([line('a', 'debit', 500n)])).toEqual({ ok: false, code: 'UNBALANCED_ENTRY' });
  });

  it('refuses a zero or negative line, even when the sums match', () => {
    expect(checkBalanced([line('a', 'debit', 0n), line('b', 'credit', 0n)])).toEqual({
      ok: false,
      code: 'INVALID_AMOUNT',
    });
    expect(checkBalanced([line('a', 'debit', -5n), line('b', 'credit', -5n)])).toEqual({
      ok: false,
      code: 'INVALID_AMOUNT',
    });
  });

  it('refuses a second currency', () => {
    expect(checkBalanced([line('a', 'debit', 500n), line('b', 'credit', 500n, 'USD')])).toEqual({
      ok: false,
      code: 'UNBALANCED_ENTRY',
    });
  });

  it('is applied inside post, so unbalanced lines never move a balance', () => {
    const result = post(
      'transfer',
      [line('a', 'debit', 500n), line('b', 'credit', 400n)],
      [wallet('a', 1_000n), wallet('b')],
    );
    expect(result).toEqual({ ok: false, code: 'UNBALANCED_ENTRY' });
  });
});

describe('deposit', () => {
  it('debits cash at bank and credits the wallet, and both grow', () => {
    const result = deposit(cash(), wallet('ada'), 2_000_000n);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.lines).toEqual([
      line('cash', 'debit', 2_000_000n),
      line('ada', 'credit', 2_000_000n),
    ]);
    expect(find(result.value.accounts, 'cash').posted).toBe(2_000_000n);
    expect(find(result.value.accounts, 'ada').posted).toBe(2_000_000n);
  });

  it('refuses accounts of the wrong type', () => {
    expect(deposit(wallet('x'), wallet('ada'), 100n)).toEqual({ ok: false, code: 'WRONG_ACCOUNT_TYPE' });
    expect(deposit(cash(), cash('other'), 100n)).toEqual({ ok: false, code: 'WRONG_ACCOUNT_TYPE' });
  });

  it('refuses zero and the cap plus 1, and accepts the cap', () => {
    expect(deposit(cash(), wallet('ada'), 0n)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(deposit(cash(), wallet('ada'), MAX_AMOUNT_KOBO + 1n)).toEqual({
      ok: false,
      code: 'AMOUNT_TOO_LARGE',
    });
    expect(deposit(cash(), wallet('ada'), MAX_AMOUNT_KOBO).ok).toBe(true);
  });
});

describe('transfer', () => {
  it('moves money from one wallet to another', () => {
    const result = transfer(wallet('ada', 100_000n), wallet('bola'), 30_000n);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.lines).toEqual([line('ada', 'debit', 30_000n), line('bola', 'credit', 30_000n)]);
    expect(find(result.value.accounts, 'ada').posted).toBe(70_000n);
    expect(find(result.value.accounts, 'bola').posted).toBe(30_000n);
  });

  it('allows spending the exact balance, ending on zero', () => {
    const result = transfer(wallet('ada', 100_000n), wallet('bola'), 100_000n);
    expect(result.ok).toBe(true);
    if (result.ok) expect(find(result.value.accounts, 'ada').posted).toBe(0n);
  });

  it('refuses one kobo more than the balance', () => {
    expect(transfer(wallet('ada', 100_000n), wallet('bola'), 100_001n)).toEqual({
      ok: false,
      code: 'INSUFFICIENT_FUNDS',
    });
  });

  it('counts held money as unavailable', () => {
    // Posted 100,000 with 40,000 held leaves 60,000 to spend.
    expect(transfer(wallet('ada', 100_000n, 40_000n), wallet('bola'), 60_000n).ok).toBe(true);
    expect(transfer(wallet('ada', 100_000n, 40_000n), wallet('bola'), 60_001n)).toEqual({
      ok: false,
      code: 'INSUFFICIENT_FUNDS',
    });
  });

  it('refuses sending to yourself', () => {
    expect(transfer(wallet('ada', 100n), wallet('ada', 100n), 1n)).toEqual({
      ok: false,
      code: 'SAME_ACCOUNT',
    });
  });

  it('refuses cash at bank on either side', () => {
    expect(transfer(cash(), wallet('bola'), 1n)).toEqual({ ok: false, code: 'WRONG_ACCOUNT_TYPE' });
    expect(transfer(wallet('ada', 100n), cash(), 1n)).toEqual({ ok: false, code: 'WRONG_ACCOUNT_TYPE' });
  });
});

describe('payout', () => {
  it('debits the wallet and credits cash at bank, and both shrink', () => {
    const result = payout(wallet('ada', 50_000n), cash('cash', 50_000n), 20_000n);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.lines).toEqual([line('ada', 'debit', 20_000n), line('cash', 'credit', 20_000n)]);
    expect(find(result.value.accounts, 'ada').posted).toBe(30_000n);
    expect(find(result.value.accounts, 'cash').posted).toBe(30_000n);
  });

  it('refuses more than the wallet has', () => {
    expect(payout(wallet('ada', 50_000n), cash('cash', 50_000n), 50_001n)).toEqual({
      ok: false,
      code: 'INSUFFICIENT_FUNDS',
    });
  });

  it('refuses accounts of the wrong type', () => {
    expect(payout(cash(), cash('c2'), 1n)).toEqual({ ok: false, code: 'WRONG_ACCOUNT_TYPE' });
  });
});

describe('guards on post', () => {
  it('throws on a line naming an account that was not passed in', () => {
    expect(() =>
      post('transfer', [line('ada', 'debit', 100n), line('ghost', 'credit', 100n)], [wallet('ada', 1_000n)]),
    ).toThrow('ghost');
  });

  it('throws when an account arrives with held below zero', () => {
    // posted -5,000 and held -5,000 give available 0, so without this an overdraft would pass the floor check.
    expect(() =>
      post(
        'transfer',
        [line('ada', 'debit', 100n), line('bola', 'credit', 100n)],
        [wallet('ada', 1_000n, -1n), wallet('bola')],
      ),
    ).toThrow('held below zero');
  });

  it('refuses a line over the cap, even when the lines balance', () => {
    const over = MAX_AMOUNT_KOBO + 1n;
    expect(
      post('deposit', [line('cash', 'debit', over), line('ada', 'credit', over)], [cash(), wallet('ada')]),
    ).toEqual({ ok: false, code: 'AMOUNT_TOO_LARGE' });
  });
});
