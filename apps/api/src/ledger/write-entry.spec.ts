import type { Posting } from '@ledger/domain';
import { describe, expect, it } from 'vitest';
import { writeEntry } from './posting.service';

// A fake connection that answers like Postgres, except that it can report a different balance after a
// line, or a different held amount, than the rules expect.
function fakeClient(balanceAfter: string, held = '0') {
  return {
    query: (sql: string) =>
      Promise.resolve({
        rows: sql.includes('journal_entries')
          ? [{ id: 'e1' }]
          : sql.includes('account_balances')
            ? [
                { account_id: 'ada', held_minor: held },
                { account_id: 'cash', held_minor: '0' },
              ]
            : [{ balance_after_minor: balanceAfter }],
      }),
  } as never;
}

const posting: Posting = {
  kind: 'payout',
  lines: [
    { accountId: 'ada', side: 'debit', amount: 100n, currency: 'NGN' },
    { accountId: 'cash', side: 'credit', amount: 100n, currency: 'NGN' },
  ],
  accounts: [
    { id: 'ada', type: 'wallet', posted: 900n, held: 0n },
    { id: 'cash', type: 'cash_at_bank', posted: 900n, held: 0n },
  ],
};

describe('writeEntry', () => {
  it('accepts lines whose stored balance matches the rules', async () => {
    const written = await writeEntry(fakeClient('900'), 'b1', posting);
    expect(written.id).toBe('e1');
    // A payout touches cash at bank, so it gets a reference the statement can find it by.
    expect(written.bankRef).toMatch(/^PAY-[0-9A-HJKMNP-TV-Z]{10}$/);
  });

  it('throws when the database and the rules disagree about a balance', async () => {
    await expect(writeEntry(fakeClient('901'), 'b1', posting)).rejects.toThrow(
      'account ada: the database says 901 kobo after the line, the rules say 900',
    );
  });

  it('throws when the database and the rules disagree about the held amount', async () => {
    await expect(writeEntry(fakeClient('900', '5'), 'b1', posting)).rejects.toThrow(
      'account ada: the database holds 5 kobo, the rules say 0',
    );
  });
});
