import { workingDaysAfter, type CalendarDate } from './calendar.js';
import type { Kobo } from './money.js';

// Reconciliation checks the ledger against someone else's record: the bank's. The books can balance perfectly
// and still be wrong about the outside world. Think of ticking off your notebook against your bank app: what's
// left over on either side is the interesting part.

/**
 * One of our movements: an entry's net effect on cash at bank, whatever kind of entry it is. Signed: plus is
 * money into the bank, minus is money out. `date` is the Lagos date the entry took effect.
 */
export interface Movement {
  entryId: string;
  bankRef: string | null;
  amount: Kobo;
  date: CalendarDate;
}

/** One line of the bank's statement, signed the same way as a movement. */
export interface BankLine {
  id: string;
  bankRef: string;
  amount: Kobo;
  date: CalendarDate;
}

export const BREAK_TYPES = [
  'IN_TRANSIT',
  'MISSING_FROM_BANK',
  'MISSING_FROM_LEDGER',
  'DUPLICATE_AT_BANK',
  'WRONG_AMOUNT',
  'LATE',
] as const;
export type BreakType = (typeof BREAK_TYPES)[number];
export type ItemType = 'MATCHED' | BreakType;

export interface ReconItem {
  type: ItemType;
  entryId: string | null;
  lineId: string | null;
  /** Ours minus the bank's, for this item alone. The differences of all items add up to the whole gap. */
  difference: Kobo;
}

export interface Reconciliation {
  items: ReconItem[];
  ledgerTotal: Kobo;
  bankTotal: Kobo;
  /** Clean when everything is matched or still in transit. */
  status: 'clean' | 'breaks';
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Matches our movements against the bank's lines, by reference only, and names what's left over.
 *
 * Matching by amount and date when a reference is missing was turned down: two customers paying NGN 5,000
 * on the same day would be paired at random. So a movement with no reference never matches.
 *
 * The answer doesn't depend on the order of either list. Every movement and every bank line up to `asOf`
 * appears in exactly one item.
 */
export function reconcile(
  movements: readonly Movement[],
  lines: readonly BankLine[],
  asOf: CalendarDate,
): Reconciliation {
  // Nothing after asOf exists yet, on either side. An entry with no effect on the bank isn't a movement.
  const ours = movements
    .filter((movement) => movement.date <= asOf && movement.amount !== 0n)
    .sort((a, b) => compare(a.date, b.date) || compare(a.entryId, b.entryId));
  const theirs = lines.filter((line) => line.date <= asOf);

  const byRef = new Map<string, BankLine[]>();
  for (const line of theirs) {
    const group = byRef.get(line.bankRef);
    if (group) group.push(line);
    else byRef.set(line.bankRef, [line]);
  }

  const items: ReconItem[] = [];
  const seen = new Set<string>();
  for (const movement of ours) {
    if (movement.bankRef !== null) {
      if (seen.has(movement.bankRef)) throw new Error(`two movements share reference ${movement.bankRef}`);
      seen.add(movement.bankRef);
    }
    const group = movement.bankRef === null ? undefined : byRef.get(movement.bankRef);
    if (movement.bankRef !== null) byRef.delete(movement.bankRef);

    if (!group) {
      // No reference means the bank can never show it, so it's missing however recent it is.
      const inTransit = movement.bankRef !== null && workingDaysAfter(movement.date, asOf) <= 1n;
      items.push({
        type: inTransit ? 'IN_TRANSIT' : 'MISSING_FROM_BANK',
        entryId: movement.entryId,
        lineId: null,
        difference: movement.amount,
      });
      continue;
    }

    // Pair with the copy whose amount is right, then the earliest, then the lowest id. Pairing with the
    // first copy instead would report a correct line as wrong because a wrong copy came before it.
    group.sort(
      (a, b) =>
        (a.amount === movement.amount ? 0 : 1) - (b.amount === movement.amount ? 0 : 1) ||
        compare(a.date, b.date) ||
        compare(a.id, b.id),
    );
    const [paired, ...extra] = group as [BankLine, ...BankLine[]];
    // Signed amounts: +1,000 at our end and -1,000 at the bank's differ by 2,000.
    const type: ItemType =
      paired.amount !== movement.amount
        ? 'WRONG_AMOUNT'
        : workingDaysAfter(movement.date, paired.date) > 1n
          ? 'LATE'
          : 'MATCHED';
    items.push({
      type,
      entryId: movement.entryId,
      lineId: paired.id,
      difference: movement.amount - paired.amount,
    });
    for (const line of extra) {
      items.push({ type: 'DUPLICATE_AT_BANK', entryId: null, lineId: line.id, difference: -line.amount });
    }
  }

  // Lines with a reference we never wrote. The earliest is missing from our ledger, and any more are copies.
  for (const ref of [...byRef.keys()].sort(compare)) {
    const group = byRef.get(ref)!.sort((a, b) => compare(a.date, b.date) || compare(a.id, b.id));
    group.forEach((line, index) =>
      items.push({
        type: index === 0 ? 'MISSING_FROM_LEDGER' : 'DUPLICATE_AT_BANK',
        entryId: null,
        lineId: line.id,
        difference: -line.amount,
      }),
    );
  }

  const ledgerTotal = ours.reduce((sum, movement) => sum + movement.amount, 0n);
  const bankTotal = theirs.reduce((sum, line) => sum + line.amount, 0n);
  // Every kobo of the gap is explained by some item, or there's a bug here.
  const explained = items.reduce((sum, item) => sum + item.difference, 0n);
  if (explained !== ledgerTotal - bankTotal) {
    throw new Error(`the items explain ${explained} kobo of a ${ledgerTotal - bankTotal} kobo gap`);
  }
  return {
    items,
    ledgerTotal,
    bankTotal,
    status: items.every((item) => item.type === 'MATCHED' || item.type === 'IN_TRANSIT') ? 'clean' : 'breaks',
  };
}
