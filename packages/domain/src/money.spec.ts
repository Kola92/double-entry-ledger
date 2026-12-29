import { describe, expect, it } from 'vitest';
import { checkAmount, formatNaira, MAX_AMOUNT_KOBO, parseAmount } from './money.js';

describe('parseAmount', () => {
  it('reads whole kobo from a string', () => {
    expect(parseAmount('100000')).toEqual({ ok: true, value: 100_000n });
  });

  it('accepts 1 kobo, the smallest amount', () => {
    expect(parseAmount('1')).toEqual({ ok: true, value: 1n });
  });

  it('refuses zero', () => {
    expect(parseAmount('0')).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
  });

  it('accepts the cap and refuses the cap plus 1', () => {
    expect(parseAmount('100000000000')).toEqual({ ok: true, value: MAX_AMOUNT_KOBO });
    expect(parseAmount('100000000001')).toEqual({ ok: false, code: 'AMOUNT_TOO_LARGE' });
  });

  // BigInt(" 12 ") is 12 and BigInt("") is 0, so the text has to be checked before BigInt sees it.
  it.each([' 12 ', '', '012', '-5', '+5', '1.5', '1,000', '1e3', '0x10', '١٢'])('refuses %j', (text) => {
    expect(parseAmount(text)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
  });

  it('refuses a number, even a whole one, and a bigint', () => {
    expect(parseAmount(100)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(parseAmount(100n)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(parseAmount(null)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
  });
});

describe('checkAmount', () => {
  it('works on both sides of each edge', () => {
    expect(checkAmount(0n)).toEqual({ ok: false, code: 'INVALID_AMOUNT' });
    expect(checkAmount(1n)).toEqual({ ok: true, value: 1n });
    expect(checkAmount(MAX_AMOUNT_KOBO)).toEqual({ ok: true, value: MAX_AMOUNT_KOBO });
    expect(checkAmount(MAX_AMOUNT_KOBO + 1n)).toEqual({ ok: false, code: 'AMOUNT_TOO_LARGE' });
  });
});

describe('formatNaira', () => {
  it.each([
    [0n, 'NGN 0.00'],
    [1n, 'NGN 0.01'],
    [100n, 'NGN 1.00'],
    [100_000n, 'NGN 1,000.00'],
    [2_000_050n, 'NGN 20,000.50'],
    [MAX_AMOUNT_KOBO, 'NGN 1,000,000,000.00'],
    [-150n, '-NGN 1.50'],
  ])('formats %s kobo as %s', (kobo, text) => {
    expect(formatNaira(kobo)).toBe(text);
  });

  it('stays exact past the largest safe JavaScript number', () => {
    expect(formatNaira(9_007_199_254_740_993n)).toBe('NGN 90,071,992,547,409.93');
  });
});
