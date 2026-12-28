import { describe, expect, it } from 'vitest';
import { LEDGER_CURRENCY } from './index.js';

describe('domain package', () => {
  it('loads and books in naira', () => {
    expect(LEDGER_CURRENCY).toBe('NGN');
  });
});
