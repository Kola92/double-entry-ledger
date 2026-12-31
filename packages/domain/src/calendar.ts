// Dates are 'YYYY-MM-DD' strings everywhere, never JavaScript Date objects. A Date carries a time and a time
// zone, so 4 January can come back as 3 January at 23:00. The arithmetic here uses whole numbers only.

/** A calendar date as 'YYYY-MM-DD'. */
export type CalendarDate = string;

const SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Days since 1970-01-01, which is day 0. The method is the usual one for the Gregorian calendar: shift the
 * year to start in March, so the leap day falls at the end, then count whole 400-year eras.
 * Years 0001 to 9999 only.
 */
export function dayNumber(date: CalendarDate): bigint {
  const parts = SHAPE.exec(date);
  if (!parts) throw new Error(`not a date: ${date}`);
  const year = BigInt(parts[1]!);
  const month = BigInt(parts[2]!);
  const day = BigInt(parts[3]!);
  const y = month <= 2n ? year - 1n : year;
  const era = y / 400n;
  const yearOfEra = y - era * 400n;
  const dayOfYear = (153n * (month > 2n ? month - 3n : month + 9n) + 2n) / 5n + day - 1n;
  const dayOfEra = yearOfEra * 365n + yearOfEra / 4n - yearOfEra / 100n + dayOfYear;
  const days = era * 146_097n + dayOfEra - 719_468n;
  // 2027-02-30 would count as 2 March. Going back the other way catches it.
  if (year < 1n || fromDayNumber(days) !== date) throw new Error(`not a date: ${date}`);
  return days;
}

/** The date for a day number. The inverse of `dayNumber`. */
export function fromDayNumber(days: bigint): CalendarDate {
  const z = days + 719_468n;
  const era = z / 146_097n;
  const dayOfEra = z - era * 146_097n;
  const yearOfEra = (dayOfEra - dayOfEra / 1_460n + dayOfEra / 36_524n - dayOfEra / 146_096n) / 365n;
  const dayOfYear = dayOfEra - (365n * yearOfEra + yearOfEra / 4n - yearOfEra / 100n);
  const shifted = (5n * dayOfYear + 2n) / 153n;
  const day = dayOfYear - (153n * shifted + 2n) / 5n + 1n;
  const month = shifted < 10n ? shifted + 3n : shifted - 9n;
  const year = yearOfEra + era * 400n + (month <= 2n ? 1n : 0n);
  return `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;
}

/** True for a real date in the 'YYYY-MM-DD' shape. */
export function isCalendarDate(value: unknown): value is CalendarDate {
  if (typeof value !== 'string') return false;
  try {
    dayNumber(value);
    return true;
  } catch {
    return false;
  }
}

/** Monday to Friday. 1970-01-01 was a Thursday. Public holidays are out of scope. */
export function isWorkingDay(days: bigint): boolean {
  const weekday = (((days + 4n) % 7n) + 7n) % 7n; // 0 is Sunday
  return weekday !== 0n && weekday !== 6n;
}

/**
 * Working days after `from`, up to and including `to`. The first day doesn't count and the last does, so
 * Friday to Monday is 1, Friday to Tuesday is 2, and Saturday to Monday is 1. A `to` on or before `from` is 0.
 */
export function workingDaysAfter(from: CalendarDate, to: CalendarDate): bigint {
  const start = dayNumber(from);
  const end = dayNumber(to);
  let count = 0n;
  for (let day = start + 1n; day <= end; day++) if (isWorkingDay(day)) count++;
  return count;
}

/** The date `count` working days after `from`. Adding 1 to a Friday gives the Monday. */
export function addWorkingDays(from: CalendarDate, count: bigint): CalendarDate {
  let day = dayNumber(from);
  for (let left = count; left > 0n;) {
    day++;
    if (isWorkingDay(day)) left--;
  }
  return fromDayNumber(day);
}

/**
 * The date `count` working days before `from`, counting from the last working day on or before it.
 * 0 from a Saturday gives the Friday. 1 from a Monday gives the Friday before.
 */
export function workingDaysBefore(from: CalendarDate, count: bigint): CalendarDate {
  let day = dayNumber(from);
  while (!isWorkingDay(day)) day--;
  for (let left = count; left > 0n;) {
    day--;
    if (isWorkingDay(day)) left--;
  }
  return fromDayNumber(day);
}
