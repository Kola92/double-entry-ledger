import { accept, refuse, type Result } from './result.js';

/** Whole kobo. 100 kobo is NGN 1. A JavaScript `number` never holds money: it loses precision past 2^53. */
export type Kobo = bigint;

/** The largest single movement: NGN 1 billion. See ADR-003. */
export const MAX_AMOUNT_KOBO: Kobo = 100_000_000_000n;

// Digits only, no leading zero. That rules out signs, decimal points, commas, spaces and an empty string.
const WHOLE_KOBO = /^[1-9][0-9]*$/;

/** Checks an amount that's already a bigint: at least 1 kobo, at most the cap. */
export function checkAmount(amount: Kobo): Result<Kobo> {
  if (amount < 1n) return refuse('INVALID_AMOUNT');
  if (amount > MAX_AMOUNT_KOBO) return refuse('AMOUNT_TOO_LARGE');
  return accept(amount);
}

/**
 * Reads an amount from JSON, where it travels as a string of whole kobo: "100000" is NGN 1,000.
 * The text is checked before BigInt sees it, because BigInt(" 12 ") is 12 and BigInt("") is 0.
 * A number is refused even when it's whole, so no caller gets used to sending numbers.
 */
export function parseAmount(input: unknown): Result<Kobo> {
  if (typeof input !== 'string' || !WHOLE_KOBO.test(input)) return refuse('INVALID_AMOUNT');
  return checkAmount(BigInt(input));
}

/** Formats kobo as "NGN 1,000.00", using bigint arithmetic only. */
export function formatNaira(amount: Kobo): string {
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  const naira = (absolute / 100n).toString();
  const kobo = (absolute % 100n).toString().padStart(2, '0');
  const grouped = naira.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}NGN ${grouped}.${kobo}`;
}
