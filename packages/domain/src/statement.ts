import { addWorkingDays, workingDaysAfter, workingDaysBefore, type CalendarDate } from './calendar.js';
import { MAX_AMOUNT_KOBO, type Kobo } from './money.js';
import type { BankLine, BreakType, Movement } from './reconcile.js';
import { accept, refuse, type Result } from './result.js';

// A pretend bank statement for a demo book, with mistakes planted in it on purpose. The matcher is never
// shown what was planted. Only the tests compare the two.

export interface PlantedBreak {
  type: BreakType;
  entryId: string | null;
  lineId: string | null;
}

export interface GeneratedStatement {
  lines: BankLine[];
  planted: PlantedBreak[];
}

/** A bank charge the ledger never recorded: NGN 50 out. */
export const BANK_CHARGE_KOBO: Kobo = -5_000n;

/** A small seeded random source, so the same seed always gives the same statement. */
export function seededRandom(seed: number): (below: number) => number {
  let state = seed | 0;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/**
 * The classic typing mistake: two neighbouring digits swapped. It works from the right, so the change is as
 * small as it can be. The result is above zero, within the cap, has the same sign and differs from the
 * original. An amount with no two different digits side by side, such as 5,555, gets 1 kobo added instead.
 */
export function swapDigits(amount: Kobo): Kobo {
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString();
  for (let i = digits.length - 1; i > 0; i--) {
    if (digits[i] === digits[i - 1]) continue;
    const swapped = BigInt(digits.slice(0, i - 1) + digits[i]! + digits[i - 1]! + digits.slice(i + 1));
    if (swapped > 0n && swapped <= MAX_AMOUNT_KOBO) return negative ? -swapped : swapped;
  }
  const size = negative ? -amount : amount;
  const nudged = size < MAX_AMOUNT_KOBO ? size + 1n : size - 1n;
  return negative ? -nudged : nudged;
}

/**
 * Makes the bank's side of every movement up to the closing date, with each requested break planted on a
 * different movement. A break with no suitable movement refuses with NOT_ENOUGH_HISTORY: planting fewer than
 * asked would let a test pass that shouldn't.
 *
 * Everything not broken settles the same day or the next working day, and never after closing.
 */
export function generateStatement(input: {
  movements: readonly Movement[];
  closingDate: CalendarDate;
  seed: number;
  breaks: readonly BreakType[];
}): Result<GeneratedStatement> {
  const { closingDate, seed } = input;
  const breaks = new Set(input.breaks);
  const random = seededRandom(seed);
  // Sorted, so the answer doesn't depend on the order the movements came in.
  const pool = input.movements
    .filter((movement) => movement.bankRef !== null && movement.amount !== 0n && movement.date <= closingDate)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.entryId < b.entryId ? -1 : 1));
  const age = (movement: Movement): bigint => workingDaysAfter(movement.date, closingDate);

  // The fussiest first. In transit needs a movement at most 1 working day old. Late and missing need one at
  // least 2 old, so the bank's late date still falls on or before closing.
  const needs: [BreakType, (movement: Movement) => boolean][] = [
    ['IN_TRANSIT', (movement) => age(movement) <= 1n],
    ['LATE', (movement) => age(movement) >= 2n],
    ['MISSING_FROM_BANK', (movement) => age(movement) >= 2n],
    ['WRONG_AMOUNT', () => true],
    ['DUPLICATE_AT_BANK', () => true],
  ];
  const role = new Map<string, BreakType>();
  for (const [type, suits] of needs) {
    if (!breaks.has(type)) continue;
    const candidates = pool.filter((movement) => !role.has(movement.entryId) && suits(movement));
    if (candidates.length === 0) return refuse('NOT_ENOUGH_HISTORY');
    role.set(candidates[random(candidates.length)]!.entryId, type);
  }

  const lines: BankLine[] = [];
  const planted: PlantedBreak[] = [];
  const add = (bankRef: string, amount: Kobo, date: CalendarDate): string => {
    // Numbered from 1, in the order a bank would print them. The copy of a duplicate comes after its original.
    const id = `L${(lines.length + 1).toString().padStart(4, '0')}`;
    lines.push({ id, bankRef, amount, date });
    return id;
  };

  for (const movement of pool) {
    const type = role.get(movement.entryId);
    if (type === 'IN_TRANSIT' || type === 'MISSING_FROM_BANK') {
      planted.push({ type, entryId: movement.entryId, lineId: null });
      continue;
    }
    const onTime = random(2) === 0 ? movement.date : addWorkingDays(movement.date, 1n);
    const date =
      type === 'LATE' ? addWorkingDays(movement.date, 2n) : onTime > closingDate ? closingDate : onTime;
    const amount = type === 'WRONG_AMOUNT' ? swapDigits(movement.amount) : movement.amount;
    const lineId = add(movement.bankRef!, amount, date);
    if (type === 'LATE' || type === 'WRONG_AMOUNT') planted.push({ type, entryId: movement.entryId, lineId });
    // The copy comes after the original, same day and amount, so the original is the one that pairs.
    if (type === 'DUPLICATE_AT_BANK') {
      planted.push({ type, entryId: null, lineId: add(movement.bankRef!, amount, date) });
    }
  }

  if (breaks.has('MISSING_FROM_LEDGER')) {
    // CHG- is a prefix the ledger never uses, so this can't collide with one of our references.
    const date = workingDaysBefore(closingDate, BigInt(random(3)));
    planted.push({
      type: 'MISSING_FROM_LEDGER',
      entryId: null,
      lineId: add(`CHG-${seed}-${random(1_000_000)}`, BANK_CHARGE_KOBO, date),
    });
  }
  return accept({ lines, planted });
}
