import { describe, expect, it } from 'vitest';
import { requestHash, type Operation } from './request-hash';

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

// One sample of every operation. Typed as a record of every kind, so a new kind can't be left out.
const samples: { [K in Operation['kind']]: Extract<Operation, { kind: K }> } = {
  deposit: { kind: 'deposit', walletId: A, amount: 100n },
  transfer: { kind: 'transfer', fromId: A, toId: B, amount: 100n },
  payout: { kind: 'payout', walletId: A, amount: 100n },
  hold: { kind: 'hold', payerId: A, receiverId: B, amount: 100n, expiresInSeconds: 60 },
  capture: { kind: 'capture', holdId: A, amount: 100n },
  release: { kind: 'release', holdId: A },
  reversal: { kind: 'reversal', entryId: A },
};

/** The same field with a different value of the same type. */
function changed(value: unknown): unknown {
  if (typeof value === 'bigint') return value + 1n;
  if (typeof value === 'number') return value + 1;
  if (value === A) return B;
  if (value === B) return A;
  throw new Error(`no way to change ${String(value)}`);
}

describe('requestHash covers every field of every operation', () => {
  for (const sample of Object.values(samples)) {
    // Every field but the name, read from the sample itself, so a field added later is tested too.
    for (const field of Object.keys(sample).filter((key) => key !== 'kind')) {
      it(`${sample.kind}: changing only ${field} changes the hash`, () => {
        const fields: Record<string, unknown> = { ...sample };
        const other = { ...fields, [field]: changed(fields[field]) } as Operation;
        expect(requestHash(other)).not.toBe(requestHash(sample));
      });
    }
  }

  it('gives each operation a different hash from every other', () => {
    const hashes = Object.values(samples).map((sample) => requestHash(sample));
    expect(new Set(hashes).size).toBe(hashes.length);
  });
});
