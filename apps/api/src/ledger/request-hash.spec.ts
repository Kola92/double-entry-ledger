import { describe, expect, it } from 'vitest';
import { requestHash } from './request-hash';

const A = '01a2c6d0-0000-7000-8000-000000000001';
const B = '01a2c6d0-0000-7000-8000-000000000002';

describe('requestHash', () => {
  it('is the same for the same request', () => {
    expect(requestHash({ kind: 'transfer', fromId: A, toId: B, amount: 100n })).toBe(
      requestHash({ kind: 'transfer', fromId: A, toId: B, amount: 100n }),
    );
  });

  it('differs when any field differs', () => {
    const base = requestHash({ kind: 'transfer', fromId: A, toId: B, amount: 100n });
    expect(requestHash({ kind: 'transfer', fromId: A, toId: B, amount: 101n })).not.toBe(base);
    expect(requestHash({ kind: 'transfer', fromId: B, toId: A, amount: 100n })).not.toBe(base);
  });

  it('differs for a deposit and a payout with the same wallet and amount', () => {
    expect(requestHash({ kind: 'deposit', walletId: A, amount: 100n })).not.toBe(
      requestHash({ kind: 'payout', walletId: A, amount: 100n }),
    );
  });
});
