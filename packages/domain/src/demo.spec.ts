import { describe, expect, it } from 'vitest';
import type { Account } from './accounts.js';
import { transfer } from './entries.js';
import { find, wallet } from './test-fixtures.js';

describe('the demo numbers, one after another', () => {
  it('Ada has NGN 20,000 and sends NGN 1,000 fifty times: 20 pass, 30 are refused, Ada ends on zero', () => {
    let ada: Account = wallet('ada', 2_000_000n);
    let bola: Account = wallet('bola');
    const codes: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const result = transfer(ada, bola, 100_000n);
      if (result.ok) {
        ada = find(result.value.accounts, 'ada');
        bola = find(result.value.accounts, 'bola');
        codes.push('POSTED');
      } else {
        codes.push(result.code);
      }
    }
    expect(codes.filter((code) => code === 'POSTED')).toHaveLength(20);
    expect(codes.filter((code) => code === 'INSUFFICIENT_FUNDS')).toHaveLength(30);
    expect(ada.posted).toBe(0n);
    expect(bola.posted).toBe(2_000_000n);
  });
});
