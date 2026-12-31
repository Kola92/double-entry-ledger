import { describe, expect, it } from 'vitest';
import {
  addWorkingDays,
  dayNumber,
  fromDayNumber,
  isCalendarDate,
  workingDaysAfter,
  workingDaysBefore,
} from './calendar.js';
import { BREAK_TYPES, reconcile, type BankLine, type BreakType, type Movement } from './reconcile.js';
import { generateStatement, seededRandom, swapDigits } from './statement.js';

// 2027-01-01 is a Friday.
const FRI = '2027-01-01';
const SAT = '2027-01-02';
const MON = '2027-01-04';
const TUE = '2027-01-05';
const WED = '2027-01-06';
const THU = '2027-01-07';

describe('the calendar', () => {
  it('agrees with Date for every day of a century, both ways', () => {
    const start = Date.UTC(1950, 0, 1) / 86_400_000;
    for (let day = start; day < start + 36_525; day++) {
      const date = new Date(day * 86_400_000).toISOString().slice(0, 10);
      if (dayNumber(date) !== BigInt(day) || fromDayNumber(BigInt(day)) !== date) {
        throw new Error(`calendar disagrees with Date on ${date}`);
      }
      const weekday = new Date(day * 86_400_000).getUTCDay();
      const working = weekday !== 0 && weekday !== 6;
      if (workingDaysAfter(fromDayNumber(BigInt(day - 1)), date) !== (working ? 1n : 0n)) {
        throw new Error(`working day rule disagrees with Date on ${date}`);
      }
    }
  });

  it('counts working days after a date the way the design says', () => {
    expect(workingDaysAfter(FRI, MON)).toBe(1n);
    expect(workingDaysAfter(FRI, TUE)).toBe(2n);
    expect(workingDaysAfter(SAT, MON)).toBe(1n);
    expect(workingDaysAfter(FRI, SAT)).toBe(0n);
    expect(workingDaysAfter(MON, FRI)).toBe(0n);
    expect(workingDaysAfter('2026-12-31', FRI)).toBe(1n);
    expect(addWorkingDays(FRI, 1n)).toBe(MON);
    expect(addWorkingDays(SAT, 1n)).toBe(MON);
    expect(workingDaysBefore(MON, 1n)).toBe(FRI);
    expect(workingDaysBefore(SAT, 0n)).toBe(FRI);
  });

  it('refuses dates that are not real', () => {
    for (const bad of ['2027-02-29', '2027-13-01', '2027-1-01', '2027-01-32', '0000-01-01', '', 20270101]) {
      expect(isCalendarDate(bad)).toBe(false);
    }
    expect(isCalendarDate('2028-02-29')).toBe(true);
  });
});

const ours = (overrides: Partial<Movement> = {}): Movement => ({
  entryId: 'e1',
  bankRef: 'A',
  amount: 1_000n,
  date: MON,
  ...overrides,
});
const bank = (overrides: Partial<BankLine> = {}): BankLine => ({
  id: 'l1',
  bankRef: 'A',
  amount: 1_000n,
  date: MON,
  ...overrides,
});
const types = (movements: Movement[], lines: BankLine[], asOf = '2027-01-08') =>
  reconcile(movements, lines, asOf).items.map((item) => item.type);

describe('the matcher, case by case', () => {
  it('calls a Friday entry with no bank line in transit on Monday, and missing on Tuesday', () => {
    expect(types([ours({ date: FRI })], [], MON)).toEqual(['IN_TRANSIT']);
    expect(types([ours({ date: FRI })], [], TUE)).toEqual(['MISSING_FROM_BANK']);
  });

  it('matches a line settled the next working day, and calls the one after late', () => {
    expect(types([ours()], [bank({ date: TUE })])).toEqual(['MATCHED']);
    expect(types([ours()], [bank({ date: WED })])).toEqual(['LATE']);
    expect(types([ours({ date: FRI })], [bank({ date: MON })])).toEqual(['MATCHED']);
  });

  it('matches a bank line dated before ours', () => {
    expect(types([ours({ date: THU })], [bank({ date: MON })])).toEqual(['MATCHED']);
  });

  it('pairs with the right copy even when a wrong one comes first', () => {
    expect(types([ours()], [bank({ id: 'l0', amount: 999n }), bank()])).toEqual([
      'MATCHED',
      'DUPLICATE_AT_BANK',
    ]);
    const result = reconcile([ours()], [bank({ id: 'l0', amount: 999n }), bank()], '2027-01-08');
    expect(result.items[0]).toMatchObject({ lineId: 'l1', difference: 0n });
    expect(result.items[1]).toMatchObject({ lineId: 'l0', difference: -999n });
  });

  it('pairs two right copies by the earlier date, then the lower id', () => {
    const later = reconcile([ours()], [bank({ id: 'l0', date: TUE }), bank({ id: 'l9' })], '2027-01-08');
    expect(later.items.map((item) => [item.type, item.lineId])).toEqual([
      ['MATCHED', 'l9'],
      ['DUPLICATE_AT_BANK', 'l0'],
    ]);
    const same = reconcile([ours()], [bank({ id: 'l9' }), bank({ id: 'l0' })], '2027-01-08');
    expect(same.items.map((item) => [item.type, item.lineId])).toEqual([
      ['MATCHED', 'l0'],
      ['DUPLICATE_AT_BANK', 'l9'],
    ]);
  });

  it('calls the same amount in the opposite direction a wrong amount, 2,000 apart', () => {
    const result = reconcile([ours()], [bank({ amount: -1_000n })], '2027-01-08');
    expect(result.items).toEqual([{ type: 'WRONG_AMOUNT', entryId: 'e1', lineId: 'l1', difference: 2_000n }]);
  });

  it('calls a line that is both late and wrong a wrong amount only', () => {
    expect(types([ours()], [bank({ date: THU, amount: 5n })])).toEqual(['WRONG_AMOUNT']);
  });

  it('calls an unknown reference twice missing from our ledger, then a duplicate', () => {
    expect(types([], [bank({ id: 'l2', date: TUE }), bank()])).toEqual([
      'MISSING_FROM_LEDGER',
      'DUPLICATE_AT_BANK',
    ]);
    expect(reconcile([], [bank({ id: 'l2', date: TUE }), bank()], '2027-01-08').items[0]!.lineId).toBe('l1');
  });

  it('never matches an entry with no reference, even a recent one', () => {
    expect(types([ours({ bankRef: null })], [bank()])).toEqual(['MISSING_FROM_BANK', 'MISSING_FROM_LEDGER']);
    expect(types([ours({ bankRef: null, date: MON })], [], MON)).toEqual(['MISSING_FROM_BANK']);
  });

  it('leaves out anything dated after asOf, on both sides', () => {
    const result = reconcile([ours({ date: SAT })], [bank({ date: SAT })], FRI);
    expect(result).toEqual({ items: [], ledgerTotal: 0n, bankTotal: 0n, status: 'clean' });
  });

  it('leaves out an entry that put nothing on the bank', () => {
    expect(types([ours({ amount: 0n })], [])).toEqual([]);
  });

  it('counts an item still in transit as clean', () => {
    const result = reconcile([ours({ date: FRI })], [], MON);
    expect(result.items.map((item) => item.type)).toEqual(['IN_TRANSIT']);
    expect(result.status).toBe('clean');
    expect(reconcile([ours({ date: FRI })], [], TUE).status).toBe('breaks');
  });

  it('lists unknown references the same way whatever order the bank sent them in', () => {
    const first = bank({ id: 'l1', bankRef: 'ZZZ' });
    const second = bank({ id: 'l2', bankRef: 'AAA' });
    const forward = reconcile([], [first, second], '2027-01-08').items;
    expect(reconcile([], [second, first], '2027-01-08').items).toEqual(forward);
    expect(forward.map((item) => item.lineId)).toEqual(['l2', 'l1']);
  });

  it('refuses two movements with one reference', () => {
    expect(() => reconcile([ours(), ours({ entryId: 'e2' })], [], '2027-01-08')).toThrow(
      'two movements share reference A',
    );
  });
});

describe('swapping two digits', () => {
  it('swaps the rightmost pair that differs, and keeps the sign', () => {
    expect(swapDigits(12_345n)).toBe(12_354n);
    expect(swapDigits(-12_345n)).toBe(-12_354n);
    expect(swapDigits(1_200n)).toBe(1_020n);
    expect(swapDigits(5_555n)).toBe(5_556n);
    expect(swapDigits(10n)).toBe(1n);
    expect(swapDigits(100_000_000_000n)).toBe(10_000_000_000n);
  });
});

/** About a dozen movements on working days before closing, some in, some out, a few recent. */
function history(seed: number, closingDate: string): Movement[] {
  const random = seededRandom(seed * 7 + 1);
  return Array.from({ length: 12 }, (_, i) => ({
    entryId: `e${i.toString().padStart(2, '0')}`,
    bankRef: `R${i}`,
    amount: BigInt(10_000 + random(5_000_000)) * (i > 3 && random(3) === 0 ? -1n : 1n),
    date: workingDaysBefore(closingDate, BigInt(Math.max(0, 10 - i))),
  }));
}

const key = (item: { type: string; entryId: string | null; lineId: string | null }) =>
  `${item.type} ${item.entryId} ${item.lineId}`;

describe('the generator against the matcher', () => {
  it('finds exactly what it planted, for 1,200 statements, and every kobo of the gap is explained', () => {
    let runs = 0;
    for (let seed = 1; seed <= 1_200; seed++) {
      const closingDate = fromDayNumber(20_800n + BigInt(seed % 400));
      const movements = history(seed, closingDate);
      const breaks: BreakType[] =
        seed % 3 === 0 ? [] : seed % 3 === 1 ? [BREAK_TYPES[seed % 6]!] : [...BREAK_TYPES];
      const generated = generateStatement({ movements, closingDate, seed, breaks });
      if (!generated.ok) throw new Error(`seed ${seed}: ${generated.code}`);
      runs++;
      const { lines, planted } = generated.value;
      const result = reconcile(movements, lines, closingDate);

      const found = result.items
        .filter((item) => item.type !== 'MATCHED')
        .map(key)
        .sort();
      expect(found, `seed ${seed}`).toEqual(planted.map(key).sort());
      expect(planted.map((item) => item.type).sort()).toEqual([...breaks].sort());
      if (breaks.length === 0) expect(result.status).toBe('clean');

      const explained = result.items.reduce((sum, item) => sum + item.difference, 0n);
      expect(explained).toBe(result.ledgerTotal - result.bankTotal);
      const entries = result.items.flatMap((item) => (item.entryId ? [item.entryId] : []));
      expect(entries.sort()).toEqual(movements.map((movement) => movement.entryId).sort());
      const lineIds = result.items.flatMap((item) => (item.lineId ? [item.lineId] : []));
      expect(lineIds.sort()).toEqual(lines.map((line) => line.id).sort());

      const reversed = reconcile([...movements].reverse(), [...lines].reverse(), closingDate);
      expect(reversed.items).toEqual(result.items);
      expect(generateStatement({ movements, closingDate, seed, breaks })).toEqual(generated);
      expect(generateStatement({ movements: [...movements].reverse(), closingDate, seed, breaks })).toEqual(
        generated,
      );
      for (const line of lines) expect(line.date <= closingDate).toBe(true);
    }
    expect(runs).toBe(1_200);
  });

  it('plants a wrong amount as two swapped digits, and the bank charge as NGN 50 out', () => {
    const closingDate = '2027-01-08';
    const generated = generateStatement({
      movements: [ours({ amount: 12_345n, date: MON })],
      closingDate,
      seed: 4,
      breaks: ['WRONG_AMOUNT', 'MISSING_FROM_LEDGER'],
    });
    if (!generated.ok) throw new Error(generated.code);
    expect(generated.value.lines.map((line) => line.amount).sort((a, b) => (a < b ? -1 : 1))).toEqual([
      -5_000n,
      12_354n,
    ]);
    expect(generated.value.lines.find((line) => line.amount === -5_000n)!.bankRef).toMatch(/^CHG-/);
  });

  it('uses the seed: over 60 seeds, either of two old movements can be picked, and lines settle on either day', () => {
    const closingDate = '2027-01-08';
    const movements = [
      ours({ entryId: 'e1', bankRef: 'A', date: MON }),
      ours({ entryId: 'e2', bankRef: 'B', date: TUE }),
    ];
    const picked = new Set<string | null>();
    const settled = new Set<string>();
    for (let seed = 1; seed <= 60; seed++) {
      const missing = generateStatement({ movements, closingDate, seed, breaks: ['MISSING_FROM_BANK'] });
      if (!missing.ok) throw new Error(missing.code);
      picked.add(missing.value.planted[0]!.entryId);
      const none = generateStatement({ movements, closingDate, seed, breaks: [] });
      if (!none.ok) throw new Error(none.code);
      for (const line of none.value.lines) settled.add(`${line.bankRef} ${line.date}`);
    }
    expect([...picked].sort()).toEqual(['e1', 'e2']);
    // Each movement settles on its own day for some seeds and the next working day for others.
    expect([...settled].sort()).toEqual([`A ${MON}`, `A ${TUE}`, `B ${TUE}`, `B ${WED}`]);
  });

  it('fills in transit first, so the one recent movement is always the one in transit', () => {
    const closingDate = '2027-01-08';
    // One movement 4 working days old, and one from the day before closing: 1 working day old.
    const movements = [
      ours({ entryId: 'old', bankRef: 'A', date: MON }),
      ours({ entryId: 'recent', bankRef: 'B', date: THU }),
    ];
    for (let seed = 1; seed <= 60; seed++) {
      const generated = generateStatement({
        movements,
        closingDate,
        seed,
        breaks: ['DUPLICATE_AT_BANK', 'IN_TRANSIT'],
      });
      if (!generated.ok) throw new Error(`seed ${seed}: ${generated.code}`);
      expect(
        generated.value.planted.find((item) => item.type === 'IN_TRANSIT')!.entryId,
        `seed ${seed}`,
      ).toBe('recent');
    }
  });

  it('writes no line for a movement dated after closing', () => {
    const generated = generateStatement({
      movements: [ours({ date: '2027-01-11' })],
      closingDate: '2027-01-08',
      seed: 1,
      breaks: [],
    });
    expect(generated).toEqual({ ok: true, value: { lines: [], planted: [] } });
  });

  it('refuses to plant breaks it has no movement for', () => {
    const closingDate = '2027-01-08';
    const recent = [ours({ date: closingDate })];
    expect(generateStatement({ movements: recent, closingDate, seed: 1, breaks: ['LATE'] })).toEqual({
      ok: false,
      code: 'NOT_ENOUGH_HISTORY',
    });
    expect(generateStatement({ movements: [ours()], closingDate, seed: 1, breaks: ['IN_TRANSIT'] })).toEqual({
      ok: false,
      code: 'NOT_ENOUGH_HISTORY',
    });
    expect(
      generateStatement({
        movements: [ours()],
        closingDate,
        seed: 1,
        breaks: ['WRONG_AMOUNT', 'DUPLICATE_AT_BANK'],
      }),
    ).toEqual({ ok: false, code: 'NOT_ENOUGH_HISTORY' });
  });
});
